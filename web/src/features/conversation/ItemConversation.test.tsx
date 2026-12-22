import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, act } from "@testing-library/react";
import { createRef } from "react";
import { ItemConversation, DRAFT_SAVE_DELAY_MS, type ItemConversationHandle } from "./ItemConversation";
import type { Thread } from "../threads/ThreadsPanel";

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  listeners: Record<string, Array<(e: MessageEvent) => void>> = {};
  constructor(public url: string) {
    FakeEventSource.instances.push(this);
  }
  addEventListener(type: string, fn: (e: MessageEvent) => void) {
    (this.listeners[type] ??= []).push(fn);
  }
  close() {}
  emit(type: string, data: unknown) {
    for (const fn of this.listeners[type] ?? []) fn({ data: JSON.stringify(data) } as MessageEvent);
  }
}

const T0 = "2026-12-22T10:00:00.000Z";

function msg(id: number, body: string, role: "operator" | "agent" = "operator"): Thread["messages"][number] {
  return {
    id,
    threadId: "t1",
    role,
    author: role === "agent" ? "pantheon:auriga" : "operator",
    body,
    proposalId: null,
    proposalUrl: null,
    proposal: null,
    delivery: role === "operator" ? { status: "delivered", error: null, target: "webhook", attemptedAt: T0 } : null,
    createdAt: T0,
  };
}

function thread(messages = [msg(1, "First question")], extra: Partial<Thread> = {}): Thread {
  return {
    id: "t1",
    itemType: "decision",
    itemId: "d-1",
    anchor: null,
    state: "answered",
    createdAt: T0,
    updatedAt: T0,
    messages,
    ...extra,
  };
}

type Handler = (method: string, url: string, body: unknown) => { status: number; body: unknown } | "reject";

function json(status: number, body: unknown) {
  return Promise.resolve({ ok: status >= 200 && status < 300, status, json: async () => body });
}

