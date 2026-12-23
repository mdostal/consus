import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type Database from "better-sqlite3";
import type { StorageAdapter } from "../storage/adapter.js";
import type { ThreadBus } from "../threads/bus.js";
import type { ThreadNotifier } from "../threads/notifier.js";
import { DEFAULT_ACTOR } from "../lib/actor.js";
import { deliverMessage, getThread, validateItemType } from "../threads/store.js";
import { addPart, finishRecording, readAudio, RecordingError, startRecording, threadIdOf } from "../recordings/store.js";
import {
  getRecordingSummary,
  normalizeRecordingMime,
  PART_MAX_BYTES,
  RECORDING_MAX_BYTES,
  RECORDING_MIME_TYPES,
} from "../recordings/summary.js";
import type { TranscriptionQueue } from "../transcription/queue.js";
import { correctTranscript, retryTranscript, TranscriptError } from "../transcription/store.js";
import { isTranscriptionAvailable } from "../transcription/summary.js";

export interface RecordingRoutesOptions {
  db: Database.Database;
  storageAdapter: StorageAdapter;
  notifier: ThreadNotifier;
  bus: ThreadBus;
  publicUrl?: string;
  /** PANT-3300: writes finished recordings out as text; null when no
   *  speech-to-text engine is set up. */
  transcription?: TranscriptionQueue | null;
}

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function idParam(raw: string): number | null {
  return /^\d+$/.test(raw) ? Number(raw) : null;
}

function sendError(reply: FastifyReply, error: unknown) {
  if (error instanceof RecordingError || error instanceof TranscriptError) {
    const extra = error instanceof RecordingError ? error.extra : {};
    return reply.code(error.status).send({ error: error.message, ...extra });
  }
  throw error;
}

/**
 * Voice messages on any item (PANT-3299, consus#232). A recording is an
 * operator message in the item's conversation thread that exists from the
 * first click and fills up part by part while the operator talks:
 *
 *   POST /api/recordings                       start: the message exists now
 *   PUT  /api/recordings/:messageId/parts/:n   one ~5 s part, raw bytes, in order
 *   POST /api/recordings/:messageId/finish     Stop and send: the message goes out
 *   GET  /api/recordings/:messageId/audio      the whole recording so far
 *   POST /api/recordings/:messageId/transcript/retry   write it out again (PANT-3300)
 *   PUT  /api/recordings/:messageId/transcript         the operator's correction
 *
 * Parts are stored through the attachments StorageAdapter. Contract:
 * docs/api-reference.md "Recordings" and docs/agent-integration/threads.md.
 */
