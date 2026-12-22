import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from "react";
import { LinkedChange, upsert, type Thread, type ThreadMessage } from "../threads/ThreadsPanel";
import { RecordingMessage } from "../recording/RecordingMessage";
import { dismissRecorderError, isBusy, startRecording, useRecorder } from "../recording/recorder";

// Same single local operator every other write path uses.
const ACTOR = "operator";
/** How long typing must pause before the draft is saved to the server. */
export const DRAFT_SAVE_DELAY_MS = 600;

type DraftState = { kind: "idle" } | { kind: "saving" } | { kind: "saved" } | { kind: "failed"; reason: string };

export interface ItemConversationProps {
  itemType: string;
  itemId: string;
  /** Accessible name for the compose box, e.g. "Message about Pick a date". */
  label?: string;
  /** Shown when the conversation has no messages yet. */
  emptyText?: string;
  /** The item's name, shown in the recording bar (PANT-3299). */
  itemName?: string;
}

export interface ItemConversationHandle {
  /** Moves keyboard focus to the compose box (used by "Talk about it"). */
  focus: () => void;
}

/**
 * PANT-3297 (consus#230): the conversation that lives on one item.
 *
 * It is the item's unanchored agent thread(s) from the existing `threads`
 * tables, shown inline with one compose box. What is typed is saved as a
 * server-side draft (PUT /api/drafts/:itemType/:itemId) so it comes back
 * after the tab is closed; sending clears the draft on the server. A send
 * that fails keeps the text and says so. The compose box is never remounted
 * and server updates never overwrite it, so a message arriving over the SSE
 * stream cannot disturb what is being typed.
 */
