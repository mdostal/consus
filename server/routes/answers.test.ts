/**
 * @vitest-environment node
 *
 * PANT-3297 (consus#230): Agree / Disagree / Talk about it is an answer, not a
 * verdict; it can change until the agent acts; every change is audited;
 * drafts of unsent text live on the server and go away when sent.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import Database from "better-sqlite3";
import { runMigration } from "../db/migrate.js";
import { registerAnswerRoutes } from "./answers.js";
import { registerThreadRoutes } from "./threads.js";
import { registerDecisionRoutes } from "./decisions.js";
import { getAuditLog } from "../kb/store.js";

const PROPOSAL = {
  version: "dostal:proposal/v1",
  title: "Move the nightly backup to 02:00",
  context: "The 23:00 run collides with the import.",
  then: "The agent changes the cron schedule to 02:00 and nothing else.",
};

function insertItem(db: Database.Database, id: string) {
  const now = new Date().toISOString();
  db.prepare(
    "INSERT INTO items (id, type, title, status, created_at, updated_at, decision_payload) VALUES (?, 'decision_request', ?, 'open', ?, ?, ?)",
  ).run(id, PROPOSAL.title, now, now, JSON.stringify(PROPOSAL));
}

describe("answers and drafts", () => {
  let db: Database.Database;
  let app: FastifyInstance;

  beforeEach(async () => {
    db = new Database(":memory:");
    runMigration(db);
    app = Fastify();
    registerAnswerRoutes(app, { db });
    registerDecisionRoutes(app, { db });
    registerThreadRoutes(app, { db, notifier: { target: "test", notify: async () => ({ ok: true }) } });
    await app.ready();
    insertItem(db, "d-1");
  });

  afterEach(async () => {
    await app.close();
    db.close();
  });

  const put = (choice: unknown, id = "d-1") =>
    app.inject({ method: "PUT", url: `/api/decisions/${id}/answer`, payload: { choice } });
  const item = () =>
    db.prepare("SELECT status, decided_at FROM items WHERE id = 'd-1'").get() as { status: string; decided_at: string | null };

  it("starts with no answer, 404s for an unknown item and 400s for an unknown choice", async () => {
    const res = await app.inject({ method: "GET", url: "/api/decisions/d-1/answer" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ choice: null, locked: false });
    expect((await app.inject({ method: "GET", url: "/api/decisions/nope/answer" })).statusCode).toBe(404);
    expect((await put("agree", "nope")).statusCode).toBe(404);
    expect((await put("approve")).statusCode).toBe(400);
  });

  it("agree answers the item without a verdict; talk keeps it open; each change is audited", async () => {
    const agreed = await put("agree");
    expect(agreed.statusCode).toBe(200);
    expect(agreed.json()).toMatchObject({ choice: "agree", actor: "operator", locked: false });
    expect(item().status).toBe("open");
    expect(item().decided_at).not.toBeNull();

    const talk = await put("talk");
    expect(talk.json().choice).toBe("talk");
    expect(item()).toEqual({ status: "open", decided_at: null });

    // Same choice twice is not a second change.
    await put("talk");
    await put("disagree");
    expect(item().decided_at).not.toBeNull();

    const rows = getAuditLog(db, "d-1").filter((r) => r.field === "answer");
    expect(rows.map((r) => [r.old_value, r.new_value])).toEqual([
      [null, "agree"],
      ["agree", "talk"],
      ["talk", "disagree"],
    ]);
    // Talk / agree never record a verdict or a decision comment.
    expect(getAuditLog(db, "d-1").some((r) => r.field === "verdict")).toBe(false);
  });

  it("a decided item stays listed under all=1 and leaves the open queue; talk puts it back", async () => {
    await put("agree");
    const open = (await app.inject({ method: "GET", url: "/api/decisions" })).json() as Array<{ id: string }>;
    expect(open.map((d) => d.id)).not.toContain("d-1");
    await put("talk");
    const again = (await app.inject({ method: "GET", url: "/api/decisions" })).json() as Array<{ id: string }>;
    expect(again.map((d) => d.id)).toContain("d-1");
  });

  it("locks the answer once the agent has acted on it", async () => {
    const none = await app.inject({ method: "POST", url: "/api/decisions/d-1/answer/acted", payload: { author: "agent" } });
    expect(none.statusCode).toBe(409);
    expect((await app.inject({ method: "POST", url: "/api/decisions/d-1/answer/acted", payload: {} })).statusCode).toBe(400);

    await put("agree");
    const acted = await app.inject({
      method: "POST",
      url: "/api/decisions/d-1/answer/acted",
      payload: { author: "backup-agent", note: "cron moved" },
    });
    expect(acted.statusCode).toBe(200);
    expect(acted.json()).toMatchObject({ choice: "agree", locked: true, actedBy: "backup-agent", actedNote: "cron moved" });

    const late = await put("disagree");
    expect(late.statusCode).toBe(409);
    expect(late.json().error).toMatch(/already acted/);
    expect(late.json().answer.choice).toBe("agree");

    // A repeated delivery does not act twice.
    await app.inject({ method: "POST", url: "/api/decisions/d-1/answer/acted", payload: { author: "backup-agent" } });
    expect(getAuditLog(db, "d-1").filter((r) => r.field === "answer_acted")).toHaveLength(1);
  });

  it("clearing an answer (null) is a change too", async () => {
    await put("agree");
    const cleared = await put(null);
    expect(cleared.json().choice).toBeNull();
    expect(item().decided_at).toBeNull();
    expect(getAuditLog(db, "d-1").filter((r) => r.field === "answer")).toHaveLength(2);
  });

  it("saves, reads and deletes a draft; blank text deletes it; validates input", async () => {
    const url = "/api/drafts/decision/d-1";
    expect((await app.inject({ method: "GET", url })).json()).toMatchObject({ body: "", updatedAt: null });
    const saved = await app.inject({ method: "PUT", url, payload: { body: "half a thought" } });
    expect(saved.statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url })).json().body).toBe("half a thought");
    await app.inject({ method: "PUT", url, payload: { body: "   " } });
    expect((await app.inject({ method: "GET", url })).json().body).toBe("");

    await app.inject({ method: "PUT", url, payload: { body: "again" } });
    expect((await app.inject({ method: "DELETE", url })).statusCode).toBe(204);
    expect((await app.inject({ method: "GET", url })).json().body).toBe("");

    expect((await app.inject({ method: "PUT", url: "/api/drafts/Bad Type/x", payload: { body: "x" } })).statusCode).toBe(400);
    expect((await app.inject({ method: "PUT", url, payload: { body: 3 } })).statusCode).toBe(400);
    expect((await app.inject({ method: "PUT", url, payload: { body: "x".repeat(64 * 1024 + 1) } })).statusCode).toBe(413);
  });

  it("sending a message on the item's conversation deletes its draft", async () => {
    const url = "/api/drafts/decision/d-1";
    await app.inject({ method: "PUT", url, payload: { body: "first" } });
    const created = await app.inject({ method: "POST", url: "/api/threads", payload: { itemType: "decision", itemId: "d-1", body: "first" } });
    expect(created.statusCode).toBe(201);
    expect((await app.inject({ method: "GET", url })).json().body).toBe("");

    await app.inject({ method: "PUT", url, payload: { body: "second" } });
    await app.inject({ method: "POST", url: `/api/threads/${created.json().id}/messages`, payload: { body: "second" } });
    expect((await app.inject({ method: "GET", url })).json().body).toBe("");
  });

  it("a message on an anchored thread leaves the item's draft alone", async () => {
    const url = "/api/drafts/decision/d-1";
    await app.inject({ method: "PUT", url, payload: { body: "keep me" } });
    await app.inject({
      method: "POST",
      url: "/api/threads",
      payload: { itemType: "decision", itemId: "d-1", body: "about line 3", anchor: { line: 3 } },
    });
    expect((await app.inject({ method: "GET", url })).json().body).toBe("keep me");
  });

  it("files a dostal:proposal/v1 decision only when `then` says what happens", async () => {
    const ok = await app.inject({
      method: "POST",
      url: "/api/decisions",
      payload: { id: "p-1", title: "t", decision_payload: PROPOSAL },
    });
    expect(ok.statusCode).toBeLessThan(300);
    const bad = await app.inject({
      method: "POST",
      url: "/api/decisions",
      payload: { id: "p-2", title: "t", decision_payload: { ...PROPOSAL, then: " " } },
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toMatch(/then/);
  });
});
