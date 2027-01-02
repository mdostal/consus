// @vitest-environment node
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { parseArgs, run } from "./cli.js";

it("chooses a free port and accepts explicit headless startup", () => {
  expect(parseArgs([])).toEqual({ port: 0, open: true, help: false });
  expect(parseArgs(["--port", "8722", "--no-open"])).toEqual({ port: 8722, open: false, help: false });
  for (const args of [["--port"], ["--port", "-1"], ["--port", "65536"], ["--port", "2.5"], ["--host", "0.0.0.0"]]) {
    expect(() => parseArgs(args)).toThrow();
  }
});

it("serves and indexes plans and decisions without adding files to the inspected repo", async () => {
  const work = mkdtempSync(join(tmpdir(), "consus-launch-"));
  const repo = join(work, "repo");
  const web = join(work, "web");
  mkdirSync(join(repo, ".pHive", "planning"), { recursive: true });
  mkdirSync(web);
  writeFileSync(join(web, "index.html"), "<html>Prebuilt UI</html>");
  const decision = {
    version: "dostal:decision-request/v1", title: "Choose a release", context: "Plan",
    options: [{ id: "A", title: "Small", tradeoffs: "Less scope" }, { id: "B", title: "Large", tradeoffs: "More scope" }], recommended: "A",
  };
  writeFileSync(join(repo, ".pHive", "planning", "release.md"), "# Plan\n\n```decision-request\n" + JSON.stringify(decision) + "\n```\n");
  execFileSync("git", ["init", "-q", repo]);
  execFileSync("git", ["add", "."], { cwd: repo });
  const status = () => execFileSync("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: repo, encoding: "utf8" });
  const before = status();
  vi.stubEnv("CONSUS_DATA_DIR", join(work, "data"));
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  let app: Awaited<ReturnType<typeof run>> = undefined;
  try {
    app = await run(["--no-open"], repo, web);
    expect(app).toBeDefined();
    expect(app!.addresses()[0].address).toBe("127.0.0.1");
    expect((await app!.inject("/")).body).toContain("Prebuilt UI");
    expect((await app!.inject("/api/docs")).body).toContain("release.md");
    expect((await app!.inject("/api/decisions")).json()).toEqual(expect.arrayContaining([expect.objectContaining({ title: "Choose a release" })]));
    expect(status()).toBe(before);
    expect(readdirSync(join(repo, ".pHive"))).toEqual(["planning"]);
  } finally {
    await app?.close();
    log.mockRestore();
    vi.unstubAllEnvs();
    rmSync(work, { recursive: true, force: true });
  }
});
