import type Database from "better-sqlite3";

/**
 * PANT-3298 (consus#231): files on conversation messages.
 *
 * They live in the same `attachments` table as files on an item. A file
 * added in a conversation's compose box is stored at once as a *pending*
 * file of that conversation (thread_item_type / thread_item_id set,
 * thread_message_id null), so it survives a closed tab together with the
 * draft text. Sending a message claims the pending files it names.
 */
export interface MessageAttachment {
  id: string;
  fileName: string;
  mimeType: string;
  size: number;
  createdAt: string;
  /** Same-origin path the web UI loads: /api/attachments/:id. */
  path: string;
  /** Absolute URL an agent can fetch. Added by the routes and the outbound
   *  event, which know the public base URL; absent in plain store reads. */
  url?: string;
}

/** Most files one message may carry. */
export const MAX_MESSAGE_ATTACHMENTS = 20;

interface AttachmentRow {
  id: string;
  file_name: string;
  mime_type: string;
  size: number;
  created_at: string;
}

function toAttachment(row: AttachmentRow): MessageAttachment {
  return {
    id: row.id,
    fileName: row.file_name,
    mimeType: row.mime_type,
    size: row.size,
    createdAt: row.created_at,
    path: `/api/attachments/${encodeURIComponent(row.id)}`,
  };
}

const COLUMNS = "id, file_name, mime_type, size, created_at";

/** Files a sent message carries (deleted ones left out). */
export function messageAttachments(db: Database.Database, messageId: number): MessageAttachment[] {
  return (
    db
      .prepare(
        `SELECT ${COLUMNS} FROM attachments
          WHERE thread_message_id = ? AND deleted_at IS NULL
          ORDER BY created_at ASC, id ASC`,
      )
      .all(messageId) as AttachmentRow[]
  ).map(toAttachment);
}

/** Files added to a conversation's compose box and not sent yet. */
export function pendingAttachments(db: Database.Database, itemType: string, itemId: string): MessageAttachment[] {
  return (
    db
      .prepare(
        `SELECT ${COLUMNS} FROM attachments
          WHERE thread_item_type = ? AND thread_item_id = ? AND thread_message_id IS NULL AND deleted_at IS NULL
          ORDER BY created_at ASC, id ASC`,
      )
      .all(itemType, itemId) as AttachmentRow[]
  ).map(toAttachment);
}

export function insertPendingAttachment(
  db: Database.Database,
  input: { id: string; itemType: string; itemId: string; fileName: string; mimeType: string; size: number; actor: string },
): MessageAttachment {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO attachments (id, item_id, file_name, mime_type, size, actor, created_at, thread_item_type, thread_item_id)
     VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(input.id, input.fileName, input.mimeType, input.size, input.actor, now, input.itemType, input.itemId);
  return toAttachment({ id: input.id, file_name: input.fileName, mime_type: input.mimeType, size: input.size, created_at: now });
}

/**
 * Checks `attachmentIds` from a send request. Returns an error message, or
 * null when every id is a pending (unsent, not deleted) file of this same
 * conversation.
 */
export function attachmentIdsError(
  db: Database.Database,
  itemType: string,
  itemId: string,
  attachmentIds: unknown,
): string | null {
  if (attachmentIds === undefined || attachmentIds === null) return null;
  if (!Array.isArray(attachmentIds) || !attachmentIds.every((id) => typeof id === "string" && id.length > 0)) {
    return "attachmentIds must be an array of attachment ids";
  }
  if (attachmentIds.length > MAX_MESSAGE_ATTACHMENTS) {
    return `a message can carry at most ${MAX_MESSAGE_ATTACHMENTS} files`;
  }
  if (new Set(attachmentIds).size !== attachmentIds.length) return "attachmentIds has a duplicate id";
  const pending = new Set(pendingAttachments(db, itemType, itemId).map((a) => a.id));
  const unknown = attachmentIds.filter((id) => !pending.has(id));
  if (unknown.length) {
    return `not a file waiting to be sent in this conversation: ${unknown.join(", ")}`;
  }
  return null;
}

/** Ties pending files to a just-stored message. Call inside the message's
 *  transaction: a file claimed meanwhile throws, rolling the message back. */
export function claimAttachments(db: Database.Database, attachmentIds: readonly string[], messageId: number): void {
  const claim = db.prepare(
    "UPDATE attachments SET thread_message_id = ? WHERE id = ? AND thread_message_id IS NULL AND deleted_at IS NULL",
  );
  for (const id of attachmentIds) {
    if (claim.run(messageId, id).changes !== 1) throw new AttachmentClaimError(id);
  }
}

export class AttachmentClaimError extends Error {
  constructor(readonly attachmentId: string) {
    super(`file ${attachmentId} was already sent or removed`);
    this.name = "AttachmentClaimError";
  }
}

export function attachmentUrl(baseUrl: string, attachment: MessageAttachment): string {
  return `${baseUrl.replace(/\/+$/, "")}${attachment.path}`;
}

export function withUrl(baseUrl: string, attachment: MessageAttachment): MessageAttachment {
  return { ...attachment, url: attachmentUrl(baseUrl, attachment) };
}