describe("ItemConversation (PANT-3297)", () => {
  let calls: Array<{ method: string; url: string; body?: unknown }>;
  let handler: Handler;

  beforeEach(() => {
    FakeEventSource.instances = [];
    vi.stubGlobal("EventSource", FakeEventSource);
    calls = [];
    handler = () => ({ status: 404, body: {} });
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        const method = init?.method ?? "GET";
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        calls.push({ method, url, body });
        const out = handler(method, url, body);
        if (out === "reject") return Promise.reject(new TypeError("Failed to fetch"));
        return json(out.status, out.body);
      }),
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("restores a saved draft from the server after the tab was closed", async () => {
    handler = (method, url) => {
      if (url.startsWith("/api/threads?")) return { status: 200, body: [] };
      if (method === "GET" && url === "/api/drafts/decision/d-1")
        return { status: 200, body: { itemType: "decision", itemId: "d-1", body: "half a thought", updatedAt: T0 } };
      return { status: 404, body: {} };
    };
    render(<ItemConversation itemType="decision" itemId="d-1" label="Message" />);
    await waitFor(() => expect(screen.getByLabelText("Message")).toHaveValue("half a thought"));
    expect(screen.getByRole("status")).toHaveTextContent("Draft saved");
  });

  it("saves typing as a server draft after a pause and says so", async () => {
    handler = (method, url) => {
      if (url.startsWith("/api/threads?")) return { status: 200, body: [] };
      if (method === "PUT") return { status: 200, body: {} };
      return { status: 200, body: { body: "" } };
    };
    render(<ItemConversation itemType="decision" itemId="d-1" label="Message" />);
    await screen.findByText("No messages yet.");
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "draft text" } });
    await waitFor(() => expect(calls.some((c) => c.method === "PUT")).toBe(true), { timeout: DRAFT_SAVE_DELAY_MS + 1500 });
    expect(calls.find((c) => c.method === "PUT")).toMatchObject({ url: "/api/drafts/decision/d-1", body: { body: "draft text" } });
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Draft saved"));
  });

  it("says the draft was not saved when the save fails", async () => {
    handler = (method, url) => {
      if (url.startsWith("/api/threads?")) return { status: 200, body: [] };
      if (method === "PUT") return { status: 413, body: { error: "draft must be at most 65536 bytes" } };
      return { status: 200, body: { body: "" } };
    };
    render(<ItemConversation itemType="decision" itemId="d-1" label="Message" />);
    await screen.findByText("No messages yet.");
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "too much" } });
    expect(await screen.findByText(/Draft not saved: draft must be at most 65536 bytes/, {}, { timeout: 3000 })).toBeInTheDocument();
  });

  it("starts the item's thread on the first send and clears the box", async () => {
    handler = (method, url, body) => {
      if (url.startsWith("/api/threads?")) return { status: 200, body: [] };
      if (method === "POST" && url === "/api/threads")
        return { status: 201, body: thread([msg(1, (body as { body: string }).body)], { state: "awaiting_agent" }) };
      return { status: 200, body: { body: "" } };
    };
    render(<ItemConversation itemType="decision" itemId="d-1" label="Message" />);
    await screen.findByText("No messages yet.");
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "  Why this date?  " } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await screen.findByText("Why this date?");
    expect(calls.find((c) => c.method === "POST")).toMatchObject({
      url: "/api/threads",
      body: { itemType: "decision", itemId: "d-1", body: "Why this date?", author: "operator" },
    });
    expect(screen.getByLabelText("Message")).toHaveValue("");
  });

  it("replies into the existing whole-item thread, not an anchored one", async () => {
    const anchored = thread([msg(5, "about a line")], { id: "t-anchored", anchor: { line: 3 }, updatedAt: "2026-12-22T11:00:00.000Z" });
    handler = (method, url) => {
      if (url.startsWith("/api/threads?")) return { status: 200, body: [thread(), anchored] };
      if (method === "POST") return { status: 201, body: thread([msg(1, "First question"), msg(2, "More")]) };
      return { status: 200, body: { body: "" } };
    };
    render(<ItemConversation itemType="decision" itemId="d-1" label="Message" />);
    await screen.findByText("First question");
    expect(screen.queryByText("about a line")).toBeNull();
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "More" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await screen.findByText("More");
    expect(calls.find((c) => c.method === "POST")?.url).toBe("/api/threads/t1/messages");
  });

  it("keeps the text and says it was not sent when the send fails", async () => {
    handler = (method, url) => {
      if (url.startsWith("/api/threads?")) return { status: 200, body: [] };
      if (method === "POST") return "reject";
      if (method === "PUT") return { status: 200, body: {} };
      return { status: 200, body: { body: "" } };
    };
    render(<ItemConversation itemType="decision" itemId="d-1" label="Message" />);
    await screen.findByText("No messages yet.");
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "Please do not lose me" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/Not sent: .*Your text is kept\./);
    expect(screen.getByLabelText("Message")).toHaveValue("Please do not lose me");
    // ...and it is saved as a draft right away so it survives closing the tab.
    await waitFor(() =>
      expect(calls.find((c) => c.method === "PUT")).toMatchObject({ body: { body: "Please do not lose me" } }),
    );
  });

  it("an agent message arriving over the stream does not touch what is being typed", async () => {
    handler = (_m, url) => (url.startsWith("/api/threads?") ? { status: 200, body: [thread()] } : { status: 200, body: { body: "" } });
    render(<ItemConversation itemType="decision" itemId="d-1" label="Message" />);
    await screen.findByText("First question");
    const box = screen.getByLabelText("Message");
    box.focus();
    fireEvent.change(box, { target: { value: "typing in progress" } });
    act(() => {
      FakeEventSource.instances[0].emit("thread", thread([msg(1, "First question"), msg(2, "Agent reply", "agent")]));
    });
    await screen.findByText("Agent reply");
    const after = screen.getByLabelText("Message");
    expect(after).toBe(box);
    expect(after).toHaveValue("typing in progress");
    expect(after).toHaveFocus();
  });

  it("a draft that loads late never overwrites text already typed", async () => {
    let resolveDraft: (v: unknown) => void = () => {};
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        const method = init?.method ?? "GET";
        if (url.startsWith("/api/threads?")) return json(200, []);
        if (method === "GET") return new Promise((r) => (resolveDraft = r));
        return json(200, {});
      }),
    );
    render(<ItemConversation itemType="decision" itemId="d-1" label="Message" />);
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "new text" } });
    await act(async () => {
      resolveDraft({ ok: true, status: 200, json: async () => ({ body: "old draft" }) });
    });
    expect(screen.getByLabelText("Message")).toHaveValue("new text");
  });

  it("shows a failed delivery with Retry", async () => {
    const failed = thread([{ ...msg(1, "Hello"), delivery: { status: "failed", error: "webhook 502", target: "webhook", attemptedAt: T0 } }], {
      state: "delivery_failed",
    });
    handler = (method, url) => {
      if (url.startsWith("/api/threads?")) return { status: 200, body: [failed] };
      if (method === "POST") return { status: 200, body: thread([msg(1, "Hello")], { state: "awaiting_agent" }) };
      return { status: 200, body: { body: "" } };
    };
    render(<ItemConversation itemType="decision" itemId="d-1" label="Message" />);
    expect(await screen.findByText(/Not delivered to an agent: webhook 502/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(calls.find((c) => c.method === "POST")?.url).toBe("/api/threads/t1/redeliver"));
  });

  it("focus() through the handle moves focus to the compose box", async () => {
    handler = (_m, url) => (url.startsWith("/api/threads?") ? { status: 200, body: [] } : { status: 200, body: { body: "" } });
    const ref = createRef<ItemConversationHandle>();
    render(<ItemConversation ref={ref} itemType="general" itemId="anything-else" label="Anything else" />);
    act(() => ref.current?.focus());
    expect(screen.getByLabelText("Anything else")).toHaveFocus();
  });
});
