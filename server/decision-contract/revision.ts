import { createHash } from "node:crypto";
import type Database from "better-sqlite3";

/**
 * PANT-3683: a decision's `revision` — a hash over everything a person
 * answering it is shown, plus its state. It changes whenever the content
 * (title, body, payload, the agent's situation, survey, supporting material)
 * or the state (status, decided_at, done/outcome, the Agree/Disagree answer)
 * changes, and `updated_at` and the newest audit_log row fold in any other
 * write that bumps or records it. A caller
 * that read the decision passes it back as `expected_revision` on a verdict
 * and gets 409 if someone else got there first.
 *
 * Derived, never stored: no migration, and no writer can forget to bump it.
 * Classification (decision_type, triage_bucket) and needs_context_requested_at
 * are bookkeeping, not what the operator answers, so they stay out.
 */
export interface RevisionFields {
  id: string;
  title: string;
  status: string;
  source_body: string | null;
  decided_at: string | null;
  decision_payload: string | null;
  survey_id: string | null;
  situation?: string | null;
  outcome?: string | null;
  done_at?: string | null;
  done_by?: string | null;
  updated_at: string;
  answer_choice?: string | null;
  last_audit_id: number | null;
  supporting_material_count: number;
}

/**
 * PANT-919: how much supporting material (live attachments + artifact links)
 * an item carries. Soft-deleted attachments don't count. No ORDER BY inside,
 * so the " ORDER BY" splice points in routes/decisions.ts stay unambiguous.
 */
export const SUPPORTING_MATERIAL_COUNT_SQL =
  "((SELECT COUNT(*) FROM attachments a WHERE a.item_id = items.id AND a.deleted_at IS NULL) + " +
  "(SELECT COUNT(*) FROM artifact_links l WHERE l.item_id = items.id)) AS supporting_material_count";

/**
 * The item's newest audit_log row. Every verdict writes one, so two verdicts
 * recorded in the same millisecond (same decided_at and updated_at) still
 * give different revisions.
 */
export const LAST_AUDIT_ID_SQL = "(SELECT MAX(id) FROM audit_log g WHERE g.item_id = items.id) AS last_audit_id";

/** The SQL columns `RevisionFields` needs from `items`, besides SUPPORTING_MATERIAL_COUNT_SQL. */
export const REVISION_COLUMNS_SQL =
  "id, title, status, source_body, decided_at, decision_payload, survey_id, situation, outcome, done_at, done_by, updated_at, " +
  "(SELECT choice FROM item_answers a WHERE a.item_id = items.id) AS answer_choice, " +
  LAST_AUDIT_ID_SQL;

export function decisionRevision(row: RevisionFields): string {
  const parts = [
    row.id,
    row.title,
    row.status,
    row.source_body,
    row.decided_at,
    row.decision_payload,
    row.survey_id,
    row.situation ?? null,
    row.outcome ?? null,
    row.done_at ?? null,
    row.done_by ?? null,
    row.updated_at,
    row.answer_choice ?? null,
    row.last_audit_id,
    row.supporting_material_count,
  ];
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 16);
}

/** The current state of one item as a verdict's 409 reports it, or undefined if it doesn't exist. */
export function currentDecisionState(
  db: Database.Database,
  id: string,
):
  | { id: string; status: string; decided_at: string | null; revision: string; verdict: unknown }
  | undefined {
  const row = db
    .prepare(
`SELECT ${REVISION_COLUMNS_SQL}, ${SUPPORTING_MATERIAL_COUNT_SQL} FROM items WHERE id = ?`,
    )
    .get(id) as RevisionFields | undefined;
  if (!row) return undefined;
  const last = db
    .prepare("SELECT new_value FROM audit_log WHERE item_id = ? AND field = 'verdict' ORDER BY id DESC LIMIT 1")
    .get(id) as { new_value: string } | undefined;
  let verdict: unknown = null;
  if (last && row.decided_at !== null) {
    try {
      verdict = JSON.parse(last.new_value);
    } catch {
      verdict = null;
    }
  }
  return { id: row.id, status: row.status, decided_at: row.decided_at, revision: decisionRevision(row), verdict };
}
