import type Database from "better-sqlite3";
import type { StorageAdapter } from "../storage/adapter.js";
import { addMessage, conversationThreadId, createThread } from "../threads/store.js";
import {
  getRecordingRow,
  PART_MAX_BYTES,
  RECORDING_MAX_BYTES,
  type RecordingMime,
  type RecordingRow,
} from "./summary.js";

/**
 * PANT-3299 (consus#232): the write side of a voice message.
 *
 * A recording is an operator thread message that exists from the first
 * click: `startRecording` adds it (empty body, delivery held) and the
 * browser then uploads ~5 s parts in order. Parts are kept through the same
 * StorageAdapter as attachments, so a recording lives under the same rules.
 * `finishRecording` closes it; only then is the message sent to the agent.
 */

export class RecordingError extends Error {
  constructor(
    readonly status: 400 | 404 | 409 | 413,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

/** The thread a new recording goes to: the item's latest unanchored thread
 *  (the same one the conversation box writes to), else a new one. */
export function startRecording(
  db: Database.Database,
  input: { itemType: string; itemId: string; author: string; mime: RecordingMime },
): { threadId: string; messageId: number } {
  const now = new Date().toISOString();
  let result = { threadId: "", messageId: 0 };
  db.transaction(() => {
    const target = conversationThreadId(db, input.itemType, input.itemId);
    if (target) {
      const messageId = addMessage(db, target, { role: "operator", author: input.author, body: "", holdDelivery: true });
      result = { threadId: target, messageId };
    } else {
      result = createThread(db, {
        itemType: input.itemType,
        itemId: input.itemId,
        anchor: null,
        author: input.author,
        body: "",
        holdDelivery: true,
      });
    }
    db.prepare(
      "INSERT INTO recordings (message_id, mime_type, state, parts, bytes, started_at) VALUES (?, ?, 'recording', 0, 0, ?)",
    ).run(result.messageId, input.mime, now);
  })();
  return result;
}

function requireRow(db: Database.Database, messageId: number): RecordingRow {
  const row = getRecordingRow(db, messageId);
  if (!row) throw new RecordingError(404, "recording not found");
  return row;
}

export function threadIdOf(db: Database.Database, messageId: number): string | null {
  const row = db.prepare("SELECT thread_id FROM thread_messages WHERE id = ?").get(messageId) as { thread_id: string } | undefined;
  return row?.thread_id ?? null;
}

/**
 * Stores part `n` (0-based) of a recording. Parts must arrive in order; a
 * part already stored is accepted again without change (the browser retries
 * after a dropped connection without knowing whether the first try landed).
 * Returns whether the part was new.
 */
export async function addPart(
  db: Database.Database,
  storage: StorageAdapter,
  messageId: number,
  n: number,
  data: Buffer,
): Promise<{ stored: boolean; parts: number; bytes: number }> {
  const row = requireRow(db, messageId);
  const existing = db.prepare("SELECT size FROM recording_parts WHERE message_id = ? AND n = ?").get(messageId, n) as
    | { size: number }
    | undefined;
  if (existing) return { stored: false, parts: row.parts, bytes: row.bytes };
  if (row.state !== "recording") throw new RecordingError(409, "recording is already sent");
  if (n !== row.parts) throw new RecordingError(409, `expected part ${row.parts}`, { expected: row.parts });
  if (data.length === 0) throw new RecordingError(400, "part is empty");
  if (data.length > PART_MAX_BYTES) {
    throw new RecordingError(413, `a part may be at most ${PART_MAX_BYTES} bytes`, { maxPartBytes: PART_MAX_BYTES });
  }
  if (row.bytes + data.length > RECORDING_MAX_BYTES) {
    throw new RecordingError(413, `a recording may be at most ${RECORDING_MAX_BYTES} bytes`, {
      maxBytes: RECORDING_MAX_BYTES,
    });
  }

  const storageId = await storage.upload(new File([new Uint8Array(data)], `recording-${messageId}-${n}`), {
    type: row.mime_type,
    size: data.length,
  });
  const now = new Date().toISOString();
  // The storage write was async: re-check under the transaction so two
  // concurrent tries of the same part store it once.
  let stored = false;
  db.transaction(() => {
    const fresh = requireRow(db, messageId);
    const dup = db.prepare("SELECT 1 FROM recording_parts WHERE message_id = ? AND n = ?").get(messageId, n);
    if (dup || fresh.parts !== n || fresh.state !== "recording") return;
    db.prepare("INSERT INTO recording_parts (message_id, n, storage_id, size, created_at) VALUES (?, ?, ?, ?, ?)").run(
      messageId,
      n,
      storageId,
      data.length,
      now,
    );
    db.prepare("UPDATE recordings SET parts = parts + 1, bytes = bytes + ?, last_part_at = ? WHERE message_id = ?").run(
      data.length,
      now,
      messageId,
    );
    stored = true;
  })();
  if (!stored) {
    await storage.delete(storageId);
    const fresh = requireRow(db, messageId);
    const dup = db.prepare("SELECT 1 FROM recording_parts WHERE message_id = ? AND n = ?").get(messageId, n);
    if (!dup) {
      if (fresh.state !== "recording") throw new RecordingError(409, "recording is already sent");
      throw new RecordingError(409, `expected part ${fresh.parts}`, { expected: fresh.parts });
    }
  }
  const after = requireRow(db, messageId);
  return { stored, parts: after.parts, bytes: after.bytes };
}

/**
 * Closes a recording. `parts` is how many the browser sent; finishing with
 * fewer stored is refused so nothing the operator said is dropped silently.
 * Returns `sendNow` true the first time only, so a retried finish never
 * delivers twice. With `holdForText` (PANT-3301: speech-to-text is set up)
 * the message is held until its text is written out or fails, and
 * `sendNow` is false: releaseHeldMessage sends it then.
 */
export function finishRecording(
  db: Database.Database,
  messageId: number,
  input: { parts: number; durationMs?: number | null; cutShort?: boolean; holdForText?: boolean },
): { sendNow: boolean } {
  const row = requireRow(db, messageId);
  if (row.state === "done") return { sendNow: false };
  if (input.parts > row.parts) {
    throw new RecordingError(409, `only ${row.parts} of ${input.parts} parts are saved`, { expected: row.parts });
  }
  if (row.parts === 0) throw new RecordingError(409, "nothing was recorded", { expected: 0 });
  const now = new Date().toISOString();
  let sendNow = false;
  db.transaction(() => {
    const info = db
      .prepare(
        `UPDATE recordings SET state = 'done', duration_ms = ?, cut_short = ?, finished_at = ?
          WHERE message_id = ? AND state = 'recording'`,
      )
      .run(
        typeof input.durationMs === "number" && input.durationMs > 0 ? Math.round(input.durationMs) : null,
        input.cutShort ? 1 : 0,
        now,
        messageId,
      );
    if (info.changes === 0) return;
    db.prepare("UPDATE thread_messages SET delivery_status = 'pending', deliver_after = ? WHERE id = ?").run(
      input.holdForText ? "transcript" : null,
      messageId,
    );
    sendNow = !input.holdForText;
  })();
  return { sendNow };
}

/** The whole recording, its parts joined in order. */
export async function readAudio(
  db: Database.Database,
  storage: StorageAdapter,
  messageId: number,
): Promise<{ mime: RecordingMime; data: Buffer }> {
  const row = requireRow(db, messageId);
  const parts = db
    .prepare("SELECT storage_id FROM recording_parts WHERE message_id = ? ORDER BY n ASC")
    .all(messageId) as Array<{ storage_id: string }>;
  const buffers: Buffer[] = [];
  for (const part of parts) {
    const blob = await storage.download(part.storage_id);
    buffers.push(Buffer.from(await blob.arrayBuffer()));
  }
  return { mime: row.mime_type, data: Buffer.concat(buffers) };
}
