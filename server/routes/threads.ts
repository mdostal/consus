import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ServerResponse } from "node:http";
import type Database from "better-sqlite3";
import { ThreadBus } from "../threads/bus.js";
import type { ThreadNotifier } from "../threads/notifier.js";
import { DEFAULT_ACTOR } from "../lib/actor.js";
import { deleteDraft } from "../answers/store.js";
import {
  addMessage,
  anchorError,
  createThread,
  deliverMessage,
  getThread,
  lastFailedOperatorMessage,
  listThreads,
  validateItemType,
  withAttachmentUrls,
  type Thread,
  type ThreadAnchor,
} from "../threads/store.js";
import { AttachmentClaimError, attachmentIdsError } from "../threads/attachments.js";

export interface ThreadRoutesOptions {
  db: Database.Database;
  notifier: ThreadNotifier;
  /** Base URL written into each outbound event's replyUrl. Falls back to the
   *  request's own protocol + host when unset (CONSUS_PUBLIC_URL). */
  publicUrl?: string;
  bus?: ThreadBus;
}

// Matches every other write path: one local operator.
const DEFAULT_OPERATOR = DEFAULT_ACTOR;

interface CreateThreadBody {
  itemType?: string;
  itemId?: string;
  anchor?: ThreadAnchor | null;
  author?: string;
  body?: string;
  /** PANT-3298: pending files of this conversation to send with it. */
  attachmentIds?: unknown;
}

interface ReplyBody {
  author?: string;
  body?: string;
  proposalId?: string;
  proposalUrl?: string;
}

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Agent-answerable comment threads (PANT-962). The operator writes through
 * POST /api/threads and /api/threads/:id/messages, each of which sends one
 * outbound event; an agent answers through POST /api/threads/:id/replies.
 * GET /api/threads/stream pushes every change to the UI over SSE.
 * Contract: docs/agent-integration/threads.md.
 */
