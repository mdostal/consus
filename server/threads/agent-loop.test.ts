/**
 * @vitest-environment node
 *
 * PANT-3301 (consus#234): agents hear about messages, answers and finished
 * recordings through one event each (a recording's waits for its text),
 * reply on the item, update its situation and close it out; a failed
 * message can be resent; a repeated event or reply never acts twice.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runMigration } from "../db/migrate.js";
import { FilesystemStorage } from "../storage/filesystem.js";
import { ThreadBus } from "./bus.js";
import { WebhookThreadNotifier, type ThreadNotifier } from "./notifier.js";
import type { Thread, ThreadMessageEvent } from "./store.js";
import { HeldRecordingSender } from "./held.js";
import { registerThreadRoutes } from "../routes/threads.js";
import { registerRecordingRoutes } from "../routes/recordings.js";
import { registerAnswerRoutes } from "../routes/answers.js";
import { registerDecisionRoutes } from "../routes/decisions.js";
import { TranscriptionQueue } from "../transcription/queue.js";
import type { TranscribeInput, TranscriptionEngine } from "../transcription/engine.js";
import { setTranscriptionAvailable } from "../transcription/summary.js";
import { getAuditLog } from "../kb/store.js";

const PROPOSAL = {
  version: "dostal:proposal/v1",
  title: "Move the nightly backup to 02:00",
  context: "The 23:00 run collides with the import.",
  then: "The agent changes the cron schedule to 02:00 and nothing else.",
};

class FakeNotifier implements ThreadNotifier {
  readonly target = "fake";
  events: ThreadMessageEvent[] = [];
  ok = true;
  async notify(event: ThreadMessageEvent) {
    this.events.push(event);
    return this.ok ? ({ ok: true } as const) : ({ ok: false, error: "receiver down" } as const);
  }
}

class FakeEngine implements TranscriptionEngine {
  readonly name = "fake";
  fail: string | null = null;
  async transcribe(_input: TranscribeInput) {
    if (this.fail) throw new Error(this.fail);
    return "move it to two";
  }
}

describe("agents hear about messages, reply on the item and close it out", () => {
  let db: Database.Database;
  let app: FastifyInstance;
  let dir: string;
  let notifier: FakeNotifier;
  let engine: FakeEngine;
  let queue: TranscriptionQueue | null;
  let held: HeldRecordingSender;
  let published: Thread[];

  async function setup(withEngine: boolean) {
    db = new Database(":memory:");
    runMigration(db);
    const now = new Date().toISOString();
    db.prepare(
      "INSERT INTO items (id, type, title, status, created_at, updated_at, decision_payload) VALUES ('d-1', 'decision_request', ?, 'open', ?, ?, ?)",
    ).run(PROPOSAL.title, now, now, JSON.stringify(PROPOSAL));
    dir = mkdtempSync(join(tmpdir(), "consus-agent-loop-"));
    notifier = new FakeNotifier();
    engine = new FakeEngine();
    const bus = new ThreadBus();
    published = [];
    bus.subscribe((t) => published.push(t));
    const storageAdapter = new FilesystemStorage(dir);
    held = new HeldRecordingSender({ db, notifier, bus, baseUrl: () => "http://consus.test" });
    setTranscriptionAvailable(withEngine);
    queue = withEngine
      ? new TranscriptionQueue({
          db,
          storage: storageAdapter,
          engine,
          tmpDir: dir,
          sweepMs: 60_000,
          onChange: (id) => held.transcriptChanged(id),
        })
      : null;
    app = Fastify();
    const publicUrl = "http://consus.test";
    registerThreadRoutes(app, { db, notifier, bus, publicUrl });
    registerAnswerRoutes(app, { db, notifier, bus, publicUrl });
    registerDecisionRoutes(app, { db, publicUrl });
    registerRecordingRoutes(app, { db, storageAdapter, notifier, bus, publicUrl, transcription: queue });
    await app.ready();
  }

  afterEach(async () => {
    queue?.stop();
    await queue?.idle();
    await held.idle();
    await app.close();
    db.close();
    setTranscriptionAvailable(false);
    rmSync(dir, { recursive: true, force: true });
  });

  const threads = async () =>
    (await app.inject({ method: "GET", url: "/api/threads?itemType=decision&itemId=d-1" })).json<Thread[]>();
  const say = (body: string) =>
    app.inject({ method: "POST", url: "/api/threads", payload: { itemType: "decision", itemId: "d-1", body } });
  const reply = (threadId: string, payload: Record<string, unknown>) =>
    app.inject({ method: "POST", url: `/api/threads/${threadId}/replies`, payload: { author: "claude", ...payload } });
  const answer = (choice: unknown) => app.inject({ method: "PUT", url: "/api/decisions/d-1/answer", payload: { choice } });
  /** Answer deliveries are not awaited by the route. */
  const settle = () => new Promise((r) => setTimeout(r, 10));
  const record = async (chunks: string[]) => {
    const { messageId } = (
      await app.inject({
        method: "POST",
        url: "/api/recordings",
        payload: { itemType: "decision", itemId: "d-1", mime: "audio/webm;codecs=opus" },
      })
    ).json();
    for (const [n, c] of chunks.entries()) {
      await app.inject({
        method: "PUT",
        url: `/api/recordings/${messageId}/parts/${n}`,
        headers: { "content-type": "application/octet-stream" },
        payload: Buffer.from(c),
      });
    }
    const fin = await app.inject({
      method: "POST",
      url: `/api/recordings/${messageId}/finish`,
      payload: { parts: chunks.length, durationMs: 3000 },
    });
    expect(fin.statusCode).toBe(200);
    return { messageId: messageId as number, finished: fin.json<Thread>() };
  };

  describe("events", () => {
    beforeEach(() => setup(false));

    it("a message sends one event with a stable eventId and the item: title, situation, then, answer, done", async () => {
      const res = await say("Why 02:00?");
      expect(res.statusCode).toBe(201);
      expect(notifier.events).toHaveLength(1);
      const [e] = notifier.events;
      expect(e.eventId).toBe(`consus:thread-message:${e.message.id}`);
      expect(e.message.body).toBe("Why 02:00?");
      expect(e.item).toMatchObject({
        type: "decision",
        id: "d-1",
        title: PROPOSAL.title,
        status: "open",
        situation: PROPOSAL.context,
        then: PROPOSAL.then,
        answer: { choice: null, locked: false },
        done: null,
      });
    });

    it("an answer sends one event on the item's conversation, carrying the answer", async () => {
      await say("Why 02:00?");
      expect((await answer("agree")).statusCode).toBe(200);
      await settle();
      expect(notifier.events).toHaveLength(2);
      const e = notifier.events[1];
      expect(e.threadId).toBe(notifier.events[0].threadId);
      expect(e.message).toMatchObject({ answer: "agree", body: "Agree" });
      expect(e.item.answer).toMatchObject({ choice: "agree" });
      const [t] = await threads();
      expect(t.messages.at(-1)).toMatchObject({ answer: "agree", delivery: { status: "delivered" } });

      // Same answer again changes nothing and sends nothing.
      await answer("agree");
      await settle();
      expect(notifier.events).toHaveLength(2);

      await answer(null);
      await settle();
      expect(notifier.events[2].message).toMatchObject({ answer: "cleared" });
    });

    it("an answer on an item with no conversation yet starts one", async () => {
      await answer("talk");
      await settle();
      expect(notifier.events).toHaveLength(1);
      expect(notifier.events[0].message.answer).toBe("talk");
      expect(await threads()).toHaveLength(1);
    });

    it("without speech-to-text a finished recording is sent at once", async () => {
      const { messageId } = await record(["aa"]);
      expect(notifier.events.map((e) => e.message.id)).toEqual([messageId]);
    });

    it("the webhook sends the eventId as Idempotency-Key, the same on a resend", async () => {
      const seen: Array<string | null> = [];
      const fetch = (async (_url: string, init: RequestInit) => {
        seen.push(new Headers(init.headers).get("Idempotency-Key"));
        return new Response("", { status: 200 });
      }) as unknown as typeof globalThis.fetch;
      const hook = new WebhookThreadNotifier("http://agent.test/hook", { fetch });
      const event = { eventId: "consus:thread-message:7" } as ThreadMessageEvent;
      await hook.notify(event);
      await hook.notify(event);
      expect(seen).toEqual(["consus:thread-message:7", "consus:thread-message:7"]);
    });
  });

  describe("a recording waits for its text", () => {
    beforeEach(() => setup(true));

    it("holds the event until the text is written out, then sends one event with the text", async () => {
      const { messageId, finished } = await record(["aa", "bb"]);
      expect(finished.messages.find((m) => m.id === messageId)?.delivery?.status).toBe("waiting");
      await queue!.idle();
      await held.idle();
      expect(notifier.events).toHaveLength(1);
      expect(notifier.events[0].message.recording).toMatchObject({ text: "move it to two", transcriptState: "done" });
      const [t] = await threads();
      expect(t.messages.find((m) => m.id === messageId)?.delivery?.status).toBe("delivered");

      // A later change (a retry, a sweep) never sends it again.
      held.transcriptChanged(messageId);
      held.sweep(true);
      await held.idle();
      expect(notifier.events).toHaveLength(1);
    });

    it("sends it, without text, when writing it out fails", async () => {
      engine.fail = "whisper-cli not found";
      await record(["aa"]);
      await queue!.idle();
      await held.idle();
      expect(notifier.events).toHaveLength(1);
      expect(notifier.events[0].message.recording).toMatchObject({ text: null, transcriptState: "failed" });
    });

    it("after a restart with speech-to-text gone, the sweep sends what was held", async () => {
      queue!.stop();
      const { messageId } = await record(["aa"]);
      await queue!.idle();
      expect(notifier.events).toHaveLength(0);
      held.sweep(true); // still waiting for its text: stays held
      expect(notifier.events).toHaveLength(0);
      held.sweep(false);
      await held.idle();
      expect(notifier.events.map((e) => e.message.id)).toEqual([messageId]);
    });
  });

  describe("replies and closing out", () => {
    beforeEach(() => setup(false));

    it("a reply shows live, may update the situation and close the item with what happened", async () => {
      const t = (await say("Go ahead?")).json<Thread>();
      published.length = 0;
      const res = await reply(t.id, {
        body: "Moved it; the import now runs alone.",
        situation: "The backup runs at 02:00 from tonight.",
        done: true,
        outcome: "Cron changed to 02:00; first run 2026-12-24.",
      });
      expect(res.statusCode).toBe(201);
      expect(published.at(-1)?.messages.at(-1)).toMatchObject({ role: "agent", body: "Moved it; the import now runs alone." });

      const list = (await app.inject({ method: "GET", url: "/api/decisions?all=1" })).json<Array<{ id: string }>>();
      const item = list.find((d) => d.id === "d-1") as Record<string, unknown>;
      expect(item).toMatchObject({
        status: "done",
        situation: "The backup runs at 02:00 from tonight.",
        outcome: "Cron changed to 02:00; first run 2026-12-24.",
        done_by: "claude",
      });
      expect(item.done_at).toBeTruthy();
      const fields = getAuditLog(db, "d-1").map((r: { field: string }) => r.field);
      expect(fields).toEqual(expect.arrayContaining(["situation", "status", "outcome"]));

      // Done asks nothing: no answer, but the conversation stays readable.
      expect((await answer("agree")).statusCode).toBe(409);
      expect((await threads())[0].messages).toHaveLength(2);
      // The next event says it is done.
      await say("Thanks");
      expect(notifier.events.at(-1)?.item.done).toMatchObject({ outcome: "Cron changed to 02:00; first run 2026-12-24.", by: "claude" });
    });

    it("refuses a bad close-out: done without an outcome, an outcome without done, a non-decision item", async () => {
      const t = (await say("Go ahead?")).json<Thread>();
      expect((await reply(t.id, { body: "x", done: true })).statusCode).toBe(400);
      expect((await reply(t.id, { body: "x", outcome: "y" })).statusCode).toBe(400);
      expect((await reply(t.id, { body: "x", done: "yes" })).statusCode).toBe(400);
      const other = (
        await app.inject({ method: "POST", url: "/api/threads", payload: { itemType: "survey", itemId: "s-1", body: "hi" } })
      ).json<Thread>();
      expect((await reply(other.id, { body: "x", situation: "y" })).statusCode).toBe(400);
      expect((await threads())[0].messages).toHaveLength(1);
    });

    it("the same eventId replied twice is applied once", async () => {
      const t = (await say("Go ahead?")).json<Thread>();
      const eventId = notifier.events[0].eventId;
      const first = await reply(t.id, { body: "On it.", eventId, situation: "Changing the cron." });
      expect(first.statusCode).toBe(201);
      const again = await reply(t.id, { body: "On it.", eventId, situation: "Something else", done: true, outcome: "z" });
      expect(again.statusCode).toBe(200);
      expect((await threads())[0].messages.filter((m) => m.role === "agent")).toHaveLength(1);
      const row = db.prepare("SELECT situation, status FROM items WHERE id = 'd-1'").get();
      expect(row).toEqual({ situation: "Changing the cron.", status: "open" });
    });
  });

  describe("delivery status and resend", () => {
    beforeEach(() => setup(false));

    it("shows a failed message and resends that one, even when it is not the last; a delivered one is not resent", async () => {
      notifier.ok = false;
      const t = (await say("first")).json<Thread>();
      notifier.ok = true;
      await app.inject({ method: "POST", url: `/api/threads/${t.id}/messages`, payload: { body: "second" } });
      const [now] = await threads();
      const [first, second] = now.messages;
      expect(first.delivery).toMatchObject({ status: "failed", error: "receiver down" });
      expect(second.delivery?.status).toBe("delivered");

      const res = await app.inject({ method: "POST", url: `/api/threads/${t.id}/redeliver`, payload: { messageId: first.id } });
      expect(res.statusCode).toBe(200);
      expect(res.json<Thread>().messages[0].delivery?.status).toBe("delivered");
      const resent = notifier.events.filter((e) => e.message.id === first.id);
      expect(resent).toHaveLength(2);
      expect(resent[0].eventId).toBe(resent[1].eventId);

      expect(
        (await app.inject({ method: "POST", url: `/api/threads/${t.id}/redeliver`, payload: { messageId: second.id } })).statusCode,
      ).toBe(409);
      expect(
        (await app.inject({ method: "POST", url: `/api/threads/${t.id}/redeliver`, payload: { messageId: "x" } })).statusCode,
      ).toBe(400);
    });
  });
});
