import type { FastifyInstance } from "fastify";
import type Database from "better-sqlite3";
import { verdictStatus, verdictSummary } from "../decision-contract/parser.js";
import type { Verdict } from "../decision-contract/parser.js";
import {
  deliverQuestionDeliveries,
  enqueueQuestionVerdict,
  getQuestionLink,
  questionAnswerFor,
  redeliverQuestionDeliveries,
} from "../webhooks/answer-delivery.js";
import { envEventsWebhookUrl, postEvent } from "../webhooks/events.js";
import { recordSyncFailure, recordSyncSuccess, safeRecord } from "../webhooks/sync-status.js";
import { markInboxSeen } from "../inbox/query.js";
import { DEFAULT_ACTOR } from "../lib/actor.js";
import { currentDecisionState } from "../decision-contract/revision.js";

export interface InteractionRoutesOptions {
  db: Database.Database;
  /** Outbound event webhook (server/webhooks/events.ts). When set (or
   *  CONSUS_EVENTS_WEBHOOK_URL is), a verdict on a question-linked item goes
   *  through the answer outbox and any other verdict fires a fire-and-forget
   *  `consus.decision.decided` event. */
  eventsWebhookUrl?: string;
  /** Override the fetch implementation — used in tests to capture webhook calls. */
  fetch?: typeof globalThis.fetch;
}

/**
 * The write side of the decision surface (companion to the read-only
 * /api/decisions and /api/items/:id/artifact-links routes): record a human
 * verdict on a decision, and read/post the comment thread on any item. All
 * additive — uses the existing items / audit_log / comments tables only.
 */
