import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import type { Thread, ThreadMessage, TranscriptSummary } from "../threads/ThreadsPanel";
import { RecordingMessage } from "./RecordingMessage";
import { resetRecorderForTests } from "./recorder";

/**
 * PANT-3300 (consus#233): the text under a voice message, its states,
 * Retry, and corrections that keep what was heard.
 */
const transcript = (over: Partial<TranscriptSummary> = {}): TranscriptSummary => ({
  state: "done",
  text: "ship it on friday",
  original: "ship it on friday",
  corrected: false,
  correctedBy: null,
  correctedAt: null,
  engine: "command",
  error: null,
  parts: 3,
  finishedAt: "2026-12-22T10:01:00.000Z",
  ...over,
});

const message = (t: TranscriptSummary | null): ThreadMessage => ({
  id: 7,
  threadId: "t1",
  role: "operator",
  author: "operator",
  body: "",
  proposalId: null,
  proposalUrl: null,
  proposal: null,
  delivery: null,
  createdAt: "2026-12-22T10:00:00.000Z",
  recording: {
    state: "done",
    cutShort: false,
    sent: true,
    mime: "audio/webm",
    parts: 3,
    bytes: 4000,
    seconds: 15,
    startedAt: "2026-12-22T10:00:00.000Z",
    lastPartAt: "2026-12-22T10:00:15.000Z",
    finishedAt: "2026-12-22T10:00:16.000Z",
    transcript: t,
  },
});

describe("recording text (PANT-3300)", () => {
  beforeEach(() => resetRecorderForTests());
  afterEach(() => vi.unstubAllGlobals());

  it("shows the text under the recording", () => {
    const { container } = render(<RecordingMessage message={message(transcript())} />);
    expect(container.querySelector("audio")).toBeTruthy();
    expect(screen.getByText("ship it on friday")).toBeTruthy();
    expect(screen.queryByText(/Show what was heard/)).toBeNull();
  });

  it("says when it is not written out because no engine is set up, and still plays", () => {
    const { container } = render(
      <RecordingMessage message={message(transcript({ state: "off", text: null, original: null, engine: null }))} />,
    );
    expect(container.querySelector("audio")).toBeTruthy();
    expect(screen.getByText(/Not written out: no speech-to-text engine is set up/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });

  it("says when it is being written out, with no buttons", () => {
    render(<RecordingMessage message={message(transcript({ state: "working", text: null, original: null }))} />);
    expect(screen.getByText("Writing out on this machine…")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("shows a failure and retries it; the recording stays", async () => {
    const thread = { id: "t1" } as Thread;
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(thread), { status: 202 }));
    vi.stubGlobal("fetch", fetchMock);
    const onSent = vi.fn();
    const { container } = render(
      <RecordingMessage
        message={message(transcript({ state: "failed", text: null, original: null, error: "the speech-to-text command was not found: stt" }))}
        onSent={onSent}
      />,
    );
    expect(container.querySelector("audio")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toMatch(/command was not found: stt\. The recording is kept/);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(onSent).toHaveBeenCalledWith(thread));
    expect(fetchMock).toHaveBeenCalledWith("/api/recordings/7/transcript/retry", expect.objectContaining({ method: "POST" }));
  });

  it("saves a correction and keeps the typed text when saving fails", async () => {
    const thread = { id: "t1" } as Thread;
    let ok = false;
    const fetchMock = vi.fn(async () =>
      ok
        ? new Response(JSON.stringify({ changed: true, thread }), { status: 200 })
        : new Response(JSON.stringify({ error: "server down" }), { status: 500 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const onSent = vi.fn();
    render(<RecordingMessage message={message(transcript())} onSent={onSent} />);
    fireEvent.click(screen.getByRole("button", { name: "Correct text" }));
    const box = screen.getByLabelText("Correct what was said") as HTMLTextAreaElement;
    expect(box.value).toBe("ship it on friday");
    fireEvent.change(box, { target: { value: "ship it on monday" } });
    fireEvent.click(screen.getByRole("button", { name: "Save correction" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/Not saved: server down\. Your text is still here/);
    expect((screen.getByLabelText("Correct what was said") as HTMLTextAreaElement).value).toBe("ship it on monday");

    ok = true;
    fireEvent.click(screen.getByRole("button", { name: "Save correction" }));
    await waitFor(() => expect(onSent).toHaveBeenCalledWith(thread));
    expect(fetchMock).toHaveBeenLastCalledWith(
      "/api/recordings/7/transcript",
      expect.objectContaining({ method: "PUT", body: JSON.stringify({ text: "ship it on monday" }) }),
    );
  });

  it("labels corrected text and keeps what was heard viewable", () => {
    render(
      <RecordingMessage
        message={message(transcript({ text: "ship it on monday", corrected: true, correctedBy: "operator" }))}
      />,
    );
    expect(screen.getByText("ship it on monday")).toBeTruthy();
    expect(screen.getByText("Corrected by operator. Show what was heard")).toBeTruthy();
    expect(screen.getByText("ship it on friday")).toBeTruthy();
  });

  it("shows nothing extra for a recording from a server without text support", () => {
    render(<RecordingMessage message={message(null)} />);
    expect(screen.queryByText(/written out/)).toBeNull();
  });
});
