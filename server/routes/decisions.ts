import type { FastifyInstance } from "fastify";
import type Database from "better-sqlite3";
import type {
  CbaPayload,
  ConceptSelectionPayload,
  DecisionPayload,
  EditProposalPayload,
  FeatureSelectionPayload,
  FreeTextPayload,
  RankingPayload,
  RatingPayload,
} from "../decision-contract/parser.js";
import { validateDocPointer, validateResearchSections } from "../decision-contract/parser.js";
import { closeOpenItems } from "../kb/store.js";
import { classifyItem } from "../decision-contract/classifier.js";
import { nativeContextCount } from "../decision-contract/supporting-material.js";
import { envEventsWebhookUrl } from "../webhooks/events.js";
import { requestNeedsContext } from "../webhooks/needs-context.js";
import { decisionCreatedNotification, envDecisionNotifyUrl, notifyDecision } from "../webhooks/decision-notify.js";
import { LAST_AUDIT_ID_SQL, SUPPORTING_MATERIAL_COUNT_SQL, currentDecisionState, decisionRevision } from "../decision-contract/revision.js";

export interface DecisionRoutesOptions {
  db: Database.Database;
  /** Outbound event webhook (server/webhooks/events.ts). When set (or CONSUS_EVENTS_WEBHOOK_URL
   *  is), creating a decision with no supporting material fires a one-time
   *  `consus.decision.needs_context` event. */
  eventsWebhookUrl?: string;
  /** Override the fetch implementation — used in tests to capture event calls. */
  fetch?: typeof globalThis.fetch;
  /** PANT-2953: operator notification webhook (server/webhooks/decision-notify.ts).
   *  When set (or CONSUS_DECISION_NOTIFY_WEBHOOK_URL is), every new decision
   *  fires one `consus.decision.created` POST. */
  decisionNotifyUrl?: string;
  /** Base URL for the link in that notification (CONSUS_PUBLIC_URL). Unset: the request's own host. */
  publicUrl?: string;
}

interface ItemRow {
  id: string;
  type: string;
  title: string;
  status: string;
  source_repo: string | null;
  source_body: string | null;
  created_at?: string;
  decided_at: string | null;
  decision_payload: string | null;
  decision_type: string | null;
  triage_bucket: string | null;
  source_branch: string | null;
  survey_id: string | null;
  needs_context_requested_at: string | null;
  /** PANT-3301: the situation as the agent last described it (replaces the
   *  payload's context on screen), and how the agent closed the item. */
  situation?: string | null;
  situation_at?: string | null;
  outcome?: string | null;
  done_at?: string | null;
  done_by?: string | null;
  supporting_material_count: number;
  /** PANT-3297: the operator's Agree / Disagree / Talk about it, if any. */
  answer_choice: "agree" | "disagree" | "talk" | null;
  /** Selected only to compute `revision` (PANT-3683); not returned. */
  updated_at?: string;
  last_audit_id?: number | null;
}

/**
 * PANT-919: supporting material is counted in the list query (see
 * SUPPORTING_MATERIAL_COUNT_SQL) so the web shell can flag a decision or survey
 * member that was shipped with no context at all, without an extra per-item
 * round trip. Native context in the payload (sourced research, a doc pointer)
 * is added on top by nativeContextCount — see supportingMaterialCount.
 */
/** Attachments + artifact links (SQL) plus sourced research and a doc pointer (payload). */
function supportingMaterialCount(sqlCount: number, payload: unknown): number {
  return sqlCount + nativeContextCount(payload);
}

interface CreateDecisionBody {
  id?: string;
  title?: string;
  source_repo?: string;
  decision_payload?:
    | DecisionPayload
    | FeatureSelectionPayload
    | EditProposalPayload
    | CbaPayload
    | FreeTextPayload
    | RatingPayload
    | RankingPayload
    | ConceptSelectionPayload;
  survey_id?: string;
}

interface EditContextBody {
  research?: unknown;
  doc?: unknown;
  context?: unknown;
  actor?: unknown;
}

interface CloseItemBody {
  reason?: unknown;
  actor?: unknown;
}

/** Structural validation only — this route stores what a caller supplies, it
 *  never composes a decision_payload itself. Returns the first problem found,
 *  or null when the payload is well-formed. */
