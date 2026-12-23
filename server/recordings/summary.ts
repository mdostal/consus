import type Database from "better-sqlite3";
import { getTranscriptSummary, type TranscriptSummary } from "../transcription/summary.js";

/**
 * PANT-3299 (consus#232): the read side of a voice message — what a thread
 * message says about its recording. Kept apart from the write side
 * (./store.ts) so server/threads/store.ts can include it without pulling in
 * storage.
 */

/** The browser is asked for a part about this often (MediaRecorder timeslice). */
export const PART_SECONDS = 5;
/** One part may be at most this big. At the 24 kbit/s the UI asks for, a
 *  5 s part is ~15 KB; this leaves room for browsers that ignore the bitrate. */
export const PART_MAX_BYTES = 1024 * 1024;
/** One recording may be at most this big: about 4.5 hours at 24 kbit/s. */
export const RECORDING_MAX_BYTES = 50 * 1024 * 1024;
/** A recording still running with no new part for this long was cut short
 *  (the tab closed, the machine slept). Everything saved until then plays. */
export const CUT_SHORT_AFTER_MS = cutShortAfterMs(process.env.CONSUS_RECORDING_CUT_SHORT_MS);

/** CONSUS_RECORDING_CUT_SHORT_MS overrides the 30 s default (the browser
 *  tests use a few seconds). It is never shorter than two parts. */
export function cutShortAfterMs(raw: string | undefined): number {
  const value = Number(raw);
  return raw && Number.isFinite(value) && value >= PART_SECONDS * 1000 + 1000 ? Math.floor(value) : 30_000;
}

/** Audio container types a recording may be stored as. The stored and
 *  served type is always one of these, chosen by the server. */
export const RECORDING_MIME_TYPES = ["audio/webm", "audio/ogg", "audio/mp4"] as const;
export type RecordingMime = (typeof RECORDING_MIME_TYPES)[number];

/** "audio/webm;codecs=opus" -> "audio/webm"; anything not allowed -> null. */
export function normalizeRecordingMime(mime: unknown): RecordingMime | null {
  if (typeof mime !== "string") return null;
  const base = mime.split(";")[0].trim().toLowerCase();
  return (RECORDING_MIME_TYPES as readonly string[]).includes(base) ? (base as RecordingMime) : null;
}

export type RecordingState = "recording" | "done" | "cut_short";

export interface RecordingSummary {
  /** recording: parts are still arriving. done: stopped with Stop and send.
   *  cut_short: ended without Stop (tab closed); what was saved plays. */
  state: RecordingState;
  /** True when the recording ended without Stop, whether or not it was
   *  sent afterwards. */
  cutShort: boolean;
  /** Whether the message has been sent to the agent yet. */
  sent: boolean;
  mime: RecordingMime;
  parts: number;
  bytes: number;
  /** Length in whole seconds: measured on Stop, else estimated from parts. */
  seconds: number;
  startedAt: string;
  lastPartAt: string | null;
  finishedAt: string | null;
  /** PANT-3300: the recording written out as text. Null while it is still
   *  recording; once it has ended, always present (state "off" when no
   *  speech-to-text engine is set up). */
  transcript: TranscriptSummary | null;
}

export interface RecordingRow {
  message_id: number;
  mime_type: RecordingMime;
  state: "recording" | "done";
  parts: number;
  bytes: number;
  duration_ms: number | null;
  cut_short: number;
  started_at: string;
  last_part_at: string | null;
  finished_at: string | null;
}

export function recordingAudioPath(messageId: number): string {
  return `/api/recordings/${messageId}/audio`;
}

export function getRecordingRow(db: Database.Database, messageId: number): RecordingRow | null {
  return (db.prepare("SELECT * FROM recordings WHERE message_id = ?").get(messageId) as RecordingRow | undefined) ?? null;
}

/** Whether a still-running recording has stopped sending parts. */
export function isStale(row: RecordingRow, now: number = Date.now()): boolean {
  if (row.state !== "recording") return false;
  const last = Date.parse(row.last_part_at ?? row.started_at);
  return now - last > CUT_SHORT_AFTER_MS;
}

export function summarize(
  row: RecordingRow,
  now: number = Date.now(),
  transcript: TranscriptSummary | null = null,
): RecordingSummary {
  const stale = isStale(row, now);
  return {
    state: row.state === "done" ? (row.cut_short ? "cut_short" : "done") : stale ? "cut_short" : "recording",
    cutShort: row.cut_short === 1 || stale,
    sent: row.state === "done",
    mime: row.mime_type,
    parts: row.parts,
    bytes: row.bytes,
    seconds: row.duration_ms != null ? Math.round(row.duration_ms / 1000) : row.parts * PART_SECONDS,
    startedAt: row.started_at,
    lastPartAt: row.last_part_at,
    finishedAt: row.finished_at,
    transcript,
  };
}

export function getRecordingSummary(db: Database.Database, messageId: number, now?: number): RecordingSummary | null {
  const row = getRecordingRow(db, messageId);
  if (!row) return null;
  const ended = row.state === "done" || isStale(row, now);
  return summarize(row, now, row.parts > 0 ? getTranscriptSummary(db, messageId, ended) : null);
}
