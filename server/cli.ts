import { spawn } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildServer } from "./index.js";
import { oldDatabaseNotice, runtimePaths } from "./config/runtime-paths.js";

export function parseArgs(args: string[]) {
  let port = 0;
  let open = true;
  let help = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--no-open") open = false;
    else if (arg === "--help" || arg === "-h") help = true;
    else if (arg === "--port") {
      const value = args[++i];
      if (!value || !/^\d+$/.test(value) || Number(value) > 65535) {
        throw new Error("--port must be an integer from 0 to 65535");
      }
      port = Number(value);
    } else throw new Error(`Unknown argument: ${arg}`);
  }
  return { port, open, help };
}

function openBrowser(url: string) {
  const command = process.platform === "darwin" ? "open"
    : process.platform === "win32" ? "rundll32" : "xdg-open";
  const args = process.platform === "win32" ? ["url.dll,FileProtocolHandler", url] : [url];
  const child = spawn(command, args, { stdio: "ignore" });
  const failed = () => console.warn(`Could not open a browser. Open ${url} manually.`);
  child.once("error", failed);
  child.once("exit", (code) => { if (code) failed(); });
  child.unref();
}

export async function run(
  args = process.argv.slice(2),
  directory = process.cwd(),
  webRoot = fileURLToPath(new URL("../dist-web", import.meta.url)),
) {
  const options = parseArgs(args);
  if (options.help) {
    console.log("Usage: consus [--no-open] [--port 0-65535]\nOpen the current folder's .pHive plans and decisions. Ctrl-C stops the server.");
    return;
  }
  const cwd = realpathSync(directory);
  if (!existsSync(join(cwd, ".pHive")) || !statSync(join(cwd, ".pHive")).isDirectory()) {
    throw new Error("Run Consus from a folder containing .pHive.");
  }
  if (!existsSync(join(webRoot, "index.html"))) {
    throw new Error("The prebuilt web page is missing. Build the package before running Consus.");
  }
  const paths = runtimePaths(cwd);
  const notice = oldDatabaseNotice(paths.dbPath, cwd);
  if (notice) console.warn(notice);
  mkdirSync(dirname(paths.projectsConfigPath), { recursive: true });
  const app = buildServer({ ...paths, repos: { consus: cwd }, webRoot });
  const stop = async () => { await app.close(); };
  app.addHook("onClose", async () => {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
  });
  try {
    const ingested = await app.inject({ method: "POST", url: "/api/projects/consus/ingest" });
    if (ingested.statusCode !== 200) throw new Error(`Could not index the current folder (${ingested.statusCode}).`);
    const url = await app.listen({ port: options.port, host: "127.0.0.1" });
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    console.log(`Consus: ${url}\nPlans: ${url}/docs\nPress Ctrl-C to stop.`);
    if (options.open) openBrowser(url);
    return app;
  } catch (error) {
    await app.close();
    throw error;
  }
}