function validateDecisionPayload(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") {
    return "decision_payload is required";
  }
  const p = payload as {
    version?: string;
    features?: unknown[];
    options?: Array<{ id?: string; option?: unknown; cost?: unknown; benefit?: unknown }>;
    recommended?: string;
    original?: unknown;
    proposed?: unknown;
    prompt?: unknown;
    then?: unknown;
    scale?: { min?: unknown; max?: unknown; labels?: unknown };
    items?: Array<{ id?: unknown; label?: unknown }>;
    concepts?: Array<{
      id?: unknown;
      name?: unknown;
      description?: unknown;
      preview?: { kind?: unknown; markup?: unknown };
    }>;
  };
  if (p.version === "dostal:proposal/v1") {
    if (typeof p.then !== "string" || !p.then.trim()) {
      return "decision_payload.then must be a non-empty string: what happens if the operator agrees";
    }
    return null;
  }
  if (p.version === "dostal:free-text/v1") {
    if (typeof p.prompt !== "string" || !p.prompt.trim()) {
      return "decision_payload.prompt must be a non-empty string";
    }
    return null;
  }
  if (p.version === "dostal:rating/v1") {
    if (typeof p.prompt !== "string" || !p.prompt.trim()) {
      return "decision_payload.prompt must be a non-empty string";
    }
    const scale = p.scale;
    if (!scale || typeof scale.min !== "number" || typeof scale.max !== "number" || scale.min >= scale.max) {
      return "decision_payload.scale must have numeric min/max with min less than max";
    }
    return null;
  }
  if (p.version === "dostal:ranking/v1") {
    if (typeof p.prompt !== "string" || !p.prompt.trim()) {
      return "decision_payload.prompt must be a non-empty string";
    }
    if (!Array.isArray(p.items) || p.items.length < 1) {
      return "decision_payload.items must have at least 1 entry";
    }
    const malformed = p.items.some((item) => typeof item.id !== "string" || typeof item.label !== "string");
    if (malformed) {
      return "decision_payload.items entries must each have id and label strings";
    }
    return null;
  }
  if (p.version === "dostal:concept-selection/v1") {
    if (!Array.isArray(p.concepts) || p.concepts.length < 1) {
      return "decision_payload.concepts must have at least 1 entry";
    }
    const malformed = p.concepts.some(
      (c) =>
        typeof c.id !== "string" ||
        !c.id ||
        typeof c.name !== "string" ||
        !c.name ||
        typeof c.description !== "string" ||
        !c.preview ||
        typeof c.preview !== "object" ||
        c.preview.kind !== "svg" ||
        typeof c.preview.markup !== "string",
    );
    if (malformed) {
      return "decision_payload.concepts entries must each have id, name, description, and a preview with kind \"svg\" and markup string";
    }
    return null;
  }
  if (p.version === "dostal:feature-selection/v1") {
    if (!Array.isArray(p.features) || p.features.length < 1) {
      return "decision_payload.features must have at least 1 entry";
    }
    return null;
  }
  if (p.version === "dostal:edit-proposal/v1") {
    if (typeof p.original !== "string" || typeof p.proposed !== "string") {
      return "decision_payload.original and decision_payload.proposed must both be strings";
    }
    return null;
  }
  if (p.version === "dostal:cba/v1") {
    if (!Array.isArray(p.options) || p.options.length < 1) {
      return "decision_payload.options must have at least 1 entry";
    }
    const malformed = p.options.some(
      (o) => typeof o.option !== "string" || typeof o.cost !== "string" || typeof o.benefit !== "string",
    );
    if (malformed) {
      return "decision_payload.options entries must each have option, cost, and benefit strings";
    }
    return null;
  }
  if (p.version !== "dostal:decision-request/v1") {
    return `decision_payload.version must be one of "dostal:decision-request/v1", "dostal:feature-selection/v1", "dostal:edit-proposal/v1", "dostal:cba/v1", "dostal:free-text/v1", "dostal:rating/v1", "dostal:ranking/v1", "dostal:concept-selection/v1", "dostal:proposal/v1"`;
  }
  if (!Array.isArray(p.options) || p.options.length < 2) {
    return "decision_payload.options must have at least 2 entries";
  }
  if (!p.options.some((o) => o.id === p.recommended)) {
    return "decision_payload.recommended must match one of decision_payload.options[].id";
  }
  return null;
}

