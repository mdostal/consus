import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

/** Stable per-checkout storage, including when invoked through a symlink. */
export function runtimePaths(
  cwd = process.cwd(),
  env: NodeJS.ProcessEnv = process.env,
  platform = process.platform,
  home = homedir(),
) {
  const repo = realpathSync(cwd);
  const base = platform === "win32"
    ? env.LOCALAPPDATA || join(home, "AppData", "Local")
    : platform === "darwin"
      ? join(home, "Library", "Application Support")
      : (env.XDG_DATA_HOME && isAbsolute(env.XDG_DATA_HOME) ? env.XDG_DATA_HOME : join(home, ".local", "share"));
  const key = createHash("sha256").update(repo).digest("hex");
  const dataDir = env.CONSUS_DATA_DIR || join(base, "consus", key);
  return {
    dbPath: env.CONSUS_DB_PATH || join(dataDir, "consus.sqlite"),
    projectsConfigPath: env.CONSUS_PROJECTS_CONFIG || join(dataDir, "projects.json"),
    attachmentsDir: env.CONSUS_ATTACHMENTS_DIR || join(dataDir, "attachments"),
  };
}

/** Before PANT-5019 the database lived in the repo. It isn't moved, so say where it is rather than start empty in silence. */
export function oldDatabaseNotice(dbPath: string, cwd = process.cwd()): string | null {
  const old = join(realpathSync(cwd), ".pHive", "consus.sqlite");
  if (existsSync(dbPath) || !existsSync(old)) return null;
  return `Starting with a new database at ${dbPath}. An older one is at ${old}; to keep using it, set CONSUS_DB_PATH to it, `
    + "CONSUS_PROJECTS_CONFIG to .pHive/consus-projects.json and CONSUS_ATTACHMENTS_DIR to .pHive/attachments.";
}
