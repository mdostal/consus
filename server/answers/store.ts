import type Database from "better-sqlite3";

/**
 * PANT-3297 (consus#230): the operator's answer to a proposal-style decision
 * (dostal:proposal/v1). Agree and Disagree answer the item; Talk about it is
 * a saved state that keeps it open. None of them is a verdict: Agree approves
 * only what the proposal's `then` says. An answer can be changed until the
 * agent records that it acted on it; every change is an audit_log row.
 */
export type AnswerChoice = "agree" | "disagree" | "talk";

export const ANSWER_CHOICES: readonly AnswerChoice[] = ["agree", "disagree", "talk"];

export interface ItemAnswer {
  itemId: string;
  choice: AnswerChoice | null;
  actor: string | null;
  answeredAt: string | null;
  actedAt: string | null;
  actedBy: string | null;
  actedNote: string | null;
  /** True once the agent acted: the answer can no longer be changed. */
  locked: boolean;
}

interface AnswerRow {
  item_id: string;
  choice: AnswerChoice;
  actor: string;
  answered_at: string;
  acted_at: string | null;
  acted_by: string | null;
  acted_note: string | null;
}

export function isAnswerChoice(value: unknown): value is AnswerChoice {
  return typeof value === "string" && (ANSWER_CHOICES as readonly string[]).includes(value);
}

export function getAnswer(db: Database.Database, itemId: string): ItemAnswer {
  const row = db.prepare("SELECT * FROM item_answers WHERE item_id = ?").get(itemId) as AnswerRow | undefined;
  if (!row) {
    return { itemId, choice: null, actor: null, answeredAt: null, actedAt: null, actedBy: null, actedNote: null, locked: false };
  }
  return {
    itemId,
    choice: row.choice,
    actor: row.actor,
    answeredAt: row.answered_at,
    actedAt: row.acted_at,
    actedBy: row.acted_by,
    actedNote: row.acted_note,
    locked: row.acted_at !== null,
  };
}

export type SetAnswerResult =
  | { ok: true; answer: ItemAnswer; changed: boolean }
  | { ok: false; code: 409; error: string };

/**
 * Records (or clears, with `choice: null`) the operator's answer. Agree and
 * Disagree set the item's decided_at so it leaves "needs an answer"; Talk
 * about it and clearing reset decided_at so it stays open. The item's
 * `status` is left alone: done is for the agent to say.
 */
export function setAnswer(
  db: Database.Database,
  itemId: string,
  choice: AnswerChoice | null,
  actor: string,
): SetAnswerResult {
  const current = getAnswer(db, itemId);
  // PANT-3301: a done item asks nothing.
  const done = db.prepare("SELECT done_at FROM items WHERE id = ?").get(itemId) as { done_at: string | null } | undefined;
  if (done?.done_at) return { ok: false, code: 409, error: "this item is done, so it no longer takes an answer" };
  if (current.locked) {
    return { ok: false, code: 409, error: "the agent already acted on this answer, so it can no longer be changed" };
  }
  if (current.choice === choice) return { ok: true, answer: current, changed: false };

  const now = new Date().toISOString();
  db.transaction(() => {
    if (choice === null) {
      db.prepare("DELETE FROM item_answers WHERE item_id = ?").run(itemId);
    } else {
      db.prepare(
        `INSERT INTO item_answers (item_id, choice, actor, answered_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(item_id) DO UPDATE SET choice = excluded.choice, actor = excluded.actor, answered_at = excluded.answered_at`,
      ).run(itemId, choice, actor, now);
    }
    const answered = choice === "agree" || choice === "disagree";
    db.prepare("UPDATE items SET decided_at = ?, updated_at = ? WHERE id = ?").run(answered ? now : null, now, itemId);
    db.prepare(
      "INSERT INTO audit_log (item_id, actor, field, old_value, new_value, timestamp) VALUES (?, ?, 'answer', ?, ?, ?)",
    ).run(itemId, actor, current.choice, choice, now);
  })();
  return { ok: true, answer: getAnswer(db, itemId), changed: true };
}

export type MarkActedResult = { ok: true; answer: ItemAnswer; changed: boolean } | { ok: false; code: 409; error: string };

/**
 * The agent says it acted on the current answer. Locks the answer. Calling
 * it again is a no-op (a repeated delivery must not act twice).
 */
export function markActed(db: Database.Database, itemId: string, actor: string, note: string | null): MarkActedResult {
  const current = getAnswer(db, itemId);
  if (current.choice === null) return { ok: false, code: 409, error: "there is no answer to act on" };
  if (current.locked) return { ok: true, answer: current, changed: false };
  const now = new Date().toISOString();
  db.transaction(() => {
    db.prepare("UPDATE item_answers SET acted_at = ?, acted_by = ?, acted_note = ? WHERE item_id = ?").run(now, actor, note, itemId);
    db.prepare(
      "INSERT INTO audit_log (item_id, actor, field, old_value, new_value, timestamp) VALUES (?, ?, 'answer_acted', ?, ?, ?)",
    ).run(itemId, actor, current.choice, note, now);
  })();
  return { ok: true, answer: getAnswer(db, itemId), changed: true };
}

/* ---------------------------------------------------------------- */
/* Drafts: unsent conversation text, kept on the server              */
/* ---------------------------------------------------------------- */

export const MAX_DRAFT_BYTES = 64 * 1024;

export interface Draft {
  itemType: string;
  itemId: string;
  body: string;
  updatedAt: string | null;
}

export function getDraft(db: Database.Database, itemType: string, itemId: string): Draft {
  const row = db
    .prepare("SELECT body, updated_at FROM thread_drafts WHERE item_type = ? AND item_id = ?")
    .get(itemType, itemId) as { body: string; updated_at: string } | undefined;
  return { itemType, itemId, body: row?.body ?? "", updatedAt: row?.updated_at ?? null };
}

/** Saves the draft; empty (or whitespace-only) text deletes it. */
export function saveDraft(db: Database.Database, itemType: string, itemId: string, body: string): Draft {
  if (!body.trim()) {
    deleteDraft(db, itemType, itemId);
    return { itemType, itemId, body: "", updatedAt: null };
  }
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO thread_drafts (item_type, item_id, body, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(item_type, item_id) DO UPDATE SET body = excluded.body, updated_at = excluded.updated_at`,
  ).run(itemType, itemId, body, now);
  return { itemType, itemId, body, updatedAt: now };
}

export function deleteDraft(db: Database.Database, itemType: string, itemId: string): void {
  db.prepare("DELETE FROM thread_drafts WHERE item_type = ? AND item_id = ?").run(itemType, itemId);
}
