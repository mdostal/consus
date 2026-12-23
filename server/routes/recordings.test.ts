/**
 * @vitest-environment node
 *
 * Voice messages on any item (PANT-3299, consus#232): the message exists
 * from the first click, parts are kept in order and retries are harmless,
 * a recording the tab dropped is cut short but plays, and the agent only
 * hears about it once, on Stop and send.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runMigration } from "../db/migrate.js";
import { FilesystemStorage } from "../storage/filesystem.js";
import { ThreadBus } from "../threads/bus.js";
import type { ThreadNotifier } from "../threads/notifier.js";
import type { Thread, ThreadMessageEvent } from "../threads/store.js";
import { registerThreadRoutes } from "./threads.js";
import { registerRecordingRoutes } from "./recordings.js";
import { CUT_SHORT_AFTER_MS, PART_MAX_BYTES, cutShortAfterMs } from "../recordings/summary.js";

class FakeNotifier implements ThreadNotifier {
  readonly target = "fake";
  events: ThreadMessageEvent[] = [];
  ok = true;
  async notify(event: ThreadMessageEvent) {
    this.events.push(event);
    return this.ok ? ({ ok: true } as const) : ({ ok: false, error: "receiver down" } as const);
  }
}

describe("recording routes", () => {
  let db: Database.Database;
  let app: FastifyInstance;
  let dir: string;
  let notifier: FakeNotifier;
  let bus: ThreadBus;
  let published: Thread[];

  beforeEach(async () => {
    db = new Database(":memory:");
    runMigration(db);
    dir = mkdtempSync(join(tmpdir(), "consus-recordings-"));
    notifier = new FakeNotifier();
    bus = new ThreadBus();
    published = [];
    bus.subscribe((t) => published.push(t));
    app = Fastify();
    const storageAdapter = new FilesystemStorage(dir);
    registerThreadRoutes(app, { db, notifier, bus, publicUrl: "http://consus.test/" });
    registerRecordingRoutes(app, { db, storageAdapter, notifier, bus, publicUrl: "http://consus.test/" });
    await app.ready();
  });

  afterEach(async () => {
    vi.useRealTimers();
    await app.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const start = (body: Record<string, unknown> = { itemType: "decision", itemId: "d-1", mime: "audio/webm;codecs=opus" }) =>
    app.inject({ method: "POST", url: "/api/recordings", payload: body });
  const part = (messageId: number, n: number, bytes: Buffer) =>
    app.inject({
      method: "PUT",
      url: `/api/recordings/${messageId}/parts/${n}`,
      headers: { "content-type": "application/octet-stream" },
      payload: bytes,
    });
  const finish = (messageId: number, body: Record<string, unknown>) =>
    app.inject({ method: "POST", url: `/api/recordings/${messageId}/finish`, payload: body });
  const thread = async (itemId = "d-1") =>
    (await app.inject({ method: "GET", url: `/api/threads?itemType=decision&itemId=${itemId}` })).json<Thread[]>();

  it("creates the message on the first click, before any sound, and does not send it yet", async () => {
    const res = await start();
    expect(res.statusCode).toBe(201);
    const { messageId, threadId, maxPartBytes, maxBytes } = res.json();
    expect(maxPartBytes).toBe(PART_MAX_BYTES);
    expect(maxBytes).toBeGreaterThan(maxPartBytes);
    const [t] = await thread();
    expect(t.id).toBe(threadId);
    expect(t.state).toBe("recording");
    const message = t.messages.find((m) => m.id === messageId)!;
    expect(message.delivery).toBeNull();
    expect(message.recording).toMatchObject({ state: "recording", mime: "audio/webm", parts: 0, sent: false });
    expect(notifier.events).toHaveLength(0);
    expect(published.at(-1)?.id).toBe(threadId);
  });

  it("joins the item's existing conversation instead of opening a second one", async () => {
    const first = await app.inject({
      method: "POST",
      url: "/api/threads",
      payload: { itemType: "decision", itemId: "d-1", body: "typed first" },
    });
    const { threadId } = (await start()).json();
    expect(threadId).toBe(first.json<Thread>().id);
    expect(await thread()).toHaveLength(1);
  });

  it("keeps parts in order, takes a retried part twice without change, and refuses a gap", async () => {
    const { messageId } = (await start()).json();
    expect((await part(messageId, 0, Buffer.from("aaa"))).statusCode).toBe(201);
    const retry = await part(messageId, 0, Buffer.from("aaa"));
    expect(retry.statusCode).toBe(200);
    expect(retry.json()).toMatchObject({ stored: false, parts: 1, bytes: 3 });
    const gap = await part(messageId, 2, Buffer.from("ccc"));
    expect(gap.statusCode).toBe(409);
    expect(gap.json()).toMatchObject({ expected: 1 });
    expect((await part(messageId, 1, Buffer.from("bb"))).statusCode).toBe(201);

    const audio = await app.inject({ method: "GET", url: `/api/recordings/${messageId}/audio` });
    expect(audio.statusCode).toBe(200);
    expect(audio.body).toBe("aaabb");
    expect(audio.headers["content-type"]).toBe("audio/webm");
    expect(audio.headers["x-content-type-options"]).toBe("nosniff");
    expect(audio.headers["cache-control"]).toBe("no-store");
  });

  it("handles two tries of the same part at once (a retry racing the first try)", async () => {
    const { messageId } = (await start()).json();
    const [a, b] = await Promise.all([part(messageId, 0, Buffer.from("xx")), part(messageId, 0, Buffer.from("xx"))]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 201]);
    const [t] = await thread();
    expect(t.messages[0].recording).toMatchObject({ parts: 1, bytes: 2 });
  });

  it("states the size limit: a part over it is refused with 413", async () => {
    const { messageId } = (await start()).json();
    const res = await part(messageId, 0, Buffer.alloc(PART_MAX_BYTES + 1));
    expect(res.statusCode).toBe(413);
    expect(res.json()).toMatchObject({ maxPartBytes: PART_MAX_BYTES });
    expect((await part(messageId, 0, Buffer.alloc(0))).statusCode).toBe(400);
  });

  it("rejects an audio type outside the allowlist and an unknown recording", async () => {
    expect((await start({ itemType: "decision", itemId: "d-1", mime: "text/html" })).statusCode).toBe(400);
    expect((await start({ itemType: "decision", itemId: "", mime: "audio/webm" })).statusCode).toBe(400);
    expect((await part(999, 0, Buffer.from("x"))).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: "/api/recordings/999/audio" })).statusCode).toBe(404);
  });

  it("Stop and send delivers once, with the recording's URL, and a retried finish does not resend", async () => {
    const { messageId } = (await start()).json();
    await part(messageId, 0, Buffer.from("aaa"));
    await part(messageId, 1, Buffer.from("bbb"));
    expect((await finish(messageId, { parts: 3, durationMs: 9000 })).statusCode).toBe(409);
    expect(notifier.events).toHaveLength(0);

    const res = await finish(messageId, { parts: 2, durationMs: 9400 });
    expect(res.statusCode).toBe(200);
    const sent = res.json<Thread>();
    expect(sent.state).toBe("awaiting_agent");
    expect(sent.messages[0].delivery?.status).toBe("delivered");
    expect(sent.messages[0].recording).toMatchObject({ state: "done", seconds: 9, cutShort: false, sent: true });
    expect(notifier.events).toHaveLength(1);
    expect(notifier.events[0].message.recording).toEqual({
      url: `http://consus.test/api/recordings/${messageId}/audio`,
      mime: "audio/webm",
      seconds: 9,
      cutShort: false,
      // PANT-3300: no speech-to-text engine in this suite.
      text: null,
      originalText: null,
      corrected: false,
      transcriptState: "off",
    });

    expect((await finish(messageId, { parts: 2, durationMs: 9400 })).statusCode).toBe(200);
    expect(notifier.events).toHaveLength(1);
    expect((await part(messageId, 2, Buffer.from("late"))).statusCode).toBe(409);
    // A retried part that did land is still fine after sending.
    expect((await part(messageId, 1, Buffer.from("bbb"))).statusCode).toBe(200);
  });

  it("a recording that stops getting parts is cut short, keeps what was saved, and can be sent", async () => {
    const { messageId } = (await start()).json();
    await part(messageId, 0, Buffer.from("saved"));
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + CUT_SHORT_AFTER_MS + 1000);
    const [t] = await thread();
    expect(t.messages[0].recording).toMatchObject({ state: "cut_short", cutShort: true, sent: false, parts: 1 });
    const audio = await app.inject({ method: "GET", url: `/api/recordings/${messageId}/audio` });
    expect(audio.body).toBe("saved");

    const res = await finish(messageId, { parts: 1, cutShort: true });
    expect(res.json<Thread>().messages[0].recording).toMatchObject({ state: "cut_short", cutShort: true, sent: true });
    expect(notifier.events[0].message.recording?.cutShort).toBe(true);
  });

  it("a failed delivery shows as failed and is retried through the thread's redeliver", async () => {
    notifier.ok = false;
    const { messageId, threadId } = (await start()).json();
    await part(messageId, 0, Buffer.from("x"));
    const res = await finish(messageId, { parts: 1 });
    expect(res.json<Thread>().state).toBe("delivery_failed");
    notifier.ok = true;
    const again = await app.inject({ method: "POST", url: `/api/threads/${threadId}/redeliver` });
    expect(again.json<Thread>().state).toBe("awaiting_agent");
    expect(notifier.events.at(-1)?.message.recording?.url).toContain(`/api/recordings/${messageId}/audio`);
  });

  it("refuses to send a recording with nothing in it", async () => {
    const { messageId } = (await start()).json();
    expect((await finish(messageId, { parts: 0 })).statusCode).toBe(409);
  });
});

describe("cutShortAfterMs (PANT-3299)", () => {
  it("defaults to 30 s and accepts an override no shorter than two parts", () => {
    expect(cutShortAfterMs(undefined)).toBe(30_000);
    expect(cutShortAfterMs("8000")).toBe(8000);
    expect(cutShortAfterMs("1000")).toBe(30_000);
    expect(cutShortAfterMs("soon")).toBe(30_000);
  });
});
