import { useSyncExternalStore } from "react";

/**
 * PANT-3299 (consus#232): the one recorder on the page.
 *
 * It lives at module level, not in a component, so nothing the operator does
 * elsewhere on the page (clicking, typing, filtering, a list re-rendering or
 * an item unmounting) can stop or change a recording. Only `stopAndSend`
 * ends one. One recording runs at a time.
 *
 * The message exists on the server from the first click
 * (POST /api/recordings). MediaRecorder hands over a part about every 5 s;
 * each part goes into a queue that uploads one at a time, in order, and
 * retries every 2 s while the connection is down, so nothing is lost once it
 * comes back. Closing the tab keeps every part already uploaded.
 */

export const PART_MS = 5000;
export const RETRY_MS = 2000;
const BITS_PER_SECOND = 24000;
const MIME_PREFERENCE = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"];

export interface RecordingTarget {
  itemType: string;
  itemId: string;
  /** Shown in the recording bar, e.g. the decision's title. */
  itemName: string;
}

export type RecorderState =
  | { status: "idle" }
  | ({ status: "starting" } & RecordingTarget)
  | ({
      status: "recording" | "sending";
      messageId: number;
      threadId: string;
      startedAt: number;
      /** Seconds of sound safely on the server. */
      savedSeconds: number;
      /** Why parts are not reaching the server right now, or null. */
      notSaving: string | null;
      /** Set when a size limit stopped the recording early. */
      limitReached: boolean;
    } & RecordingTarget)
  | ({ status: "error"; message: string } & RecordingTarget);

type Listener = () => void;

let state: RecorderState = { status: "idle" };
const listeners = new Set<Listener>();

function set(next: RecorderState) {
  state = next;
  for (const l of listeners) l();
}

function patch(fields: Partial<Extract<RecorderState, { status: "recording" | "sending" }>>) {
  if (state.status !== "recording" && state.status !== "sending") return;
  set({ ...state, ...fields });
}

export function getRecorderState(): RecorderState {
  return state;
}

export function subscribeRecorder(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useRecorder(): RecorderState {
  return useSyncExternalStore(subscribeRecorder, getRecorderState, getRecorderState);
}

/** True while a recording is being made or sent (not idle, not an error). */
export function isBusy(s: RecorderState = state): boolean {
  return s.status === "starting" || s.status === "recording" || s.status === "sending";
}

// ---- the running recording ------------------------------------------------

interface QueuedPart {
  n: number;
  blob: Blob;
  /** Seconds into the recording at the end of this part. */
  endsAt: number;
}

interface Session {
  messageId: number;
  recorder: MediaRecorder;
  stream: MediaStream;
  queue: QueuedPart[];
  nextPart: number;
  uploading: boolean;
  retryTimer: ReturnType<typeof setTimeout> | null;
  stopped: boolean;
  stoppedAt: number | null;
  startedAt: number;
  /** Set once a size limit was hit: later parts are not uploaded. */
  full: boolean;
}

let session: Session | null = null;

function micMessage(error: unknown): string {
  const name = (error as { name?: string } | null)?.name ?? "";
  if (name === "NotFoundError" || name === "OverconstrainedError" || name === "DevicesNotFoundError") {
    return "No microphone was found. Connect one and try again, or type your message instead.";
  }
  if (name === "NotAllowedError" || name === "PermissionDeniedError" || name === "SecurityError") {
    return "The microphone is blocked for this page. Allow it in the browser's site settings to record, or type your message instead.";
  }
  if (name === "NotReadableError") {
    return "The microphone is in use by another app. Close it and try again, or type your message instead.";
  }
  return `The microphone is not available${name ? ` (${name})` : ""}. You can still type your message.`;
}

function pickMime(): string {
  for (const type of MIME_PREFERENCE) {
    try {
      if (MediaRecorder.isTypeSupported(type)) return type;
    } catch {
      // Older browsers throw on unknown types.
    }
  }
  return "";
}

function onBeforeUnload(e: BeforeUnloadEvent) {
  if (!session) return;
  // Parts not yet uploaded would be lost: ask before leaving.
  e.preventDefault();
  e.returnValue = "";
}

async function errorText(res: Response): Promise<string> {
  const body = (await res.json().catch(() => ({}))) as { error?: string };
  return body.error ?? `HTTP ${res.status}`;
}

/** Starts recording on an item. Refused while another recording runs. */
export async function startRecording(target: RecordingTarget): Promise<void> {
  if (isBusy()) return;
  set({ status: "starting", ...target });

  if (typeof MediaRecorder === "undefined" || !navigator.mediaDevices?.getUserMedia) {
    set({ status: "error", ...target, message: "This browser can't record sound here. You can still type your message." });
    return;
  }
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (error) {
    set({ status: "error", ...target, message: micMessage(error) });
    return;
  }
  const mimeType = pickMime();
  let recorder: MediaRecorder;
  try {
    recorder = new MediaRecorder(stream, { ...(mimeType ? { mimeType } : {}), audioBitsPerSecond: BITS_PER_SECOND });
  } catch (error) {
    stream.getTracks().forEach((t) => t.stop());
    set({ status: "error", ...target, message: micMessage(error) });
    return;
  }

  // The message exists from here on, before any sound is uploaded.
  let created: { messageId: number; threadId: string };
  try {
    const res = await fetch("/api/recordings", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        itemType: target.itemType,
        itemId: target.itemId,
        mime: recorder.mimeType || mimeType || "audio/webm",
      }),
    });
    if (!res.ok) throw new Error(await errorText(res));
    created = (await res.json()) as { messageId: number; threadId: string };
  } catch (error) {
    stream.getTracks().forEach((t) => t.stop());
    set({
      status: "error",
      ...target,
      message: `Could not start recording: ${(error as Error).message || "network error"}. You can still type your message.`,
    });
    return;
  }

  const startedAt = Date.now();
  const s: Session = {
    messageId: created.messageId,
    recorder,
    stream,
    queue: [],
    nextPart: 0,
    uploading: false,
    retryTimer: null,
    stopped: false,
    stoppedAt: null,
    startedAt,
    full: false,
  };
  session = s;
  let partCount = 0;
  recorder.ondataavailable = (e) => {
    if (!e.data || e.data.size === 0 || s.full) return;
    s.queue.push({ n: partCount++, blob: e.data, endsAt: ((s.stoppedAt ?? Date.now()) - startedAt) / 1000 });
    void pump(s);
  };
  recorder.onstop = () => {
    s.stopped = true;
    s.stream.getTracks().forEach((t) => t.stop());
    // The last part arrives just before onstop; give the pump a turn.
    void pump(s);
  };
  // A microphone unplugged mid-recording ends the track: send what was saved.
  stream.getAudioTracks().forEach((track) =>
    track.addEventListener("ended", () => {
      if (session === s && !s.stoppedAt) stopAndSend();
    }),
  );
  window.addEventListener("beforeunload", onBeforeUnload);
  set({
    status: "recording",
    ...target,
    messageId: created.messageId,
    threadId: created.threadId,
    startedAt,
    savedSeconds: 0,
    notSaving: null,
    limitReached: false,
  });
  recorder.start(PART_MS);
}

