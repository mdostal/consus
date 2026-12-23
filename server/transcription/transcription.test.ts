/**
 * @vitest-environment node
 *
 * PANT-3300 (consus#233): ended recordings are written out on this machine,
 * the text shows under the recording, a failure keeps the sound and can be
 * retried, a correction never replaces what was heard, and the agent gets
 * the text with the link and the flags.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import Database from "better-sqlite3";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runMigration } from "../db/migrate.js";
import { FilesystemStorage } from "../storage/filesystem.js";
import { ThreadBus } from "../threads/bus.js";
import type { ThreadNotifier } from "../threads/notifier.js";
import { buildMessageEvent, getThread, type Thread, type ThreadMessageEvent } from "../threads/store.js";
import { registerThreadRoutes } from "../routes/threads.js";
import { registerRecordingRoutes } from "../routes/recordings.js";
import { threadIdOf } from "../recordings/store.js";
import { CUT_SHORT_AFTER_MS } from "../recordings/summary.js";
import type { TranscribeInput, TranscriptionEngine } from "./engine.js";
import { TranscriptionQueue } from "./queue.js";
import { dueRecordings, resetWorking } from "./store.js";
import { setTranscriptionAvailable } from "./summary.js";

class FakeNotifier implements ThreadNotifier {
  readonly target = "fake";
  events: ThreadMessageEvent[] = [];
  async notify(event: ThreadMessageEvent) {
    this.events.push(event);
    return { ok: true } as const;
  }
}

class FakeEngine implements TranscriptionEngine {
  readonly name = "fake";
  calls: Array<{ input: TranscribeInput; audio: string }> = [];
  fail: string | null = null;
  reply = "hello from the recording";
  async transcribe(input: TranscribeInput) {
    this.calls.push({ input, audio: await readFile(input.path, "utf8") });
    if (this.fail) throw new Error(this.fail);
    return this.reply;
  }
}

describe("writing recordings out", () => {
  let db: Database.Database;
  let app: FastifyInstance;
  let dir: string;
  let scratch: string;
  let notifier: FakeNotifier;
  let engine: FakeEngine;
  let queue: TranscriptionQueue | null;
  let bus: ThreadBus;

  async function setup(withEngine: boolean) {
    db = new Database(":memory:");
    runMigration(db);
    dir = mkdtempSync(join(tmpdir(), "consus-transcribe-store-"));
    scratch = mkdtempSync(join(tmpdir(), "consus-transcribe-scratch-"));
    notifier = new FakeNotifier();
    engine = new FakeEngine();
    bus = new ThreadBus();
    const storageAdapter = new FilesystemStorage(dir);
    setTranscriptionAvailable(withEngine);
    queue = withEngine
      ? new TranscriptionQueue({
          db,
          storage: storageAdapter,
          engine,
          tmpDir: scratch,
          sweepMs: 60_000,
          onChange: (id) => {
            const t = threadIdOf(db, id);
            const thread = t ? getThread(db, t) : null;
            if (thread) bus.publish(thread);
          },
        })
      : null;
    app = Fastify();
    registerThreadRoutes(app, { db, notifier, bus, publicUrl: "http://consus.test/" });
    registerRecordingRoutes(app, { db, storageAdapter, notifier, bus, publicUrl: "http://consus.test/", transcription: queue });
    await app.ready();
  }

  afterEach(async () => {
    vi.useRealTimers();
    queue?.stop();
    await queue?.idle();
    await app.close();
    db.close();
    setTranscriptionAvailable(false);
    rmSync(dir, { recursive: true, force: true });
    rmSync(scratch, { recursive: true, force: true });
  });

  const record = async (chunks: string[], finish = true) => {
    const res = await app.inject({
      method: "POST",
      url: "/api/recordings",
      payload: { itemType: "decision", itemId: "d-1", mime: "audio/webm;codecs=opus" },
    });
    const { messageId } = res.json();
    for (const [n, c] of chunks.entries()) {
      await app.inject({
        method: "PUT",
        url: `/api/recordings/${messageId}/parts/${n}`,
        headers: { "content-type": "application/octet-stream" },
        payload: Buffer.from(c),
      });
    }
    if (finish) {
      await app.inject({
        method: "POST",
        url: `/api/recordings/${messageId}/finish`,
        payload: { parts: chunks.length, durationMs: 4000 },
      });
    }
    return messageId as number;
  };
  const recording = async (messageId: number) => {
    const [t] = (await app.inject({ method: "GET", url: "/api/threads?itemType=decision&itemId=d-1" })).json<Thread[]>();
    return t.messages.find((m) => m.id === messageId)!.recording!;
  };

  describe("with an engine", () => {
    beforeEach(() => setup(true));

    it("writes a finished recording out and shows the text under it; the temp copy is removed", async () => {
      const id = await record(["aa", "bb"]);
      await queue!.idle();
      expect(engine.calls).toHaveLength(1);
      expect(engine.calls[0].audio).toBe("aabb");
      expect(engine.calls[0].input.mime).toBe("audio/webm");
      expect(engine.calls[0].input.path.endsWith(`recording-${id}.webm`)).toBe(true);
      expect(readdirSync(scratch)).toEqual([]);
      expect((await recording(id)).transcript).toMatchObject({
        state: "done",
        text: "hello from the recording",
        original: "hello from the recording",
        corrected: false,
        engine: "fake",
        parts: 2,
      });
    });

    it("writes out a recording that was cut short (no Stop) once it stops getting parts", async () => {
      const id = await record(["aa"], false);
      expect(dueRecordings(db)).toEqual([]);
      expect(dueRecordings(db, Date.now() + CUT_SHORT_AFTER_MS + 1000)).toEqual([id]);
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(Date.now() + CUT_SHORT_AFTER_MS + 1000);
      queue!.kick();
      await queue!.idle();
      const rec = await recording(id);
      expect(rec).toMatchObject({ state: "cut_short", cutShort: true, sent: false });
      expect(rec.transcript).toMatchObject({ state: "done", text: "hello from the recording" });
    });

    it("shows a failure, keeps the sound, and writes it out again on Retry", async () => {
      engine.fail = "the speech-to-text command was not found: whisper-cli";
      const id = await record(["aa"]);
      await queue!.idle();
      let rec = await recording(id);
      expect(rec.transcript).toMatchObject({ state: "failed", error: engine.fail, text: null });
      // A failure is not retried on its own.
      queue!.kick();
      await queue!.idle();
      expect(engine.calls).toHaveLength(1);
      const audio = await app.inject({ method: "GET", url: `/api/recordings/${id}/audio` });
      expect(audio.statusCode).toBe(200);
      expect(audio.body).toBe("aa");

      engine.fail = null;
      const retry = await app.inject({ method: "POST", url: `/api/recordings/${id}/transcript/retry` });
      expect(retry.statusCode).toBe(202);
      await queue!.idle();
      rec = await recording(id);
      expect(rec.transcript).toMatchObject({ state: "done", text: "hello from the recording", error: null });
      expect(engine.calls).toHaveLength(2);
    });

    it("refuses Retry while still recording, with no sound, or for an unknown recording", async () => {
      const live = await record(["aa"], false);
      expect((await app.inject({ method: "POST", url: `/api/recordings/${live}/transcript/retry` })).statusCode).toBe(409);
      expect((await app.inject({ method: "POST", url: "/api/recordings/9999/transcript/retry" })).statusCode).toBe(404);
    });

    it("keeps the original when the operator corrects it, and every correction", async () => {
      const id = await record(["aa"]);
      await queue!.idle();
      const put = (text: unknown, author?: string) =>
        app.inject({ method: "PUT", url: `/api/recordings/${id}/transcript`, payload: { text, author } });

      const first = await put("  hello from the meeting ", "operator");
      expect(first.statusCode).toBe(200);
      expect(first.json().changed).toBe(true);
      expect((await put("hello from the meeting")).json().changed).toBe(false);
      expect((await put("hello from the big meeting")).json().changed).toBe(true);
      expect((await put(42)).statusCode).toBe(400);

      expect((await recording(id)).transcript).toMatchObject({
        state: "done",
        text: "hello from the big meeting",
        original: "hello from the recording",
        corrected: true,
      });
      const rows = db
        .prepare("SELECT text FROM recording_transcript_corrections WHERE message_id = ? ORDER BY id")
        .all(id) as Array<{ text: string }>;
      expect(rows.map((r) => r.text)).toEqual(["hello from the meeting", "hello from the big meeting"]);
      expect(db.prepare("SELECT text FROM recording_transcripts WHERE message_id = ?").get(id)).toEqual({
        text: "hello from the recording",
      });
    });

    it("refuses a correction while the recording is still running", async () => {
      const live = await record(["aa"], false);
      const res = await app.inject({ method: "PUT", url: `/api/recordings/${live}/transcript`, payload: { text: "x" } });
      expect(res.statusCode).toBe(409);
    });

    it("gives the agent the text, the link, and whether it was corrected or cut short", async () => {
      const id = await record(["aa"]);
      await queue!.idle();
      await app.inject({ method: "PUT", url: `/api/recordings/${id}/transcript`, payload: { text: "fixed words" } });
      const thread = getThread(db, threadIdOf(db, id)!)!;
      const event = buildMessageEvent(thread, id, "http://consus.test/");
      expect(event.message.recording).toEqual({
        url: `http://consus.test/api/recordings/${id}/audio`,
        mime: "audio/webm",
        seconds: 4,
        cutShort: false,
        text: "fixed words",
        originalText: "hello from the recording",
        corrected: true,
        transcriptState: "done",
      });
    });

    it("writes it out again when more sound arrives after the text was made", async () => {
      const id = await record(["aa"], false);
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(Date.now() + CUT_SHORT_AFTER_MS + 1000);
      queue!.kick();
      await queue!.idle();
      expect(engine.calls).toHaveLength(1);
      vi.useRealTimers();
      // The tab came back and kept going: the late part lands.
      await app.inject({
        method: "PUT",
        url: `/api/recordings/${id}/parts/1`,
        headers: { "content-type": "application/octet-stream" },
        payload: Buffer.from("bb"),
      });
      await app.inject({ method: "POST", url: `/api/recordings/${id}/finish`, payload: { parts: 2, durationMs: 4000 } });
      await queue!.idle();
      expect(engine.calls.map((c) => c.audio)).toEqual(["aa", "aabb"]);
      expect((await recording(id)).transcript).toMatchObject({ state: "done", parts: 2 });
    });

    it("puts work left half-done by a crash back in line", async () => {
      const id = await record(["aa"]);
      await queue!.idle();
      db.prepare("UPDATE recording_transcripts SET state = 'working' WHERE message_id = ?").run(id);
      expect(dueRecordings(db)).toEqual([]);
      expect(resetWorking(db)).toBe(1);
      expect(dueRecordings(db)).toEqual([id]);
    });
  });

  describe("with no engine", () => {
    beforeEach(() => setup(false));

    it("still sends and plays the recording, and says it was not written out", async () => {
      const id = await record(["aa"]);
      const rec = await recording(id);
      expect(rec).toMatchObject({ state: "done", sent: true });
      expect(rec.transcript).toMatchObject({ state: "off", text: null });
      expect(notifier.events).toHaveLength(1);
      expect(notifier.events[0].message.recording).toMatchObject({ transcriptState: "off", text: null });
      expect((await app.inject({ method: "GET", url: `/api/recordings/${id}/audio` })).body).toBe("aa");
      const retry = await app.inject({ method: "POST", url: `/api/recordings/${id}/transcript/retry` });
      expect(retry.statusCode).toBe(409);
      // The operator can still type what was said.
      const put = await app.inject({ method: "PUT", url: `/api/recordings/${id}/transcript`, payload: { text: "typed" } });
      expect(put.json().changed).toBe(true);
      expect((await recording(id)).transcript).toMatchObject({ text: "typed", original: null, corrected: true });
    });
  });
});
