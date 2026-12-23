import type Database from "better-sqlite3";

/**
 * PANT-3300 (consus#233): the read side of a recording's text — what a
 * thread message says about it. Kept free of storage and engines so
 * server/recordings/summary.ts can include it.
 */

/**
 *  - off: no speech-to-text engine is set up; the recording is not written out
 *  - pending: waiting for its turn
 *  - working: being written out now
 *  - done: written out (the text may be empty: nothing was heard)
 *  - failed: the engine failed; `error` says why. The sound is kept; retry by hand
 */
export type TranscriptState = "off" | "pending" | "working" | "done" | "failed";

export interface TranscriptSummary {
  state: TranscriptState;
  /** What to show: the latest correction, else what the engine heard. */
  text: string | null;
  /** What the engine heard, never changed by a correction. */
  original: string | null;
  /** True when the operator corrected the text. */
  corrected: boolean;
  correctedBy: string | null;
  correctedAt: string | null;
  engine: string | null;
  error: string | null;
  /** How many recording parts the original text covers. */
  parts: number;
  finishedAt: string | null;
}

export interface TranscriptRow {
  message_id: number;
  state: "pending" | "working" | "done" | "failed";
  engine: string | null;
  text: string | null;
  error: string | null;
  parts: number;
  attempts: number;
  requested_at: string;
  started_at: string | null;
  finished_at: string | null;
}

export interface CorrectionRow {
  id: number;
  message_id: number;
  text: string;
  author: string;
  created_at: string;
}

/** Whether this server has a speech-to-text engine. Set once by buildServer;
 *  only decides how a recording with no transcript row reads ("off" or
 *  "pending"). */
let engineAvailable = false;

export function setTranscriptionAvailable(available: boolean): void {
  engineAvailable = available;
}

export function isTranscriptionAvailable(): boolean {
  return engineAvailable;
}

export function getTranscriptRow(db: Database.Database, messageId: number): TranscriptRow | null {
  return (
    (db.prepare("SELECT * FROM recording_transcripts WHERE message_id = ?").get(messageId) as TranscriptRow | undefined) ??
    null
  );
}

export function latestCorrection(db: Database.Database, messageId: number): CorrectionRow | null {
  return (
    (db
      .prepare("SELECT * FROM recording_transcript_corrections WHERE message_id = ? ORDER BY id DESC LIMIT 1")
      .get(messageId) as CorrectionRow | undefined) ?? null
  );
}

/**
 * The text of a recording that has ended (finished, or cut short). A
 * recording still running has none yet: pass `ended` false and get null.
 */
export function getTranscriptSummary(db: Database.Database, messageId: number, ended: boolean): TranscriptSummary | null {
  const row = getTranscriptRow(db, messageId);
  const correction = latestCorrection(db, messageId);
  if (!row && !correction && !ended) return null;
  const state: TranscriptState = row ? row.state : engineAvailable ? "pending" : "off";
  const original = row?.state === "done" ? (row.text ?? "") : null;
  return {
    state,
    text: correction ? correction.text : original,
    original,
    corrected: correction !== null,
    correctedBy: correction?.author ?? null,
    correctedAt: correction?.created_at ?? null,
    engine: row?.engine ?? null,
    error: row?.state === "failed" ? row.error : null,
    parts: row?.parts ?? 0,
    finishedAt: row?.finished_at ?? null,
  };
}
