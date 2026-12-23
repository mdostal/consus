import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";

/**
 * PANT-3300 (consus#233): turning a recording into text on the operator's
 * own machine. Consus ships no speech model; it calls one the operator has
 * set up, through one of two engines, both chosen by environment only:
 *
 *   CONSUS_TRANSCRIBE_COMMAND   a local command, as a JSON argv array, e.g.
 *                               ["uv","run","clips.py","{file}"]. {file} is the
 *                               audio file, {mime} its type. stdout is the text.
 *   CONSUS_TRANSCRIBE_URL       a local HTTP service. The audio is POSTed raw
 *                               (Content-Type: the audio type); the answer is
 *                               JSON {"text": "..."} or plain text.
 *
 * Neither set: no engine, and recordings say they are not written out. A URL
 * whose host is not this machine is refused unless
 * CONSUS_TRANSCRIBE_ALLOW_REMOTE=1, so no sound leaves the machine by default.
 * Nothing about the engine ever comes from a request.
 */

export interface TranscribeInput {
  /** A file holding the whole recording. */
  path: string;
  mime: string;
}

export interface TranscriptionEngine {
  /** Shown to the operator and stored with the text: "command" or "http". */
  readonly name: string;
  transcribe(input: TranscribeInput): Promise<string>;
}

export class EngineConfigError extends Error {}

export const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
/** More text than this from an engine is an error, not a transcript. */
export const MAX_OUTPUT_BYTES = 1024 * 1024;

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

/** True for localhost, 127.0.0.0/8 and ::1. */
export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (LOOPBACK_HOSTS.has(host) || host.endsWith(".localhost")) return true;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

function timeoutFrom(raw: string | undefined): number {
  const value = Number(raw);
  return raw && Number.isFinite(value) && value >= 1000 ? Math.floor(value) : DEFAULT_TIMEOUT_MS;
}

/** Parses CONSUS_TRANSCRIBE_COMMAND: a non-empty JSON array of strings. */
export function parseCommand(raw: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new EngineConfigError('CONSUS_TRANSCRIBE_COMMAND must be a JSON array, e.g. ["whisper-cli","-f","{file}"]');
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || !parsed.every((p) => typeof p === "string" && p.length > 0)) {
    throw new EngineConfigError("CONSUS_TRANSCRIBE_COMMAND must be a non-empty JSON array of strings");
  }
  return parsed as string[];
}

/** Fills {file} and {mime}; with no {file} anywhere, the file is appended. */
export function commandArgs(argv: readonly string[], input: TranscribeInput): string[] {
  const hasFile = argv.some((a) => a.includes("{file}"));
  const filled = argv.map((a) => a.replaceAll("{file}", input.path).replaceAll("{mime}", input.mime));
  return hasFile ? filled : [...filled, input.path];
}

export class CommandEngine implements TranscriptionEngine {
  readonly name = "command";
  constructor(
    private readonly argv: readonly string[],
    private readonly timeoutMs: number = DEFAULT_TIMEOUT_MS,
  ) {}

  transcribe(input: TranscribeInput): Promise<string> {
    const [file, ...args] = commandArgs(this.argv, input);
    return new Promise((resolve, reject) => {
      // No shell: the audio path and the configured words are passed as is.
      execFile(
        file,
        args,
        { timeout: this.timeoutMs, maxBuffer: MAX_OUTPUT_BYTES, windowsHide: true },
        (error, stdout, stderr) => {
          if (error) {
            const killed = (error as NodeJS.ErrnoException & { killed?: boolean }).killed;
            const detail = String(stderr || "").trim().split("\n").slice(-3).join(" ").slice(0, 500);
            const reason = killed
              ? `the speech-to-text command took longer than ${Math.round(this.timeoutMs / 1000)} s`
              : (error as NodeJS.ErrnoException).code === "ENOENT"
                ? `the speech-to-text command was not found: ${file}`
                : `the speech-to-text command failed${detail ? `: ${detail}` : ` (${error.message})`}`;
            reject(new Error(reason));
            return;
          }
          resolve(String(stdout).trim());
        },
      );
    });
  }
}

export class HttpEngine implements TranscriptionEngine {
  readonly name = "http";
  constructor(
    private readonly url: URL,
    private readonly timeoutMs: number = DEFAULT_TIMEOUT_MS,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async transcribe(input: TranscribeInput): Promise<string> {
    const audio = await readFile(input.path);
    let res: Response;
    try {
      res = await this.fetchImpl(this.url, {
        method: "POST",
        headers: { "content-type": input.mime, accept: "application/json, text/plain" },
        body: new Uint8Array(audio),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      const name = (error as Error).name;
      throw new Error(
        name === "TimeoutError" || name === "AbortError"
          ? `the speech-to-text service took longer than ${Math.round(this.timeoutMs / 1000)} s`
          : `the speech-to-text service could not be reached at ${this.url.origin}`,
      );
    }
    const raw = await res.text();
    if (raw.length > MAX_OUTPUT_BYTES) throw new Error("the speech-to-text service sent back too much text");
    if (!res.ok) throw new Error(`the speech-to-text service answered HTTP ${res.status}${raw ? `: ${raw.slice(0, 200)}` : ""}`);
    const type = res.headers.get("content-type") ?? "";
    if (type.includes("json")) {
      let body: unknown;
      try {
        body = JSON.parse(raw);
      } catch {
        throw new Error("the speech-to-text service sent back JSON that could not be read");
      }
      const text = (body as { text?: unknown } | null)?.text;
      if (typeof text !== "string") throw new Error('the speech-to-text service sent back JSON with no "text"');
      return text.trim();
    }
    return raw.trim();
  }
}

/**
 * The engine the environment asks for, or null when none is set. Throws
 * EngineConfigError for a setting that is present but wrong, so a typo is
 * reported at start-up instead of every recording silently not being
 * written out.
 */
export function engineFromEnv(env: NodeJS.ProcessEnv): TranscriptionEngine | null {
  const command = env.CONSUS_TRANSCRIBE_COMMAND?.trim();
  const url = env.CONSUS_TRANSCRIBE_URL?.trim();
  const timeoutMs = timeoutFrom(env.CONSUS_TRANSCRIBE_TIMEOUT_MS);
  if (command && url) {
    throw new EngineConfigError("set CONSUS_TRANSCRIBE_COMMAND or CONSUS_TRANSCRIBE_URL, not both");
  }
  if (command) return new CommandEngine(parseCommand(command), timeoutMs);
  if (url) {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new EngineConfigError(`CONSUS_TRANSCRIBE_URL is not a URL: ${url}`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new EngineConfigError("CONSUS_TRANSCRIBE_URL must be http or https");
    }
    if (!isLoopbackHost(parsed.hostname) && env.CONSUS_TRANSCRIBE_ALLOW_REMOTE !== "1") {
      throw new EngineConfigError(
        `CONSUS_TRANSCRIBE_URL points at ${parsed.hostname}, which is not this machine. Recordings stay local unless CONSUS_TRANSCRIBE_ALLOW_REMOTE=1 is also set.`,
      );
    }
    return new HttpEngine(parsed, timeoutMs);
  }
  return null;
}
