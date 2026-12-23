/**
 * @vitest-environment node
 *
 * PANT-3299 with PANT-3298: a voice message and the compose box's pending
 * files and draft text live side by side on the same item. Recording does not
 * take, send or clear what is waiting in the compose box, and both kinds of
 * message keep their own content (`recording` and `attachments`) in the
 * conversation and in what the agent receives.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runMigration } from "../db/migrate.js";
import { FilesystemStorage } from "../storage/filesystem.js";
import { ThreadBus } from "../threads/bus.js";
import type { Thread, ThreadMessageEvent } from "../threads/store.js";
import { registerAttachmentRoutes } from "./attachments.js";
import { registerAnswerRoutes } from "./answers.js";
import { registerThreadRoutes } from "./threads.js";
import { registerRecordingRoutes } from "./recordings.js";

async function multipart(filename: string, content: string) {
  const form = new FormData();
  form.append("file", new File([Buffer.from(content)], filename, { type: "application/octet-stream" }));
  const response = new Response(form);
  return {
    headers: { "content-type": response.headers.get("content-type")! },
    payload: Buffer.from(await response.arrayBuffer()),
  };
}

describe("a recording next to pending files and a draft (PANT-3299 + PANT-3298)", () => {
  let app: FastifyInstance;
  let db: Database.Database;
  let dir: string;
  let events: ThreadMessageEvent[];

  beforeEach(async () => {
    db = new Database(":memory:");
    runMigration(db);
    dir = mkdtempSync(join(tmpdir(), "consus-rec-attach-"));
    events = [];
    const storageAdapter = new FilesystemStorage(dir);
    const notifier = { target: "test", notify: async (e: ThreadMessageEvent) => (events.push(e), { ok: true as const }) };
    const bus = new ThreadBus();
    const publicUrl = "https://consus.example.com";
    app = Fastify({ logger: false });
    registerAttachmentRoutes(app, { db, storageAdapter });
    registerAnswerRoutes(app, { db });
    registerThreadRoutes(app, { db, notifier, bus, publicUrl });
    registerRecordingRoutes(app, { db, storageAdapter, notifier, bus, publicUrl });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("keeps the draft and its pending file through a recording, and each message keeps its own content", async () => {
    const upload = await app.inject({
      method: "POST",
      url: "/api/drafts/decision/d-1/attachments",
      ...(await multipart("shot.png", "png-bytes")),
    });
    expect(upload.statusCode).toBe(201);
    const file = upload.json<{ id: string }>();
    await app.inject({ method: "PUT", url: "/api/drafts/decision/d-1", payload: { body: "half a thought" } });

    // Record and send a voice message on the same item.
    const started = await app.inject({
      method: "POST",
      url: "/api/recordings",
      payload: { itemType: "decision", itemId: "d-1", mime: "audio/webm" },
    });
    expect(started.statusCode).toBe(201);
    const { messageId, threadId } = started.json<{ messageId: number; threadId: string }>();
    const part = await app.inject({
      method: "PUT",
      url: `/api/recordings/${messageId}/parts/0`,
      headers: { "content-type": "application/octet-stream" },
      payload: Buffer.from("sound"),
    });
    expect(part.statusCode).toBe(201);
    const finished = await app.inject({
      method: "POST",
      url: `/api/recordings/${messageId}/finish`,
      payload: { parts: 1, durationMs: 5000 },
    });
    expect(finished.statusCode).toBe(200);

    // The recording took nothing from the compose box.
    const draft = (await app.inject({ method: "GET", url: "/api/drafts/decision/d-1" })).json<{
      body: string;
      files: Array<{ id: string }>;
    }>();
    expect(draft.body).toBe("half a thought");
    expect(draft.files.map((f) => f.id)).toEqual([file.id]);
    expect(events).toHaveLength(1);
    expect(events[0].message.attachments).toEqual([]);
    expect(events[0].message.recording?.url).toBe(`https://consus.example.com/api/recordings/${messageId}/audio`);

    // The typed message then sends the file, in the same conversation.
    const sent = await app.inject({
      method: "POST",
      url: `/api/threads/${threadId}/messages`,
      payload: { body: "half a thought", attachmentIds: [file.id] },
    });
    expect(sent.statusCode).toBe(201);
    const thread = sent.json<Thread>();
    expect(thread.messages).toHaveLength(2);
    expect(thread.messages[0].recording).toMatchObject({ state: "done", sent: true });
    expect(thread.messages[0].attachments).toEqual([]);
    expect(thread.messages[1].recording).toBeNull();
    expect(thread.messages[1].attachments.map((a) => a.id)).toEqual([file.id]);
    expect(events[1].message.attachments.map((a) => a.id)).toEqual([file.id]);
    expect(events[1].message.recording).toBeUndefined();
  });
});
