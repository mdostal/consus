/**
 * @vitest-environment node
 *
 * PANT-1628 (pantheon-v2 tb-04): runs the HTTP checks declared in
 * .pantheon/smoke.yaml against an in-process server the same way
 * pantheon-v2's bin/pantheon-redeploy does (status code, then a plain
 * substring of the body), so a route change that would roll every deploy
 * back fails here first. It also proves the checks can fail: a broken
 * database or a missing web build must make at least one check fail.
 */
import { describe, it, expect, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { load as parseYaml } from "js-yaml";
import Database from "better-sqlite3";
import type { FastifyInstance } from "fastify";
import { buildServer } from "./index.js";

interface HttpCheck {
  name: string;
  http: { path: string; port?: number; expect_status?: number; expect_contains?: string };
}

const spec = parseYaml(readFileSync(fileURLToPath(new URL("../.pantheon/smoke.yaml", import.meta.url)), "utf8")) as {
  checks: Array<HttpCheck | { name: string; command: string[] }>;
};
const httpChecks = spec.checks.filter((c): c is HttpCheck => "http" in c);

async function runCheck(app: FastifyInstance, check: HttpCheck): Promise<string | null> {
  const res = await app.inject({ method: "GET", url: check.http.path });
  const status = check.http.expect_status ?? 200;
  if (res.statusCode !== status) return `HTTP ${res.statusCode}, expected ${status}`;
  if (check.http.expect_contains && !res.body.includes(check.http.expect_contains)) {
    return `body does not contain ${check.http.expect_contains}`;
  }
  return null;
}

describe(".pantheon/smoke.yaml", () => {
  const dirs: string[] = [];
  const apps: FastifyInstance[] = [];

  function setup() {
    const dir = mkdtempSync(join(tmpdir(), "consus-smoke-"));
    dirs.push(dir);
    const webRoot = join(dir, "web");
    const dbPath = join(dir, "consus.sqlite");
    // Same root element as web/index.html, which the web-ui check looks for.
    mkdirSync(webRoot);
    writeFileSync(join(webRoot, "index.html"), '<!doctype html><html><body><div id="root"></div></body></html>');
    return { dir, webRoot, dbPath };
  }

  afterEach(async () => {
    for (const app of apps.splice(0)) await app.close();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("declares only read-only HTTP checks on the container port", () => {
    expect(httpChecks.length).toBeGreaterThan(0);
    expect(httpChecks.length).toBe(spec.checks.length);
    for (const check of httpChecks) expect(check.http.port ?? 8722).toBe(8722);
  });

  it("every check passes against a healthy server", async () => {
    const { webRoot, dbPath } = setup();
    const app = buildServer({ dbPath, webRoot });
    apps.push(app);
    for (const check of httpChecks) {
      expect({ check: check.name, failure: await runCheck(app, check) }).toEqual({ check: check.name, failure: null });
    }
  });

  it("the web-ui check fails when the web build is missing", async () => {
    const { dir, dbPath } = setup();
    const app = buildServer({ dbPath, webRoot: join(dir, "no-such-dist-web") });
    apps.push(app);
    const webUi = httpChecks.find((c) => c.name === "web-ui");
    expect(webUi).toBeDefined();
    expect(await runCheck(app, webUi!)).toMatch(/HTTP 404/);
  });

  it("the api-metrics check fails when the database schema is broken", async () => {
    const { webRoot, dbPath } = setup();
    const app = buildServer({ dbPath, webRoot });
    apps.push(app);
    const other = new Database(dbPath);
    other.pragma("foreign_keys = OFF");
    other.exec("DROP TABLE items");
    other.close();
    const metrics = httpChecks.find((c) => c.name === "api-metrics");
    expect(metrics).toBeDefined();
    expect(await runCheck(app, metrics!)).toMatch(/HTTP 500/);
  });
});
