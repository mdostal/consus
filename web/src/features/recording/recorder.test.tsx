import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, act } from "@testing-library/react";
import { ItemConversation } from "../conversation/ItemConversation";
import type { Thread, ThreadMessage } from "../threads/ThreadsPanel";
import { RecordingBar } from "./RecordingBar";
import { RecordingMessage } from "./RecordingMessage";
import { getRecorderState, resetRecorderForTests, startRecording, stopAndSend, RETRY_MS } from "./recorder";

/**
 * PANT-3299 (consus#232): the recorder with a fake microphone. Parts are
 * handed over by hand (FakeMediaRecorder.emit) instead of every 5 s.
 */
class FakeMediaRecorder {
  static last: FakeMediaRecorder | null = null;
  static isTypeSupported = (t: string) => t === "audio/webm;codecs=opus";
  state: "inactive" | "recording" = "inactive";
  mimeType = "audio/webm;codecs=opus";
  timeslice: number | undefined;
  ondataavailable: ((e: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  constructor(public stream: unknown) {
    FakeMediaRecorder.last = this;
  }
  start(timeslice?: number) {
    this.timeslice = timeslice;
    this.state = "recording";
  }
  stop() {
    this.state = "inactive";
    this.emit("last");
    this.onstop?.();
  }
  emit(text: string) {
    this.ondataavailable?.({ data: new Blob([text], { type: "audio/webm" }) });
  }
}

class FakeEventSource {
  addEventListener() {}
  close() {}
}

function fakeStream() {
  const track = { stop: vi.fn(), addEventListener: vi.fn() };
  return { getTracks: () => [track], getAudioTracks: () => [track] };
}

type Reply = { status: number; body?: unknown } | "reject";
let calls: Array<{ method: string; url: string; body?: unknown }>;
let handler: (method: string, url: string) => Reply;

function domError(name: string) {
  return Object.assign(new Error(name), { name });
}

describe("recorder (PANT-3299)", () => {
  beforeEach(() => {
    resetRecorderForTests();
    FakeMediaRecorder.last = null;
    calls = [];
    handler = (method, url) => {
      if (url.startsWith("/api/threads?")) return { status: 200, body: [] };
      if (method === "POST" && url === "/api/recordings") return { status: 201, body: { messageId: 7, threadId: "t1" } };
      if (method === "PUT" && url.includes("/parts/")) return { status: 201, body: {} };
      if (method === "POST" && url.endsWith("/finish")) return { status: 200, body: {} };
      return { status: 404, body: {} };
    };
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("MediaRecorder", FakeMediaRecorder);
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia: vi.fn(async () => fakeStream()) },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const method = init?.method ?? "GET";
        const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
        calls.push({ method, url, body });
        const out = handler(method, url);
        if (out === "reject") throw new TypeError("Failed to fetch");
        return { ok: out.status < 300, status: out.status, json: async () => out.body ?? {} };
      }),
    );
  });

  afterEach(() => {
    resetRecorderForTests();
    vi.unstubAllGlobals();
  });

  it("explains a missing microphone and typing still works", async () => {
    (navigator.mediaDevices.getUserMedia as ReturnType<typeof vi.fn>).mockRejectedValueOnce(domError("NotFoundError"));
    render(<ItemConversation itemType="decision" itemId="d-1" itemName="Pick a date" label="Message" />);
    fireEvent.click(screen.getByRole("button", { name: "Record" }));
    expect(await screen.findByText(/No microphone was found/)).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toMatch(/type your message instead/);
    const box = screen.getByLabelText("Message") as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "typed instead" } });
    expect(box.value).toBe("typed instead");
    expect(calls.some((c) => c.url === "/api/recordings")).toBe(false);
  });

  it("explains a refused microphone", async () => {
    (navigator.mediaDevices.getUserMedia as ReturnType<typeof vi.fn>).mockRejectedValueOnce(domError("NotAllowedError"));
    render(<ItemConversation itemType="decision" itemId="d-1" label="Message" />);
    fireEvent.click(screen.getByRole("button", { name: "Record" }));
    expect(await screen.findByText(/The microphone is blocked for this page/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("runs one recording at a time", async () => {
    render(
      <>
        <ItemConversation itemType="decision" itemId="d-1" itemName="Pick a date" label="First" />
        <ItemConversation itemType="decision" itemId="d-2" itemName="Pick a venue" label="Second" />
        <RecordingBar />
      </>,
    );
    fireEvent.click(screen.getAllByRole("button", { name: "Record" })[0]);
    const bar = await screen.findByRole("region", { name: "Recording" });
    await waitFor(() => expect(bar.textContent).toMatch(/Recording about Pick a date/));
    expect(FakeMediaRecorder.last?.timeslice).toBe(5000);
    const other = screen.getByRole("button", { name: "Recording elsewhere" }) as HTMLButtonElement;
    expect(other.disabled).toBe(true);
    expect(other.title).toMatch(/Another recording is running/);
    await act(() => startRecording({ itemType: "decision", itemId: "d-2", itemName: "Pick a venue" }));
    expect(calls.filter((c) => c.url === "/api/recordings")).toHaveLength(1);
    expect(getRecorderState()).toMatchObject({ itemId: "d-1" });
  });

  it("creates the message on start, keeps parts in order through a dropped connection, and sends on Stop", async () => {
    render(<RecordingBar />);
    await act(() => startRecording({ itemType: "decision", itemId: "d-1", itemName: "Pick a date" }));
    expect(calls.find((c) => c.url === "/api/recordings")?.body).toMatchObject({ itemType: "decision", itemId: "d-1", mime: "audio/webm;codecs=opus" });

    let online = false;
    handler = ((prev) => (method: string, url: string) =>
      url.includes("/parts/") && !online ? ("reject" as const) : prev(method, url))(handler);

    act(() => FakeMediaRecorder.last!.emit("zero"));
    act(() => FakeMediaRecorder.last!.emit("one"));
    expect(await screen.findByText(/Not saving right now \(the connection dropped\)\. Keep this page open, it is retrying\./)).toBeTruthy();

    online = true;
    await waitFor(() => expect(screen.getByRole("status").textContent).toMatch(/^Saved up to/), { timeout: RETRY_MS + 2000 });
    const stored = calls.filter((c) => c.method === "PUT").map((c) => c.url);
    // Part 0 was tried while offline, then 0 and 1 in order once back.
    expect(stored.slice(-2)).toEqual(["/api/recordings/7/parts/0", "/api/recordings/7/parts/1"]);

    // Nothing else on the page stops it: only Stop and send does.
    expect(getRecorderState().status).toBe("recording");
    fireEvent.click(screen.getByRole("button", { name: "Stop and send" }));
    await waitFor(() => expect(getRecorderState().status).toBe("idle"));
    expect(calls.filter((c) => c.method === "PUT").map((c) => c.url).slice(-1)).toEqual(["/api/recordings/7/parts/2"]);
    expect(calls.find((c) => c.url.endsWith("/finish"))?.body).toMatchObject({ parts: 3 });
    expect(screen.queryByRole("region", { name: "Recording" })).toBeNull();
  }, 10_000);

  it("stops at the size limit and sends what was saved", async () => {
    render(<RecordingBar />);
    await act(() => startRecording({ itemType: "decision", itemId: "d-1", itemName: "Pick a date" }));
    handler = ((prev) => (method: string, url: string) =>
      url.endsWith("/parts/1") ? { status: 413, body: { error: "too big" } } : prev(method, url))(handler);
    act(() => FakeMediaRecorder.last!.emit("zero"));
    act(() => FakeMediaRecorder.last!.emit("one"));
    await waitFor(() => expect(getRecorderState().status).toBe("idle"));
    expect(calls.find((c) => c.url.endsWith("/finish"))?.body).toMatchObject({ parts: 1 });
    expect(calls.some((c) => c.url.endsWith("/parts/2"))).toBe(false);
  });

  it("asks before the tab closes while recording", async () => {
    await act(() => startRecording({ itemType: "decision", itemId: "d-1", itemName: "Pick a date" }));
    const e = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(e);
    expect(e.defaultPrevented).toBe(true);
    act(() => stopAndSend());
    await waitFor(() => expect(getRecorderState().status).toBe("idle"));
    const after = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(after);
    expect(after.defaultPrevented).toBe(false);
  });
});

describe("RecordingMessage (PANT-3299)", () => {
  const base: ThreadMessage = {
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
      state: "cut_short",
      cutShort: true,
      sent: false,
      mime: "audio/webm",
      parts: 3,
      bytes: 4000,
      seconds: 15,
      startedAt: "2026-12-22T10:00:00.000Z",
      lastPartAt: "2026-12-22T10:00:15.000Z",
      finishedAt: null,
    },
  };

  beforeEach(() => resetRecorderForTests());
  afterEach(() => vi.unstubAllGlobals());

  it("plays a cut-short recording, says so, and sends what was saved", async () => {
    const sent = { id: "t1" } as Thread;
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200, json: async () => sent }));
    vi.stubGlobal("fetch", fetchMock);
    const onSent = vi.fn();
    const { container } = render(<RecordingMessage message={base} onSent={onSent} />);
    expect(screen.getByText("Cut short. Everything up to then is saved.")).toBeTruthy();
    expect(container.querySelector("audio")?.getAttribute("src")).toBe("/api/recordings/7/audio");
    expect(screen.getByText("Voice message, 0:15")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Send what was saved" }));
    await waitFor(() => expect(onSent).toHaveBeenCalledWith(sent));
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/recordings/7/finish",
      expect.objectContaining({ method: "POST", body: JSON.stringify({ parts: 3, cutShort: true }) }),
    );
  });

  it("keeps the recording when sending what was saved fails", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("Failed to fetch"); }));
    render(<RecordingMessage message={base} />);
    fireEvent.click(screen.getByRole("button", { name: "Send what was saved" }));
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toMatch(/The recording is kept/);
  });

  it("shows no send button once a recording was sent", () => {
    render(<RecordingMessage message={{ ...base, recording: { ...base.recording!, state: "done", sent: true } }} />);
    expect(screen.queryByRole("button", { name: "Send what was saved" })).toBeNull();
    expect(screen.getByText("Cut short. Everything up to then is saved.")).toBeTruthy();
  });
});
