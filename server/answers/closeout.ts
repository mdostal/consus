import type Database from "better-sqlite3";
import { getAnswer, type AnswerChoice } from "./store.js";

/**
 * PANT-3301 (consus#234): the agent's side of an item. After acting, the
 * agent can say what the situation is now and mark the item done with what
 * happened. A done item asks nothing (no answer buttons, out of "needs an
 * answer") and stays readable with its whole conversation. Every change is
 * an audit_log row; repeating a call changes nothing.
 */

export interface ItemDone {
  at: string;
  by: string;
  outcome: string;
}

/** What an outbound event says about the item a thread is on. */
export interface EventItemInfo {
  title: string;
  status: string;
  /** The agent's latest situation, else the decision's own context. */
  situation: string | null;
  /** What happens if the operator agrees (proposal-style decisions). */
  then: string | null;
  answer: { choice: AnswerChoice | null; answeredAt: string | null; locked: boolean };
  done: ItemDone | null;
}

interface ItemCloseRow {
  id: string;
  title: string;
  status: string;
  decision_payload: string | null;
  situation: string | null;
  outcome: string | null;
  done_at: string | null;
  done_by: string | null;
}

function readRow(db: Database.Database, itemId: string): ItemCloseRow | undefined {
  return db
    .prepare("SELECT id, title, status, decision_payload, situation, outcome, done_at, done_by FROM items WHERE id = ?")
    .get(itemId) as ItemCloseRow | undefined;
}

function payloadField(payload: string | null, key: "context" | "then"): string | null {
  if (!payload) return null;
  try {
    const value = (JSON.parse(payload) as Record<string, unknown>)[key];
    return typeof value === "string" && value.trim() ? value : null;
  } catch {
    return null;
  }
}

/** The item behind a `decision` thread, or null for anything else. */
export function eventItemInfo(db: Database.Database, itemType: string, itemId: string): EventItemInfo | null {
  if (itemType !== "decision") return null;
  const row = readRow(db, itemId);
  if (!row) return null;
  const answer = getAnswer(db, itemId);
  return {
    title: row.title,
    status: row.status,
    situation: row.situation ?? payloadField(row.decision_payload, "context"),
    then: payloadField(row.decision_payload, "then"),
    answer: { choice: answer.choice, answeredAt: answer.answeredAt, locked: answer.locked },
    done: row.done_at ? { at: row.done_at, by: row.done_by ?? "", outcome: row.outcome ?? "" } : null,
  };
}

export class CloseoutError extends Error {
  constructor(
    readonly status: 400 | 404 | 409,
    message: string,
  ) {
    super(message);
  }
}

export const MAX_SITUATION_CHARS = 8000;

/** Replaces the situation shown on the item. Same text again is a no-op. */
export function updateSituation(db: Database.Database, itemId: string, situation: string, actor: string): boolean {
  const row = readRow(db, itemId);
  if (!row) throw new CloseoutError(404, "decision not found");
  const text = situation.trim();
  if (!text) throw new CloseoutError(400, "situation must not be empty");
  if (text.length > MAX_SITUATION_CHARS) throw new CloseoutError(400, `situation must be at most ${MAX_SITUATION_CHARS} characters`);
  if (row.situation === text) return false;
  const now = new Date().toISOString();
  db.transaction(() => {
    db.prepare("UPDATE items SET situation = ?, situation_at = ?, updated_at = ? WHERE id = ?").run(text, now, now, itemId);
    db.prepare(
      "INSERT INTO audit_log (item_id, actor, field, old_value, new_value, timestamp) VALUES (?, ?, 'situation', ?, ?, ?)",
    ).run(itemId, actor, row.situation, text, now);
  })();
  return true;
}

/**
 * Marks the item done with what happened. Sets status 'done' and decided_at
 * (so it leaves "needs an answer") and locks any answer, since the agent has
 * acted on it. Already done: nothing changes, so a repeated delivery never
 * closes it twice or rewrites the outcome.
 */
export function markDone(db: Database.Database, itemId: string, outcome: string, actor: string): boolean {
  const row = readRow(db, itemId);
  if (!row) throw new CloseoutError(404, "decision not found");
  const text = outcome.trim();
  if (!text) throw new CloseoutError(400, "outcome is required: say what happened");
  if (text.length > MAX_SITUATION_CHARS) throw new CloseoutError(400, `outcome must be at most ${MAX_SITUATION_CHARS} characters`);
  if (row.done_at) return false;
  const now = new Date().toISOString();
  let changed = false;
  db.transaction(() => {
    const info = db
      .prepare(
        `UPDATE items SET status = 'done', decided_at = COALESCE(decided_at, ?), outcome = ?, done_at = ?, done_by = ?, updated_at = ?
          WHERE id = ? AND done_at IS NULL`,
      )
      .run(now, text, now, actor, now, itemId);
    if (info.changes === 0) return;
    changed = true;
    db.prepare(
      "INSERT INTO audit_log (item_id, actor, field, old_value, new_value, timestamp) VALUES (?, ?, 'status', ?, 'done', ?)",
    ).run(itemId, actor, row.status, now);
    db.prepare(
      "INSERT INTO audit_log (item_id, actor, field, old_value, new_value, timestamp) VALUES (?, ?, 'outcome', NULL, ?, ?)",
    ).run(itemId, actor, text, now);
    // The agent acted on whatever the operator answered: lock it.
    const answer = db
      .prepare("SELECT choice FROM item_answers WHERE item_id = ? AND acted_at IS NULL")
      .get(itemId) as { choice: string } | undefined;
    if (answer) {
      db.prepare("UPDATE item_answers SET acted_at = ?, acted_by = ?, acted_note = ? WHERE item_id = ?").run(now, actor, text, itemId);
      db.prepare(
        "INSERT INTO audit_log (item_id, actor, field, old_value, new_value, timestamp) VALUES (?, ?, 'answer_acted', ?, ?, ?)",
      ).run(itemId, actor, answer.choice, text, now);
    }
  })();
  return changed;
}
