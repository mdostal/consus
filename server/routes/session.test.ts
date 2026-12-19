/**
 * @vitest-environment node
 *
 * The web UI's sign-in under Pantheon (server/auth/operator-session.ts): the
 * operator trades the operator token for an HMAC session cookie once, and the
 * operator routes accept that cookie on a same-origin request with the CSRF
 * header. Standalone installs have nothing to sign in to. Against the real
 * server wiring (buildServer).
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { buildServer } from "../index.js";
import { OPERATOR_ROUTES } from "../auth/operator-routes.js";
import { CSRF_HEADER, mintSession, SESSION_COOKIE, sessionLifetimeHoursFromEnv, verifySession } from "../auth/operator-session.js";
import { SIGN_IN_REQUIRED } from "../auth/operator-token-guard.js";
import { OPERATOR_TOKEN_HEADER } from "../adapters/pantheon/operator-token.js";

const OPERATOR = "fictional-operator-token-0123456789";
const SAME_ORIGIN = { [CSRF_HEADER]: "1", "sec-fetch-site": "same-origin" };
const concrete = (url: string) => url.replace(/:[A-Za-z]+/g, "nope-1");

let work: string;
let app: FastifyInstance | undefined;
let clock: Date;

beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "consus-session-")));
  clock = new Date("2026-12-18T12:00:00Z");
});

afterEach(async () => {
  await app?.close();
  app = undefined;
  rmSync(work, { recursive: true, force: true });
});

function build(operatorToken?: () => Promise<string | undefined>, operatorSessionHours?: number): FastifyInstance {
  app = buildServer({
    dbPath: join(work, "consus.sqlite"),
    projectsConfigPath: join(work, "consus-projects.json"),
    attachmentsDir: join(work, "attachments"),
    webRoot: join(work, "no-web"),
    protectedDirs: [join(work, "secrets")],
    operatorToken,
    operatorSessionHours,
    now: () => clock,
  });
  return app;
}

function setCookie(res: LightMyRequestResponse): string {
  const raw = res.headers["set-cookie"];
  return Array.isArray(raw) ? raw.join("\n") : String(raw ?? "");
}

/** Signs in and returns the `Cookie` header value the browser would send back. */
async function signIn(server: FastifyInstance, token = OPERATOR): Promise<string> {
  const res = await server.inject({ method: "POST", url: "/api/session", payload: { token }, headers: SAME_ORIGIN });
  expect(res.statusCode).toBe(200);
  const match = setCookie(res).match(new RegExp(`${SESSION_COOKIE}=([^;]+)`));
  expect(match).not.toBeNull();
  return `${SESSION_COOKIE}=${match![1]}`;
}

async function importQuestion(server: FastifyInstance): Promise<string> {
  const res = await server.inject({
    method: "POST",
    url: "/api/questions/import",
    payload: { ticket_id: "T-7", questions: [{ qid: "q1", text: "Which colour for the fictional dashboard?", kind: "free-text" }] },
  });
  expect(res.statusCode).toBe(201);
  return (res.json() as { item_ids: string[] }).item_ids[0];
}

const verdict = { verdict: { kind: "text_response", text: "Teal" } };

describe("session tokens", () => {
  it("verify only with the token that minted them, and only until they expire", () => {
    const { value, expiresAt } = mintSession(OPERATOR, clock, 12);
    expect(expiresAt.toISOString()).toBe("2026-12-19T00:00:00.000Z");
    expect(verifySession(value, OPERATOR, clock)?.toISOString()).toBe(expiresAt.toISOString());
    expect(verifySession(value, "a-rotated-token", clock)).toBeUndefined();
    expect(verifySession(value, OPERATOR, expiresAt)).toBeUndefined();
    const [v, exp, nonce, mac] = value.split(".");
    expect(verifySession([v, String(Number(exp) + 3600), nonce, mac].join("."), OPERATOR, clock)).toBeUndefined();
    expect(verifySession([v, exp, `${nonce}x`, mac].join("."), OPERATOR, clock)).toBeUndefined();
    for (const junk of ["", "v1", "v1.x.y.z", `v2.${exp}.${nonce}.${mac}`]) expect(verifySession(junk, OPERATOR, clock)).toBeUndefined();
    // Never contains the token.
    expect(value).not.toContain(OPERATOR);
  });

  it("CONSUS_OPERATOR_SESSION_HOURS is bounded, with a 12-hour default", () => {
    expect(sessionLifetimeHoursFromEnv({})).toBe(12);
    expect(sessionLifetimeHoursFromEnv({ CONSUS_OPERATOR_SESSION_HOURS: "4" })).toBe(4);
    expect(sessionLifetimeHoursFromEnv({ CONSUS_OPERATOR_SESSION_HOURS: "0" })).toBe(12);
    expect(sessionLifetimeHoursFromEnv({ CONSUS_OPERATOR_SESSION_HOURS: "nope" })).toBe(12);
    expect(sessionLifetimeHoursFromEnv({ CONSUS_OPERATOR_SESSION_HOURS: "99999" })).toBe(720);
  });
});

