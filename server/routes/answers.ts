import type { FastifyInstance } from "fastify";
import type Database from "better-sqlite3";
import { DEFAULT_ACTOR } from "../lib/actor.js";
import { markInboxSeen } from "../inbox/query.js";
import {
  addMessage,
  conversationThreadId,
  createThread,
  deliverMessage,
  getThread,
  validateItemType,
  type MessageAnswer,
} from "../threads/store.js";
import type { ThreadNotifier } from "../threads/notifier.js";
import type { ThreadBus } from "../threads/bus.js";
import { pendingAttachments } from "../threads/attachments.js";
import {
  MAX_DRAFT_BYTES,
  deleteDraft,
  getAnswer,
  getDraft,
  isAnswerChoice,
  markActed,
  saveDraft,
  setAnswer,
} from "../answers/store.js";

export interface AnswerRoutesOptions {
  db: Database.Database;
  /** PANT-3301: a changed answer is sent to the agent as a message on the
   *  item's conversation. Without a notifier, answers are only stored. */
  notifier?: ThreadNotifier;
  bus?: ThreadBus;
  publicUrl?: string;
}

const ANSWER_TEXT: Record<MessageAnswer, string> = {
  agree: "Agree",
  disagree: "Disagree",
  talk: "Talk about it",
  cleared: "Took back my answer",
};

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * PANT-3301: a changed answer rides the item's conversation as an operator
 * message, so the agent hears it like any other. Not awaited by callers: the
 * answer is saved whatever the agent's endpoint does; the message shows
 * sending, delivered or Retry live. PANT-3302 reuses it for an answer that
 * came from a Claude decide-together page.
 */
export function sendAnswerMessage(
  db: Database.Database,
  { notifier, bus }: { notifier: ThreadNotifier; bus?: ThreadBus },
  itemId: string,
  answer: MessageAnswer,
  who: string,
  baseUrl: string,
): void {
  const message = { role: "operator" as const, author: who, body: ANSWER_TEXT[answer], answer };
  let threadId = conversationThreadId(db, "decision", itemId);
  let messageId: number;
  if (threadId) {
    messageId = addMessage(db, threadId, message);
  } else {
    ({ threadId, messageId } = createThread(db, { itemType: "decision", itemId, anchor: null, ...message }));
  }
  const target = threadId;
  const publish = () => {
    const thread = getThread(db, target);
    if (thread) bus?.publish(thread);
  };
  publish();
  void deliverMessage(db, notifier, target, messageId, baseUrl).then(publish, publish);
}

/**
 * PANT-3297 (consus#230): Agree / Disagree / Talk about it on a decision, and
 * server-side drafts for an item's conversation. An answer is not a verdict:
 * it never changes the item's status and never fires
 * `consus.decision.decided`; it can be changed until the agent acts on it.
 */
export function registerAnswerRoutes(app: FastifyInstance, { db, notifier, bus, publicUrl }: AnswerRoutesOptions): void {
  const itemExists = (id: string) => Boolean(db.prepare("SELECT 1 FROM items WHERE id = ?").get(id));

  app.get<{ Params: { id: string } }>("/api/decisions/:id/answer", async (request, reply) => {
    const { id } = request.params;
    if (!itemExists(id)) return reply.code(404).send({ error: "decision not found" });
    return getAnswer(db, id);
  });

  app.put<{ Params: { id: string }; Body: { choice?: unknown; actor?: string } }>(
    "/api/decisions/:id/answer",
    async (request, reply) => {
      const { id } = request.params;
      const { choice, actor } = request.body ?? {};
      if (choice !== null && !isAnswerChoice(choice)) {
        return reply.code(400).send({ error: "choice must be one of agree, disagree, talk (or null to clear)" });
      }
      if (!itemExists(id)) return reply.code(404).send({ error: "decision not found" });
      const who = nonEmpty(actor) ? actor.trim() : DEFAULT_ACTOR;
      const result = setAnswer(db, id, choice, who);
      if (!result.ok) return reply.code(result.code).send({ error: result.error, answer: getAnswer(db, id) });
      if (result.changed) {
        markInboxSeen(db, id, new Date().toISOString());
        if (notifier) {
          sendAnswerMessage(db, { notifier, bus }, id, choice ?? "cleared", who, publicUrl ?? `${request.protocol}://${request.host}`);
        }
      }
      return result.answer;
    },
  );

  // Agent-facing: the agent acted on the operator's answer. Locks it.
  app.post<{ Params: { id: string }; Body: { author?: string; note?: string } }>(
    "/api/decisions/:id/answer/acted",
    async (request, reply) => {
      const { id } = request.params;
      const { author, note } = request.body ?? {};
      if (!nonEmpty(author)) return reply.code(400).send({ error: "author is required" });
      if (!itemExists(id)) return reply.code(404).send({ error: "decision not found" });
      const result = markActed(db, id, author.trim(), nonEmpty(note) ? note.trim() : null);
      if (!result.ok) return reply.code(result.code).send({ error: result.error });
      return result.answer;
    },
  );

  type DraftParams = { itemType: string; itemId: string };
  const badDraftTarget = (p: DraftParams): string | null => {
    if (!validateItemType(p.itemType)) return "itemType must be lowercase letters, digits, '-' or '_'";
    if (!nonEmpty(p.itemId)) return "itemId is required";
    return null;
  };

  app.get<{ Params: DraftParams }>("/api/drafts/:itemType/:itemId", async (request, reply) => {
    const bad = badDraftTarget(request.params);
    if (bad) return reply.code(400).send({ error: bad });
    const { itemType, itemId } = request.params;
    // PANT-3298: files added to the compose box and not sent yet come back
    // with the text.
    return { ...getDraft(db, itemType, itemId), files: pendingAttachments(db, itemType, itemId) };
  });

  app.put<{ Params: DraftParams; Body: { body?: unknown } }>("/api/drafts/:itemType/:itemId", async (request, reply) => {
    const bad = badDraftTarget(request.params);
    if (bad) return reply.code(400).send({ error: bad });
    const body = request.body?.body;
    if (typeof body !== "string") return reply.code(400).send({ error: "body must be a string" });
    if (Buffer.byteLength(body, "utf8") > MAX_DRAFT_BYTES) {
      return reply.code(413).send({ error: `draft is larger than ${MAX_DRAFT_BYTES} bytes` });
    }
    return saveDraft(db, request.params.itemType, request.params.itemId, body);
  });

  app.delete<{ Params: DraftParams }>("/api/drafts/:itemType/:itemId", async (request, reply) => {
    const bad = badDraftTarget(request.params);
    if (bad) return reply.code(400).send({ error: bad });
    deleteDraft(db, request.params.itemType, request.params.itemId);
    return reply.code(204).send();
  });
}
