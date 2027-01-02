// @vitest-environment node
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { oldDatabaseNotice, runtimePaths } from "./runtime-paths.js";

const work = mkdtempSync(join(tmpdir(), "consus-paths-"));
afterEach(() => rmSync(work, { recursive: true, force: true }));

it("isolates checkouts outside the repo, resolves symlinks, and honors storage overrides", () => {
  const repo = join(work, "repo");
  const other = join(work, "other");
  const alias = join(work, "alias");
  mkdirSync(repo); mkdirSync(other);
  symlinkSync(repo, alias, "dir");
  const env = { XDG_DATA_HOME: join(work, "data") };
  const paths = runtimePaths(repo, env, "linux", work);
  expect(paths.dbPath.startsWith(join(work, "data", "consus"))).toBe(true);
  expect(runtimePaths(alias, env, "linux", work)).toEqual(paths);
  expect(runtimePaths(other, env, "linux", work).dbPath).not.toEqual(paths.dbPath);
  expect(runtimePaths(repo, { XDG_DATA_HOME: "relative" }, "linux", work).dbPath)
    .toContain(join(work, ".local", "share", "consus"));
  expect(runtimePaths(repo, {}, "darwin", work).dbPath).toContain(join(work, "Library", "Application Support"));
  expect(runtimePaths(repo, { LOCALAPPDATA: join(work, "local") }, "win32", work).dbPath).toContain(join(work, "local"));
  expect(runtimePaths(repo, { CONSUS_DB_PATH: "chosen.db", CONSUS_PROJECTS_CONFIG: "chosen.json", CONSUS_ATTACHMENTS_DIR: "chosen-files" }))
    .toEqual({ dbPath: "chosen.db", projectsConfigPath: "chosen.json", attachmentsDir: "chosen-files" });
});

it("names an older database in the repo only while there is no new one", () => {
  const repo = join(work, "old");
  mkdirSync(join(repo, ".pHive"), { recursive: true });
  const dbPath = join(work, "new.sqlite");
  expect(oldDatabaseNotice(dbPath, repo)).toBeNull();
  writeFileSync(join(repo, ".pHive", "consus.sqlite"), "");
  expect(oldDatabaseNotice(dbPath, repo)).toContain("CONSUS_DB_PATH");
  writeFileSync(dbPath, "");
  expect(oldDatabaseNotice(dbPath, repo)).toBeNull();
});
