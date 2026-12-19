/**
 * The web UI's operator sign-in under Pantheon (server/auth/operator-session.ts).
 *
 * Under Pantheon the operator routes (answers, verdicts, decisions, closes and
 * every relay to core-api) need Pantheon's operator token. The operator pastes
 * it once into the sign-in dialog; the server trades it for an HttpOnly session
 * cookie, and this module never keeps the token. Standalone installs report
 * `required: false` and never show the dialog.
 *
 * installOperatorFetch() wraps window.fetch for the app's own requests:
 * - every same-origin request carries `X-Consus-CSRF: 1`, which the server
 *   requires before it accepts the session cookie;
 * - a 401 whose body says `operator_sign_in_required` opens the sign-in
 *   dialog, and once the operator signs in the request is sent again, so the
 *   click that hit the 401 still goes through.
 */

export const CSRF_HEADER = "X-Consus-CSRF";
export const SIGN_IN_REQUIRED = "operator_sign_in_required";

export interface SessionStatus {
  /** True under Pantheon: the operator routes need a signed-in session. */
  required: boolean;
  signedIn: boolean;
  expiresAt: string | null;
}

export interface OperatorSessionState {
  status: SessionStatus | null;
  dialogOpen: boolean;
}

let state: OperatorSessionState = { status: null, dialogOpen: false };
const listeners = new Set<() => void>();
let hosts = 0;
let pending: Promise<boolean> | null = null;
let settle: ((signedIn: boolean) => void) | null = null;

function update(patch: Partial<OperatorSessionState>): void {
  state = { ...state, ...patch };
  for (const listener of listeners) listener();
}

export function subscribeOperatorSession(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function operatorSessionState(): OperatorSessionState {
  return state;
}

/** Called by the mounted sign-in dialog; with none mounted a 401 is handed back as it is. */
export function registerSignInHost(): () => void {
  hosts += 1;
  return () => {
    hosts -= 1;
  };
}

/** Opens the sign-in dialog; resolves true once signed in, false when cancelled. Concurrent calls share one dialog. */
export function requestSignIn(): Promise<boolean> {
  if (hosts === 0) return Promise.resolve(false);
  if (!pending) {
    pending = new Promise<boolean>((resolve) => {
      settle = resolve;
    });
    update({ dialogOpen: true });
  }
  return pending;
}

/** Closes the dialog and settles every request waiting on it. */
export function closeSignIn(signedIn: boolean): void {
  const done = settle;
  pending = null;
  settle = null;
  update({ dialogOpen: false });
  done?.(signedIn);
}

function isStatus(value: unknown): value is SessionStatus {
  return typeof value === "object" && value !== null && typeof (value as SessionStatus).required === "boolean";
}

/** Asks the server whether a sign-in is needed. A failure leaves the status unknown (no sign-in shown). */
export async function refreshSessionStatus(): Promise<SessionStatus | null> {
  try {
    const res = await fetch("/api/session", { headers: { [CSRF_HEADER]: "1" } });
    const body: unknown = res.ok ? await res.json() : null;
    if (isStatus(body)) {
      update({ status: body });
      return body;
    }
  } catch {
    /* an older server, or offline: show nothing */
  }
  return null;
}

/** Trades the operator token for a session cookie. Resolves to an error message, or null when signed in. */
export async function signIn(token: string): Promise<string | null> {
  let res: Response;
  try {
    res = await fetch("/api/session", {
      method: "POST",
      headers: { "content-type": "application/json", [CSRF_HEADER]: "1" },
      body: JSON.stringify({ token }),
    });
  } catch {
    return "Could not reach Consus.";
  }
  if (res.ok) {
    const body: unknown = await res.json().catch(() => null);
    update({ status: isStatus(body) ? body : { required: true, signedIn: true, expiresAt: null } });
    return null;
  }
  if (res.status === 401) return "That token was refused. Check it is Pantheon's operator token.";
  if (res.status === 503) return "Consus can't check the token right now: it has no operator token of its own (HTTP 503).";
  return `Sign-in failed (HTTP ${res.status}).`;
}

export async function signOut(): Promise<void> {
  try {
    await fetch("/api/session", { method: "DELETE", headers: { [CSRF_HEADER]: "1" } });
  } finally {
    update({ status: state.status ? { ...state.status, signedIn: !state.status.required, expiresAt: null } : null });
  }
}

type Fetch = typeof fetch;

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function isSameOrigin(input: RequestInfo | URL, base: string): boolean {
  try {
    return new URL(requestUrl(input), base).origin === new URL(base).origin;
  } catch {
    return false;
  }
}

function withCsrf(input: RequestInfo | URL, init: RequestInit | undefined): [RequestInfo | URL, RequestInit | undefined] {
  if (typeof Request !== "undefined" && input instanceof Request) {
    const request = new Request(input, init);
    request.headers.set(CSRF_HEADER, "1");
    return [request, undefined];
  }
  const headers = new Headers(init?.headers);
  headers.set(CSRF_HEADER, "1");
  return [input, { ...init, headers }];
}

/** A body that can be sent a second time (not a stream, not a consumed Request). */
function canResend(input: RequestInfo | URL, init: RequestInit | undefined): boolean {
  if (typeof Request !== "undefined" && input instanceof Request) return false;
  const body = init?.body;
  return (
    body == null ||
    typeof body === "string" ||
    body instanceof URLSearchParams ||
    (typeof FormData !== "undefined" && body instanceof FormData) ||
    (typeof Blob !== "undefined" && body instanceof Blob)
  );
}

async function asksForSignIn(res: Response): Promise<boolean> {
  if (res.status !== 401) return false;
  try {
    const body = (await res.clone().json()) as { code?: unknown } | null;
    return body?.code === SIGN_IN_REQUIRED;
  } catch {
    return false;
  }
}

/** Wraps `target.fetch` (see the module comment). Returns a function that restores the original. */
export function installOperatorFetch(target: { fetch: Fetch; location: { href: string } } = window): () => void {
  const original = target.fetch.bind(target) as Fetch;
  const wrapped: Fetch = async (input, init) => {
    if (!isSameOrigin(input, target.location.href)) return original(input, init);
    const res = await original(...withCsrf(input, init));
    if (!(await asksForSignIn(res))) return res;
    if (state.status?.signedIn) update({ status: { ...state.status, signedIn: false, expiresAt: null } });
    if (!canResend(input, init) || !(await requestSignIn())) return res;
    return original(...withCsrf(input, init));
  };
  target.fetch = wrapped;
  return () => {
    target.fetch = original;
  };
}