/** Uploads queued parts one at a time, in order; retries while offline. */
async function pump(s: Session): Promise<void> {
  if (s.uploading || session !== s) return;
  s.uploading = true;
  try {
    while (s.queue.length > 0) {
      const part = s.queue[0];
      let res: Response;
      try {
        res = await fetch(`/api/recordings/${s.messageId}/parts/${part.n}`, {
          method: "PUT",
          headers: { "content-type": "application/octet-stream" },
          body: part.blob,
        });
      } catch {
        return scheduleRetry(s, "the connection dropped");
      }
      if (res.ok) {
        s.queue.shift();
        s.nextPart = part.n + 1;
        patch({ savedSeconds: part.endsAt, notSaving: null });
        continue;
      }
      if (res.status === 413) {
        // Over the stated size limit: stop here and send what was saved.
        s.full = true;
        s.queue.length = 0;
        patch({ limitReached: true, notSaving: null });
        if (!s.stoppedAt) stopAndSend();
        break;
      }
      return scheduleRetry(s, await errorText(res));
    }
    if (s.stopped) await finish(s);
  } finally {
    s.uploading = false;
  }
}

function scheduleRetry(s: Session, reason: string) {
  patch({ notSaving: reason });
  if (s.retryTimer) clearTimeout(s.retryTimer);
  s.retryTimer = setTimeout(() => {
    s.retryTimer = null;
    void pump(s);
  }, RETRY_MS);
}

async function finish(s: Session): Promise<void> {
  if (session !== s) return;
  let res: Response;
  try {
    res = await fetch(`/api/recordings/${s.messageId}/finish`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ parts: s.nextPart, durationMs: (s.stoppedAt ?? Date.now()) - s.startedAt }),
    });
  } catch {
    return scheduleRetry(s, "the connection dropped");
  }
  if (!res.ok && res.status !== 409) return scheduleRetry(s, await errorText(res));
  session = null;
  window.removeEventListener("beforeunload", onBeforeUnload);
  if (res.status === 409) {
    // Nothing was recorded (stopped before the first part): nothing to send.
    const current = state;
    if (current.status === "sending" || current.status === "recording") {
      set({
        status: "error",
        itemType: current.itemType,
        itemId: current.itemId,
        itemName: current.itemName,
        message: `Not sent: ${await errorText(res)}.`,
      });
    }
    return;
  }
  set({ status: "idle" });
}

/** The only way to end a recording: stop the microphone, upload what is
 *  left, then send the message. */
export function stopAndSend(): void {
  const s = session;
  if (!s || s.stoppedAt) return;
  s.stoppedAt = Date.now();
  patch({ status: "sending" });
  if (s.recorder.state !== "inactive") {
    s.recorder.stop();
  } else {
    s.stopped = true;
    s.stream.getTracks().forEach((t) => t.stop());
    void pump(s);
  }
}

/** Clears a shown error so the Record button reads normally again. */
export function dismissRecorderError(): void {
  if (state.status === "error") set({ status: "idle" });
}

/** "m:ss" */
export function clock(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

/** Test hook: forget everything between tests. */
export function resetRecorderForTests(): void {
  if (session?.retryTimer) clearTimeout(session.retryTimer);
  session = null;
  window.removeEventListener("beforeunload", onBeforeUnload);
  set({ status: "idle" });
}
