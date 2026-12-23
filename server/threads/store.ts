import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import type { ThreadNotifier } from "./notifier.js";
import { getRecordingSummary, recordingAudioPath, type RecordingSummary } from "../recordings/summary.js";
import { isTranscriptionAvailable, type TranscriptState } from "../transcription/summary.js";
import { claimAttachments, messageAttachments, withUrl, type MessageAttachment } from "./attachments.js";
import type { AnswerChoice } from "../answers/store.js";
import { eventItemInfo, type EventItemInfo } from "../answers/closeout.js";

/**
 * d4-consus-threads-generic (PANT-962): comment threads an outside agent can
 * answer. A thread attaches to any item by a generic (itemType, itemId) pair
 * plus an optional anchor (section, line range, diagram node, ...). Every
 * operator message is sent out once through a ThreadNotifier; the agent's
 * answer comes back through POST /api/threads/:id/replies. Consus never
 * applies the change itself — a reply can only *link* a proposal.
 *
 * The wire contract lives in docs/agent-integration/threads.md.
 */

export type ThreadRole = "operator" | "agent";
/** `waiting`: a finished recording held until its text is written out or
 *  fails (PANT-3301); it is sent once that happens. */
export type DeliveryStatus = "pending" | "waiting" | "delivered" | "failed";

/** PANT-3301: an answer sent as a message. `cleared` = the operator took
 *  their answer back. */
export type MessageAnswer = AnswerChoice | "cleared";

/** Where a thread stands, derived from its last message:
 *  - awaiting_agent: last message is the operator's and it was (or is being) sent
 *  - delivery_failed: last message is the operator's and it never reached an agent
 *  - answered: last message is an agent reply
 *  - recording: last message is the operator's voice message, not sent yet
 *    (still recording, or cut short and not sent; PANT-3299) */
export type ThreadState = "awaiting_agent" | "delivery_failed" | "answered" | "recording";

/** Free-form JSON object locating the thread inside its item. Recommended
 *  keys (documented, not enforced): section, line, lineEnd, nodeId, quote. */
export type ThreadAnchor = Record<string, unknown>;

export interface ThreadProposalSummary {
  id: string;
  status: string;
  description: string;
  targetType: string;
}

export interface ThreadMessage {
  id: number;
  threadId: string;
  role: ThreadRole;
  author: string;
  body: string;
  proposalId: string | null;
  proposalUrl: string | null;
  /** Resolved when proposalId names a proposal in this Consus instance. */
  proposal: ThreadProposalSummary | null;
  /** PANT-3299: set when the message is a voice recording. */
  recording: RecordingSummary | null;
  /** PANT-3298: files the message carries (screenshots, PDFs, ...). */
  attachments: MessageAttachment[];
  /** PANT-3301: set when the message is the operator's answer. */
  answer: MessageAnswer | null;
  /** Outbound delivery of an operator message; null on agent replies and on
   *  a recording that has not been sent yet. */
  delivery: { status: DeliveryStatus; error: string | null; target: string | null; attemptedAt: string | null } | null;
  createdAt: string;
}

export interface Thread {
  id: string;
  itemType: string;
  itemId: string;
  anchor: ThreadAnchor | null;
  state: ThreadState;
  createdAt: string;
  updatedAt: string;
  messages: ThreadMessage[];
}

/** How many earlier messages ride along in an outbound event's `context`. */
export const THREAD_CONTEXT_LIMIT = 10;

const ITEM_TYPE_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const MAX_ANCHOR_BYTES = 2048;

export function validateItemType(itemType: unknown): itemType is string {
  return typeof itemType === "string" && ITEM_TYPE_RE.test(itemType);
}

/** Returns an error message, or null when the anchor is acceptable. */
export function anchorError(anchor: unknown): string | null {
  if (anchor === undefined || anchor === null) return null;
  if (typeof anchor !== "object" || Array.isArray(anchor)) return "anchor must be a JSON object";
  if (JSON.stringify(anchor).length > MAX_ANCHOR_BYTES) return `anchor must be at most ${MAX_ANCHOR_BYTES} bytes`;
  return null;
}

interface ThreadRow {
  id: string;
  item_type: string;
  item_id: string;
  anchor: string | null;
  created_at: string;
  updated_at: string;
}

interface MessageRow {
  id: number;
  thread_id: string;
  role: ThreadRole;
  author: string;
  body: string;
  proposal_id: string | null;
  proposal_url: string | null;
  delivery_status: DeliveryStatus | null;
  delivery_error: string | null;
  delivery_target: string | null;
  delivery_attempted_at: string | null;
  answer?: MessageAnswer | null;
  deliver_after?: string | null;
  reply_key?: string | null;
  created_at: string;
}

