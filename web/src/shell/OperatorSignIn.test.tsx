import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { OperatorSessionButton, OperatorSignInDialog } from "./OperatorSignIn";
import { closeSignIn, CSRF_HEADER, installOperatorFetch, SIGN_IN_REQUIRED } from "./operatorSession";

const TOKEN = "fictional-operator-token";

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** A Consus stand-in: /api/session plus one operator route, signed in once the right token is posted. */
function fakeConsus({ required }: { required: boolean }) {
  let signedIn = !required;
  const calls: Array<{ url: string; method: string; headers: Headers; body: unknown }> = [];
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ url, method, headers, body });
    const path = new URL(url, "http://consus.test/").pathname;
    if (path === "/api/session" && method === "GET") return json(200, { required, signedIn, expiresAt: null });
    if (path === "/api/session" && method === "POST") {
      if (!required) return json(200, { required, signedIn: true, expiresAt: null });
      if (body?.token !== TOKEN) return json(401, { error: "invalid operator token" });
      signedIn = true;
      return json(200, { required, signedIn, expiresAt: "2026-12-19T00:00:00.000Z" });
    }
    if (path === "/api/session" && method === "DELETE") {
      signedIn = !required;
      return json(200, { required, signedIn, expiresAt: null });
    }
    if (path.endsWith("/verdict")) {
      if (!signedIn) return json(401, { error: "needs the operator token", code: SIGN_IN_REQUIRED });
      return json(200, { ok: true });
    }
    return json(404, { error: "not found" });
  });
  return { fetch, calls };
}

afterEach(() => {
  act(() => closeSignIn(false));
  vi.unstubAllGlobals();
});

describe("OperatorSessionButton", () => {
  it("shows nothing in a standalone install", async () => {
    const consus = fakeConsus({ required: false });
    vi.stubGlobal("fetch", consus.fetch);
    render(<OperatorSessionButton />);
    await waitFor(() => expect(consus.calls.some((c) => c.url === "/api/session")).toBe(true));
    expect(screen.queryByRole("button", { name: /sign in/i })).toBeNull();
  });

  it("under Pantheon: Sign in opens the dialog; a wrong token is refused, the right one signs in", async () => {
    const consus = fakeConsus({ required: true });
    vi.stubGlobal("fetch", consus.fetch);
    render(
      <>
        <OperatorSessionButton />
        <OperatorSignInDialog />
      </>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Sign in" }));
    const dialog = screen.getByRole("dialog", { name: "Sign in as the operator" });
    const field = screen.getByLabelText("Operator token");
    expect(field).toHaveAttribute("type", "password");
    expect(field).toHaveFocus();

    fireEvent.change(field, { target: { value: "not-it" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Sign in" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("That token was refused");
    expect(dialog).toBeInTheDocument();

    fireEvent.change(field, { target: { value: TOKEN } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Sign in" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByRole("button", { name: /Signed in as the operator/ })).toBeInTheDocument();
    const post = consus.calls.filter((c) => c.method === "POST").at(-1);
    expect(post?.headers.get(CSRF_HEADER)).toBe("1");
    expect(post?.body).toEqual({ token: TOKEN });

    fireEvent.click(screen.getByRole("button", { name: /Signed in as the operator/ }));
    expect(await screen.findByRole("button", { name: "Sign in" })).toBeInTheDocument();
    expect(consus.calls.some((c) => c.method === "DELETE")).toBe(true);
  });

  it("Escape cancels the dialog", async () => {
    const consus = fakeConsus({ required: true });
    vi.stubGlobal("fetch", consus.fetch);
    render(
      <>
        <OperatorSessionButton />
        <OperatorSignInDialog />
      </>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Sign in" }));
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("installOperatorFetch", () => {
  function target(consus: ReturnType<typeof fakeConsus>) {
    return { fetch: consus.fetch as unknown as typeof fetch, location: { href: "http://consus.test/decisions" } };
  }

  it("adds the CSRF header to the app's own requests only", async () => {
    const consus = fakeConsus({ required: false });
    const win = target(consus);
    installOperatorFetch(win);
    await win.fetch("/api/decisions/d-1/verdict", { method: "POST", body: "{}" });
    await win.fetch("https://elsewhere.test/x");
    expect(consus.calls[0].headers.get(CSRF_HEADER)).toBe("1");
    expect(consus.calls[1].headers.get(CSRF_HEADER)).toBeNull();
  });

  it("a refused action opens the sign-in, then goes through once signed in", async () => {
    const consus = fakeConsus({ required: true });
    vi.stubGlobal("fetch", consus.fetch);
    const win = target(consus);
    installOperatorFetch(win);
    render(<OperatorSignInDialog />);

    let result: Response | undefined;
    const pending = win.fetch("/api/decisions/d-1/verdict", { method: "POST", body: JSON.stringify({ verdict: { kind: "accepted" } }) }).then((r) => {
      result = r;
    });
    fireEvent.change(await screen.findByLabelText("Operator token"), { target: { value: TOKEN } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    await act(() => pending);
    expect(result?.status).toBe(200);
    const verdicts = consus.calls.filter((c) => c.url.endsWith("/verdict"));
    expect(verdicts).toHaveLength(2);
    expect(verdicts[1].body).toEqual({ verdict: { kind: "accepted" } });
  });

  it("cancelling the sign-in hands back the 401", async () => {
    const consus = fakeConsus({ required: true });
    const win = target(consus);
    installOperatorFetch(win);
    render(<OperatorSignInDialog />);
    const pending = win.fetch("/api/decisions/d-1/verdict", { method: "POST", body: "{}" });
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    expect((await pending).status).toBe(401);
  });

  it("with no dialog mounted, a 401 comes straight back", async () => {
    const consus = fakeConsus({ required: true });
    const win = target(consus);
    installOperatorFetch(win);
    expect((await win.fetch("/api/decisions/d-1/verdict", { method: "POST", body: "{}" })).status).toBe(401);
  });
});