/**
 * REQ-28: the "list decisions" endpoint an agent-harness (and the Consus
 * web shell) needs — purely local. Consus has no live external data source;
 * items land in the `items` table via the KB store or the propose-a-change
 * mechanism, not a background sync.
 *
 * By default returns only the *open* queue — every item carrying a
 * decision_payload that hasn't been decided yet (decided_at IS NULL, the
 * same amnesia-fix rule REQ-08's decide flow enforces so decided items
 * never resurface). Items with status 'closed' (an imported question ticket
 * closed upstream via POST /api/questions/:ticket/close) are excluded too.
 *
 * `?all=1` additionally returns already-decided items (decided_at NOT NULL) so
 * the shell can present a "Decided" section that stays reviewable.
 *
 * `?branch=<name>` (s2-branch-scoped-decisions) additionally restricts the
 * result to items whose source_branch exactly matches -- composes with
 * `?all=1` (an extra `AND source_branch = ?` appended to whichever base SQL
 * `all` already selected). When `branch` is absent, the base SQL strings
 * below are byte-identical to before this param existed -- no implicit
 * `source_branch IS NULL` filter is added, so today's unfiltered behavior
 * (every item matching the decision_payload/decided_at condition, regardless
 * of source_branch) is unchanged.
 *
 * `?survey=<id>` (s5-survey-grouping) further filters to items belonging to
 * a specific survey (survey_id = ?), ordered by created_at (the order they
 * joined it). Composes with `?all=1` and `?branch=`.
 */
