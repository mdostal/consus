import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  presentedOperatorToken,
  tokensMatch,
  type OperatorTokenResolver,
} from "../auth/operator-token-guard.js";
import {
  clearedSessionCookie,
  csrfRefusal,
  DEFAULT_SESSION_LIFETIME_HOURS,
  mintSession,
  presentedSession,
  sessionCookie,
  verifySession,
} from "../auth/operator-session.js";

export interface SessionRoutesOptions {
  /** Pantheon's operator token (buildServer's `operatorToken`); undefined = standalone, nothing to sign in to. */
  operatorToken?: OperatorTokenResolver;
  /** How long a session lasts (CONSUS_OPERATOR_SESSION_HOURS). */
  lifetimeHours?: number;
  now?: () => Date;
}

/** What the web UI needs to know: must it sign in, and is it signed in. */
interface SessionStatus {
  required: boolean;
  signedIn: boolean;
  expiresAt: string | null;
}

/**
 * The web UI's sign-in under Pantheon (server/auth/operator-session.ts).
 *
 * - `GET /api/session`: `{ required, signedIn, expiresAt }`. Standalone, `required` is false.
 * - `POST /api/session` `{ token }`: checks the operator token and sets the session cookie.
 * - `DELETE /api/session`: clears the cookie in this browser.
 */
export function registerSessionRoutes(
  app: FastifyInstance,
  { operatorToken, lifetimeHours = DEFAULT_SESSION_LIFETIME_HOURS, now = () => new Date() }: SessionRoutesOptions,
): void {
  async function expectedToken(): Promise<string | undefined> {
    if (!operatorToken) return undefined;
    try {
      return await operatorToken();
    } catch {
      return undefined;
    }
  }

  async function status(request: FastifyRequest): Promise<SessionStatus> {
    if (!operatorToken) return { required: false, signedIn: true, expiresAt: null };
    const expected = await expectedToken();
    const session = presentedSession(request);
    const given = presentedOperatorToken(request);
    if (!expected) return { required: true, signedIn: false, expiresAt: null };
    if (given && tokensMatch(expected, given)) return { required: true, signedIn: true, expiresAt: null };
    const expiresAt = session ? verifySession(session, expected, now()) : undefined;
    return { required: true, signedIn: Boolean(expiresAt), expiresAt: expiresAt?.toISOString() ?? null };
  }

  app.get("/api/session", async (request, reply) => {
    reply.header("cache-control", "no-store");
    return status(request);
  });

  app.post<{ Body: { token?: unknown } }>("/api/session", async (request, reply) => {
    reply.header("cache-control", "no-store");
    if (!operatorToken) return { required: false, signedIn: true, expiresAt: null } satisfies SessionStatus;
    // A forged sign-in (login CSRF) would put the browser in someone else's session: same rule as the guard.
    const csrf = csrfRefusal(request);
    if (csrf) return reply.code(403).send({ error: `cross-site request refused (${csrf})` });
    const token = typeof request.body?.token === "string" ? request.body.token.trim() : "";
    if (!token) return reply.code(400).send({ error: "token is required: Pantheon's operator token" });
    const expected = await expectedToken();
    if (!expected) {
      console.warn("[consus] POST /api/session: operator token unavailable; refused (503)");
      return reply.code(503).send({ error: "operator token not available to Consus; refusing" });
    }
    if (!tokensMatch(expected, token)) {
      console.warn("[consus] POST /api/session: invalid operator token; refused (401)");
      return reply.code(401).send({ error: "invalid operator token" });
    }
    const at = now();
    const { value, expiresAt } = mintSession(expected, at, lifetimeHours);
    reply.header("set-cookie", sessionCookie(request, value, expiresAt, at));
    return { required: true, signedIn: true, expiresAt: expiresAt.toISOString() } satisfies SessionStatus;
  });

  app.delete("/api/session", async (request, reply) => {
    reply.header("cache-control", "no-store");
    reply.header("set-cookie", clearedSessionCookie(request));
    return { required: Boolean(operatorToken), signedIn: !operatorToken, expiresAt: null } satisfies SessionStatus;
  });
}