describe("web UI sign-in under Pantheon (operator token set)", () => {
  it("reports that a sign-in is needed, then signs in with the operator token", async () => {
    const server = build(async () => OPERATOR);
    expect((await server.inject({ method: "GET", url: "/api/session" })).json()).toEqual({ required: true, signedIn: false, expiresAt: null });

    const res = await server.inject({ method: "POST", url: "/api/session", payload: { token: OPERATOR }, headers: SAME_ORIGIN });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ required: true, signedIn: true, expiresAt: "2026-12-19T00:00:00.000Z" });
    const cookie = setCookie(res);
    expect(cookie).toMatch(new RegExp(`^${SESSION_COOKIE}=v1\\.`));
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Strict");
    expect(cookie).toContain("Path=/");
    expect(cookie).toContain("Max-Age=43200");
    expect(cookie).not.toContain("Secure"); // plain http on loopback
    expect(cookie).not.toContain(OPERATOR);
    expect(res.headers["cache-control"]).toBe("no-store");

    const session = await signIn(server);
    const status = (await server.inject({ method: "GET", url: "/api/session", headers: { cookie: session } })).json();
    expect(status).toEqual({ required: true, signedIn: true, expiresAt: "2026-12-19T00:00:00.000Z" });
  });

  it("marks the cookie Secure behind https", async () => {
    const server = build(async () => OPERATOR);
    const res = await server.inject({ method: "POST", url: "/api/session", payload: { token: OPERATOR }, headers: { ...SAME_ORIGIN, "x-forwarded-proto": "https" } });
    expect(setCookie(res)).toContain("Secure");
  });

  it("refuses a wrong, missing or cross-site sign-in", async () => {
    const server = build(async () => OPERATOR);
    const wrong = await server.inject({ method: "POST", url: "/api/session", payload: { token: "not-the-token" }, headers: SAME_ORIGIN });
    expect(wrong.statusCode).toBe(401);
    expect(wrong.headers["set-cookie"]).toBeUndefined();
    expect((await server.inject({ method: "POST", url: "/api/session", payload: {}, headers: SAME_ORIGIN })).statusCode).toBe(400);
    // Login CSRF: no custom header, or a cross-site fetch.
    expect((await server.inject({ method: "POST", url: "/api/session", payload: { token: OPERATOR } })).statusCode).toBe(403);
    const crossSite = await server.inject({
      method: "POST",
      url: "/api/session",
      payload: { token: OPERATOR },
      headers: { [CSRF_HEADER]: "1", "sec-fetch-site": "cross-site" },
    });
    expect(crossSite.statusCode).toBe(403);
  });

  it("fails closed (503) when Consus can't resolve the operator token itself", async () => {
    const server = build(async () => undefined);
    expect((await server.inject({ method: "POST", url: "/api/session", payload: { token: OPERATOR }, headers: SAME_ORIGIN })).statusCode).toBe(503);
    expect((await server.inject({ method: "GET", url: "/api/session" })).json()).toEqual({ required: true, signedIn: false, expiresAt: null });
  });

  it("a signed-in UI answers a question: the session cookie gets through the guard", async () => {
    const server = build(async () => OPERATOR);
    const itemId = await importQuestion(server);
    const url = `/api/decisions/${itemId}/verdict`;

    const anonymous = await server.inject({ method: "POST", url, payload: verdict, headers: SAME_ORIGIN });
    expect(anonymous.statusCode).toBe(401);
    expect(anonymous.json().code).toBe(SIGN_IN_REQUIRED);

    const session = await signIn(server);
    const ok = await server.inject({ method: "POST", url, payload: verdict, headers: { ...SAME_ORIGIN, cookie: session } });
    expect(ok.statusCode).toBe(200);
    const trail = (await server.inject({ method: "GET", url: `/api/items/${itemId}/audit-trail` })).json() as Array<{ actor: string; field: string }>;
    // No actor sent: the neutral default, not a personal name.
    expect(trail.find((e) => e.field === "verdict")?.actor).toBe("operator");
  });

  it.each(OPERATOR_ROUTES.map((r) => [`${r.method} ${r.url}`, r] as const))("%s: a valid session gets through the guard", async (_name, route) => {
    const server = build(async () => OPERATOR);
    const session = await signIn(server);
    const res = await server.inject({ method: route.method, url: concrete(route.url), payload: {}, headers: { ...SAME_ORIGIN, cookie: session } });
    // The handler answers (400/404/409/...), not the guard.
    expect([401, 403, 503]).not.toContain(res.statusCode);
  });

  it("refuses the cookie without the CSRF header or from another site (403)", async () => {
    const server = build(async () => OPERATOR);
    const itemId = await importQuestion(server);
    const session = await signIn(server);
    const url = `/api/decisions/${itemId}/verdict`;
    for (const headers of [
      { cookie: session },
      { cookie: session, [CSRF_HEADER]: "yes" },
      { cookie: session, [CSRF_HEADER]: "1", "sec-fetch-site": "cross-site" },
      { cookie: session, [CSRF_HEADER]: "1", "sec-fetch-site": "same-site" },
    ]) {
      const res = await server.inject({ method: "POST", url, payload: verdict, headers });
      expect(res.statusCode, JSON.stringify(headers)).toBe(403);
    }
    // Nothing was recorded.
    const open = (await server.inject({ method: "GET", url: "/api/decisions" })).json() as Array<{ id: string }>;
    expect(open.map((d) => d.id)).toContain(itemId);
  });

  it("refuses a forged, expired or pre-rotation session (401) and clears it", async () => {
    let current = OPERATOR;
    const server = build(async () => current, 2);
    const itemId = await importQuestion(server);
    const url = `/api/decisions/${itemId}/verdict`;
    const session = await signIn(server);

    const forged = `${SESSION_COOKIE}=${mintSession("a-guessed-token", clock, 2).value}`;
    const res = await server.inject({ method: "POST", url, payload: verdict, headers: { ...SAME_ORIGIN, cookie: forged } });
    expect(res.statusCode).toBe(401);
    expect(res.json().code).toBe(SIGN_IN_REQUIRED);
    expect(setCookie(res)).toContain(`${SESSION_COOKIE}=;`);
    expect(setCookie(res)).toContain("Max-Age=0");

    clock = new Date(clock.getTime() + 2 * 3600_000);
    expect((await server.inject({ method: "POST", url, payload: verdict, headers: { ...SAME_ORIGIN, cookie: session } })).statusCode).toBe(401);

    clock = new Date("2026-12-18T12:00:00Z");
    current = "the-rotated-operator-token";
    expect((await server.inject({ method: "POST", url, payload: verdict, headers: { ...SAME_ORIGIN, cookie: session } })).statusCode).toBe(401);
  });

  it("the operator token header still works on its own, with no CSRF header (core-api, Janus, shells)", async () => {
    const server = build(async () => OPERATOR);
    const itemId = await importQuestion(server);
    const res = await server.inject({ method: "POST", url: `/api/decisions/${itemId}/verdict`, payload: verdict, headers: { [OPERATOR_TOKEN_HEADER]: OPERATOR } });
    expect(res.statusCode).toBe(200);
  });

  it("signs out: DELETE clears the cookie", async () => {
    const server = build(async () => OPERATOR);
    const res = await server.inject({ method: "DELETE", url: "/api/session" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ required: true, signedIn: false, expiresAt: null });
    expect(setCookie(res)).toMatch(new RegExp(`^${SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict`));
  });
});

describe("web UI sign-in in a standalone install (no Pantheon)", () => {
  it("has nothing to sign in to, and the operator routes stay open without a cookie or CSRF header", async () => {
    const server = build(undefined);
    expect((await server.inject({ method: "GET", url: "/api/session" })).json()).toEqual({ required: false, signedIn: true, expiresAt: null });
    const post = await server.inject({ method: "POST", url: "/api/session", payload: { token: "anything" } });
    expect(post.statusCode).toBe(200);
    expect(post.headers["set-cookie"]).toBeUndefined();

    const itemId = await importQuestion(server);
    expect((await server.inject({ method: "POST", url: `/api/decisions/${itemId}/verdict`, payload: verdict })).statusCode).toBe(200);
    for (const route of OPERATOR_ROUTES) {
      const res = await server.inject({ method: route.method, url: concrete(route.url), payload: {} });
      expect([401, 403, 503], `${route.method} ${route.url}`).not.toContain(res.statusCode);
    }
  });
});