function lookupProposal(db: Database.Database, proposalId: string | null): ThreadProposalSummary | null {
  if (!proposalId) return null;
  const row = db
    .prepare("SELECT id, status, description, target_type AS targetType FROM proposals WHERE id = ?")
    .get(proposalId) as ThreadProposalSummary | undefined;
  return row ?? null;
}

function toMessage(db: Database.Database, row: MessageRow): ThreadMessage {
  return {
    id: row.id,
    threadId: row.thread_id,
    role: row.role,
    author: row.author,
    body: row.body,
    proposalId: row.proposal_id,
    proposalUrl: row.proposal_url,
    proposal: lookupProposal(db, row.proposal_id),
    recording: getRecordingSummary(db, row.id),
    attachments: messageAttachments(db, row.id),
    answer: row.answer ?? null,
    delivery:
      row.role === "operator" && row.delivery_status
        ? {
            status: row.delivery_status === "pending" && row.deliver_after ? "waiting" : row.delivery_status,
            error: row.delivery_error,
            target: row.delivery_target,
            attemptedAt: row.delivery_attempted_at,
          }
        : null,
    createdAt: row.created_at,
  };
}

function stateOf(messages: ThreadMessage[]): ThreadState {
  const last = messages[messages.length - 1];
  if (!last || last.role === "agent") return "answered";
  if (!last.delivery) return "recording";
  return last.delivery?.status === "failed" ? "delivery_failed" : "awaiting_agent";
}

function toThread(db: Database.Database, row: ThreadRow): Thread {
  const messages = (
    db.prepare("SELECT * FROM thread_messages WHERE thread_id = ? ORDER BY id ASC").all(row.id) as MessageRow[]
  ).map((m) => toMessage(db, m));
  return {
    id: row.id,
    itemType: row.item_type,
    itemId: row.item_id,
    anchor: row.anchor ? (JSON.parse(row.anchor) as ThreadAnchor) : null,
    state: stateOf(messages),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    messages,
  };
}

export function getThread(db: Database.Database, threadId: string): Thread | null {
  const row = db.prepare("SELECT * FROM threads WHERE id = ?").get(threadId) as ThreadRow | undefined;
  return row ? toThread(db, row) : null;
}

export function listThreads(db: Database.Database, filter: { itemType?: string; itemId?: string }): Thread[] {
  const where: string[] = [];
  const args: string[] = [];
  if (filter.itemType) {
    where.push("item_type = ?");
    args.push(filter.itemType);
  }
  if (filter.itemId) {
    where.push("item_id = ?");
    args.push(filter.itemId);
  }
  const sql = `SELECT * FROM threads${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at ASC, id ASC`;
  return (db.prepare(sql).all(...args) as ThreadRow[]).map((r) => toThread(db, r));
}

export interface NewMessageInput {
  role: ThreadRole;
  author: string;
  body: string;
  proposalId?: string | null;
  proposalUrl?: string | null;
  /** PANT-3299: an operator message that is not sent yet (a recording in
   *  progress). Delivery starts when the recording is finished. */
  holdDelivery?: boolean;
  /** PANT-3298: pending files of this conversation to send with the
   *  message. Check them with attachmentIdsError first. */
  attachmentIds?: readonly string[];
  /** PANT-3301: the operator's answer, sent as a message. */
  answer?: MessageAnswer | null;
  /** PANT-3301: the eventId an agent reply answers (idempotency). */
  replyKey?: string | null;
}

/** Appends a message and bumps the thread's updated_at. Operator messages
 *  start 'pending' delivery (unless held); agent replies have no delivery state. */