export function registerThreadRoutes(app: FastifyInstance, { db, notifier, publicUrl, bus = new ThreadBus() }: ThreadRoutesOptions): void {
  const baseUrlFor = (request: FastifyRequest) => publicUrl ?? `${request.protocol}://${request.host}`;

  // Every thread that leaves the server carries an absolute URL per file
  // (PANT-3298), so an agent reading any response can fetch them.
  function publish(request: FastifyRequest, threadId: string): Thread | null {
    const thread = getThread(db, threadId);
    if (!thread) return null;
    const out = withAttachmentUrls(thread, baseUrlFor(request));
    bus.publish(out);
    return out;
  }

  async function sendOut(request: FastifyRequest, threadId: string, messageId: number): Promise<Thread | null> {
    // Publish the pending state first so an open UI shows "sending" at once.
    publish(request, threadId);
    await deliverMessage(db, notifier, threadId, messageId, baseUrlFor(request));
    return publish(request, threadId);
  }

  /** A message needs text, files, or both. */
  function messageError(itemType: string, itemId: string, body: unknown, attachmentIds: unknown): string | null {
    const badFiles = attachmentIdsError(db, itemType, itemId, attachmentIds);
    if (badFiles) return badFiles;
    const hasFiles = Array.isArray(attachmentIds) && attachmentIds.length > 0;
    if (!nonEmpty(body) && !hasFiles) return "body is required";
    if (body !== undefined && body !== null && typeof body !== "string") return "body must be a string";
    return null;
  }

  app.get<{ Querystring: { itemType?: string; itemId?: string } }>("/api/threads", async (request) => {
    const { itemType, itemId } = request.query;
    const baseUrl = baseUrlFor(request);
    return listThreads(db, { itemType, itemId }).map((t) => withAttachmentUrls(t, baseUrl));
  });

  // Registered before /api/threads/:id so "stream" is never read as an id.
  const streams = new Set<ServerResponse>();
  app.get<{ Querystring: { itemType?: string; itemId?: string } }>("/api/threads/stream", (request, reply) => {
    const { itemType, itemId } = request.query;
    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    raw.write("retry: 3000\n\n");
    const unsubscribe = bus.subscribe((thread) => {
      if (itemType && thread.itemType !== itemType) return;
      if (itemId && thread.itemId !== itemId) return;
      raw.write(`event: thread\ndata: ${JSON.stringify(thread)}\n\n`);
    });
    streams.add(raw);
    const cleanup = () => {
      unsubscribe();
      streams.delete(raw);
    };
    request.raw.on("close", cleanup);
    raw.on("close", cleanup);
  });
  // Open SSE responses would otherwise hold app.close() open forever.
  app.addHook("preClose", async () => {
    for (const raw of streams) raw.end();
    streams.clear();
  });

  app.get<{ Params: { id: string } }>("/api/threads/:id", async (request, reply) => {
    const thread = getThread(db, request.params.id);
    if (!thread) return reply.code(404).send({ error: "thread not found" });
    return withAttachmentUrls(thread, baseUrlFor(request));
  });

  app.post<{ Body: CreateThreadBody }>("/api/threads", async (request, reply) => {
    const { itemType, itemId, anchor, author, body, attachmentIds } = request.body ?? {};
    if (!validateItemType(itemType)) {
      return reply.code(400).send({ error: "itemType is required: lowercase letters, digits, '-' or '_'" });
    }
    if (!nonEmpty(itemId)) return reply.code(400).send({ error: "itemId is required" });
    const bad = messageError(itemType, itemId, body, attachmentIds);
    if (bad) return reply.code(400).send({ error: bad });
    const badAnchor = anchorError(anchor);
    if (badAnchor) return reply.code(400).send({ error: badAnchor });

    let created: { threadId: string; messageId: number };
    try {
      created = createThread(db, {
        itemType,
        itemId,
        anchor: anchor ?? null,
        author: nonEmpty(author) ? author.trim() : DEFAULT_OPERATOR,
        body: (body ?? "").trim(),
        attachmentIds: attachmentIds as string[] | undefined,
      });
    } catch (err) {
      if (err instanceof AttachmentClaimError) return reply.code(409).send({ error: err.message });
      throw err;
    }
    const { threadId, messageId } = created;
    // PANT-3297: the item's unsent draft is now sent — drop it so it does not
    // come back in the compose box.
    if (!anchor) deleteDraft(db, itemType, itemId);
    const thread = await sendOut(request, threadId, messageId);
    return reply.code(201).send(thread);
  });

  app.post<{ Params: { id: string }; Body: { author?: string; body?: string; attachmentIds?: unknown } }>(
    "/api/threads/:id/messages",
    async (request, reply) => {
      const { id } = request.params;
      const { author, body, attachmentIds } = request.body ?? {};
      const existing = getThread(db, id);
      if (!existing) return reply.code(404).send({ error: "thread not found" });
      const bad = messageError(existing.itemType, existing.itemId, body, attachmentIds);
      if (bad) return reply.code(400).send({ error: bad });
      let messageId: number;
      try {
        messageId = addMessage(db, id, {
          role: "operator",
          author: nonEmpty(author) ? author.trim() : DEFAULT_OPERATOR,
          body: (body ?? "").trim(),
          attachmentIds: attachmentIds as string[] | undefined,
        });
      } catch (err) {
        if (err instanceof AttachmentClaimError) return reply.code(409).send({ error: err.message });
        throw err;
      }
      // PANT-3297: a sent message replaces the item's server-side draft.
      if (!existing.anchor) deleteDraft(db, existing.itemType, existing.itemId);
      const thread = await sendOut(request, id, messageId);
      return reply.code(201).send(thread);
    },
  );

  app.post<{ Params: { id: string }; Body: ReplyBody }>("/api/threads/:id/replies", async (request, reply) => {
    const { id } = request.params;
    const { author, body, proposalId, proposalUrl } = request.body ?? {};
    if (!getThread(db, id)) return reply.code(404).send({ error: "thread not found" });
    if (!nonEmpty(author)) return reply.code(400).send({ error: "author is required" });
    if (!nonEmpty(body)) return reply.code(400).send({ error: "body is required" });
    if (proposalId !== undefined && proposalId !== null && !nonEmpty(proposalId)) {
      return reply.code(400).send({ error: "proposalId must be a non-empty string" });
    }
    if (proposalUrl !== undefined && proposalUrl !== null && !(nonEmpty(proposalUrl) && URL.canParse(proposalUrl))) {
      return reply.code(400).send({ error: "proposalUrl must be an absolute URL" });
    }
    addMessage(db, id, {
      role: "agent",
      author: author.trim(),
      body: body.trim(),
      proposalId: proposalId ?? null,
      proposalUrl: proposalUrl ?? null,
    });
    return reply.code(201).send(publish(request, id));
  });

  // Manual retry when the latest operator message never reached an agent.
  app.post<{ Params: { id: string } }>("/api/threads/:id/redeliver", async (request, reply) => {
    const { id } = request.params;
    const thread = getThread(db, id);
    if (!thread) return reply.code(404).send({ error: "thread not found" });
    const failed = lastFailedOperatorMessage(thread);
    if (!failed) return reply.code(409).send({ error: "nothing to redeliver" });
    return sendOut(request, id, failed.id);
  });
}
