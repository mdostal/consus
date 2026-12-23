import { useState } from "react";
import type { Thread, ThreadMessage } from "../threads/ThreadsPanel";
import { clock, useRecorder } from "./recorder";
import { RecordingTranscript } from "./RecordingTranscript";

/**
 * PANT-3299: a voice message in a conversation. It plays from the server
 * whatever its state, says when it was cut short (the tab closed before Stop
 * and send), and offers to send what was saved.
 */
export function RecordingMessage({ message, onSent }: { message: ThreadMessage; onSent?: (thread: Thread) => void }) {
  const recorder = useRecorder();
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const rec = message.recording;
  if (!rec) return null;
  const ours = (recorder.status === "recording" || recorder.status === "sending") && recorder.messageId === message.id;

  async function sendSaved() {
    if (!rec) return;
    setSending(true);
    setError(null);
    try {
      const res = await fetch(`/api/recordings/${message.id}/finish`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ parts: rec.parts, cutShort: true }),
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(err.error ?? `HTTP ${res.status}`);
      }
      onSent?.((await res.json()) as Thread);
    } catch (e) {
      setError(`Not sent: ${(e as Error).message || "network error"}. The recording is kept.`);
    } finally {
      setSending(false);
    }
  }

  const live = rec.state === "recording";
  return (
    <div className="recording-message">
      {live ? (
        <p className="recording-message__note" role="status">
          {ours ? "Recording now. It is sent when you press Stop and send." : "Being recorded. What is saved so far plays below."}
        </p>
      ) : (
        <p className="recording-message__label">Voice message, {clock(rec.seconds)}</p>
      )}
      {rec.parts > 0 && !ours ? (
        <audio
          className="recording-message__audio"
          controls
          preload="metadata"
          src={`/api/recordings/${message.id}/audio`}
          aria-label={`Play voice message, ${clock(rec.seconds)}`}
        />
      ) : null}
      {rec.transcript && !ours ? (
        <RecordingTranscript messageId={message.id} transcript={rec.transcript} onChange={onSent} />
      ) : null}
      {rec.cutShort ? (
        <p className="recording-message__cut" role="note">
          {rec.parts > 0 ? "Cut short. Everything up to then is saved." : "Cut short before anything was saved."}
        </p>
      ) : null}
      {rec.state === "cut_short" && !rec.sent && rec.parts > 0 ? (
        <button type="button" onClick={() => void sendSaved()} disabled={sending}>
          {sending ? "Sending…" : "Send what was saved"}
        </button>
      ) : null}
      {error ? (
        <p className="state state--err" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