export function registerDecisionRoutes(
  app: FastifyInstance,
  { db, eventsWebhookUrl, fetch: fetchImpl, decisionNotifyUrl, publicUrl }: DecisionRoutesOptions,
): void {
  app.get<{ Querystring: { all?: string; branch?: string; survey?: string } }>("/api/decisions", async (request) => {
    const includeDecided = request.query?.all === "1" || request.query?.all === "true";
    const branch = request.query?.branch;
    const survey = request.query?.survey;

    const baseSql = includeDecided
      ? `SELECT id, type, title, status, source_repo, source_body, created_at, decided_at, decision_payload, decision_type, triage_bucket, source_branch, survey_id, needs_context_requested_at, situation, situation_at, outcome, done_at, done_by, updated_at, ${SUPPORTING_MATERIAL_COUNT_SQL}, (SELECT choice FROM item_answers a WHERE a.item_id = items.id) AS answer_choice, ${LAST_AUDIT_ID_SQL} FROM items WHERE decision_payload IS NOT NULL ORDER BY (decided_at IS NULL) DESC, updated_at DESC, created_at ASC`
      : `SELECT id, type, title, status, source_repo, source_body, created_at, decided_at, decision_payload, decision_type, triage_bucket, source_branch, survey_id, needs_context_requested_at, situation, situation_at, outcome, done_at, done_by, updated_at, ${SUPPORTING_MATERIAL_COUNT_SQL}, (SELECT choice FROM item_answers a WHERE a.item_id = items.id) AS answer_choice, ${LAST_AUDIT_ID_SQL} FROM items WHERE decision_payload IS NOT NULL AND decided_at IS NULL AND status != 'closed' ORDER BY created_at ASC`;

    let sql = baseSql;
    const params: unknown[] = [];

    if (branch) {
      sql = sql.replace(" ORDER BY", " AND source_branch = ? ORDER BY");
      params.push(branch);
    }

    if (survey) {
      // A survey reads top to bottom in the order its members joined (an
      // imported ticket's question order), not by last activity (consus#211).
      sql = sql.replace(/ ORDER BY .*$/, " AND survey_id = ? ORDER BY created_at ASC, rowid ASC");
      params.push(survey);
    }

    const rows = (db.prepare(sql).all(...params) as ItemRow[]);

    return rows.map((row) => {
      // s1-wire-classifier-into-decisions-route: opportunistic backfill for
      // rows that predate this wiring (decision_type still null). Rows that
      // already carry a classification are returned as-is — no call, no
      // write, no reclassification on every list render.
      let decisionType = row.decision_type;
      let triageBucket = row.triage_bucket;
      if (decisionType === null) {
        const result = classifyItem(db, row.id);
        decisionType = result.decisionType;
        triageBucket = result.triageBucket;
      }

      const payload = row.decision_payload ? JSON.parse(row.decision_payload) : null;
      // PANT-3683: hashed over the raw row, before the payload is parsed.
      const { updated_at: updatedAt, last_audit_id: lastAuditId, ...rest } = row;
      const revision = decisionRevision({ ...row, updated_at: updatedAt as string, last_audit_id: lastAuditId ?? null });
      return {
        ...rest,
        revision,
        decision_type: decisionType,
        triage_bucket: triageBucket,
        decision_payload: payload,
        supporting_material_count: supportingMaterialCount(row.supporting_material_count, payload),
      };
    });
  });

  /**
   * s1-push-decision-endpoint: lets an outside agent/harness create a new
   * decision item — today's only other write paths (the KB store, the
   * propose-a-change mechanism) are Consus-internal. `id` is caller-supplied
   * and required, never server-generated: the calling agent is the one that
   * knows whether this is a genuinely new decision or the same one asked
   * twice, so a duplicate `id` is a 409, not a silent upsert.
   *
   * PANT-938: warn-only readiness. A decision with no supporting material is
   * still created, never blocked or hidden; with CONSUS_EVENTS_WEBHOOK_URL set it also
   * fires a one-time `consus.decision.needs_context` event (requestNeedsContext) that never
   * delays or fails this response.
   *
   * PANT-2953: with CONSUS_DECISION_NOTIFY_WEBHOOK_URL set, every new decision
   * also fires one `consus.decision.created` notification to the operator.
   */
  app.post<{ Body: CreateDecisionBody }>("/api/decisions", async (request, reply) => {
    const { id, title, source_repo: sourceRepo, decision_payload: decisionPayload, survey_id: surveyId } = request.body ?? {};

    if (!id) {
      return reply.code(400).send({ error: "id is required" });
    }
    if (!title) {
      return reply.code(400).send({ error: "title is required" });
    }
    const payloadError = validateDecisionPayload(decisionPayload);
    if (payloadError) {
      return reply.code(400).send({ error: payloadError });
    }

    const existing = db.prepare("SELECT id FROM items WHERE id = ?").get(id);
    if (existing) {
      return reply.code(409).send({ error: `item already exists: ${id}` });
    }

    if (surveyId) {
      const surveyExists = db.prepare("SELECT id FROM surveys WHERE id = ?").get(surveyId);
      if (!surveyExists) {
        return reply.code(400).send({ error: `survey not found: ${surveyId}` });
      }
    }

    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO items (id, type, title, status, source_repo, created_at, updated_at, decision_payload, survey_id)
       VALUES (?, 'decision_request', ?, 'open', ?, ?, ?, ?, ?)`,
    ).run(id, title, sourceRepo ?? null, now, now, JSON.stringify(decisionPayload), surveyId ?? null);

    classifyItem(db, id);

    const materialRow = db
      .prepare(`SELECT ${SUPPORTING_MATERIAL_COUNT_SQL} FROM items WHERE id = ?`)
      .get(id) as { supporting_material_count: number };
    const materialCount = supportingMaterialCount(materialRow.supporting_material_count, decisionPayload);
    const webhookUrl = eventsWebhookUrl ?? envEventsWebhookUrl();
    if (materialCount === 0 && webhookUrl) {
      requestNeedsContext(db, id, { webhookUrl, fetch: fetchImpl ?? globalThis.fetch });
    }

    // PANT-2953: tell the operator a decision is waiting. Never delays or fails this response.
    const notifyUrl = decisionNotifyUrl ?? envDecisionNotifyUrl();
    if (notifyUrl) {
      void notifyDecision(
        decisionCreatedNotification(
          { id, title, sourceRepo: sourceRepo ?? null, surveyId: surveyId ?? null },
          publicUrl ?? `${request.protocol}://${request.host}`,
        ),
        { webhookUrl: notifyUrl, fetch: fetchImpl ?? globalThis.fetch },
      );
    }

    const row = db
      .prepare(
        "SELECT id, type, title, status, source_repo, source_body, decided_at, decision_payload, decision_type, triage_bucket, survey_id, needs_context_requested_at, situation, situation_at, outcome, done_at, done_by FROM items WHERE id = ?",
      )
      .get(id) as ItemRow;

    return reply.code(201).send({
      ...row,
      revision: currentDecisionState(db, id)?.revision,
      decision_payload: row.decision_payload ? JSON.parse(row.decision_payload) : null,
      supporting_material_count: materialCount,
    });
  });

  /**
   * PANT-937: lets an agent fix or fill a decision's context after creation —
   * replaces whichever of `research`, `doc` and `context` the body carries in
   * decision_payload (`doc: null` removes the pointer). Only while the item is
   * unanswered: once a verdict has decided it (decided_at set) the context the
   * human answered against is frozen, so this is a 409. One audit_log row
   * (`field: "decision_context"`) records the edited fields before and after.
   */
  app.patch<{ Params: { id: string }; Body: EditContextBody }>(
    "/api/decisions/:id/context",
    async (request, reply) => {
      const { id } = request.params;
      const body = request.body ?? {};
      const { actor } = body;

      if (typeof actor !== "string" || !actor) {
        return reply.code(400).send({ error: "actor is required" });
      }
      const fields = (["research", "doc", "context"] as const).filter((f) => body[f] !== undefined);
      if (fields.length === 0) {
        return reply.code(400).send({ error: "at least one of research, doc, context is required" });
      }

      const item = db.prepare("SELECT decided_at, decision_payload FROM items WHERE id = ?").get(id) as
        | { decided_at: string | null; decision_payload: string | null }
        | undefined;
      if (!item || !item.decision_payload) {
        return reply.code(404).send({ error: `decision not found: ${id}` });
      }
      if (item.decided_at) {
        return reply.code(409).send({ error: "decision is already answered; its context can no longer be edited" });
      }

      const shapeError =
        (body.research !== undefined ? validateResearchSections(body.research) : null) ??
        (body.doc !== undefined && body.doc !== null ? validateDocPointer(body.doc) : null) ??
        (body.context !== undefined && typeof body.context !== "string" ? "context must be a string" : null);
      if (shapeError) {
        return reply.code(422).send({ error: shapeError });
      }

      const payload = JSON.parse(item.decision_payload) as Record<string, unknown>;
      const before: Record<string, unknown> = {};
      const after: Record<string, unknown> = {};
      for (const field of fields) {
        before[field] = payload[field] ?? null;
        after[field] = body[field];
        if (body[field] === null) delete payload[field];
        else payload[field] = body[field];
      }
      const payloadError = validateDecisionPayload(payload);
      if (payloadError) {
        return reply.code(422).send({ error: payloadError });
      }

      const now = new Date().toISOString();
      db.transaction(() => {
        db.prepare("UPDATE items SET decision_payload = ?, updated_at = ? WHERE id = ?").run(
          JSON.stringify(payload),
          now,
          id,
        );
        db.prepare(
          "INSERT INTO audit_log (item_id, actor, field, old_value, new_value, timestamp) VALUES (?, ?, ?, ?, ?, ?)",
        ).run(id, actor, "decision_context", JSON.stringify(before), JSON.stringify(after), now);
      })();

      const row = db
        .prepare(
          `SELECT id, type, title, status, source_repo, source_body, decided_at, decision_payload, decision_type, triage_bucket, source_branch, survey_id, needs_context_requested_at, situation, situation_at, outcome, done_at, done_by, ${SUPPORTING_MATERIAL_COUNT_SQL} FROM items WHERE id = ?`,
        )
        .get(id) as ItemRow;
      return reply.code(200).send({
        ...row,
        revision: currentDecisionState(db, id)?.revision,
        decision_payload: payload,
        supporting_material_count: supportingMaterialCount(row.supporting_material_count, payload),
      });
    },
  );

  /**
   * PANT-937: the generic close — what POST /api/questions/:ticket/close does
   * for imported question surveys, for any decision or survey. `:id` is an item
   * id (closes that one decision) or, failing that, a survey id (closes every
   * open member). Nothing is deleted; decided or already-closed items are left
   * alone, so a repeat call is a 200 no-op with `closed_item_ids: []`.
   */
  app.post<{ Params: { id: string }; Body: CloseItemBody }>("/api/items/:id/close", async (request, reply) => {
    const { id } = request.params;
    const { reason, actor } = request.body ?? {};

    if (typeof reason !== "string" || !reason.trim()) {
      return reply.code(400).send({ error: "reason is required" });
    }
    if (typeof actor !== "string" || !actor) {
      return reply.code(400).send({ error: "actor is required" });
    }

    let kind: "item" | "survey";
    let itemIds: string[];
    if (db.prepare("SELECT id FROM items WHERE id = ?").get(id)) {
      kind = "item";
      itemIds = [id];
    } else if (db.prepare("SELECT id FROM surveys WHERE id = ?").get(id)) {
      kind = "survey";
      itemIds = (
        db.prepare("SELECT id FROM items WHERE survey_id = ? ORDER BY created_at ASC").all(id) as Array<{ id: string }>
      ).map((r) => r.id);
    } else {
      return reply.code(404).send({ error: `no decision or survey with id: ${id}` });
    }

    const closedItemIds = closeOpenItems(db, itemIds, actor, `Closed: ${reason.trim()}`);
    return reply.code(200).send({ id, kind, closed_item_ids: closedItemIds });
  });
}

