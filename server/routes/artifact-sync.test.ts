/**
 * @vitest-environment node
 *
 * PANT-3302 (consus#235): the same decision or survey on a Claude
 * decide-together page and in Consus, in step. Stable ids on both sides,
 * an import twice adds nothing twice, the newer answer wins and the older
 * stays in the audit log, files and recordings are copied into Consus, an
 * unreadable page is reported on the item, and nothing is shared.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import Database from "better-sqlite3";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runMigration } from "../db/migrate.js";
import { FilesystemStorage } from "../storage/filesystem.js";
import { ThreadBus } from "../threads/bus.js";
import type { ThreadNotifier } from "../threads/notifier.js";
import type { Thread, ThreadMessageEvent } from "../threads/store.js";
import { registerThreadRoutes } from "./threads.js";
import { registerAnswerRoutes } from "./answers.js";
import { registerRecordingRoutes } from "./recordings.js";
import { registerArtifactSyncRoutes } from "./artifact-sync.js";
import type { ImportReport, PageExport } from "../artifact-sync/sync.js";

class FakeNotifier implements ThreadNotifier {
  readonly target = "fake";
  events: ThreadMessageEvent[] = [];
  async notify(event: ThreadMessageEvent) {
    this.events.push(event);
    return { ok: true } as const;
  }
}

const PAGE = "https://claude.ai/artifacts/abc123";
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");

function seedDecision(db: Database.Database, id: string, surveyId: string | null = null, title = "Use Postgres") {
  const now = new Date().toISOString();
  db.prepare(
    "INSERT INTO items (id, type, title, status, created_at, updated_at, decision_payload, survey_id) VALUES (?, 'decision_request', ?, 'open', ?, ?, ?, ?)",
  ).run(
    id,
    title,
    now,
    now,
    JSON.stringify({ type: "dostal:proposal/v1", title, context: `why ${id}`, then: `then ${id}` }),
    surveyId,
  );
}

const tick = () => new Promise((r) => setTimeout(r, 5));

describe("artifact sync", () => {
  let db: Database.Database;
  let app: FastifyInstance;
  let dir: string;
  let notifier: FakeNotifier;

  beforeEach(async () => {
    db = new Database(":memory:");
    runMigration(db);
    dir = mkdtempSync(join(tmpdir(), "consus-artifact-sync-"));
    notifier = new FakeNotifier();
    const bus = new ThreadBus();
    const storageAdapter = new FilesystemStorage(dir);
    app = Fastify();
    const publicUrl = "http://consus.test";
    registerThreadRoutes(app, { db, notifier, bus, publicUrl });
    registerAnswerRoutes(app, { db, notifier, bus, publicUrl });
    registerRecordingRoutes(app, { db, storageAdapter, notifier, bus, publicUrl });
    registerArtifactSyncRoutes(app, { db, storageAdapter, notifier, bus, publicUrl });
    await app.ready();
    seedDecision(db, "d-1");
  });

  afterEach(async () => {
    await app.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const exportOf = async (type: string, id: string, artifact = PAGE) =>
    (await app.inject({ method: "GET", url: `/api/artifact-sync/${type}/${id}?artifact=${encodeURIComponent(artifact)}` })).json<PageExport>();
  const sync = (body: Record<string, unknown>) =>
    app.inject({ method: "POST", url: "/api/artifact-sync/import", payload: { artifact: PAGE, itemType: "decision", itemId: "d-1", ...body } });
  const threads = async (itemId = "d-1") =>
    (await app.inject({ method: "GET", url: `/api/threads?itemType=decision&itemId=${itemId}` })).json<Thread[]>();
  const messages = async (itemId = "d-1") => (await threads(itemId)).flatMap((t) => t.messages);
  const auditRows = (field: string) =>
    db.prepare("SELECT * FROM audit_log WHERE item_id = 'd-1' AND field = ? ORDER BY id").all(field) as Array<{
      old_value: string | null;
      new_value: string | null;
    }>;

  describe("export", () => {
    it("shows a decision as a decide-together item keyed by the Consus id, with its answer and messages", async () => {
      await app.inject({ method: "PUT", url: "/api/decisions/d-1/answer", payload: { choice: "talk" } });
      await app.inject({ method: "POST", url: "/api/threads", payload: { itemType: "decision", itemId: "d-1", body: "what about cost?" } });
      const page = await exportOf("decision", "d-1");
      expect(page.docs["items/d-1"]).toMatchObject({ title: "Use Postgres", why: "why d-1", then: "then d-1", kind: "chat", done: false });
      expect(page.docs["answers/d-1"]).toMatchObject({ choice: "talk" });
      const msgs = Object.entries(page.docs).filter(([p]) => p.startsWith("messages/"));
      // The answer message is the page's answers/d-1, not a chat message.
      expect(msgs).toHaveLength(1);
      expect(msgs[0][0]).toMatch(/^messages\/consus-\d+$/);
      expect(msgs[0][1]).toMatchObject({ item: "d-1", from: "me", text: "what about cost?" });
    });

    it("shows a survey as one item per question under the survey's title", async () => {
      db.prepare("INSERT INTO surveys (id, title, created_at) VALUES ('s-1', 'Q4 plan', ?)").run(new Date().toISOString());
      seedDecision(db, "q-1", "s-1", "First");
      seedDecision(db, "q-2", "s-1", "Second");
      const page = await exportOf("survey", "s-1");
      expect(page.docs["items/q-1"]).toMatchObject({ title: "First", group: "Q4 plan", order: 0 });
      expect(page.docs["items/q-2"]).toMatchObject({ title: "Second", group: "Q4 plan", order: 1 });
      expect(page.docs["items/d-1"]).toBeUndefined();
    });

    it("404s an unknown decision and 400s a non-https page", async () => {
      expect((await app.inject({ method: "GET", url: "/api/artifact-sync/decision/nope" })).statusCode).toBe(404);
      expect((await app.inject({ method: "GET", url: "/api/artifact-sync/decision/d-1?artifact=http://x" })).statusCode).toBe(400);
      expect((await app.inject({ method: "GET", url: "/api/artifact-sync/doc/d-1" })).statusCode).toBe(400);
    });
  });

  describe("import", () => {
    it("brings the page's answer and messages back to the same item, and agents hear them", async () => {
      const at = new Date(Date.now() + 1000).toISOString();
      const res = await sync({
        docs: {
          "items/d-1": { title: "Use Postgres" },
          "answers/d-1": { choice: "agree", at },
          "messages/m1": { item: "d-1", from: "me", at, text: "go ahead" },
          "messages/m2": { item: "d-1", from: "claude", at: new Date(Date.now() + 2000).toISOString(), text: "noted" },
          "drafts/d-1": { text: "half typed" },
        },
      });
      expect(res.statusCode).toBe(200);
      const report = res.json<ImportReport>();
      expect(report.answers.applied).toEqual([{ item: "d-1", choice: "agree" }]);
      expect(report.messages.added.map((m) => m.id)).toEqual(["m1", "m2"]);
      const answer = (await app.inject({ method: "GET", url: "/api/decisions/d-1/answer" })).json<{ choice: string }>();
      expect(answer.choice).toBe("agree");
      const ms = await messages();
      expect(ms.map((m) => [m.role, m.body])).toEqual([
        ["operator", "Agree"],
        ["operator", "go ahead"],
        ["agent", "noted"],
      ]);
      expect(ms.find((m) => m.body === "half typed")).toBeUndefined();
      await tick();
      expect(notifier.events.map((e) => e.message.body)).toEqual(["Agree", "go ahead"]);
    });

    it("creates nothing twice when the same snapshot is synced again", async () => {
      const at = new Date(Date.now() + 1000).toISOString();
      const docs = {
        "answers/d-1": { choice: "disagree", at },
        "messages/m1": { item: "d-1", from: "me", at, text: "no", files: [{ id: "blob1", type: "image/png", name: "shot.png" }] },
      };
      await sync({ docs, assets: { blob1: PNG.toString("base64") } });
      const second = (await sync({ docs, assets: { blob1: PNG.toString("base64") } })).json<ImportReport>();
      expect(second.answers.unchanged).toBe(1);
      expect(second.messages).toMatchObject({ added: [], already: 1 });
      const ms = await messages();
      expect(ms.filter((m) => m.body === "no")).toHaveLength(1);
      expect(auditRows("answer")).toHaveLength(1);
      expect((db.prepare("SELECT COUNT(*) AS n FROM attachments").get() as { n: number }).n).toBe(1);
      await tick();
      expect(notifier.events).toHaveLength(2);
    });

    it("keeps one id on both sides: a page message exported back keeps its page id, and Consus's own messages are not re-imported", async () => {
      await app.inject({ method: "POST", url: "/api/threads", payload: { itemType: "decision", itemId: "d-1", body: "from consus" } });
      await sync({ docs: { "messages/pg1": { item: "d-1", from: "me", at: new Date().toISOString(), text: "from page" } } });
      const page = await exportOf("decision", "d-1");
      expect(page.docs["messages/pg1"]).toMatchObject({ text: "from page" });
      const consusPath = Object.keys(page.docs).find((p) => /^messages\/consus-\d+$/.test(p))!;
      expect(page.docs[consusPath]).toMatchObject({ text: "from consus" });
      // The agent writes the export to the page, then syncs the page back.
      const report = (await sync({ docs: page.docs })).json<ImportReport>();
      expect(report.messages).toMatchObject({ added: [], already: 1, fromConsus: 1 });
      expect(await messages()).toHaveLength(2);
    });

    it("lets the newer answer win and keeps the older one in the audit log", async () => {
      // Consus answered now; the page answered an hour ago: Consus wins.
      await app.inject({ method: "PUT", url: "/api/decisions/d-1/answer", payload: { choice: "agree" } });
      const older = new Date(Date.now() - 3600_000).toISOString();
      const lost = (await sync({ docs: { "answers/d-1": { choice: "disagree", at: older } } })).json<ImportReport>();
      expect(lost.answers.kept).toEqual([{ item: "d-1", pageChoice: "disagree", reason: "the answer in Consus is newer" }]);
      expect((await app.inject({ method: "GET", url: "/api/decisions/d-1/answer" })).json<{ choice: string }>().choice).toBe("agree");
      expect(auditRows("answer_artifact_older")[0].old_value).toBe(`disagree at ${older} (Claude page)`);

      // The page changes its answer later: the page wins; Consus's old one is in the audit log.
      const newer = new Date(Date.now() + 3600_000).toISOString();
      const won = (await sync({ docs: { "answers/d-1": { choice: "talk", at: newer } } })).json<ImportReport>();
      expect(won.answers.applied).toEqual([{ item: "d-1", choice: "talk" }]);
      expect((await app.inject({ method: "GET", url: "/api/decisions/d-1/answer" })).json<{ choice: string }>().choice).toBe("talk");
      expect(auditRows("answer").map((r) => [r.old_value, r.new_value])).toEqual([
        [null, "agree"],
        ["agree", "talk"],
      ]);
    });

    it("does not bring an older page answer back after Consus cleared it", async () => {
      const older = new Date(Date.now() - 1000).toISOString();
      await app.inject({ method: "PUT", url: "/api/decisions/d-1/answer", payload: { choice: "agree" } });
      await app.inject({ method: "PUT", url: "/api/decisions/d-1/answer", payload: { choice: null } });
      const report = (await sync({ docs: { "answers/d-1": { choice: "agree", at: older } } })).json<ImportReport>();
      expect(report.answers.kept).toHaveLength(1);
      expect((await app.inject({ method: "GET", url: "/api/decisions/d-1/answer" })).json<{ choice: string | null }>().choice).toBeNull();
    });

    it("refuses a page answer on a done item, keeps it in the audit log and says so on the item", async () => {
      db.prepare("UPDATE items SET done_at = ? WHERE id = 'd-1'").run(new Date().toISOString());
      const report = (
        await sync({ docs: { "answers/d-1": { choice: "agree", at: new Date(Date.now() + 1000).toISOString() } } })
      ).json<ImportReport>();
      expect(report.answers.kept[0].reason).toMatch(/done/);
      expect(auditRows("answer_artifact_refused")).toHaveLength(1);
      expect((await messages()).some((m) => m.author === "artifact-sync" && /was not applied/.test(m.body))).toBe(true);
    });

    it("copies files into Consus, so a deleted page loses nothing", async () => {
      const at = new Date().toISOString();
      const res = await sync({
        docs: { "messages/m1": { item: "d-1", from: "me", at, text: "see", files: [{ id: "b1", type: "image/png", name: "image" }] } },
        assets: { b1: `data:image/png;base64,${PNG.toString("base64")}` },
      });
      expect(res.statusCode).toBe(200);
      const [msg] = (await messages()).filter((m) => m.body === "see");
      expect(msg.attachments).toHaveLength(1);
      expect(msg.attachments[0]).toMatchObject({ fileName: "image.png", mimeType: "image/png", size: PNG.length });
      const file = await app.inject({ method: "GET", url: msg.attachments[0].path });
      // The attachment route is not registered here; read storage directly.
      expect(file.statusCode).toBe(404);
      expect(readFileSync(join(dir, msg.attachments[0].id)).equals(PNG)).toBe(true);
    });

    it("waits for a message whose file is missing from the snapshot, and tells the operator about a file it cannot take", async () => {
      const at = new Date().toISOString();
      const report = (
        await sync({
          docs: {
            "messages/m1": { item: "d-1", from: "me", at, text: "a", files: [{ id: "gone", type: "image/png", name: "x.png" }] },
            "messages/m2": { item: "d-1", from: "me", at, text: "b", files: [{ id: "h", type: "image/heic", name: "photo.heic" }] },
          },
          assets: { h: PNG.toString("base64") },
        })
      ).json<ImportReport>();
      expect(report.messages.pending).toEqual([{ id: "m1", reason: "file x.png is not in the snapshot's assets" }]);
      expect(report.messages.added.map((m) => m.id)).toEqual(["m2"]);
      const ms = await messages();
      expect(ms.find((m) => m.body === "b")?.attachments).toHaveLength(0);
      expect(ms.some((m) => m.author === "artifact-sync" && /photo\.heic \(Consus does not take this type of file\)/.test(m.body))).toBe(true);
    });

    it("copies a finished recording into a real Consus recording and sends it once", async () => {
      const parts = [Buffer.from("webm-header-and-first"), Buffer.from("second")];
      const docs = {
        "messages/r1": { item: "d-1", from: "me", at: new Date().toISOString(), text: "", files: [], audio: { mime: "audio/webm;codecs=opus", seconds: 7, parts: 2, state: "done" } },
        "messages/r1/parts/00000": { n: 0, data: parts[0].toString("base64") },
        "messages/r1/parts/00001": { n: 1, data: parts[1].toString("base64") },
      };
      const report = (await sync({ docs })).json<ImportReport>();
      expect(report.messages.added).toHaveLength(1);
      const id = report.messages.added[0].consusId;
      const audio = await app.inject({ method: "GET", url: `/api/recordings/${id}/audio` });
      expect(audio.statusCode).toBe(200);
      expect(audio.rawPayload.equals(Buffer.concat(parts))).toBe(true);
      const [msg] = await messages();
      expect(msg.recording).toMatchObject({ state: "done", parts: 2, seconds: 7 });
      await sync({ docs });
      await tick();
      expect(notifier.events.filter((e) => e.message.id === id)).toHaveLength(1);
    });

    it("leaves a recording still in progress on the page for the next sync", async () => {
      const docs = {
        "messages/r1": { item: "d-1", from: "me", at: new Date().toISOString(), audio: { mime: "audio/webm", seconds: 0, parts: 1, state: "recording" } },
        "messages/r1/parts/00000": { n: 0, data: "AAAA" },
      };
      const report = (await sync({ docs })).json<ImportReport>();
      expect(report.messages.pending).toEqual([{ id: "r1", reason: "still recording on the page" }]);
      expect(await messages()).toHaveLength(0);
    });

    it("reports a page that cannot be read on the item, once per distinct problem", async () => {
      const res = await sync({ error: "db_list failed: artifact not found" });
      expect(res.statusCode).toBe(200);
      expect(res.json<ImportReport>().problems).toEqual(["the page could not be read: db_list failed: artifact not found"]);
      await sync({ error: "db_list failed: artifact not found" });
      const notes = (await messages()).filter((m) => m.author === "artifact-sync");
      expect(notes).toHaveLength(1);
      expect(notes[0].role).toBe("agent");
      expect(notes[0].body).toContain("artifact not found");
      expect(auditRows("artifact_sync_error")).toHaveLength(1);

      const bad = await sync({ docs: "not records" });
      expect(bad.statusCode).toBe(422);
      expect(auditRows("artifact_sync_error")).toHaveLength(2);
    });

    it("reports a record it cannot read and still imports the rest", async () => {
      const report = (
        await sync({
          docs: {
            "messages/bad": { item: "d-1", from: "someone", at: "x" },
            "messages/ok": { item: "d-1", from: "me", at: new Date().toISOString(), text: "fine" },
            "messages/other": { item: "not-this-item", from: "me", at: new Date().toISOString(), text: "elsewhere" },
          },
        })
      ).json<ImportReport>();
      expect(report.messages.added.map((m) => m.id)).toEqual(["ok"]);
      expect(report.skipped.map((s) => s.path).sort()).toEqual(["messages/bad", "messages/other"]);
      expect(report.problems[0]).toMatch(/messages\/bad/);
    });

    it("validates the request and never touches another item", async () => {
      expect((await sync({ artifact: "http://claude.ai/x", docs: {} })).statusCode).toBe(400);
      expect((await sync({ itemType: "doc", docs: {} })).statusCode).toBe(400);
      expect((await sync({ itemId: "missing", docs: {} })).statusCode).toBe(404);
      expect((await sync({})).statusCode).toBe(400);
    });

    it("keeps the page private: its URL is stored only in Consus, and the export is the only thing an agent writes", async () => {
      await sync({ docs: {} });
      const row = db.prepare("SELECT artifact, item_type, item_id FROM artifact_syncs").get();
      expect(row).toEqual({ artifact: PAGE, item_type: "decision", item_id: "d-1" });
      // The URL is not put anywhere visible to other readers of the item.
      const item = db.prepare("SELECT claude_artifact_url FROM items WHERE id = 'd-1'").get() as { claude_artifact_url: string | null };
      expect(item.claude_artifact_url).toBeNull();
      expect(db.prepare("SELECT COUNT(*) AS n FROM artifact_links").get()).toEqual({ n: 0 });
    });
  });
});
