/**
 * @vitest-environment node
 *
 * PANT-3298 (consus#231): files on conversation messages. A file added to a
 * conversation's compose box is stored at once as a pending file of that
 * conversation, comes back with the draft, and is tied to the message that
 * sends it. Agents get an absolute URL per file. Node environment for real
 * File/Blob (see attachments.test.ts).
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runMigration } from "../db/migrate.js";
import { registerAttachmentRoutes } from "./attachments.js";
import { registerThreadRoutes } from "./threads.js";
import { registerAnswerRoutes } from "./answers.js";
import { FilesystemStorage } from "../storage/filesystem.js";
import type { ThreadMessageEvent } from "../threads/store.js";

async function multipart(filename: string, content: string, fields: Record<string, string> = {}) {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.append(k, v);
  form.append("file", new File([Buffer.from(content)], filename, { type: "application/octet-stream" }));
  const response = new Response(form);
  return {
    headers: { "content-type": response.headers.get("content-type")! },
    payload: Buffer.from(await response.arrayBuffer()),
  };
}

describe("message attachments (PANT-3298)", () => {
  let app: FastifyInstance;
  let db: Database.Database;
  let dir: string;
  let events: ThreadMessageEvent[];

  beforeEach(async () => {
    db = new Database(":memory:");
    runMigration(db);
    dir = mkdtempSync(join(tmpdir(), "consus-msg-attachments-"));
    events = [];
    app = Fastify({ logger: false });
    registerAttachmentRoutes(app, { db, storageAdapter: new FilesystemStorage(dir) });
    registerAnswerRoutes(app, { db });
    registerThreadRoutes(app, {
      db,
      publicUrl: "https://consus.example.com",
      notifier: { target: "test", notify: async (e) => (events.push(e), { ok: true }) },
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function upload(itemType: string, itemId: string, filename: string, content = "bytes") {
    const res = await app.inject({
      method: "POST",
      url: `/api/drafts/${itemType}/${encodeURIComponent(itemId)}/attachments`,
      ...(await multipart(filename, content)),
    });
    return res;
  }

  it("stores a pending file on a conversation that is not an item row, and the draft returns it", async () => {
    const res = await upload("general", "anything-else", "screenshot.png");
    expect(res.statusCode).toBe(201);
    const file = res.json();
    expect(file).toMatchObject({ fileName: "screenshot.png", mimeType: "image/png", size: 5 });
    expect(file.path).toBe(`/api/attachments/${encodeURIComponent(file.id)}`);

    const draft = await app.inject({ method: "GET", url: "/api/drafts/general/anything-else" });
    expect(draft.statusCode).toBe(200);
    expect(draft.json().files.map((f: { id: string }) => f.id)).toEqual([file.id]);

    // A different conversation does not see it.
    const other = await app.inject({ method: "GET", url: "/api/drafts/decision/d-1" });
    expect(other.json().files).toEqual([]);
  });

  it("accepts WebP and serves it inline as image/webp; a spoofed type is still ignored", async () => {
    const res = await upload("decision", "d-1", "shot.webp");
    expect(res.statusCode).toBe(201);
    expect(res.json().mimeType).toBe("image/webp");
    const get = await app.inject({ method: "GET", url: res.json().path });
    expect(get.statusCode).toBe(200);
    expect(get.headers["content-type"]).toBe("image/webp");
    expect(get.headers["content-disposition"]).toMatch(/^inline/);
    expect(get.headers["x-content-type-options"]).toBe("nosniff");

    const txt = await upload("decision", "d-1", "notes.txt");
    const getTxt = await app.inject({ method: "GET", url: txt.json().path });
    expect(getTxt.headers["content-disposition"]).toMatch(/^attachment/);
  });

  it("rejects a disallowed extension and an invalid item type", async () => {
    expect((await upload("decision", "d-1", "evil.html")).statusCode).toBe(400);
    expect((await upload("Bad Type", "d-1", "a.png")).statusCode).toBe(400);
    expect(db.prepare("SELECT COUNT(*) AS n FROM attachments").get()).toEqual({ n: 0 });
  });

  it("sends a message with only files: ties them to it, clears them from the draft, and gives agents absolute URLs", async () => {
    const a = (await upload("general", "anything-else", "a.png")).json();
    const b = (await upload("general", "anything-else", "b.pdf")).json();

    const res = await app.inject({
      method: "POST",
      url: "/api/threads",
      payload: { itemType: "general", itemId: "anything-else", body: "", attachmentIds: [a.id, b.id] },
    });
    expect(res.statusCode).toBe(201);
    const thread = res.json();
    const msg = thread.messages[0];
    expect(msg.body).toBe("");
    expect(msg.attachments.map((f: { id: string }) => f.id)).toEqual([a.id, b.id]);
    expect(msg.attachments[0].url).toBe(`https://consus.example.com/api/attachments/${encodeURIComponent(a.id)}`);

    // The outbound event carries the files with absolute URLs.
    expect(events).toHaveLength(1);
    expect(events[0].message.attachments.map((f) => f.url)).toEqual([
      `https://consus.example.com${a.path}`,
      `https://consus.example.com${b.path}`,
    ]);

    // GET /api/threads/:id gives the same URLs.
    const got = await app.inject({ method: "GET", url: `/api/threads/${thread.id}` });
    expect(got.json().messages[0].attachments[1].url).toBe(`https://consus.example.com${b.path}`);

    // No longer pending.
    const draft = await app.inject({ method: "GET", url: "/api/drafts/general/anything-else" });
    expect(draft.json().files).toEqual([]);

    // A follow-up message lists the earlier one, files included, as context.
    const c = (await upload("general", "anything-else", "c.png")).json();
    const next = await app.inject({
      method: "POST",
      url: `/api/threads/${thread.id}/messages`,
      payload: { body: "and this", attachmentIds: [c.id] },
    });
    expect(next.statusCode).toBe(201);
    expect(next.json().messages[1].attachments[0].id).toBe(c.id);
    expect(events[1].context[0].attachments.map((f) => f.id)).toEqual([a.id, b.id]);
    expect(events[1].message.attachments[0].url).toBe(`https://consus.example.com${c.path}`);
  });

  it("refuses ids that are not pending files of this conversation, and an empty message", async () => {
    const mine = (await upload("decision", "d-1", "a.png")).json();
    const theirs = (await upload("decision", "d-2", "b.png")).json();

    const empty = await app.inject({ method: "POST", url: "/api/threads", payload: { itemType: "decision", itemId: "d-1", body: " " } });
    expect(empty.statusCode).toBe(400);

    const foreign = await app.inject({
      method: "POST",
      url: "/api/threads",
      payload: { itemType: "decision", itemId: "d-1", body: "x", attachmentIds: [theirs.id] },
    });
    expect(foreign.statusCode).toBe(400);
    expect(foreign.json().error).toMatch(/not a file waiting/);

    for (const bad of ["nope", [1], [mine.id, mine.id]]) {
      const res = await app.inject({
        method: "POST",
        url: "/api/threads",
        payload: { itemType: "decision", itemId: "d-1", body: "x", attachmentIds: bad },
      });
      expect(res.statusCode).toBe(400);
    }
    expect(db.prepare("SELECT COUNT(*) AS n FROM thread_messages").get()).toEqual({ n: 0 });

    const sent = await app.inject({
      method: "POST",
      url: "/api/threads",
      payload: { itemType: "decision", itemId: "d-1", body: "x", attachmentIds: [mine.id] },
    });
    expect(sent.statusCode).toBe(201);
    // Already sent: not pending any more.
    const again = await app.inject({
      method: "POST",
      url: `/api/threads/${sent.json().id}/messages`,
      payload: { body: "y", attachmentIds: [mine.id] },
    });
    expect(again.statusCode).toBe(400);

    // A removed pending file can't be sent.
    const gone = (await upload("decision", "d-1", "c.png")).json();
    expect((await app.inject({ method: "DELETE", url: gone.path })).statusCode).toBe(204);
    const removed = await app.inject({
      method: "POST",
      url: `/api/threads/${sent.json().id}/messages`,
      payload: { body: "z", attachmentIds: [gone.id] },
    });
    expect(removed.statusCode).toBe(400);
  });

  it("keeps conversation files out of an item's attachment list, and item uploads unchanged", async () => {
    const now = new Date().toISOString();
    db.prepare("INSERT INTO items (id, type, title, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)").run(
      "d-1",
      "decision_request",
      "D",
      "open",
      now,
      now,
    );
    await upload("decision", "d-1", "pending.png");
    const itemUpload = await app.inject({
      method: "POST",
      url: "/api/items/d-1/attachments",
      ...(await multipart("spec.pdf", "pdf", { actor: "mathew" })),
    });
    expect(itemUpload.statusCode).toBe(201);
    expect(itemUpload.json()).toMatchObject({ item_id: "d-1", file_name: "spec.pdf", mime_type: "application/pdf" });

    const list = await app.inject({ method: "GET", url: "/api/items/d-1/attachments" });
    expect(list.json().map((r: { file_name: string }) => r.file_name)).toEqual(["spec.pdf"]);
  });

  it("messages without files still work and carry an empty list", async () => {
    const res = await app.inject({ method: "POST", url: "/api/threads", payload: { itemType: "doc", itemId: "x", body: "hi" } });
    expect(res.statusCode).toBe(201);
    expect(res.json().messages[0].attachments).toEqual([]);
    expect(events[0].message.attachments).toEqual([]);
  });
});