export function addMessage(db: Database.Database, threadId: string, input: NewMessageInput): number {
  const now = new Date().toISOString();
  let id = 0;
  db.transaction(() => {
    const info = db
      .prepare(
        `INSERT INTO thread_messages (thread_id, role, author, body, proposal_id, proposal_url, delivery_status, answer, reply_key, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        threadId,
        input.role,
        input.author,
        input.body,
        input.proposalId ?? null,
        input.proposalUrl ?? null,
        input.role === "operator" && !input.holdDelivery ? "pending" : null,
        input.answer ?? null,
        input.replyKey ?? null,
        now,
      );
    id = Number(info.lastInsertRowid);
    if (input.attachmentIds?.length) claimAttachments(db, input.attachmentIds, id);
    db.prepare("UPDATE threads SET updated_at = ? WHERE id = ?").run(now, threadId);
  })();
  return id;
}

export function createThread(
  db: Database.Database,
  input: {
    itemType: string;
    itemId: string;
    anchor?: ThreadAnchor | null;
    author: string;
    body: string;
    holdDelivery?: boolean;
    attachmentIds?: readonly string[];
    answer?: MessageAnswer | null;
  },
): { threadId: string; messageId: number } {
  const threadId = randomUUID();
  const now = new Date().toISOString();
  let messageId = 0;
  db.transaction(() => {
    db.prepare("INSERT INTO threads (id, item_type, item_id, anchor, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)").run(
      threadId,
      input.itemType,
      input.itemId,
      input.anchor ? JSON.stringify(input.anchor) : null,
      now,
      now,
    );
    messageId = addMessage(db, threadId, {
      role: "operator",
      author: input.author,
      body: input.body,
      holdDelivery: input.holdDelivery,
      attachmentIds: input.attachmentIds,
      answer: input.answer,
    });
  })();
  return { threadId, messageId };
}

/** The outbound event sent for every operator message — the payload
 *  contract in docs/agent-integration/threads.md. */
export interface ThreadMessageEvent {
  type: "consus.thread.message";
  version: 1;
  /** PANT-3301: stable per message, the same on every resend. A receiver
   *  that sees it twice should act once; pass it back as a reply's
   *  `eventId` and Consus applies that reply once. */
  eventId: string;
  threadId: string;
  /** PANT-3301: for a `decision` item, also its title, status, situation,
   *  `then`, the operator's current answer and whether it is done. */
  item: { type: string; id: string } & Partial<EventItemInfo>;
  anchor: ThreadAnchor | null;
  /** `attachments[].url` is an absolute URL the agent can fetch (PANT-3298). */
  message: {
    id: number;
    role: ThreadRole;
    author: string;
    body: string;
    attachments: MessageAttachment[];
    createdAt: string;
    /** PANT-3301: present when the message is the operator's answer. */
    answer?: MessageAnswer;
    /** PANT-3299: present when the message is a voice recording. `url` plays
     *  the whole recording; `cutShort` means the tab closed before Stop.
     *  PANT-3300: `text` is what was said (the operator's correction when
     *  there is one, else what the speech-to-text engine heard; null until
     *  written out), `originalText` what the engine heard, `corrected`
     *  whether the operator changed it, `transcriptState` where writing it
     *  out stands (off | pending | working | done | failed). */
    recording?: {
      url: string;
      mime: string;
      seconds: number;
      cutShort: boolean;
      text: string | null;
      originalText: string | null;
      corrected: boolean;
      transcriptState: TranscriptState;
    };
  };
  /** Up to THREAD_CONTEXT_LIMIT earlier messages, oldest first. */
  context: Array<{
    id: number;
    role: ThreadRole;
    author: string;
    body: string;
    proposalId: string | null;
    attachments: MessageAttachment[];
    createdAt: string;
  }>;
  replyUrl: string;
}

export function messageEventId(messageId: number): string {
  return `consus:thread-message:${messageId}`;
}

export function buildMessageEvent(
  thread: Thread,
  messageId: number,
  baseUrl: string,
  itemInfo: EventItemInfo | null = null,
): ThreadMessageEvent | null {
  const index = thread.messages.findIndex((m) => m.id === messageId);
  if (index === -1) return null;
  const message = thread.messages[index];
  const base = baseUrl.replace(/\/+$/, "");
  const earlier = thread.messages.slice(Math.max(0, index - THREAD_CONTEXT_LIMIT), index);
  const files = (m: ThreadMessage) => m.attachments.map((a) => withUrl(baseUrl, a));
  return {
    type: "consus.thread.message",
    version: 1,
    eventId: messageEventId(message.id),
    threadId: thread.id,
    item: { type: thread.itemType, id: thread.itemId, ...(itemInfo ?? {}) },
    anchor: thread.anchor,
    message: {
      id: message.id,
      role: message.role,
      author: message.author,
      body: message.body,
      attachments: files(message),
      createdAt: message.createdAt,
      ...(message.answer ? { answer: message.answer } : {}),
      ...(message.recording
        ? {
            recording: {
              url: `${base}${recordingAudioPath(message.id)}`,
              mime: message.recording.mime,
              seconds: message.recording.seconds,
              cutShort: message.recording.cutShort,
              text: message.recording.transcript?.text ?? null,
              originalText: message.recording.transcript?.original ?? null,
              corrected: message.recording.transcript?.corrected ?? false,
              transcriptState: message.recording.transcript?.state ?? (isTranscriptionAvailable() ? "pending" : "off"),
            },
          }
        : {}),
    },
    context: earlier.map((m) => ({
      id: m.id,
      role: m.role,
      author: m.author,
      body: m.body,
      proposalId: m.proposalId,
      attachments: files(m),
      createdAt: m.createdAt,
    })),
    replyUrl: `${base}/api/threads/${encodeURIComponent(thread.id)}/replies`,
  };
}

/**
 * One delivery attempt for an operator message. Records the outcome on the
 * message row (delivered, or failed with the reason) — no retry loop; a
 * failed message is retried by hand via POST /api/threads/:id/redeliver.
 */
export async function deliverMessage(
  db: Database.Database,
  notifier: ThreadNotifier,
  threadId: string,
  messageId: number,
  baseUrl: string,
): Promise<void> {
  // A recording held for its text goes out through releaseHeldMessage.
  const held = db.prepare("SELECT deliver_after FROM thread_messages WHERE id = ?").get(messageId) as
    | { deliver_after: string | null }
    | undefined;
  if (!held || held.deliver_after) return;
  const thread = getThread(db, threadId);
  const event = thread
    ? buildMessageEvent(thread, messageId, baseUrl, eventItemInfo(db, thread.itemType, thread.itemId))
    : null;
  if (!event) return;
  const result = await notifier.notify(event);
  db.prepare(
    `UPDATE thread_messages
        SET delivery_status = ?, delivery_error = ?, delivery_target = ?, delivery_attempted_at = ?
      WHERE id = ?`,
  ).run(
    result.ok ? "delivered" : "failed",
    result.ok ? null : result.error,
    notifier.target,
    new Date().toISOString(),
    messageId,
  );
}

/** PANT-3301: holds a finished recording until its text is written out. */
export function holdForTranscript(db: Database.Database, messageId: number): void {
  db.prepare("UPDATE thread_messages SET deliver_after = 'transcript' WHERE id = ?").run(messageId);
}

/** PANT-3301: lets a held recording go. True exactly once per message, so
 *  only one caller ever delivers it. */
export function releaseHeldMessage(db: Database.Database, messageId: number): boolean {
  return (
    db.prepare("UPDATE thread_messages SET deliver_after = NULL WHERE id = ? AND deliver_after = 'transcript'").run(messageId)
      .changes === 1
  );
}

/** PANT-3301: held recordings whose text is done or failed (or that have
 *  nothing to wait for any more), for a sweep after a restart. */
export function heldMessagesReady(db: Database.Database, transcriptionOn: boolean): number[] {
  const rows = db
    .prepare(
      `SELECT m.id FROM thread_messages m
         LEFT JOIN recording_transcripts t ON t.message_id = m.id
        WHERE m.deliver_after = 'transcript'
          AND (? = 0 OR t.state IN ('done', 'failed'))
        ORDER BY m.id ASC`,
    )
    .all(transcriptionOn ? 1 : 0) as Array<{ id: number }>;
  return rows.map((r) => r.id);
}

/** PANT-3301: the item's conversation (its latest unanchored thread), the
 *  one the message box, the recorder and answers write to; null if none. */
export function conversationThreadId(db: Database.Database, itemType: string, itemId: string): string | null {
  const row = db
    .prepare(
      "SELECT id FROM threads WHERE item_type = ? AND item_id = ? AND anchor IS NULL ORDER BY created_at DESC, id DESC LIMIT 1",
    )
    .get(itemType, itemId) as { id: string } | undefined;
  return row?.id ?? null;
}

/** PANT-3301: the agent reply already stored for this eventId, if any. */
export function replyForKey(db: Database.Database, threadId: string, replyKey: string): number | null {
  const row = db
    .prepare("SELECT id FROM thread_messages WHERE thread_id = ? AND reply_key = ?")
    .get(threadId, replyKey) as { id: number } | undefined;
  return row?.id ?? null;
}

/** PANT-3301: an operator message that can be sent again: it failed. */
export function failedOperatorMessage(thread: Thread, messageId: number): ThreadMessage | null {
  const m = thread.messages.find((x) => x.id === messageId);
  return m && m.role === "operator" && m.delivery?.status === "failed" ? m : null;
}

/** The latest operator message, if it is the one awaiting a (re)delivery. */
export function lastFailedOperatorMessage(thread: Thread): ThreadMessage | null {
  const last = thread.messages[thread.messages.length - 1];
  return last && last.role === "operator" && last.delivery?.status === "failed" ? last : null;
}

/** PANT-3298: the thread with an absolute `url` on every file, for API
 *  responses an agent reads (GET /api/threads/:id and friends). */
export function withAttachmentUrls(thread: Thread, baseUrl: string): Thread {
  return {
    ...thread,
    messages: thread.messages.map((m) =>
      m.attachments.length ? { ...m, attachments: m.attachments.map((a) => withUrl(baseUrl, a)) } : m,
    ),
  };
}
