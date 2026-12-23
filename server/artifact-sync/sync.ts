import { randomUUID } from "node:crypto";
import path from "node:path";
import type Database from "better-sqlite3";
import type { StorageAdapter } from "../storage/adapter.js";
import type { ThreadNotifier } from "../threads/notifier.js";
import type { ThreadBus } from "../threads/bus.js";
import { DEFAULT_ACTOR } from "../lib/actor.js";
import { markInboxSeen } from "../inbox/query.js";
import { getAnswer, setAnswer, type AnswerChoice } from "../answers/store.js";
import { sendAnswerMessage } from "../routes/answers.js";
import { EXTENSION_MIME_TYPES, MAX_FILE_SIZE } from "../routes/attachments.js";
import { MAX_MESSAGE_ATTACHMENTS, insertPendingAttachment } from "../threads/attachments.js";
import { addMessage, conversationThreadId, deliverMessage, getThread, listThreads } from "../threads/store.js";
import { addPart, finishRecording, RecordingError, startRecording } from "../recordings/store.js";
import { getRecordingRow, normalizeRecordingMime } from "../recordings/summary.js";
import type { TranscriptionQueue } from "../transcription/queue.js";
import { isTranscriptionAvailable } from "../transcription/summary.js";

/**
 * PANT-3302 (consus#235): the same item on a Claude decide-together page and
 * in Consus, in step.
 *
 * The page's `db` lives on claude.ai, which Consus cannot reach, so the sync
 * goes through an agent that can (Claude's artifact db tools):
 *
 *  - exportPage: the page's records for a decision or a survey, ready to
 *    `db_write`. The page's item id IS the Consus item id; a Consus message
 *    is `consus-<id>`, and a message that came from the page keeps the id it
 *    had there. So every record has one stable id on both sides.
 *  - importSnapshot: merges a `db_list` snapshot of the page (plus its files
 *    as base64) back into the same Consus item. Each page record is mapped
 *    once in artifact_sync_records, so importing the same snapshot twice
 *    adds nothing twice. Answers: the newer one wins, the older one stays in
 *    the audit log. Files and recordings are copied into Consus storage.
 *    What can't be read or copied is reported on the item.
 *
 * Nothing here calls claude.ai or any share API: the page stays private to
 * its owner, and its URL is kept only in Consus. Contract:
 * docs/agent-integration/artifact-sync.md.
 */

export type SyncTargetType = "decision" | "survey";

/** Who the page's messages are from, as Consus records them. */
export const PAGE_CLAUDE_AUTHOR = "claude (decide-together page)";
/** The author of a note Consus adds to the conversation about the sync. */
export const SYNC_NOTE_AUTHOR = "artifact-sync";