export function registerRecordingRoutes(
  app: FastifyInstance,
  { db, storageAdapter, notifier, bus, publicUrl, transcription }: RecordingRoutesOptions,
): void {
  const baseUrlFor = (request: FastifyRequest) => publicUrl ?? `${request.protocol}://${request.host}`;
  const publish = (threadId: string | null) => {
    const thread = threadId ? getThread(db, threadId) : null;
    if (thread) bus.publish(thread);
    return thread;
  };

  // Parts arrive as raw bytes. Kept as a Buffer; nothing else in Consus
  // posts application/octet-stream.
  app.addContentTypeParser(
    ["application/octet-stream", ...RECORDING_MIME_TYPES],
    { parseAs: "buffer", bodyLimit: PART_MAX_BYTES + 1024 },
    (_request, body, done) => done(null, body),
  );

  app.post<{ Body: { itemType?: string; itemId?: string; mime?: string; author?: string } }>(
    "/api/recordings",
    async (request, reply) => {
      const { itemType, itemId, mime, author } = request.body ?? {};
      if (!validateItemType(itemType)) {
        return reply.code(400).send({ error: "itemType is required: lowercase letters, digits, '-' or '_'" });
      }
      if (!nonEmpty(itemId)) return reply.code(400).send({ error: "itemId is required" });
      const type = normalizeRecordingMime(mime);
      if (!type) {
        return reply.code(400).send({ error: `mime must be one of ${RECORDING_MIME_TYPES.join(", ")}` });
      }
      const { threadId, messageId } = startRecording(db, {
        itemType,
        itemId,
        author: nonEmpty(author) ? author.trim() : DEFAULT_ACTOR,
        mime: type,
      });
      const thread = publish(threadId);
      return reply.code(201).send({
        messageId,
        threadId,
        maxPartBytes: PART_MAX_BYTES,
        maxBytes: RECORDING_MAX_BYTES,
        thread,
      });
    },
  );

  app.put<{ Params: { messageId: string; n: string }; Body: Buffer }>(
    "/api/recordings/:messageId/parts/:n",
    { bodyLimit: PART_MAX_BYTES + 1024 },
    async (request, reply) => {
      const messageId = idParam(request.params.messageId);
      const n = idParam(request.params.n);
      if (messageId === null || n === null) return reply.code(400).send({ error: "messageId and n must be whole numbers" });
      if (!Buffer.isBuffer(request.body)) {
        return reply.code(415).send({ error: "send the part as application/octet-stream" });
      }
      try {
        const result = await addPart(db, storageAdapter, messageId, n, request.body);
        // Only a new part changes what the UI shows ("Saved up to").
        if (result.stored) publish(threadIdOf(db, messageId));
        return reply.code(result.stored ? 201 : 200).send({ n, ...result });
      } catch (error) {
        return sendError(reply, error);
      }
    },
  );

  app.post<{ Params: { messageId: string }; Body: { parts?: number; durationMs?: number; cutShort?: boolean } }>(
    "/api/recordings/:messageId/finish",
    async (request, reply) => {
      const messageId = idParam(request.params.messageId);
      if (messageId === null) return reply.code(400).send({ error: "messageId must be a whole number" });
      const { parts, durationMs, cutShort } = request.body ?? {};
      if (!Number.isInteger(parts) || (parts as number) < 0) {
        return reply.code(400).send({ error: "parts is required: how many parts were sent" });
      }
      try {
        const { sendNow } = finishRecording(db, messageId, {
          parts: parts as number,
          durationMs: typeof durationMs === "number" ? durationMs : null,
          cutShort: cutShort === true,
          // PANT-3301: the agent hears it once the text is ready (or failed).
          holdForText: Boolean(transcription) && isTranscriptionAvailable(),
        });
        const threadId = threadIdOf(db, messageId);
        if (sendNow && threadId) {
          publish(threadId);
          await deliverMessage(db, notifier, threadId, messageId, baseUrlFor(request));
        }
        // Held for its text: TranscriptionQueue's onChange sends it.
        // Written out on this machine, after the reply: never holds up Stop and send.
        transcription?.kick();
        return reply.send(publish(threadId));
      } catch (error) {
        return sendError(reply, error);
      }
    },
  );

  // Open like GET /api/attachments/:id: reading is not an answer.
  app.get<{ Params: { messageId: string } }>("/api/recordings/:messageId/audio", async (request, reply) => {
    const messageId = idParam(request.params.messageId);
    if (messageId === null) return reply.code(400).send({ error: "messageId must be a whole number" });
    try {
      const { mime, data } = await readAudio(db, storageAdapter, messageId);
      const summary = getRecordingSummary(db, messageId);
      reply.header("Content-Type", mime);
      reply.header("X-Content-Type-Options", "nosniff");
      reply.header("Content-Disposition", `inline; filename="recording-${messageId}.${mime.split("/")[1]}"`);
      // Still filling up: never let a cache keep a short copy.
      reply.header("Cache-Control", summary?.state === "recording" ? "no-store" : "private, max-age=0, must-revalidate");
      return reply.send(data);
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post<{ Params: { messageId: string } }>("/api/recordings/:messageId/transcript/retry", async (request, reply) => {
    const messageId = idParam(request.params.messageId);
    if (messageId === null) return reply.code(400).send({ error: "messageId must be a whole number" });
    if (!transcription || !isTranscriptionAvailable()) {
      return reply.code(409).send({
        error: "no speech-to-text engine is set up: set CONSUS_TRANSCRIBE_COMMAND or CONSUS_TRANSCRIBE_URL",
      });
    }
    try {
      retryTranscript(db, messageId);
      transcription.kick();
      return reply.code(202).send(publish(threadIdOf(db, messageId)));
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.put<{ Params: { messageId: string }; Body: { text?: unknown; author?: unknown } }>(
    "/api/recordings/:messageId/transcript",
    async (request, reply) => {
      const messageId = idParam(request.params.messageId);
      if (messageId === null) return reply.code(400).send({ error: "messageId must be a whole number" });
      const { text, author } = request.body ?? {};
      if (typeof text !== "string") return reply.code(400).send({ error: "text is required" });
      try {
        const changed = correctTranscript(db, messageId, {
          text,
          author: nonEmpty(author) ? author.trim() : DEFAULT_ACTOR,
        });
        const thread = changed ? publish(threadIdOf(db, messageId)) : getThread(db, threadIdOf(db, messageId) ?? "");
        return reply.send({ changed, thread });
      } catch (error) {
        return sendError(reply, error);
      }
    },
  );
}
