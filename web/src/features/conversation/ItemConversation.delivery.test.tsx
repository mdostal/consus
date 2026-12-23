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


function delivery(status: "pending" | "waiting" | "delivered" | "failed", error: string | null = null) {
  return { status, error, target: "webhook", attemptedAt: T0 };
}

describe("ItemConversation delivery and agent replies (PANT-3301)", () => {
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

  afterEach(() => vi.unstubAllGlobals());

  it("labels each operator message with whether it reached the agent", async () => {
    const messages = [
      { ...msg(1, "Sent fine"), delivery: delivery("delivered") },
      { ...msg(2, "Reply", "agent") },
      { ...msg(3, "A voice note"), delivery: delivery("waiting") },
    ];
    handler = (_m, url) =>
      url.startsWith("/api/threads?")
        ? { status: 200, body: [thread(messages, { state: "awaiting_agent" })] }
        : { status: 200, body: { body: "" } };
    render(<ItemConversation itemType="decision" itemId="d-1" label="Message" />);
    expect(await screen.findByText("Delivered")).toBeInTheDocument();
    expect(screen.getByText("Sends when the text is ready")).toBeInTheDocument();
    // The banner says the same about the last message.
    expect(screen.getByText("Sends to the agent when the text is ready")).toBeInTheDocument();
  });

  it("an earlier failed message can be resent on its own, by message id", async () => {
    const failed = { ...msg(1, "Lost one"), delivery: delivery("failed", "webhook answered 500") };
    const later = { ...msg(2, "Arrived"), delivery: delivery("delivered") };
    const resent = { ...failed, delivery: delivery("delivered") };
    handler = (method, url) => {
      if (url.startsWith("/api/threads?")) return { status: 200, body: [thread([failed, later], { state: "awaiting_agent" })] };
      if (method === "POST" && url === "/api/threads/t1/redeliver")
        return { status: 200, body: thread([resent, later], { state: "awaiting_agent" }) };
      return { status: 200, body: { body: "" } };
    };
    render(<ItemConversation itemType="decision" itemId="d-1" label="Message" />);
    expect(await screen.findByText("Not delivered")).toHaveAttribute("title", "webhook answered 500");
    fireEvent.click(screen.getByRole("button", { name: "Resend" }));
    await waitFor(() => expect(screen.queryByText("Not delivered")).not.toBeInTheDocument());
    expect(calls.find((c) => c.method === "POST")).toMatchObject({ url: "/api/threads/t1/redeliver", body: { messageId: 1 } });
    expect(screen.getAllByText("Delivered")).toHaveLength(2);
  });

  it("the last failed message keeps the single Retry banner, not a second button", async () => {
    const failed = { ...msg(1, "Lost one"), delivery: delivery("failed", "no agent") };
    handler = (_m, url) =>
      url.startsWith("/api/threads?")
        ? { status: 200, body: [thread([failed], { state: "delivery_failed" })] }
        : { status: 200, body: { body: "" } };
    render(<ItemConversation itemType="decision" itemId="d-1" label="Message" />);
    expect(await screen.findByRole("button", { name: "Retry" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Resend" })).not.toBeInTheDocument();
  });

  it("calls onAgentMessage only for a new agent message arriving live", async () => {
    const onAgentMessage = vi.fn();
    const start = [msg(1, "Question"), msg(2, "Old reply", "agent")];
    handler = (_m, url) =>
      url.startsWith("/api/threads?") ? { status: 200, body: [thread(start)] } : { status: 200, body: { body: "" } };
    render(<ItemConversation itemType="decision" itemId="d-1" label="Message" onAgentMessage={onAgentMessage} />);
    await screen.findByText("Old reply");
    // The operator's own message coming back over the stream is not an agent reply.
    act(() => FakeEventSource.instances[0].emit("thread", thread([...start, msg(3, "Mine")])));
    expect(onAgentMessage).not.toHaveBeenCalled();
    act(() =>
      FakeEventSource.instances[0].emit("thread", thread([...start, msg(3, "Mine"), msg(4, "Done: moved it", "agent")])),
    );
    await screen.findByText("Done: moved it");
    expect(onAgentMessage).toHaveBeenCalledTimes(1);
    // The same event again does not count twice.
    act(() =>
      FakeEventSource.instances[0].emit("thread", thread([...start, msg(3, "Mine"), msg(4, "Done: moved it", "agent")])),
    );
    expect(onAgentMessage).toHaveBeenCalledTimes(1);
  });

  it("shows an answer message compactly", async () => {
    const answer = { ...msg(1, "Agree"), answer: "agree" as const };
    handler = (_m, url) =>
      url.startsWith("/api/threads?") ? { status: 200, body: [thread([answer])] } : { status: 200, body: { body: "" } };
    render(<ItemConversation itemType="decision" itemId="d-1" label="Message" />);
    expect((await screen.findByText("Agree")).closest("li")).toHaveClass("conv__msg--answer");
  });
});
