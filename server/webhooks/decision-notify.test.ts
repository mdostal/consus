/**
 * @vitest-environment node
 *
 * PANT-2953 (mdostal/consus#143): a new decision notifies the operator on
 * CONSUS_DECISION_NOTIFY_WEBHOOK_URL, and nothing is sent when it is unset.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import Database from "better-sqlite3";
import { runMigration } from "../db/migrate.js";
import { registerDecisionRoutes } from "../routes/decisions.js";
import { registerQuestionRoutes } from "../routes/questions.js";
import {
  decisionCreatedNotification,
  decisionNotifyUrlFromEnv,
  postDecisionNotification,
  questionsImportedNotification,
} from "./decision-notify.js";

type CapturedCall = { url: string; init: RequestInit };

function makeFakeFetch(calls: CapturedCall[], status = 200): typeof globalThis.fetch {
  return (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return Promise.resolve(new Response("ok", { status }));
  };
}

const drain = () => new Promise((resolve) => setImmediate(resolve));

const NOTIFY_URL = "https://hooks.example.test/consus";

const PAYLOAD = {
  version: "dostal:decision-request/v1",
  title: "q",
  context: "Some context so needs-context stays quiet",
  options: [
    { id: "A", title: "Yes", tradeoffs: "" },
    { id: "B", title: "No", tradeoffs: "" },
  ],
  recommended: "A",
};

const bodyOf = (call: CapturedCall) => JSON.parse(String(call.init.body));

describe("decision-notify payloads", () => {
  it("links a single decision to ?selected= on the Decisions view, trimming a trailing slash", () => {
    const n = decisionCreatedNotification(
      { id: "d 1", title: "Pick a DB", sourceRepo: "flayr", surveyId: null },
      "https://consus.example.test/",
    );
    expect(n).toEqual({
      type: "consus.decision.created",
      version: 1,
      decisionId: "d 1",
      title: "Pick a DB",
      sourceRepo: "flayr",
      surveyId: null,
      url: "https://consus.example.test/?selected=d%201",
      text: "Consus: a decision needs you (flayr): Pick a DB\nhttps://consus.example.test/?selected=d%201",
    });
  });

  it("links an imported ticket to its survey and counts its questions", () => {
    const n = questionsImportedNotification(
      { ticketId: "t-1", identifier: "PANT-1", surveyId: "s1", decisionIds: ["a", "b"] },
      "http://localhost:8722",
    );
    expect(n.url).toBe("http://localhost:8722/?survey=s1");
    expect(n.text).toBe("Consus: 2 questions from PANT-1 need you\nhttp://localhost:8722/?survey=s1");
    expect(n.decisionIds).toEqual(["a", "b"]);
  });

  it("reads the env var: unset or blank is undefined, a malformed URL throws", () => {
    expect(decisionNotifyUrlFromEnv({})).toBeUndefined();
    expect(decisionNotifyUrlFromEnv({ CONSUS_DECISION_NOTIFY_WEBHOOK_URL: "  " })).toBeUndefined();
    expect(decisionNotifyUrlFromEnv({ CONSUS_DECISION_NOTIFY_WEBHOOK_URL: ` ${NOTIFY_URL} ` })).toBe(NOTIFY_URL);
    expect(() => decisionNotifyUrlFromEnv({ CONSUS_DECISION_NOTIFY_WEBHOOK_URL: "not a url" })).toThrow(/not a valid URL/);
  });

  it("returns a failure instead of throwing on non-2xx and network errors", async () => {
    const n = decisionCreatedNotification({ id: "d", title: "t", sourceRepo: null, surveyId: null }, "http://x");
    expect(await postDecisionNotification(n, { webhookUrl: NOTIFY_URL, fetch: makeFakeFetch([], 500), headers: () => ({}) })).toEqual({
      ok: false,
      error: "HTTP 500: ok",
    });
    const broken = (() => Promise.reject(new Error("network down"))) as typeof globalThis.fetch;
    expect(await postDecisionNotification(n, { webhookUrl: NOTIFY_URL, fetch: broken, headers: () => ({}) })).toEqual({
      ok: false,
      error: "network down",
    });
  });
});

describe("PANT-2953: routes notify the operator", () => {
  let db: Database.Database;
  let app: FastifyInstance | undefined;
  let calls: CapturedCall[];
  const savedEnv = process.env.CONSUS_DECISION_NOTIFY_WEBHOOK_URL;

  async function build(opts: { decisionNotifyUrl?: string; publicUrl?: string; status?: number } = {}) {
    if (app) await app.close();
    calls = [];
    app = Fastify();
    const fetch = makeFakeFetch(calls, opts.status);
    registerDecisionRoutes(app, { db, decisionNotifyUrl: opts.decisionNotifyUrl, publicUrl: opts.publicUrl, fetch });
    registerQuestionRoutes(app, { db, decisionNotifyUrl: opts.decisionNotifyUrl, publicUrl: opts.publicUrl, fetch });
    await app.ready();
    return app;
  }

  const create = (id: string, extra: Record<string, unknown> = {}) =>
    app!.inject({
      method: "POST",
      url: "/api/decisions",
      payload: { id, title: `Decision ${id}`, source_repo: "flayr", decision_payload: PAYLOAD, ...extra },
    });

  const importTicket = () =>
    app!.inject({
      method: "POST",
      url: "/api/questions/import",
      payload: {
        ticket_id: "ticket-uuid",
        identifier: "PANT-9",
        questions: [
          { qid: "q1", text: "Ship it?", kind: "single-select", options: ["yes", "no"] },
          { qid: "q2", text: "Why?", kind: "free-text" },
        ],
      },
    });

  beforeEach(() => {
    delete process.env.CONSUS_DECISION_NOTIFY_WEBHOOK_URL;
    db = new Database(":memory:");
    runMigration(db);
  });

  afterEach(async () => {
    if (app) await app.close();
    app = undefined;
    db.close();
    if (savedEnv === undefined) delete process.env.CONSUS_DECISION_NOTIFY_WEBHOOK_URL;
    else process.env.CONSUS_DECISION_NOTIFY_WEBHOOK_URL = savedEnv;
    vi.restoreAllMocks();
  });

  it("is a no-op when unconfigured", async () => {
    await build();
    expect((await create("d1")).statusCode).toBe(201);
    expect((await importTicket()).statusCode).toBe(201);
    await drain();
    expect(calls).toEqual([]);
  });

  it("POST /api/decisions fires one consus.decision.created with id, title and a link", async () => {
    await build({ decisionNotifyUrl: NOTIFY_URL, publicUrl: "https://consus.example.test" });
    expect((await create("d1")).statusCode).toBe(201);
    await drain();
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(NOTIFY_URL);
    expect(calls[0].init.method).toBe("POST");
    expect(bodyOf(calls[0])).toMatchObject({
      type: "consus.decision.created",
      decisionId: "d1",
      title: "Decision d1",
      sourceRepo: "flayr",
      url: "https://consus.example.test/?selected=d1",
    });
  });

  it("falls back to the request host for the link and to the env var for the URL", async () => {
    process.env.CONSUS_DECISION_NOTIFY_WEBHOOK_URL = NOTIFY_URL;
    await build();
    await create("d1");
    await drain();
    expect(calls).toHaveLength(1);
    expect(bodyOf(calls[0]).url).toBe("http://localhost:80/?selected=d1");
  });

  it("does not notify on a rejected create (duplicate id, bad payload)", async () => {
    await build({ decisionNotifyUrl: NOTIFY_URL });
    await create("d1");
    await drain();
    calls.length = 0;
    expect((await create("d1")).statusCode).toBe(409);
    expect((await create("d2", { decision_payload: { nope: true } })).statusCode).toBe(400);
    await drain();
    expect(calls).toEqual([]);
  });

  it("a failing webhook never fails the create", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await build({ decisionNotifyUrl: NOTIFY_URL, status: 503 });
    expect((await create("d1")).statusCode).toBe(201);
    await drain();
    await drain();
    expect(calls).toHaveLength(1);
    expect(err).toHaveBeenCalledWith("[decision-notify] consus.decision.created delivery failed", "HTTP 503: ok");
  });

  it("an imported ticket fires one consus.questions.imported, a re-import none", async () => {
    await build({ decisionNotifyUrl: NOTIFY_URL, publicUrl: "https://consus.example.test" });
    const res = await importTicket();
    expect(res.statusCode).toBe(201);
    const { survey_id, item_ids } = res.json() as { survey_id: string; item_ids: string[] };
    await drain();
    expect(calls).toHaveLength(1);
    expect(bodyOf(calls[0])).toMatchObject({
      type: "consus.questions.imported",
      ticketId: "ticket-uuid",
      identifier: "PANT-9",
      surveyId: survey_id,
      decisionIds: item_ids,
      url: `https://consus.example.test/?survey=${survey_id}`,
    });

    expect((await importTicket()).statusCode).toBe(200);
    await drain();
    expect(calls).toHaveLength(1);
  });
});