export class SyncError extends Error {
  constructor(
    readonly status: 400 | 404 | 422,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export function isArtifactUrl(value: unknown): value is string {
  return typeof value === "string" && value.length <= 2048 && /^https:\/\/\S+$/i.test(value);
}

interface ItemRow {
  id: string;
  title: string;
  status: string;
  decision_payload: string | null;
  done_at: string | null;
}

interface SyncTarget {
  type: SyncTargetType;
  id: string;
  /** The survey title, used as the page's group; "" for a single decision. */
  group: string;
  items: ItemRow[];
}

function resolveTarget(db: Database.Database, type: SyncTargetType, id: string): SyncTarget {
  if (type === "decision") {
    const item = db
      .prepare("SELECT id, title, status, decision_payload, done_at FROM items WHERE id = ? AND decision_payload IS NOT NULL")
      .get(id) as ItemRow | undefined;
    if (!item) throw new SyncError(404, "decision not found");
    return { type, id, group: "", items: [item] };
  }
  const survey = db.prepare("SELECT id, title FROM surveys WHERE id = ?").get(id) as { id: string; title: string } | undefined;
  if (!survey) throw new SyncError(404, "survey not found");
  const items = db
    .prepare(
      `SELECT id, title, status, decision_payload, done_at FROM items
        WHERE survey_id = ? AND decision_payload IS NOT NULL ORDER BY created_at ASC, id ASC`,
    )
    .all(id) as ItemRow[];
  return { type, id, group: survey.title, items };
}

function payloadOf(item: ItemRow): Record<string, unknown> {
  if (!item.decision_payload) return {};
  try {
    const parsed = JSON.parse(item.decision_payload) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function recordFor(
  db: Database.Database,
  artifact: string,
  kind: string,
  remoteId: string,
): { consus_id: string; remote_at: string | null } | undefined {
  return db
    .prepare("SELECT consus_id, remote_at FROM artifact_sync_records WHERE artifact = ? AND kind = ? AND remote_id = ?")
    .get(artifact, kind, remoteId) as { consus_id: string; remote_at: string | null } | undefined;
}

function remoteIdFor(db: Database.Database, artifact: string | null, kind: string, consusId: string): string | null {
  if (!artifact) return null;
  const row = db
    .prepare("SELECT remote_id FROM artifact_sync_records WHERE artifact = ? AND kind = ? AND consus_id = ?")
    .get(artifact, kind, consusId) as { remote_id: string } | undefined;
  return row?.remote_id ?? null;
}

function putRecord(
  db: Database.Database,
  input: { artifact: string; kind: string; remoteId: string; consusId: string; itemId: string; remoteAt: string | null },
): void {
  db.prepare(
    `INSERT INTO artifact_sync_records (artifact, kind, remote_id, consus_id, item_id, remote_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(artifact, kind, remote_id) DO UPDATE SET consus_id = excluded.consus_id, remote_at = excluded.remote_at`,
  ).run(input.artifact, input.kind, input.remoteId, input.consusId, input.itemId, input.remoteAt, new Date().toISOString());
}

// ---------------------------------------------------------------- export

export interface PageExport {
  target: { type: SyncTargetType; id: string };
  artifact: string | null;
  /** Page path -> record, each ready for `db_write`. */
  docs: Record<string, unknown>;
}

/**
 * The page's records for a decision or survey. With `artifact`, messages
 * that came from that page keep their page id, so writing the export back
 * overwrites them instead of adding copies.
 */
export function exportPage(
  db: Database.Database,
  type: SyncTargetType,
  id: string,
  artifact: string | null,
  baseUrl: string,
): PageExport {
  const target = resolveTarget(db, type, id);
  const docs: Record<string, unknown> = {};
  const base = baseUrl.replace(/\/+$/, "");
  target.items.forEach((item, order) => {
    const payload = payloadOf(item);
    const why = [str(payload.context), str(payload.prompt)].filter((s) => s.trim()).join("\n\n");
    const links = (
      db.prepare("SELECT url, label FROM artifact_links WHERE item_id = ? ORDER BY id ASC").all(item.id) as Array<{
        url: string;
        label: string | null;
      }>
    ).map((l) => ({ label: l.label ?? l.url, url: l.url }));
    docs[`items/${item.id}`] = {
      title: str(payload.title) || item.title,
      why,
      then: str(payload.then),
      group: target.group,
      order,
      links,
      kind: "chat",
      done: Boolean(item.done_at),
      closed: item.status === "closed",
    };
    const answer = getAnswer(db, item.id);
    if (answer.choice) docs[`answers/${item.id}`] = { choice: answer.choice, at: answer.answeredAt };

    for (const thread of listThreads(db, { itemType: "decision", itemId: item.id })) {
      for (const m of thread.messages) {
        // An answer sent as a message is already the page's answers/<id>.
        if (m.answer) continue;
        const mid = remoteIdFor(db, artifact, "message", String(m.id)) ?? `consus-${m.id}`;
        const doc: Record<string, unknown> = {
          item: item.id,
          from: m.role === "operator" ? "me" : "claude",
          at: m.createdAt,
          text: m.body || m.recording?.transcript?.text || "",
          // Consus files are not page assets: an agent that wants them on
          // the page fetches `url` and uploads it.
          files: m.attachments.map((a) => ({ id: `consus-file-${a.id}`, type: a.mimeType, name: a.fileName, url: `${base}${a.path}` })),
        };
        if (m.recording) {
          doc.audio = {
            mime: m.recording.mime,
            seconds: m.recording.seconds,
            parts: m.recording.parts,
            state: m.recording.state === "recording" ? "recording" : "done",
            url: `${base}/api/recordings/${m.id}/audio`,
          };
        }
        docs[`messages/${mid}`] = doc;
      }
    }
  });
  return { target: { type, id }, artifact, docs };
}

// ---------------------------------------------------------------- import

export interface SyncContext {
  db: Database.Database;
  storage: StorageAdapter;
  notifier?: ThreadNotifier;
  bus?: ThreadBus;
  transcription?: TranscriptionQueue | null;
  baseUrl: string;
}

export interface ImportInput {
  artifact: string;
  itemType: SyncTargetType;
  itemId: string;
  /** The page's db as `db_list` returns it: path -> record. */
  docs?: unknown;
  /** The page's files: asset id (the `/_blob/<id>` id) -> base64 bytes. */
  assets?: unknown;
  /** Set by an agent that could not read the page at all. */
  error?: unknown;
  actor?: string;
}

export interface ImportReport {
  artifact: string;
  target: { type: SyncTargetType; id: string };
  answers: {
    applied: Array<{ item: string; choice: AnswerChoice | null }>;
    /** The page's answer lost (older, or the item no longer takes one);
     *  it is kept in the item's audit log. */
    kept: Array<{ item: string; pageChoice: AnswerChoice | null; reason: string }>;
    unchanged: number;
  };
  messages: {
    added: Array<{ id: string; consusId: number }>;
    already: number;
    fromConsus: number;
    /** Not imported yet: send them again in a later sync. */
    pending: Array<{ id: string; reason: string }>;
  };
  /** Records ignored, and why. */
  skipped: Array<{ path: string; reason: string }>;
  /** What was reported on the item(s). */
  problems: string[];
}

const ANSWER_PATH = /^answers\/([^/]+)$/;
const MESSAGE_PATH = /^messages\/([^/]+)$/;
const PART_PATH = /^messages\/([^/]+)\/parts\/(\d+)$/;

interface PageFile {
  id: string;
  name: string;
  type: string;
}

interface PageMessage {
  mid: string;
  item: string;
  from: "me" | "claude";
  at: string;
  text: string;
  files: PageFile[];
  audio: { mime: string; seconds: number; parts: number; state: string } | null;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function validTime(value: unknown): value is string {
  return typeof value === "string" && !Number.isNaN(Date.parse(value));
}

function decodeBase64(raw: unknown): Buffer | null {
  if (typeof raw !== "string") return null;
  const data = raw.replace(/^data:[^,]*,/, "").replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/_-]*={0,2}$/.test(data)) return null;
  return Buffer.from(data, data.includes("-") || data.includes("_") ? "base64url" : "base64");
}

const TYPE_EXTENSION: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "application/pdf": ".pdf",
  "text/plain": ".txt",
  "text/markdown": ".md",
  "text/csv": ".csv",
  "application/json": ".json",
  "application/zip": ".zip",
};

/** The file name and type Consus stores, chosen from the name's extension
 *  (or, for a pasted screenshot with no extension, the page's type), under
 *  the same allowlist as every other attachment. */
function fileKind(file: PageFile): { fileName: string; mimeType: string } | null {
  let fileName = path.basename(file.name || "file").slice(0, 200) || "file";
  let ext = path.extname(fileName).toLowerCase();
  if (!EXTENSION_MIME_TYPES[ext]) {
    const guess = TYPE_EXTENSION[file.type.split(";")[0].trim().toLowerCase()];
    if (!guess || ext) return null;
    fileName += guess;
    ext = guess;
  }
  return { fileName, mimeType: EXTENSION_MIME_TYPES[ext] };
}

function parseMessage(mid: string, value: unknown): PageMessage | string {
  if (!isObject(value)) return "not a message record";
  if (typeof value.item !== "string" || !value.item) return "message has no item";
  if (value.from !== "me" && value.from !== "claude") return "message is not from me or claude";
  if (!validTime(value.at)) return "message has no readable time";
  if (value.text !== undefined && typeof value.text !== "string") return "message text is not text";
  const files: PageFile[] = [];
  if (value.files !== undefined) {
    if (!Array.isArray(value.files)) return "message files is not a list";
    for (const f of value.files) {
      if (!isObject(f) || typeof f.id !== "string" || !f.id) return "a message file has no id";
      files.push({ id: f.id, name: str(f.name), type: str(f.type) });
    }
  }
  let audio: PageMessage["audio"] = null;
  if (value.audio !== undefined && value.audio !== null) {
    const a = value.audio;
    if (!isObject(a) || typeof a.parts !== "number" || !Number.isInteger(a.parts) || a.parts < 0) {
      return "message audio is not readable";
    }
    audio = { mime: str(a.mime), seconds: typeof a.seconds === "number" ? a.seconds : 0, parts: a.parts, state: str(a.state) };
  }
  return { mid, item: value.item, from: value.from, at: value.at, text: (value.text as string | undefined) ?? "", files, audio };
}

/** The conversation thread of a decision (created empty when it has none). */
function ensureThread(db: Database.Database, itemId: string): string {
  const existing = conversationThreadId(db, "decision", itemId);
  if (existing) return existing;
  const id = randomUUID();
  const now = new Date().toISOString();
  db.prepare("INSERT INTO threads (id, item_type, item_id, anchor, created_at, updated_at) VALUES (?, ?, ?, NULL, ?, ?)").run(
    id,
    "decision",
    itemId,
    now,
    now,
  );
  return id;
}

/** When the answer last changed in Consus (a cleared answer has no row,
 *  so the audit log is the source). */
function consusAnswerAt(db: Database.Database, itemId: string): string | null {
  const row = db
    .prepare("SELECT MAX(timestamp) AS at FROM audit_log WHERE item_id = ? AND field = 'answer'")
    .get(itemId) as { at: string | null };
  return row.at ?? getAnswer(db, itemId).answeredAt;
}

function audit(db: Database.Database, itemId: string, actor: string, field: string, oldValue: string | null, newValue: string | null) {
  db.prepare("INSERT INTO audit_log (item_id, actor, field, old_value, new_value, timestamp) VALUES (?, ?, ?, ?, ?, ?)").run(
    itemId,
    actor,
    field,
    oldValue,
    newValue,
    new Date().toISOString(),
  );
}

function publish(ctx: SyncContext, threadId: string) {
  const thread = getThread(ctx.db, threadId);
  if (thread) ctx.bus?.publish(thread);
}

function deliver(ctx: SyncContext, threadId: string, messageId: number) {
  publish(ctx, threadId);
  if (!ctx.notifier) return;
  void deliverMessage(ctx.db, ctx.notifier, threadId, messageId, ctx.baseUrl).then(
    () => publish(ctx, threadId),
    () => publish(ctx, threadId),
  );
}

function touchSync(db: Database.Database, artifact: string, target: SyncTarget) {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO artifact_syncs (artifact, item_type, item_id, created_at, last_synced_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(artifact, item_type, item_id) DO UPDATE SET last_synced_at = excluded.last_synced_at`,
  ).run(artifact, target.type, target.id, now, now);
}

/**
 * Tells the operator on the item(s) what could not be read or copied: an
 * `artifact_sync_error` audit row and one note in the conversation. The
 * same report again (a re-sync of the same broken page) adds nothing.
 */
function reportProblems(db: Database.Database, ctx: SyncContext, artifact: string, target: SyncTarget, byItem: Map<string, string[]>) {
  const all = [...byItem.values()].flat();
  const summary = all.length ? all.join("\n") : null;
  const row = db
    .prepare("SELECT last_error FROM artifact_syncs WHERE artifact = ? AND item_type = ? AND item_id = ?")
    .get(artifact, target.type, target.id) as { last_error: string | null } | undefined;
  if ((row?.last_error ?? null) === summary) return;
  db.prepare("UPDATE artifact_syncs SET last_error = ?, last_error_at = ? WHERE artifact = ? AND item_type = ? AND item_id = ?").run(
    summary,
    summary ? new Date().toISOString() : null,
    artifact,
    target.type,
    target.id,
  );
  for (const [itemId, problems] of byItem) {
    if (!problems.length) continue;
    const body = `From the Claude page (${artifact}):\n${problems.map((p) => `- ${p}`).join("\n")}`;
    db.transaction(() => {
      audit(db, itemId, SYNC_NOTE_AUTHOR, "artifact_sync_error", null, problems.join("\n"));
      const threadId = ensureThread(db, itemId);
      addMessage(db, threadId, { role: "agent", author: SYNC_NOTE_AUTHOR, body });
    })();
    const threadId = conversationThreadId(db, "decision", itemId);
    if (threadId) publish(ctx, threadId);
  }
}

/** Merges a snapshot of a decide-together page into its Consus item(s). */
export async function importSnapshot(ctx: SyncContext, input: ImportInput): Promise<ImportReport> {
  const { db } = ctx;
  const target = resolveTarget(db, input.itemType, input.itemId);
  const artifact = input.artifact;
  const actor = input.actor?.trim() || DEFAULT_ACTOR;
  const report: ImportReport = {
    artifact,
    target: { type: target.type, id: target.id },
    answers: { applied: [], kept: [], unchanged: 0 },
    messages: { added: [], already: 0, fromConsus: 0, pending: [] },
    skipped: [],
    problems: [],
  };
  const itemIds = new Set(target.items.map((i) => i.id));
  const problems = new Map<string, string[]>();
  const problem = (itemId: string | null, text: string) => {
    report.problems.push(text);
    for (const id of itemId && itemIds.has(itemId) ? [itemId] : [...itemIds]) {
      problems.set(id, [...(problems.get(id) ?? []), text]);
    }
  };
  touchSync(db, artifact, target);

  if (input.error !== undefined && input.error !== null) {
    const why = typeof input.error === "string" && input.error.trim() ? input.error.trim().slice(0, 1000) : "no reason given";
    problem(null, `the page could not be read: ${why}`);
    reportProblems(db, ctx, artifact, target, problems);
    return report;
  }
  if (!isObject(input.docs)) {
    problem(null, "the page could not be read: the snapshot is not a set of records");
    reportProblems(db, ctx, artifact, target, problems);
    throw new SyncError(422, "docs must be an object of page path -> record", { report });
  }
  const assets = isObject(input.assets) ? input.assets : {};

  // Sort the snapshot into answers, messages and recording parts.
  const answers: Array<{ item: string; value: unknown }> = [];
  const messages: PageMessage[] = [];
  const parts = new Map<string, Map<number, unknown>>();
  for (const [p, value] of Object.entries(input.docs)) {
    let m: RegExpExecArray | null;
    if ((m = PART_PATH.exec(p))) {
      const byN = parts.get(m[1]) ?? new Map<number, unknown>();
      byN.set(Number(m[2]), value);
      parts.set(m[1], byN);
    } else if ((m = ANSWER_PATH.exec(p))) {
      answers.push({ item: m[1], value });
    } else if ((m = MESSAGE_PATH.exec(p))) {
      const parsed = parseMessage(m[1], value);
      if (typeof parsed === "string") {
        report.skipped.push({ path: p, reason: parsed });
        problem(null, `a message could not be read (${p}): ${parsed}`);
      } else {
        messages.push(parsed);
      }
    } else if (!/^(items|drafts)\//.test(p)) {
      report.skipped.push({ path: p, reason: "not a record Consus syncs" });
    }
  }

  // Answers: the newer one wins; the older one stays in the audit log.
  for (const { item, value } of answers) {
    const p = `answers/${item}`;
    if (!itemIds.has(item)) {
      report.skipped.push({ path: p, reason: "not an item of this decision or survey" });
      continue;
    }
    if (!isObject(value) || !validTime(value.at) || !["agree", "disagree", "talk", ""].includes(value.choice as string)) {
      report.skipped.push({ path: p, reason: "answer is not readable" });
      problem(item, `the answer could not be read (${p})`);
      continue;
    }
    const pageChoice = ((value.choice as string) || null) as AnswerChoice | null;
    const pageAt = value.at;
    const seen = recordFor(db, artifact, "answer", item);
    if (seen && seen.remote_at === pageAt) {
      report.answers.unchanged += 1;
      continue;
    }
    const current = getAnswer(db, item);
    const consusAt = consusAnswerAt(db, item);
    const pageNewer = !consusAt || Date.parse(pageAt) > Date.parse(consusAt);
    const pageLabel = `${pageChoice ?? "cleared"} at ${pageAt} (Claude page)`;
    if (pageChoice === current.choice) {
      report.answers.unchanged += 1;
    } else if (!pageNewer) {
      audit(db, item, actor, "answer_artifact_older", pageLabel, `${current.choice ?? "cleared"} at ${consusAt} kept`);
      report.answers.kept.push({ item, pageChoice, reason: "the answer in Consus is newer" });
    } else {
      const result = setAnswer(db, item, pageChoice, actor);
      if (!result.ok) {
        audit(db, item, actor, "answer_artifact_refused", pageLabel, result.error);
        report.answers.kept.push({ item, pageChoice, reason: result.error });
        problem(item, `the answer "${pageChoice ?? "cleared"}" was not applied: ${result.error}`);
      } else {
        report.answers.applied.push({ item, choice: pageChoice });
        if (result.changed) {
          markInboxSeen(db, item, new Date().toISOString());
          if (ctx.notifier) sendAnswerMessage(db, { notifier: ctx.notifier, bus: ctx.bus }, item, pageChoice ?? "cleared", actor, ctx.baseUrl);
        }
      }
    }
    putRecord(db, { artifact, kind: "answer", remoteId: item, consusId: item, itemId: item, remoteAt: pageAt });
  }

  // Messages, oldest first, so the conversation reads in the page's order.
  messages.sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.mid.localeCompare(b.mid));
  for (const msg of messages) {
    if (msg.mid.startsWith("consus-")) {
      report.messages.fromConsus += 1;
      continue;
    }
    if (!itemIds.has(msg.item)) {
      report.skipped.push({ path: `messages/${msg.mid}`, reason: "not an item of this decision or survey" });
      continue;
    }
    const seen = recordFor(db, artifact, "message", msg.mid);
    if (seen) {
      // A recording copied part-way by an interrupted sync is finished now.
      const row = getRecordingRow(db, Number(seen.consus_id));
      if (row?.state === "recording" && msg.audio) {
        const outcome = await copyRecording(ctx, Number(seen.consus_id), msg, parts.get(msg.mid));
        if (outcome) report.messages.pending.push({ id: msg.mid, reason: outcome });
      }
      report.messages.already += 1;
      continue;
    }
    const outcome = await importMessage(ctx, artifact, msg, parts.get(msg.mid), assets, actor, (text) => problem(msg.item, text));
    if (typeof outcome === "number") report.messages.added.push({ id: msg.mid, consusId: outcome });
    else if (outcome === "already") report.messages.already += 1;
    else report.messages.pending.push({ id: msg.mid, reason: outcome });
  }

  reportProblems(db, ctx, artifact, target, problems);
  return report;
}

/**
 * One page message into the item's conversation. Returns the Consus message
 * id, "already" when a concurrent sync got there first, or why it waits.
 */
async function importMessage(
  ctx: SyncContext,
  artifact: string,
  msg: PageMessage,
  msgParts: Map<number, unknown> | undefined,
  assets: Record<string, unknown>,
  actor: string,
  problem: (text: string) => void,
): Promise<number | "already" | string> {
  const { db, storage } = ctx;
  if (msg.audio && msg.audio.state !== "done") return "still recording on the page";
  if (msg.audio && msg.from !== "me") return "a recording not from the operator";

  // Check everything is here before copying anything.
  const files: Array<{ fileName: string; mimeType: string; data: Buffer }> = [];
  const notCopied: string[] = [];
  for (const f of msg.files.slice(0, MAX_MESSAGE_ATTACHMENTS)) {
    const raw = assets[f.id];
    if (raw === undefined) return `file ${f.name || f.id} is not in the snapshot's assets`;
    const data = decodeBase64(raw);
    const kind = fileKind(f);
    if (!data || data.length === 0) notCopied.push(`${f.name || f.id} (could not be read)`);
    else if (!kind) notCopied.push(`${f.name || f.id} (Consus does not take this type of file)`);
    else if (data.length > MAX_FILE_SIZE) notCopied.push(`${f.name || f.id} (larger than ${MAX_FILE_SIZE / 1024 / 1024} MB)`);
    else files.push({ ...kind, data });
  }
  for (const f of msg.files.slice(MAX_MESSAGE_ATTACHMENTS)) notCopied.push(`${f.name || f.id} (more than ${MAX_MESSAGE_ATTACHMENTS} files on one message)`);

  let mime = null as ReturnType<typeof normalizeRecordingMime>;
  if (msg.audio) {
    mime = normalizeRecordingMime(msg.audio.mime);
    if (msg.audio.parts === 0) {
      notCopied.push("the recording (it has no parts)");
    } else if (!mime) {
      notCopied.push(`the recording (Consus does not take ${msg.audio.mime || "this type of audio"})`);
    } else {
      for (let n = 0; n < msg.audio.parts; n++) {
        if (!msgParts?.has(n)) return `recording part ${n} is not in the snapshot`;
      }
    }
  }
  const recording = msg.audio && mime && msg.audio.parts > 0 ? mime : null;
  if (!msg.text.trim() && !files.length && !recording && !notCopied.length) return "the message is empty";

  const stored: string[] = [];
  for (const f of files) {
    stored.push(await storage.upload(new File([new Uint8Array(f.data)], f.fileName, { type: f.mimeType }), { name: f.fileName, type: f.mimeType, size: f.data.length }));
  }
  const role = msg.from === "me" ? ("operator" as const) : ("agent" as const);
  const author = role === "operator" ? actor : PAGE_CLAUDE_AUTHOR;

  let created: { threadId: string; messageId: number } | null = null;
  db.transaction(() => {
    if (recordFor(db, artifact, "message", msg.mid)) return;
    const attachmentIds = stored.map((id, i) => {
      insertPendingAttachment(db, {
        id,
        itemType: "decision",
        itemId: msg.item,
        fileName: files[i].fileName,
        mimeType: files[i].mimeType,
        size: files[i].data.length,
        actor: author,
      });
      return id;
    });
    if (recording) {
      const started = startRecording(db, { itemType: "decision", itemId: msg.item, author, mime: recording });
      db.prepare("UPDATE thread_messages SET body = ? WHERE id = ?").run(msg.text, started.messageId);
      if (attachmentIds.length) {
        const claim = db.prepare("UPDATE attachments SET thread_message_id = ? WHERE id = ?");
        for (const id of attachmentIds) claim.run(started.messageId, id);
      }
      created = started;
    } else {
      const threadId = ensureThread(db, msg.item);
      // A message held back (role operator) is sent below, once stored.
      const messageId = addMessage(db, threadId, { role, author, body: msg.text, attachmentIds });
      created = { threadId, messageId };
    }
    putRecord(db, {
      artifact,
      kind: "message",
      remoteId: msg.mid,
      consusId: String(created.messageId),
      itemId: msg.item,
      remoteAt: msg.at,
    });
  })();
  if (!created) {
    for (const id of stored) await storage.delete(id);
    return "already";
  }
  const { threadId, messageId } = created as { threadId: string; messageId: number };
  for (const what of notCopied) problem(`a message's ${what} was not copied; the rest of the message was`);

  if (recording) {
    const waiting = await copyRecording(ctx, messageId, msg, msgParts);
    if (waiting) problem(`a recording was not copied in full: ${waiting}`);
    publish(ctx, threadId);
  } else if (role === "operator") {
    deliver(ctx, threadId, messageId);
  } else {
    publish(ctx, threadId);
  }
  return messageId;
}

/**
 * Copies a page recording's parts into a Consus recording and finishes it,
 * so it is sent (or written out first) like one made in Consus. Returns null
 * when done, else what went wrong. Safe to call again: parts already stored
 * are skipped.
 */
async function copyRecording(
  ctx: SyncContext,
  messageId: number,
  msg: PageMessage,
  msgParts: Map<number, unknown> | undefined,
): Promise<string | null> {
  const audio = msg.audio;
  if (!audio) return null;
  try {
    for (let n = 0; n < audio.parts; n++) {
      const doc = msgParts?.get(n);
      const data = decodeBase64(isObject(doc) ? doc.data : undefined);
      if (!data || data.length === 0) return `part ${n} could not be read`;
      await addPart(ctx.db, ctx.storage, messageId, n, data);
    }
    const holdForText = Boolean(ctx.transcription) && isTranscriptionAvailable();
    const { sendNow } = finishRecording(ctx.db, messageId, {
      parts: audio.parts,
      durationMs: audio.seconds > 0 ? audio.seconds * 1000 : null,
      holdForText,
    });
    const threadId = conversationThreadId(ctx.db, "decision", msg.item);
    const row = ctx.db.prepare("SELECT thread_id FROM thread_messages WHERE id = ?").get(messageId) as { thread_id: string } | undefined;
    if (sendNow && row) deliver(ctx, row.thread_id, messageId);
    else if (threadId) publish(ctx, threadId);
    ctx.transcription?.kick();
    return null;
  } catch (error) {
    if (error instanceof RecordingError) return error.message;
    throw error;
  }
}
