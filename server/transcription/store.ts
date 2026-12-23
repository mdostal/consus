import type Database from "better-sqlite3";
import { CUT_SHORT_AFTER_MS, getRecordingRow } from "../recordings/summary.js";
import { getTranscriptRow, latestCorrection } from "./summary.js";

/**
 * PANT-3300 (consus#233): the write side of a recording's text. The worker
 * (./queue.ts) claims one recording at a time, writes it out and stores the
 * outcome here. Nothing here ever touches the recording's sound.
 */

export class TranscriptError extends Error {
  constructor(
    readonly status: 400 | 404 | 409,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Recordings that should be written out now, oldest first: ended (finished
 * with Stop, or no new part for CUT_SHORT_AFTER_MS) with at least one part,
 * and either never written out or written out before more parts arrived.
 * Pending rows are included; working and failed ones are not (a failure is
 * retried by hand, so a broken engine is not hammered).
 */
export function dueRecordings(db: Database.Database, now: number = Date.now(), limit = 20): number[] {
  const staleBefore = new Date(now - CUT_SHORT_AFTER_MS).toISOString();
  const rows = db
    .prepare(
      `SELECT r.message_id FROM recordings r
         LEFT JOIN recording_transcripts t ON t.message_id = r.message_id
        WHERE r.parts > 0
          AND (r.state = 'done' OR COALESCE(r.last_part_at, r.started_at) < ?)
          AND (t.message_id IS NULL
               OR t.state = 'pending'
               OR (t.state = 'done' AND t.parts < r.parts))
        ORDER BY r.message_id ASC
        LIMIT ?`,
    )
    .all(staleBefore, limit) as Array<{ message_id: number }>;
  return rows.map((r) => r.message_id);
}

/** Marks a recording as waiting to be written out (creates or resets its row). */
export function requestTranscript(db: Database.Database, messageId: number): void {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO recording_transcripts (message_id, state, requested_at) VALUES (?, 'pending', ?)
       ON CONFLICT(message_id) DO UPDATE SET state = 'pending', error = NULL, requested_at = excluded.requested_at`,
  ).run(messageId, now);
}

/**
 * Takes a recording for writing out. Returns how many parts it has now (the
 * text will cover those), or null when it is not due any more (someone else
 * took it, it is still recording, or it has no sound).
 */
export function claimTranscript(db: Database.Database, messageId: number, engine: string): { parts: number } | null {
  let claimed: { parts: number } | null = null;
  db.transaction(() => {
    const rec = getRecordingRow(db, messageId);
    if (!rec || rec.parts === 0) return;
    const row = getTranscriptRow(db, messageId);
    if (row && row.state === "working") return;
    const now = new Date().toISOString();
    if (row) {
      db.prepare(
        `UPDATE recording_transcripts SET state = 'working', engine = ?, error = NULL, attempts = attempts + 1, started_at = ?
          WHERE message_id = ?`,
      ).run(engine, now, messageId);
    } else {
      db.prepare(
        `INSERT INTO recording_transcripts (message_id, state, engine, attempts, requested_at, started_at)
           VALUES (?, 'working', ?, 1, ?, ?)`,
      ).run(messageId, engine, now, now);
    }
    claimed = { parts: rec.parts };
  })();
  return claimed;
}

/** Stores what the engine heard. Replaces an earlier original only when the
 *  recording grew; corrections are kept either way. */
export function completeTranscript(db: Database.Database, messageId: number, text: string, parts: number): void {
  db.prepare(
    `UPDATE recording_transcripts SET state = 'done', text = ?, parts = ?, error = NULL, finished_at = ?
      WHERE message_id = ? AND state = 'working'`,
  ).run(text, parts, new Date().toISOString(), messageId);
}

/** Records a failure. The earlier text, if any, is not kept as current:
 *  the failure is what the operator needs to see. The sound is untouched. */
export function failTranscript(db: Database.Database, messageId: number, error: string): void {
  db.prepare(
    `UPDATE recording_transcripts SET state = 'failed', error = ?, finished_at = ?
      WHERE message_id = ? AND state = 'working'`,
  ).run(error.slice(0, 1000), new Date().toISOString(), messageId);
}

/** After a restart nothing is working any more: put those back in line. */
export function resetWorking(db: Database.Database): number {
  return db.prepare("UPDATE recording_transcripts SET state = 'pending' WHERE state = 'working'").run().changes;
}

/** Retry by hand. Refused while the recording is still running or has no sound. */
export function retryTranscript(db: Database.Database, messageId: number, now: number = Date.now()): void {
  const rec = getRecordingRow(db, messageId);
  if (!rec) throw new TranscriptError(404, "recording not found");
  if (rec.parts === 0) throw new TranscriptError(409, "nothing was recorded");
  const ended = rec.state === "done" || now - Date.parse(rec.last_part_at ?? rec.started_at) > CUT_SHORT_AFTER_MS;
  if (!ended) throw new TranscriptError(409, "the recording is still running");
  const row = getTranscriptRow(db, messageId);
  if (row?.state === "working") throw new TranscriptError(409, "it is being written out now");
  requestTranscript(db, messageId);
}

export const CORRECTION_MAX_CHARS = 100_000;

/**
 * Saves the operator's correction. The engine's text stays as it was; every
 * correction is kept, and the latest is what is shown and sent. Also written
 * to the item's audit log when the item is a Consus item (decision, survey
 * member). Returns false when the text is the same as what is shown now.
 */
export function correctTranscript(
  db: Database.Database,
  messageId: number,
  input: { text: string; author: string },
  now: number = Date.now(),
): boolean {
  const rec = getRecordingRow(db, messageId);
  if (!rec) throw new TranscriptError(404, "recording not found");
  const ended = rec.state === "done" || now - Date.parse(rec.last_part_at ?? rec.started_at) > CUT_SHORT_AFTER_MS;
  if (!ended) throw new TranscriptError(409, "the recording is still running");
  if (input.text.length > CORRECTION_MAX_CHARS) {
    throw new TranscriptError(400, `the text may be at most ${CORRECTION_MAX_CHARS} characters`);
  }
  const text = input.text.trim();
  const row = getTranscriptRow(db, messageId);
  const before = latestCorrection(db, messageId)?.text ?? (row?.state === "done" ? (row.text ?? "") : null);
  if (before !== null && before === text) return false;
  const at = new Date(now).toISOString();
  db.transaction(() => {
    db.prepare(
      "INSERT INTO recording_transcript_corrections (message_id, text, author, created_at) VALUES (?, ?, ?, ?)",
    ).run(messageId, text, input.author, at);
    const item = db
      .prepare(
        `SELECT t.item_id AS itemId FROM thread_messages m JOIN threads t ON t.id = m.thread_id
          WHERE m.id = ? AND EXISTS (SELECT 1 FROM items i WHERE i.id = t.item_id)`,
      )
      .get(messageId) as { itemId: string } | undefined;
    if (item) {
      db.prepare(
        "INSERT INTO audit_log (item_id, actor, field, old_value, new_value, timestamp) VALUES (?, ?, ?, ?, ?, ?)",
      ).run(item.itemId, input.author, `recording_text:${messageId}`, before, text, at);
    }
  })();
  return true;
}
