import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { FastifyRequest } from "fastify";

/**
 * The web UI's sign-in under Pantheon (operator routes, server/auth/operator-routes.ts).
 *
 * The operator routes need Pantheon's operator token, and the browser has no
 * way to send it on every click. So the operator signs in once: the UI posts
 * the token to `POST /api/session`, Consus checks it against the token it
 * resolves itself, and answers with a session cookie. The cookie is an HMAC,
 * keyed by the operator token, over an expiry and a random nonce:
 *
 *   consus_operator_session=v1.<expiry, unix seconds>.<nonce>.<mac>
 *
 * - Only someone who already holds the operator token can mint one, so an
 *   agent that reaches Consus over the network is no better off than before.
 * - Nothing is stored server-side: a restart keeps the operator signed in, and
 *   rotating the operator token ends every session at once.
 * - HttpOnly (page scripts never see it), SameSite=Strict, Path=/, and Secure
 *   when the request came over https.
 *
 * A cookie rides along on any request the browser makes, so the guard accepts
 * it only on a request that also carries `X-Consus-CSRF: 1` (a custom header
 * a cross-site page can't send without a CORS preflight, which Consus never
 * grants) and whose `Sec-Fetch-Site`, when the browser sends one, is
 * `same-origin`. The same rule as the session cookie of Pantheon's pause
 * button (pantheon-v2 docs/pause-button.md).
 */

export const SESSION_COOKIE = "consus_operator_session";
export const CSRF_HEADER = "X-Consus-CSRF";
export const DEFAULT_SESSION_LIFETIME_HOURS = 12;
export const MAX_SESSION_LIFETIME_HOURS = 720;

const VERSION = "v1";

function mac(token: string, expiry: number, nonce: string): string {
  return createHmac("sha256", token).update(`consus-operator-session:${VERSION}:${expiry}:${nonce}`).digest("base64url");
}

/** A new session cookie value for `token`, valid until `expiresAt`. */
export function mintSession(token: string, now: Date, lifetimeHours: number): { value: string; expiresAt: Date } {
  const expiry = Math.floor(now.getTime() / 1000) + Math.round(lifetimeHours * 3600);
  const nonce = randomBytes(16).toString("base64url");
  return { value: `${VERSION}.${expiry}.${nonce}.${mac(token, expiry, nonce)}`, expiresAt: new Date(expiry * 1000) };
}

/** When `value` is a session minted with `token` that hasn't expired, its expiry; otherwise undefined. */
export function verifySession(value: string, token: string, now: Date): Date | undefined {
  const parts = value.split(".");
  if (parts.length !== 4 || parts[0] !== VERSION) return undefined;
  const [, expiryText, nonce, given] = parts;
  if (!/^\d{1,12}$/.test(expiryText) || !nonce) return undefined;
  const expiry = Number(expiryText);
  if (expiry * 1000 <= now.getTime()) return undefined;
  const expected = Buffer.from(mac(token, expiry, nonce));
  const presented = Buffer.from(given);
  if (expected.length !== presented.length || !timingSafeEqual(expected, presented)) return undefined;
  return new Date(expiry * 1000);
}

/** The session cookie a request carries, if any. */
export function presentedSession(request: FastifyRequest): string | undefined {
  const header = request.headers.cookie;
  if (typeof header !== "string") return undefined;
  for (const pair of header.split(";")) {
    const eq = pair.indexOf("=");
    if (eq < 0) continue;
    if (pair.slice(0, eq).trim() !== SESSION_COOKIE) continue;
    const value = pair.slice(eq + 1).trim();
    return value || undefined;
  }
  return undefined;
}

/**
 * Why a cookie-authenticated request is refused as a possible cross-site
 * forgery, or undefined when it is a same-origin request from Consus's UI.
 */
export function csrfRefusal(request: FastifyRequest): string | undefined {
  if (request.headers[CSRF_HEADER.toLowerCase()] !== "1") return `missing ${CSRF_HEADER} header`;
  const site = request.headers["sec-fetch-site"];
  if (typeof site === "string" && site !== "same-origin") return `Sec-Fetch-Site is ${site}`;
  return undefined;
}

function isHttps(request: FastifyRequest): boolean {
  const forwarded = request.headers["x-forwarded-proto"];
  const proto = (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.split(",")[0]?.trim().toLowerCase();
  return proto === "https" || request.protocol === "https";
}

function cookie(request: FastifyRequest, value: string, maxAgeSeconds: number): string {
  const attrs = [`${SESSION_COOKIE}=${value}`, "Path=/", `Max-Age=${maxAgeSeconds}`, "HttpOnly", "SameSite=Strict"];
  if (isHttps(request)) attrs.push("Secure");
  return attrs.join("; ");
}

/** The Set-Cookie header for a session minted at `now`. */
export function sessionCookie(request: FastifyRequest, value: string, expiresAt: Date, now: Date): string {
  return cookie(request, value, Math.max(0, Math.floor((expiresAt.getTime() - now.getTime()) / 1000)));
}

/** The Set-Cookie header that clears the session in the browser. */
export function clearedSessionCookie(request: FastifyRequest): string {
  return cookie(request, "", 0);
}

/** CONSUS_OPERATOR_SESSION_HOURS, bounded to 1..720; the default when unset or malformed. */
export function sessionLifetimeHoursFromEnv(env: { CONSUS_OPERATOR_SESSION_HOURS?: string }): number {
  const raw = env.CONSUS_OPERATOR_SESSION_HOURS?.trim();
  if (!raw) return DEFAULT_SESSION_LIFETIME_HOURS;
  const hours = Number(raw);
  if (!Number.isFinite(hours) || hours <= 0) return DEFAULT_SESSION_LIFETIME_HOURS;
  return Math.min(Math.max(hours, 1), MAX_SESSION_LIFETIME_HOURS);
}
