import { timingSafeEqual } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import { OPERATOR_TOKEN_HEADER } from "../adapters/pantheon/operator-token.js";
import { clearedSessionCookie, csrfRefusal, presentedSession, verifySession } from "./operator-session.js";

/**
 * Inbound check of Pantheon's operator token on Consus's sensitive routes
 * (first-cut-trust t1e-consus-project-guard).
 *
 * In Pantheon, Consus runs as root, mounts the shared secrets volume and sits
 * on a network the agent runtimes share. Registering a project used to need
 * nothing, so an agent could register any directory and read files back
 * through GET /api/docs/content. Registration now needs the operator token,
 * the same one core-api checks (header X-Pantheon-Operator-Token, or
 * `Authorization: Bearer <token>`), compared in constant time.
 *
 * `resolveToken` is undefined for a standalone install (no Pantheon
 * configured): the guard then lets every request through, as before. When it
 * is set: no token gives 401 without a lookup, a token that doesn't match
 * gives 401, and a token Consus can't resolve itself gives 503 (fail closed).
 * The web UI signs in once and sends a session cookie instead
 * (./operator-session.ts). Neither the token nor the cookie is ever logged.
 */
export type OperatorTokenResolver = () => Promise<string | undefined>;

export type RouteGuard = (request: FastifyRequest, reply: FastifyReply) => Promise<void>;

/** The token a request presents, from the header or a Bearer authorization. */
export function presentedOperatorToken(request: FastifyRequest): string | undefined {
  const header = request.headers[OPERATOR_TOKEN_HEADER.toLowerCase()];
  if (typeof header === "string" && header.trim()) return header.trim();
  const auth = request.headers.authorization;
  if (typeof auth === "string" && /^bearer\s+/i.test(auth)) return auth.replace(/^bearer\s+/i, "").trim() || undefined;
  return undefined;
}

export function tokensMatch(expected: string, given: string): boolean {
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** The `code` of a 401 the web UI answers by asking the operator to sign in. */
export const SIGN_IN_REQUIRED = "operator_sign_in_required";

export interface OperatorTokenGuardOptions {
  /** Clock for session expiry; test-only seam. */
  now?: () => Date;
}

/**
 * A Fastify preHandler that requires the operator token, or a no-op when `resolveToken` is undefined.
 *
 * Accepted credentials, checked in this order:
 * 1. The token itself (`X-Pantheon-Operator-Token`, or `Authorization: Bearer`): core-api, Janus, a shell.
 * 2. The web UI's session cookie (server/auth/operator-session.ts), minted by `POST /api/session` from the
 *    same token, and only on a same-origin request that carries `X-Consus-CSRF: 1` (else 403).
 */
export function operatorTokenGuard(resolveToken: OperatorTokenResolver | undefined, { now = () => new Date() }: OperatorTokenGuardOptions = {}): RouteGuard {
  return async (request, reply) => {
    if (!resolveToken) return;
    const route = `${request.method} ${request.routeOptions?.url ?? request.url.split("?")[0]}`;
    const given = presentedOperatorToken(request);
    const session = given ? undefined : presentedSession(request);
    if (!given && !session) {
      console.warn(`[consus] ${route}: no operator token; refused (401)`);
      await reply.code(401).send({
        error: `${route} needs Pantheon's operator token (${OPERATOR_TOKEN_HEADER}), or a signed-in Consus session`,
        code: SIGN_IN_REQUIRED,
      });
      return reply;
    }
    if (session) {
      const csrf = csrfRefusal(request);
      if (csrf) {
        console.warn(`[consus] ${route}: session cookie without a same-origin request (${csrf}); refused (403)`);
        await reply.code(403).send({ error: `cross-site request refused (${csrf})` });
        return reply;
      }
    }
    let expected: string | undefined;
    try {
      expected = await resolveToken();
    } catch {
      expected = undefined;
    }
    if (!expected) {
      console.warn(`[consus] ${route}: operator token unavailable; refused (503)`);
      await reply.code(503).send({ error: "operator token not available to Consus; refusing" });
      return reply;
    }
    if (given) {
      if (!tokensMatch(expected, given)) {
        console.warn(`[consus] ${route}: invalid operator token; refused (401)`);
        await reply.code(401).send({ error: "invalid operator token" });
        return reply;
      }
      return;
    }
    if (!verifySession(session as string, expected, now())) {
      console.warn(`[consus] ${route}: expired or invalid operator session; refused (401)`);
      await reply
        .code(401)
        .header("set-cookie", clearedSessionCookie(request))
        .send({ error: "operator session expired or no longer valid; sign in again", code: SIGN_IN_REQUIRED });
      return reply;
    }
  };
}
