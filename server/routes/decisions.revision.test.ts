/**
 * PANT-3683: a second verdict does not replace the first unnoticed. Each
 * decision carries a `revision` that changes with its content and state; a
 * verdict may name `expected_revision`, and a decided item takes a new verdict
 * only with `replace: true`. Both refusals are a 409 with the current state.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import Database from "better-sqlite3";
import { runMigration } from "../db/migrate.js";
import { registerDecisionRoutes } from "./decisions.js";
import { registerInteractionRoutes } from "./interactions.js";

const PAYLOAD = {
  version: "dostal:decision-request/v1",
  context: "Pick one.",
  options: [
    { id: "A", title: "First" },
    { id: "B", title: "Second" },
  ],
  recommended: "A",
};

describe("decision revision and verdict conflicts", () => {
  let db: Database.Database;
  let app: FastifyInstance;

  beforeEach(async () => {
    db = new Database(":memory:");
    runMigration(db);
    app = Fastify();
    registerDecisionRoutes(app, { db });
    registerInteractionRoutes(app, { db });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    db.close();
  });

  async function create(id = "dec-1") {
    const res = await app.inject({ method: "POST", url: "/api/decisions", payload: { id, title: "Which?", decision_payload: PAYLOAD } });
    expect(res.statusCode).toBe(201);
    return res.json() as { revision: string };
  }

  async function revisionOf(id = "dec-1"): Promise<string> {
    const res = await app.inject({ method: "GET", url: "/api/decisions?all=1" });
    const item = (res.json() as Array<{ id: string; revision: string }>).find((d) => d.id === id);
    if (!item) throw new Error(`no decision ${id}`);
    return item.revision;
  }

  function verdict(body: Record<string, unknown>, id = "dec-1") {
    return app.inject({ method: "POST", url: `/api/decisions/${id}/verdict`, payload: body });
  }

  it("lists each decision with a revision, the same one the create response gave", async () => {
    const created = await create();
    expect(created.revision).toMatch(/^[0-9a-f]{16}$/);
    expect(await revisionOf()).toBe(created.revision);
    // A read changes nothing.
    expect(await revisionOf()).toBe(created.revision);
    // The list shape gains `revision` only, not the updated_at it is built from.
    const res = await app.inject({ method: "GET", url: "/api/decisions" });
    expect(res.json()[0]).not.toHaveProperty("updated_at");
    expect(res.json()[0]).not.toHaveProperty("last_audit_id");
  });

  it("changes the revision when the content changes", async () => {
    const { revision } = await create();
    const res = await app.inject({
      method: "PATCH",
      url: "/api/decisions/dec-1/context",
      payload: { context: "Pick one, carefully.", actor: "agent" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().revision).not.toBe(revision);
    expect(await revisionOf()).toBe(res.json().revision);
  });

  it("changes the revision when the state changes, and returns the new one from the verdict", async () => {
    const { revision } = await create();
    const res = await verdict({ verdict: { kind: "accepted" } });
    expect(res.statusCode).toBe(200);
    expect(res.json().revision).not.toBe(revision);
    expect(await revisionOf()).toBe(res.json().revision);
  });

  it("records a verdict whose expected_revision matches", async () => {
    const { revision } = await create();
    const res = await verdict({ verdict: { kind: "option_chosen", optionId: "B" }, expected_revision: revision });
    expect(res.statusCode).toBe(200);
  });

  it("409s with the current state when expected_revision is stale, and writes nothing", async () => {
    const { revision } = await create();
    await app.inject({
      method: "PATCH",
      url: "/api/decisions/dec-1/context",
      payload: { context: "Changed underneath.", actor: "agent" },
    });
    const current = await revisionOf();

    const res = await verdict({ verdict: { kind: "accepted" }, expected_revision: revision });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({
      error: "decision has changed since it was read",
      current: { id: "dec-1", status: "open", decided_at: null, revision: current, verdict: null },
    });
    const row = db.prepare("SELECT decided_at FROM items WHERE id = 'dec-1'").get() as { decided_at: string | null };
    expect(row.decided_at).toBeNull();
    const verdicts = db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE item_id = 'dec-1' AND field = 'verdict'").get() as { n: number };
    expect(verdicts.n).toBe(0);
  });

  it("409s a second verdict on a decided item, naming the first", async () => {
    await create();
    const first = await verdict({ verdict: { kind: "option_chosen", optionId: "A" } });
    expect(first.statusCode).toBe(200);

    const second = await verdict({ verdict: { kind: "option_chosen", optionId: "B" } });
    expect(second.statusCode).toBe(409);
    expect(second.json()).toMatchObject({
      error: "decision is already decided; send replace: true to replace the verdict",
      current: {
        status: "done",
        decided_at: first.json().decided_at,
        revision: first.json().revision,
        verdict: { kind: "option_chosen", optionId: "A" },
      },
    });
    const verdicts = db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE item_id = 'dec-1' AND field = 'verdict'").get() as { n: number };
    expect(verdicts.n).toBe(1);
  });

  it("replaces the verdict on a decided item with replace: true", async () => {
    await create();
    const first = await verdict({ verdict: { kind: "option_chosen", optionId: "A" } });
    const second = await verdict({
      verdict: { kind: "option_chosen", optionId: "B" },
      replace: true,
      expected_revision: first.json().revision,
    });
    expect(second.statusCode).toBe(200);
    expect(second.json().revision).not.toBe(first.json().revision);
  });

  it("still checks expected_revision when replacing", async () => {
    const { revision } = await create();
    await verdict({ verdict: { kind: "option_chosen", optionId: "A" } });
    const res = await verdict({ verdict: { kind: "option_chosen", optionId: "B" }, replace: true, expected_revision: revision });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe("decision has changed since it was read");
  });

  it("takes a new verdict without replace after a reject reopened the item", async () => {
    await create();
    await verdict({ verdict: { kind: "rejected_iteration_requested", commentary: "again" } });
    const res = await verdict({ verdict: { kind: "accepted" } });
    expect(res.statusCode).toBe(200);
  });

  it("400s a malformed expected_revision or replace", async () => {
    await create();
    expect((await verdict({ verdict: { kind: "accepted" }, expected_revision: 3 })).statusCode).toBe(400);
    expect((await verdict({ verdict: { kind: "accepted" }, replace: "yes" })).statusCode).toBe(400);
  });
});
