import type { FastifyInstance, FastifyRequest } from "fastify";
import type Database from "better-sqlite3";
import type { StorageAdapter } from "../storage/adapter.js";
import type { ThreadNotifier } from "../threads/notifier.js";
import type { ThreadBus } from "../threads/bus.js";
import type { TranscriptionQueue } from "../transcription/queue.js";
import { exportPage, importSnapshot, isArtifactUrl, SyncError, type SyncTargetType } from "../artifact-sync/sync.js";

export interface ArtifactSyncRoutesOptions {
  db: Database.Database;
  storageAdapter: StorageAdapter;
  notifier?: ThreadNotifier;
  bus?: ThreadBus;
  publicUrl?: string;
  transcription?: TranscriptionQueue | null;
}

/** A page snapshot carries its files and recordings as base64; the page's
 *  db holds up to 100 MB, which is ~134 MB as base64. */
export const IMPORT_BODY_LIMIT = 160 * 1024 * 1024;

function targetType(value: unknown): SyncTargetType | null {
  return value === "decision" || value === "survey" ? value : null;
}

/**
 * PANT-3302 (consus#235): the same decision or survey on a Claude
 * decide-together page and in Consus. Consus cannot reach claude.ai, so an
 * agent carries the records both ways:
 *
 *   GET  /api/artifact-sync/:type/:id?artifact=<page url>   the page's records, for db_write
 *   POST /api/artifact-sync/import                          a db_list snapshot of the page, merged back
 *
 * Contract: docs/agent-integration/artifact-sync.md and docs/api-reference.md
 * "Artifact sync".
 */
export function registerArtifactSyncRoutes(
  app: FastifyInstance,
  { db, storageAdapter, notifier, bus, publicUrl, transcription }: ArtifactSyncRoutesOptions,
): void {
  const baseUrlFor = (request: FastifyRequest) => publicUrl ?? `${request.protocol}://${request.host}`;

  app.get<{ Params: { type: string; id: string }; Querystring: { artifact?: string } }>(
    "/api/artifact-sync/:type/:id",
    async (request, reply) => {
      const type = targetType(request.params.type);
      if (!type) return reply.code(400).send({ error: "type must be decision or survey" });
      const { artifact } = request.query ?? {};
      if (artifact !== undefined && !isArtifactUrl(artifact)) {
        return reply.code(400).send({ error: "artifact must be the page's https:// URL" });
      }
      try {
        return exportPage(db, type, request.params.id, artifact ?? null, baseUrlFor(request));
      } catch (error) {
        if (error instanceof SyncError) return reply.code(error.status).send({ error: error.message, ...error.extra });
        throw error;
      }
    },
  );

  app.post<{
    Body: { artifact?: unknown; itemType?: unknown; itemId?: unknown; docs?: unknown; assets?: unknown; error?: unknown; actor?: unknown };
  }>("/api/artifact-sync/import", { bodyLimit: IMPORT_BODY_LIMIT }, async (request, reply) => {
    const body = request.body ?? {};
    if (!isArtifactUrl(body.artifact)) return reply.code(400).send({ error: "artifact must be the page's https:// URL" });
    const itemType = targetType(body.itemType);
    if (!itemType) return reply.code(400).send({ error: "itemType must be decision or survey" });
    if (typeof body.itemId !== "string" || !body.itemId.trim()) return reply.code(400).send({ error: "itemId is required" });
    if (body.docs === undefined && (body.error === undefined || body.error === null)) {
      return reply.code(400).send({ error: "send docs (the page's db_list snapshot), or error when the page could not be read" });
    }
    try {
      return await importSnapshot(
        { db, storage: storageAdapter, notifier, bus, transcription, baseUrl: baseUrlFor(request) },
        {
          artifact: body.artifact,
          itemType,
          itemId: body.itemId,
          docs: body.docs,
          assets: body.assets,
          error: body.error,
          actor: typeof body.actor === "string" ? body.actor : undefined,
        },
      );
    } catch (error) {
      if (error instanceof SyncError) return reply.code(error.status).send({ error: error.message, ...error.extra });
      throw error;
    }
  });
}