export function registerInteractionRoutes(
  app: FastifyInstance,
  { db, eventsWebhookUrl, fetch: fetchImpl }: InteractionRoutesOptions,
): void {
  // Comment thread for any item.
  app.get<{ Params: { id: string } }>("/api/items/:id/comments", async (request) => {
    const { id } = request.params;
    const rows = db
      .prepare("SELECT id, author, body, created_at AS createdAt FROM comments WHERE item_id = ? ORDER BY id ASC")
      .all(id);
    return rows;
  });

  app.post<{ Params: { id: string }; Body: { author?: string; body: string } }>(
    "/api/items/:id/comments",
    async (request, reply) => {
      const { id } = request.params;
      const { author, body } = request.body ?? ({} as { author?: string; body: string });
      if (!body || !body.trim()) return reply.code(400).send({ error: "body required" });
      const now = new Date().toISOString();
      const info = db
        .prepare("INSERT INTO comments (item_id, author, body, created_at) VALUES (?, ?, ?, ?)")
        .run(id, author ?? DEFAULT_ACTOR, body.trim(), now);
      // PANT-960: writing in a thread means it has been read — the operator's
      // own comment must not show up as a new reply in the inbox.
      markInboxSeen(db, id, now);
      return reply.code(201).send({ id: info.lastInsertRowid, author: author ?? DEFAULT_ACTOR, body: body.trim(), createdAt: now });
    },
  );

  // Record a verdict on a decision item.
  //
  // PANT-3683: two surfaces (the web shell, a call, an agent) must not
  // overwrite each other unnoticed. A verdict may name the `expected_revision`
  // it was given by GET /api/decisions; a decided item takes a new verdict only
  // with `replace: true`. Either refusal is a 409 carrying the current state.
  app.post<{
    Params: { id: string };
    Body: { verdict: Verdict; actor?: string; expected_revision?: string; replace?: boolean };
  }>(
    "/api/decisions/:id/verdict",
    async (request, reply) => {
      const { id } = request.params;
      const {
        verdict,
        actor,
        expected_revision: expectedRevision,
        replace,
      } = request.body ?? ({} as { verdict: Verdict; actor?: string; expected_revision?: string; replace?: boolean });
      if (!verdict || !verdict.kind) return reply.code(400).send({ error: "verdict required" });
      if (expectedRevision !== undefined && typeof expectedRevision !== "string") {
        return reply.code(400).send({ error: "expected_revision must be a string" });
      }
      if (replace !== undefined && typeof replace !== "boolean") {
        return reply.code(400).send({ error: "replace must be a boolean" });
      }

      const item = db
        .prepare("SELECT id, title, status, source_body, created_at AS createdAt FROM items WHERE id = ?")
        .get(id) as { id: string; title: string; status: string; source_body: string | null; createdAt: string } | undefined;
      if (!item) return reply.code(404).send({ error: "decision not found" });
      // Closed via POST /api/questions/:ticket/close — the upstream ticket is
      // gone, so there is nothing left to answer.
      if (item.status === "closed") return reply.code(409).send({ error: "decision is closed" });

      const now = new Date().toISOString();
      const nextStatus = verdictStatus(verdict);
      // Reject → reopen (clear decided_at); accept/choose/mix → decide.
      const decidedAt = verdict.kind === "rejected_iteration_requested" ? null : now;

      // A question-linked item's answer goes back to whoever imported it, so a verdict
      // with no meaningful answer for its payload (e.g. `accepted` on a
      // free-text question) is refused rather than recorded.
      const questionLink = getQuestionLink(db, id);
      if (questionLink && decidedAt !== null && questionAnswerFor(db, id, verdict) === null) {
        return reply.code(400).send({ error: `verdict "${verdict.kind}" has no answer for this question` });
      }
      const webhookUrl = eventsWebhookUrl ?? envEventsWebhookUrl();
      const doFetch = fetchImpl ?? globalThis.fetch;
      let deliveryIds: number[] = [];

      // The look and the write share one synchronous transaction, so no other
      // verdict can land between them.
      let conflict: { error: string; current: NonNullable<ReturnType<typeof currentDecisionState>> } | null = null;
      const tx = db.transaction(() => {
        const current = currentDecisionState(db, id);
        if (!current) return;
        if (expectedRevision !== undefined && expectedRevision !== current.revision) {
          conflict = { error: "decision has changed since it was read", current };
          return;
        }
        if (current.decided_at !== null && replace !== true) {
          conflict = { error: "decision is already decided; send replace: true to replace the verdict", current };
          return;
        }
        db.prepare("UPDATE items SET status = ?, decided_at = ?, updated_at = ? WHERE id = ?").run(
          nextStatus,
          decidedAt,
          now,
          id,
        );
        db.prepare(
          "INSERT INTO audit_log (item_id, actor, field, old_value, new_value, timestamp) VALUES (?, ?, ?, ?, ?, ?)",
        ).run(id, actor ?? DEFAULT_ACTOR, "verdict", item.status, JSON.stringify(verdict), now);
        db.prepare("INSERT INTO comments (item_id, author, body, created_at) VALUES (?, ?, ?, ?)").run(
          id,
          actor ?? DEFAULT_ACTOR,
          `Decision recorded: ${verdictSummary(verdict)}`,
          now,
        );
        markInboxSeen(db, id, now);
        // Question answers are written to the delivery outbox in the same
        // transaction as the verdict, so a failed POST is retried, never lost.
        if (questionLink && decidedAt !== null && webhookUrl) {
          deliveryIds = enqueueQuestionVerdict(db, id, verdict, actor ?? DEFAULT_ACTOR);
        }
      });
      tx();
      if (conflict) return reply.code(409).send(conflict);

      // Question-linked items go through the answer outbox; any other decision
      // fires one `consus.decision.decided` event. Neither delays the response:
      // verdict recording always succeeds regardless of webhook health.
      if (decidedAt !== null && webhookUrl) {
        if (questionLink) {
          deliverQuestionDeliveries(db, deliveryIds, { webhookUrl, fetch: doFetch }).catch((err: unknown) => {
            console.error("[interactions] question delivery failed", err);
          });
        } else {
          void postEvent(
            {
              type: "consus.decision.decided",
              version: 1,
              decisionId: id,
              title: item.title,
              ...(item.source_body ? { summary: item.source_body } : {}),
              decidedAt: now,
            },
            { webhookUrl, fetch: doFetch },
          ).then((sent) => {
            if (!sent.ok) console.error("[interactions] decision event failed", sent.error);
            safeRecord(() =>
              sent.ok
                ? recordSyncSuccess(db, "decision_push")
                : recordSyncFailure(db, "decision_push", `decision event failed: ${sent.error}`),
            );
          });
        }
      }

      return reply
        .code(200)
        .send({ ok: true, status: nextStatus, decided_at: decidedAt, revision: currentDecisionState(db, id)?.revision });
    },
  );

  // Retry every pending/failed question answer in the delivery outbox.
  app.post("/api/questions/redeliver", async (_request, reply) => {
    const webhookUrl = eventsWebhookUrl ?? envEventsWebhookUrl();
    if (!webhookUrl) return reply.code(409).send({ error: "CONSUS_EVENTS_WEBHOOK_URL is not configured" });
    const result = await redeliverQuestionDeliveries(db, { webhookUrl, fetch: fetchImpl ?? globalThis.fetch });
    const { remaining } = db
      .prepare("SELECT COUNT(*) AS remaining FROM question_deliveries WHERE status != 'delivered'")
      .get() as { remaining: number };
    return reply.code(200).send({ ...result, remaining });
  });
}
