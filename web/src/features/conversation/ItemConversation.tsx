import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from "react";
import { LinkedChange, upsert, waitingText, type Thread, type ThreadMessage } from "../threads/ThreadsPanel";
import { RecordingMessage } from "../recording/RecordingMessage";
import { dismissRecorderError, isBusy, startRecording, useRecorder } from "../recording/recorder";
import {
  ACCEPTED_FILE_TYPES,
  MessageAttachments,
  formatSize,
  isInlineImage,
  namePastedFile,
  uploadPendingFile,
  type MessageAttachment,
} from "./attachments";

// Same single local operator every other write path uses.
const ACTOR = "operator";
/** How long typing must pause before the draft is saved to the server. */
export const DRAFT_SAVE_DELAY_MS = 600;

/** A file in the compose box: uploading (no attachment yet), waiting on
 *  the server (attachment set), or failed to upload / remove (error set). */
interface PendingFile {
  key: string;
  name: string;
  size: number;
  attachment: MessageAttachment | null;
  error: string | null;
}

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
  /** PANT-3301: called when an agent message arrives live, so the item can reload (it may now be done). */
  onAgentMessage?: () => void;
}

/** PANT-3301: whether an operator message reached the agent, in a few words. */
function deliveryLabel(status: string | undefined): string | null {
  switch (status) {
    case "delivered":
      return "Delivered";
    case "pending":
      return "Sending…";
    case "waiting":
      return "Sends when the text is ready";
    case "failed":
      return "Not delivered";
    default:
      return null;
  }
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
 *
 * PANT-3298 (consus#231): a screenshot or file can be pasted, dropped on the
 * conversation or picked. It uploads at once and waits on the server with
 * the draft, so it is still there after the tab is closed; sending ties it
 * to the message. Images show inline and open full size.
 */
export const ItemConversation = forwardRef<ItemConversationHandle, ItemConversationProps>(function ItemConversation(
  { itemType, itemId, label, emptyText = "No messages yet.", itemName, onAgentMessage },
  ref,
) {
  const [threads, setThreads] = useState<Thread[] | null>(null);
  const [text, setText] = useState("");
  const [draftState, setDraftState] = useState<DraftState>({ kind: "idle" });
  const [sendError, setSendError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [pending, setPending] = useState<PendingFile[]>([]);
  const [dragging, setDragging] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const recorder = useRecorder();
  const recordingHere =
    recorder.status !== "idle" && recorder.itemType === itemType && recorder.itemId === itemId;
  const recorderBusy = isBusy(recorder);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const uploadCounter = useRef(0);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Bumped on every keystroke and send, so a slow draft load or save that
  // finishes late can never overwrite newer text or a newer status.
  const generation = useRef(0);
  const touched = useRef(false);
  // Agent message ids already shown, so only a new one calls onAgentMessage.
  const seenAgent = useRef<Set<string> | null>(null);
  const onAgentMessageRef = useRef(onAgentMessage);
  onAgentMessageRef.current = onAgentMessage;

  useImperativeHandle(ref, () => ({ focus: () => textareaRef.current?.focus() }), []);

  const query = `itemType=${encodeURIComponent(itemType)}&itemId=${encodeURIComponent(itemId)}`;
  const draftUrl = `/api/drafts/${encodeURIComponent(itemType)}/${encodeURIComponent(itemId)}`;

  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/threads?${query}`);
      const loaded = res.ok ? ((await res.json()) as Thread[]) : [];
      seenAgent.current = new Set(
        loaded.flatMap((t) => t.messages.filter((m) => m.role === "agent").map((m) => `${t.id}:${m.id}`)),
      );
      setThreads(loaded);
    } catch {
      setThreads([]);
    }
  }, [query]);

  useEffect(() => {
    setThreads(null);
    seenAgent.current = null;
    void load();
    if (typeof EventSource === "undefined") return;
    const source = new EventSource(`/api/threads/stream?${query}`);
    source.addEventListener("thread", (e) => {
      const thread = JSON.parse((e as MessageEvent).data) as Thread;
      setThreads((prev) => upsert(prev ?? [], thread));
      const seen = seenAgent.current;
      if (seen) {
        const fresh = thread.messages.filter((m) => m.role === "agent" && !seen.has(`${thread.id}:${m.id}`));
        for (const m of fresh) seen.add(`${thread.id}:${m.id}`);
        if (fresh.length) onAgentMessageRef.current?.();
      }
    });
    return () => source.close();
  }, [load, query]);

  // Restore the saved draft once, unless the operator already started typing.
  useEffect(() => {
    let cancelled = false;
    touched.current = false;
    setPending([]);
    void (async () => {
      try {
        const res = await fetch(draftUrl);
        if (!res.ok) return;
        const draft = (await res.json()) as { body?: string; files?: MessageAttachment[] };
        if (!cancelled && Array.isArray(draft.files) && draft.files.length) {
          const files = draft.files;
          // Files added before the load finished are kept; ones the server
          // already lists are not added twice.
          setPending((prev) => {
            const known = new Set(prev.map((p) => p.attachment?.id));
            const restored = files
              .filter((f) => !known.has(f.id))
              .map((f) => ({ key: f.id, name: f.fileName, size: f.size, attachment: f, error: null }));
            return [...restored, ...prev];
          });
        }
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

  function addFiles(files: File[]) {
    if (!files.length) return;
    setSendError(null);
    for (const file of files) {
      uploadCounter.current += 1;
      const key = `upload-${uploadCounter.current}`;
      setPending((prev) => [...prev, { key, name: file.name, size: file.size, attachment: null, error: null }]);
      void uploadPendingFile(draftUrl, file, ACTOR).then(
        (attachment) =>
          setPending((prev) =>
            prev.map((p) => (p.key === key ? { ...p, name: attachment.fileName, size: attachment.size, attachment } : p)),
          ),
        (e: unknown) =>
          setPending((prev) =>
            prev.map((p) => (p.key === key ? { ...p, error: `Not uploaded: ${(e as Error).message || "network error"}` } : p)),
          ),
      );
    }
  }

  async function removeFile(file: PendingFile) {
    if (!file.attachment) {
      setPending((prev) => prev.filter((p) => p.key !== file.key));
      return;
    }
    try {
      const res = await fetch(file.attachment.path, { method: "DELETE" });
      // 404: already gone on the server, so it is gone here too.
      if (!res.ok && res.status !== 404) throw new Error(`HTTP ${res.status}`);
      setPending((prev) => prev.filter((p) => p.key !== file.key));
    } catch (e) {
      setPending((prev) =>
        prev.map((p) => (p.key === file.key ? { ...p, error: `Not removed: ${(e as Error).message || "network error"}` } : p)),
      );
    }
  }

  const readyFiles = pending.filter((p): p is PendingFile & { attachment: MessageAttachment } => p.attachment !== null);
  const uploading = pending.some((p) => !p.attachment && !p.error);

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
    const attachmentIds = readyFiles.map((p) => p.attachment.id);
    if ((!body && !attachmentIds.length) || sending || uploading) return;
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
            body: JSON.stringify({ body, author: ACTOR, ...(attachmentIds.length ? { attachmentIds } : {}) }),
          })
        : await fetch("/api/threads", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ itemType, itemId, body, author: ACTOR, ...(attachmentIds.length ? { attachmentIds } : {}) }),
          });
      if (!res.ok) {
        const err = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(err.error ?? `HTTP ${res.status}`);
      }
      const thread = (await res.json()) as Thread;
      setThreads((prev) => upsert(prev ?? [], thread));
      // The sent files now belong to the message; files added meanwhile stay.
      const sent = new Set(attachmentIds);
      setPending((prev) => prev.filter((p) => !p.attachment || !sent.has(p.attachment.id)));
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
      setSendError(`Not sent: ${(e as Error).message || "network error"}. ${attachmentIds.length ? "Your text and files are kept." : "Your text is kept."}`);
      // Keep it on the server too, so it survives closing the tab.
      void saveDraft(text);
    } finally {
      setSending(false);
    }
  }

  async function retry(thread: Thread, messageId?: number) {
    setSendError(null);
    try {
      const res = await fetch(`/api/threads/${encodeURIComponent(thread.id)}/redeliver`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: messageId === undefined ? "{}" : JSON.stringify({ messageId }),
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
    <div
      className={`item-conversation${dragging ? " item-conversation--dragging" : ""}`}
      onDragOver={(e) => {
        if (!Array.from(e.dataTransfer?.types ?? []).includes("Files")) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "copy";
        setDragging(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
      }}
      onDrop={(e) => {
        const files = Array.from(e.dataTransfer?.files ?? []);
        setDragging(false);
        if (!files.length) return;
        e.preventDefault();
        addFiles(files);
      }}
    >
      {threads === null ? (
        <p className="state">Loading conversation…</p>
      ) : messages.length === 0 ? (
        <p className="item-conversation__empty">{emptyText}</p>
      ) : (
        <ul className="comment-thread__list item-conversation__list" aria-label="Messages">
          {messages.map((m) => {
            const status = m.role === "operator" ? m.delivery?.status : undefined;
            const delivery = deliveryLabel(status);
            const owner = conversation.find((t) => t.id === m.threadId);
            // The last failed message already has the Retry banner below.
            const inlineRetry =
              status === "failed" && owner && owner.messages[owner.messages.length - 1]?.id !== m.id;
            return (
            <li
              key={`${m.threadId}:${m.id}`}
              className={`comment-thread__item agent-thread__msg agent-thread__msg--${m.role}${m.answer ? " conv__msg--answer" : ""}`}
            >
              <span className="comment-thread__author">{m.author}</span>
              {m.role === "agent" ? <span className="agent-thread__badge">agent</span> : null}
              <time className="comment-thread__time" dateTime={m.createdAt}>
                {new Date(m.createdAt).toLocaleString()}
              </time>
              {delivery ? (
                <span
                  className={`conv__delivery${status === "failed" ? " conv__delivery--failed" : ""}`}
                  title={status === "failed" ? (m.delivery?.error ?? undefined) : undefined}
                >
                  {delivery}
                  {inlineRetry && owner ? (
                    <button type="button" onClick={() => void retry(owner, m.id)}>
                      Resend
                    </button>
                  ) : null}
                </span>
              ) : null}
              {m.recording ? (
                <RecordingMessage message={m} onSent={(t) => setThreads((prev) => upsert(prev ?? [], t))} />
              ) : null}
              {m.body ? <p className="comment-thread__body">{m.body}</p> : null}
              <MessageAttachments attachments={m.attachments} />
              {m.proposalId || m.proposalUrl ? <LinkedChange message={m} /> : null}
            </li>
            );
          })}
        </ul>
      )}

      {waiting ? (
        <p className="agent-thread__waiting" role="status">
          {waitingText(waiting.messages[waiting.messages.length - 1]?.delivery?.status)}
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
          onPaste={(e) => {
            const files = Array.from(e.clipboardData?.files ?? []);
            if (!files.length) return;
            // A pasted screenshot becomes a file, not text.
            e.preventDefault();
            addFiles(files.map((f) => namePastedFile(f)));
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
              e.preventDefault();
              void send();
            }
          }}
        />
        <input
          ref={fileInputRef}
          type="file"
          multiple
          hidden
          accept={ACCEPTED_FILE_TYPES}
          aria-label="Choose files to attach"
          onChange={(e) => {
            addFiles(Array.from(e.target.files ?? []));
            e.target.value = "";
          }}
        />
        <button type="button" className="item-conversation__attach" onClick={() => fileInputRef.current?.click()}>
          Attach file
        </button>
        <button
          type="button"
          onClick={() => void send()}
          disabled={sending || uploading || (!text.trim() && !readyFiles.length)}
        >
          {sending ? "Sending…" : uploading ? "Uploading…" : "Send"}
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
      {pending.length ? (
        <ul className="item-conversation__files" aria-label="Files to send">
          {pending.map((p) => (
            <li key={p.key} className={`pending-file${p.error ? " pending-file--failed" : ""}`}>
              {p.attachment && isInlineImage(p.attachment.mimeType) ? (
                <img className="pending-file__thumb" src={p.attachment.path} alt={p.name} />
              ) : null}
              <span className="pending-file__name">{p.name}</span>
              <span className="pending-file__size">{formatSize(p.size)}</span>
              {p.error ? (
                <span className="pending-file__error" role="alert">
                  {p.error}
                </span>
              ) : !p.attachment ? (
                <span className="pending-file__state" role="status">
                  Uploading…
                </span>
              ) : null}
              <button
                type="button"
                aria-label={`Remove ${p.name}`}
                disabled={!p.attachment && !p.error}
                onClick={() => void removeFile(p)}
              >
                Remove
              </button>
            </li>
          ))}
        </ul>
      ) : null}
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