export const ItemConversation = forwardRef<ItemConversationHandle, ItemConversationProps>(function ItemConversation(
  { itemType, itemId, label, emptyText = "No messages yet.", itemName },
  ref,
) {
  const [threads, setThreads] = useState<Thread[] | null>(null);
  const [text, setText] = useState("");
  const [draftState, setDraftState] = useState<DraftState>({ kind: "idle" });
  const [sendError, setSendError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const recorder = useRecorder();
  const recordingHere =
    recorder.status !== "idle" && recorder.itemType === itemType && recorder.itemId === itemId;
  const recorderBusy = isBusy(recorder);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Bumped on every keystroke and send, so a slow draft load or save that
  // finishes late can never overwrite newer text or a newer status.
  const generation = useRef(0);
  const touched = useRef(false);

  useImperativeHandle(ref, () => ({ focus: () => textareaRef.current?.focus() }), []);

  const query = `itemType=${encodeURIComponent(itemType)}&itemId=${encodeURIComponent(itemId)}`;
  const draftUrl = `/api/drafts/${encodeURIComponent(itemType)}/${encodeURIComponent(itemId)}`;

  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/threads?${query}`);
      setThreads(res.ok ? ((await res.json()) as Thread[]) : []);
    } catch {
      setThreads([]);
    }
  }, [query]);

  useEffect(() => {
    setThreads(null);
    void load();
    if (typeof EventSource === "undefined") return;
    const source = new EventSource(`/api/threads/stream?${query}`);
    source.addEventListener("thread", (e) => {
      const thread = JSON.parse((e as MessageEvent).data) as Thread;
      setThreads((prev) => upsert(prev ?? [], thread));
    });
    return () => source.close();
  }, [load, query]);

  // Restore the saved draft once, unless the operator already started typing.
  useEffect(() => {
    let cancelled = false;
    touched.current = false;
    void (async () => {
      try {
        const res = await fetch(draftUrl);
        if (!res.ok) return;
        const draft = (await res.json()) as { body?: string };
        if (!cancelled && !touched.current && typeof draft.body === "string" && draft.body) {
          setText(draft.body);
          setDraftState({ kind: "saved" });
        }
      } catch {
        // No saved draft to restore; typing still saves a new one.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [draftUrl]);

  useEffect(
    () => () => {
      if (saveTimer.current) clearTimeout(saveTimer.current);
    },
    [],
  );

  const saveDraft = useCallback(
    async (body: string) => {
      const gen = generation.current;
      setDraftState({ kind: "saving" });
      try {
        const res = await fetch(draftUrl, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ body }),
        });
        if (!res.ok) {
          const err = (await res.json().catch(() => ({}))) as { error?: string };
          throw new Error(err.error ?? `HTTP ${res.status}`);
        }
        if (gen === generation.current) setDraftState(body.trim() ? { kind: "saved" } : { kind: "idle" });
      } catch (e) {
        if (gen === generation.current) setDraftState({ kind: "failed", reason: (e as Error).message || "network error" });
      }
    },
    [draftUrl],
  );

  function onType(value: string) {
    touched.current = true;
    generation.current += 1;
    setText(value);
    setSendError(null);
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => {
      saveTimer.current = null;
      void saveDraft(value);
    }, DRAFT_SAVE_DELAY_MS);
  }

  // The conversation is the item's whole-item (unanchored) threads; a reply
  // goes into the most recently active one so legacy items with several
  // threads keep one running conversation.
  const conversation = (threads ?? []).filter((t) => !t.anchor);
  const target = conversation.reduce<Thread | null>((a, t) => (!a || t.updatedAt > a.updatedAt ? t : a), null);
  const messages: ThreadMessage[] = conversation
    .flatMap((t) => t.messages)
    .sort((a, b) => (a.createdAt === b.createdAt ? a.id - b.id : a.createdAt < b.createdAt ? -1 : 1));
  const failedThread = conversation.find((t) => t.state === "delivery_failed") ?? null;
  const waiting = target?.state === "awaiting_agent" ? target : null;

  async function send() {
    const body = text.trim();
    if (!body || sending) return;
    if (saveTimer.current) {
      clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
    generation.current += 1;
    setSending(true);
    setSendError(null);
    try {
      const res = target
        ? await fetch(`/api/threads/${encodeURIComponent(target.id)}/messages`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ body, author: ACTOR }),
          })
        : await fetch("/api/threads", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ itemType, itemId, body, author: ACTOR }),
          });
      if (!res.ok) {
        const err = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(err.error ?? `HTTP ${res.status}`);
      }
      const thread = (await res.json()) as Thread;
      setThreads((prev) => upsert(prev ?? [], thread));
      // The server dropped the draft when the message was stored.
      // Text typed while the send was in flight stays, and is saved again
      // because the server's draft delete may have landed after its save.
      const typedSince = textareaRef.current?.value ?? "";
      if (typedSince.trim() === body) {
        setText("");
        setDraftState({ kind: "idle" });
      } else {
        void saveDraft(typedSince);
      }
    } catch (e) {
      setSendError(`Not sent: ${(e as Error).message || "network error"}. Your text is kept.`);
      // Keep it on the server too, so it survives closing the tab.
      void saveDraft(text);
    } finally {
      setSending(false);
    }
  }

  async function retry(thread: Thread) {
    setSendError(null);
    try {
      const res = await fetch(`/api/threads/${encodeURIComponent(thread.id)}/redeliver`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const next = (await res.json()) as Thread;
      setThreads((prev) => upsert(prev ?? [], next));
    } catch (e) {
      setSendError(`Retry failed: ${(e as Error).message}.`);
    }
  }

  const failedLast = failedThread?.messages[failedThread.messages.length - 1];

  return (
    <div className="item-conversation">
      {threads === null ? (
        <p className="state">Loading conversation…</p>
      ) : messages.length === 0 ? (
        <p className="item-conversation__empty">{emptyText}</p>
      ) : (
        <ul className="comment-thread__list item-conversation__list" aria-label="Messages">
          {messages.map((m) => (
            <li key={`${m.threadId}:${m.id}`} className={`comment-thread__item agent-thread__msg agent-thread__msg--${m.role}`}>
              <span className="comment-thread__author">{m.author}</span>
              {m.role === "agent" ? <span className="agent-thread__badge">agent</span> : null}
              <time className="comment-thread__time" dateTime={m.createdAt}>
                {new Date(m.createdAt).toLocaleString()}
              </time>
              {m.recording ? (
                <RecordingMessage message={m} onSent={(t) => setThreads((prev) => upsert(prev ?? [], t))} />
              ) : (
                <p className="comment-thread__body">{m.body}</p>
              )}
              {m.proposalId || m.proposalUrl ? <LinkedChange message={m} /> : null}
            </li>
          ))}
        </ul>
      )}

      {waiting ? (
        <p className="agent-thread__waiting" role="status">
          {waiting.messages[waiting.messages.length - 1]?.delivery?.status === "pending" ? "Sending to agent…" : "Waiting for agent…"}
        </p>
      ) : null}
      {failedThread ? (
        <p className="agent-thread__failed" role="alert">
          Not delivered to an agent: {failedLast?.delivery?.error ?? "unknown error"}{" "}
          <button type="button" onClick={() => void retry(failedThread)}>
            Retry
          </button>
        </p>
      ) : null}

      <div className="comment-thread__compose item-conversation__compose">
        <textarea
          ref={textareaRef}
          aria-label={label ?? "Message"}
          value={text}
          onChange={(e) => onType(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
              e.preventDefault();
              void send();
            }
          }}
        />
        <button type="button" onClick={() => void send()} disabled={sending || !text.trim()}>
          {sending ? "Sending…" : "Send"}
        </button>
        <button
          type="button"
          className="item-conversation__record"
          onClick={() => {
            dismissRecorderError();
            void startRecording({ itemType, itemId, itemName: itemName ?? label ?? itemId });
          }}
          disabled={recorderBusy}
          title={
            recorderBusy && !recordingHere
              ? "Another recording is running. Stop and send it first."
              : "Record a voice message about this item"
          }
        >
          {recorderBusy ? (recordingHere ? "Recording…" : "Recording elsewhere") : "Record"}
        </button>
      </div>
      <div className="item-conversation__status">
        {recorder.status === "error" && recordingHere ? (
          <p className="state state--err" role="alert">
            {recorder.message}{" "}
            <button type="button" onClick={dismissRecorderError}>
              Dismiss
            </button>
          </p>
        ) : null}
        {sendError ? (
          <p className="state state--err" role="alert">
            {sendError}
          </p>
        ) : null}
        {draftState.kind === "failed" ? (
          <p className="state state--err" role="alert">
            Draft not saved: {draftState.reason}
          </p>
        ) : (
          <p className="item-conversation__draft" role="status">
            {draftState.kind === "saving" ? "Saving draft…" : draftState.kind === "saved" ? "Draft saved" : ""}
          </p>
        )}
      </div>
    </div>
  );
});
