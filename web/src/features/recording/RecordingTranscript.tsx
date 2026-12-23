import { useState } from "react";
import type { Thread, TranscriptSummary } from "../threads/ThreadsPanel";

/**
 * PANT-3300 (consus#233): what was said in a voice message, written out on
 * the operator's machine, shown under the recording. The operator can
 * correct it; what the engine heard is kept and can be opened. A failure is
 * shown with Retry, and the sound always stays.
 */
export function RecordingTranscript({
  messageId,
  transcript,
  onChange,
}: {
  messageId: number;
  transcript: TranscriptSummary;
  onChange?: (thread: Thread) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function call(method: "POST" | "PUT", path: string, body?: unknown): Promise<Thread | null> {
    const res = await fetch(`/api/recordings/${messageId}/${path}`, {
      method,
      headers: body === undefined ? undefined : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const json = (await res.json().catch(() => ({}))) as { error?: string; thread?: Thread } & Partial<Thread>;
    if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
    return (json.thread ?? (json.id ? (json as Thread) : null)) || null;
  }

  async function retry() {
    setBusy(true);
    setError(null);
    try {
      const thread = await call("POST", "transcript/retry");
      if (thread) onChange?.(thread);
    } catch (e) {
      setError(`Could not retry: ${(e as Error).message || "network error"}.`);
    } finally {
      setBusy(false);
    }
  }

  async function save() {
    setBusy(true);
    setError(null);
    try {
      const thread = await call("PUT", "transcript", { text: draft });
      if (thread) onChange?.(thread);
      setEditing(false);
    } catch (e) {
      // The typed correction stays in the box.
      setError(`Not saved: ${(e as Error).message || "network error"}. Your text is still here.`);
    } finally {
      setBusy(false);
    }
  }

  function startEdit() {
    setDraft(transcript.text ?? "");
    setError(null);
    setEditing(true);
  }

  const status = (() => {
    switch (transcript.state) {
      case "off":
        return "Not written out: no speech-to-text engine is set up. The recording plays above.";
      case "pending":
        return "Waiting to be written out…";
      case "working":
        return "Writing out on this machine…";
      case "failed":
        return `Not written out: ${transcript.error ?? "the speech-to-text engine failed"}. The recording is kept.`;
      default:
        return null;
    }
  })();

  return (
    <div className="recording-transcript">
      {editing ? (
        <div className="recording-transcript__edit">
          <label className="visually-hidden" htmlFor={`transcript-${messageId}`}>
            Correct what was said
          </label>
          <textarea
            id={`transcript-${messageId}`}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            rows={4}
            disabled={busy}
          />
          <div className="recording-transcript__actions">
            <button type="button" onClick={() => void save()} disabled={busy}>
              {busy ? "Saving…" : "Save correction"}
            </button>
            <button type="button" onClick={() => setEditing(false)} disabled={busy}>
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <>
          {transcript.text !== null ? (
            <p className="recording-transcript__text">
              {transcript.text === "" ? <em>Nothing was heard.</em> : transcript.text}
            </p>
          ) : null}
          {status ? (
            <p
              className={`recording-transcript__status${transcript.state === "failed" ? " state--err" : ""}`}
              role={transcript.state === "failed" ? "alert" : "status"}
            >
              {status}
            </p>
          ) : null}
          <div className="recording-transcript__actions">
            {transcript.state === "failed" ? (
              <button type="button" onClick={() => void retry()} disabled={busy}>
                {busy ? "Retrying…" : "Retry"}
              </button>
            ) : null}
            {transcript.state !== "pending" && transcript.state !== "working" ? (
              <button type="button" onClick={startEdit} disabled={busy}>
                {transcript.text === null ? "Write what was said" : "Correct text"}
              </button>
            ) : null}
          </div>
          {transcript.corrected ? (
            <details className="recording-transcript__original">
              <summary>Corrected{transcript.correctedBy ? ` by ${transcript.correctedBy}` : ""}. Show what was heard</summary>
              <p>
                {transcript.original === null ? (
                  <em>Nothing was written out.</em>
                ) : transcript.original === "" ? (
                  <em>Nothing was heard.</em>
                ) : (
                  transcript.original
                )}
              </p>
            </details>
          ) : null}
        </>
      )}
      {error ? (
        <p className="state state--err" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
