import { useEffect, useId, useRef, useState, useSyncExternalStore, type FormEvent, type KeyboardEvent } from "react";
import {
  closeSignIn,
  operatorSessionState,
  refreshSessionStatus,
  registerSignInHost,
  requestSignIn,
  signIn,
  signOut,
  subscribeOperatorSession,
} from "./operatorSession";

function useOperatorSession() {
  return useSyncExternalStore(subscribeOperatorSession, operatorSessionState, operatorSessionState);
}

function formatExpiry(expiresAt: string | null): string {
  if (!expiresAt) return "";
  const at = new Date(expiresAt);
  return Number.isNaN(at.getTime()) ? "" : ` until ${at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
}

/**
 * Masthead control, shown only under Pantheon (GET /api/session says `required`): "Sign in" until the
 * operator signs in, then "Signed in", which signs out. Standalone installs render nothing.
 */
export function OperatorSessionButton() {
  const { status } = useOperatorSession();
  useEffect(() => {
    void refreshSessionStatus();
  }, []);
  if (!status?.required) return null;
  if (!status.signedIn) {
    return (
      <button type="button" className="operator-session" onClick={() => void requestSignIn()}>
        <span className="operator-session__dot" aria-hidden="true" />
        Sign in
      </button>
    );
  }
  return (
    <button
      type="button"
      className="operator-session operator-session--in"
      title={`Signed in as the operator${formatExpiry(status.expiresAt)}. Click to sign out.`}
      aria-label={`Signed in as the operator${formatExpiry(status.expiresAt)}. Sign out`}
      onClick={() => void signOut()}
    >
      <span className="operator-session__dot" aria-hidden="true" />
      Signed in
    </button>
  );
}

/**
 * The sign-in dialog. Mounted once for the whole app; it opens from the masthead button, or when an
 * action is refused with `operator_sign_in_required` (operatorSession.ts retries that action after).
 */
export function OperatorSignInDialog() {
  const { dialogOpen } = useOperatorSession();
  useEffect(() => registerSignInHost(), []);
  if (!dialogOpen) return null;
  return <SignInPanel />;
}

function SignInPanel() {
  const titleId = useId();
  const hintId = useId();
  const [token, setToken] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const panel = useRef<HTMLFormElement>(null);
  const returnFocus = useRef<HTMLElement | null>(typeof document === "undefined" ? null : (document.activeElement as HTMLElement | null));

  useEffect(() => () => returnFocus.current?.focus?.(), []);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!token.trim() || busy) return;
    setBusy(true);
    setError(null);
    const failure = await signIn(token.trim());
    setBusy(false);
    if (failure) {
      setError(failure);
      return;
    }
    setToken("");
    closeSignIn(true);
  }

  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    if (e.key === "Escape") {
      e.preventDefault();
      closeSignIn(false);
      return;
    }
    if (e.key !== "Tab" || !panel.current) return;
    const focusable = Array.from(panel.current.querySelectorAll<HTMLElement>("input, button:not([disabled])"));
    if (focusable.length === 0) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  }

  return (
    <div className="operator-signin" role="dialog" aria-modal="true" aria-labelledby={titleId} aria-describedby={hintId} onKeyDown={onKeyDown}>
      <div className="operator-signin__backdrop" onClick={() => closeSignIn(false)} />
      <form ref={panel} className="operator-signin__panel" onSubmit={submit}>
        <h2 id={titleId} className="operator-signin__title">
          Sign in as the operator
        </h2>
        <p id={hintId} className="operator-signin__hint">
          Under Pantheon, answering, deciding, closing and sending anything on to agents needs Pantheon&apos;s operator
          token. Paste it once: Consus checks it and keeps a signed session in this browser (12 hours by default). The
          token itself is not stored.
        </p>
        <label className="operator-signin__label">
          Operator token
          <input
            autoFocus
            type="password"
            name="operator-token"
            autoComplete="off"
            spellCheck={false}
            value={token}
            onChange={(e) => setToken(e.target.value)}
            aria-invalid={error ? true : undefined}
          />
        </label>
        {error ? (
          <p className="operator-signin__error" role="alert">
            {error}
          </p>
        ) : null}
        <div className="operator-signin__actions">
          <button type="button" onClick={() => closeSignIn(false)}>
            Cancel
          </button>
          <button type="submit" className="operator-signin__submit" disabled={busy || !token.trim()}>
            {busy ? "Signing in…" : "Sign in"}
          </button>
        </div>
      </form>
    </div>
  );
}
