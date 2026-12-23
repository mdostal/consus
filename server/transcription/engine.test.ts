/**
 * @vitest-environment node
 *
 * PANT-3300 (consus#233): the speech-to-text engine sits behind one
 * interface, a local command or a local HTTP service, and sound does not
 * leave the machine unless the operator says so.
 */
import { describe, it, expect } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CommandEngine,
  EngineConfigError,
  HttpEngine,
  commandArgs,
  engineFromEnv,
  isLoopbackHost,
  parseCommand,
} from "./engine.js";

describe("speech-to-text engine settings", () => {
  it("is off with nothing set", () => {
    expect(engineFromEnv({})).toBeNull();
    expect(engineFromEnv({ CONSUS_TRANSCRIBE_COMMAND: "  ", CONSUS_TRANSCRIBE_URL: "" })).toBeNull();
  });

  it("reads a command as a JSON array and refuses anything else", () => {
    expect(parseCommand('["whisper-cli","-f","{file}"]')).toEqual(["whisper-cli", "-f", "{file}"]);
    expect(() => parseCommand("whisper-cli -f x")).toThrow(EngineConfigError);
    expect(() => parseCommand("[]")).toThrow(EngineConfigError);
    expect(() => parseCommand('["ok", 3]')).toThrow(EngineConfigError);
    expect(engineFromEnv({ CONSUS_TRANSCRIBE_COMMAND: '["stt"]' })?.name).toBe("command");
  });

  it("fills {file} and {mime}, and adds the file when it is not named", () => {
    const input = { path: "/tmp/a.webm", mime: "audio/webm" };
    expect(commandArgs(["stt", "--in={file}", "--type", "{mime}"], input)).toEqual([
      "stt",
      "--in=/tmp/a.webm",
      "--type",
      "audio/webm",
    ]);
    expect(commandArgs(["stt", "-q"], input)).toEqual(["stt", "-q", "/tmp/a.webm"]);
  });

  it("keeps sound on this machine: a URL elsewhere needs CONSUS_TRANSCRIBE_ALLOW_REMOTE=1", () => {
    expect(engineFromEnv({ CONSUS_TRANSCRIBE_URL: "http://127.0.0.1:8090/inference" })?.name).toBe("http");
    expect(engineFromEnv({ CONSUS_TRANSCRIBE_URL: "http://localhost:8090/" })?.name).toBe("http");
    expect(() => engineFromEnv({ CONSUS_TRANSCRIBE_URL: "https://speech.example.com/v1" })).toThrow(/not this machine/);
    expect(
      engineFromEnv({ CONSUS_TRANSCRIBE_URL: "https://speech.example.com/v1", CONSUS_TRANSCRIBE_ALLOW_REMOTE: "1" })?.name,
    ).toBe("http");
    expect(() => engineFromEnv({ CONSUS_TRANSCRIBE_URL: "ftp://127.0.0.1/" })).toThrow(/http or https/);
    expect(() => engineFromEnv({ CONSUS_TRANSCRIBE_URL: "not a url" })).toThrow(/not a URL/);
    expect(() =>
      engineFromEnv({ CONSUS_TRANSCRIBE_URL: "http://127.0.0.1/", CONSUS_TRANSCRIBE_COMMAND: '["stt"]' }),
    ).toThrow(/not both/);
  });

  it("knows which hosts are this machine", () => {
    for (const h of ["localhost", "LOCALHOST", "127.0.0.1", "127.8.9.10", "::1", "[::1]", "stt.localhost"]) {
      expect(isLoopbackHost(h)).toBe(true);
    }
    for (const h of ["10.0.0.2", "192.168.1.4", "example.com", "127.0.0.1.example.com", "localhost.example.com"]) {
      expect(isLoopbackHost(h)).toBe(false);
    }
  });
});

describe("CommandEngine", () => {
  const dir = mkdtempSync(join(tmpdir(), "consus-engine-"));
  const audio = join(dir, "a.webm");
  writeFileSync(audio, "fake sound");
  const script = (name: string, body: string) => {
    const p = join(dir, name);
    writeFileSync(p, body);
    return p;
  };

  it("runs the command without a shell and returns what it printed", async () => {
    const s = script("ok.cjs", 'const fs=require("fs");process.stdout.write("  heard: "+fs.readFileSync(process.argv[2],"utf8")+"\\n")');
    const engine = new CommandEngine([process.execPath, s, "{file}"]);
    await expect(engine.transcribe({ path: audio, mime: "audio/webm" })).resolves.toBe("heard: fake sound");
  });

  it("reports a failing command with the end of what it wrote to stderr", async () => {
    const s = script("bad.cjs", 'process.stderr.write("model file missing\\n");process.exit(2)');
    const engine = new CommandEngine([process.execPath, s]);
    await expect(engine.transcribe({ path: audio, mime: "audio/webm" })).rejects.toThrow(/failed: model file missing/);
  });

  it("reports a command that is not installed, and one that takes too long", async () => {
    await expect(
      new CommandEngine([join(dir, "no-such-stt")]).transcribe({ path: audio, mime: "audio/webm" }),
    ).rejects.toThrow(/not found/);
    const s = script("slow.cjs", "setTimeout(()=>{},10000)");
    await expect(
      new CommandEngine([process.execPath, s], 300).transcribe({ path: audio, mime: "audio/webm" }),
    ).rejects.toThrow(/took longer/);
  });

  it("cleans up", () => {
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("HttpEngine", () => {
  const dir = mkdtempSync(join(tmpdir(), "consus-engine-http-"));
  const audio = join(dir, "a.webm");
  writeFileSync(audio, "sound bytes");
  const url = new URL("http://127.0.0.1:8090/inference");

  it("posts the raw sound with its type and reads JSON {text} or plain text", async () => {
    let seen: { body: string; type: string | null } | null = null;
    const fetchJson = (async (_u: URL, init: RequestInit) => {
      seen = { body: Buffer.from(init.body as Uint8Array).toString(), type: new Headers(init.headers).get("content-type") };
      return new Response(JSON.stringify({ text: " hello there " }), { headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    await expect(new HttpEngine(url, 5000, fetchJson).transcribe({ path: audio, mime: "audio/webm" })).resolves.toBe(
      "hello there",
    );
    expect(seen).toEqual({ body: "sound bytes", type: "audio/webm" });

    const fetchText = (async () => new Response("plain words\n", { headers: { "content-type": "text/plain" } })) as unknown as typeof fetch;
    await expect(new HttpEngine(url, 5000, fetchText).transcribe({ path: audio, mime: "audio/webm" })).resolves.toBe(
      "plain words",
    );
  });

  it("reports an error status, JSON without text, and a service that is down", async () => {
    const f500 = (async () => new Response("model crashed", { status: 500 })) as unknown as typeof fetch;
    await expect(new HttpEngine(url, 5000, f500).transcribe({ path: audio, mime: "audio/webm" })).rejects.toThrow(
      /HTTP 500: model crashed/,
    );
    const fNoText = (async () =>
      new Response("{}", { headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
    await expect(new HttpEngine(url, 5000, fNoText).transcribe({ path: audio, mime: "audio/webm" })).rejects.toThrow(
      /no "text"/,
    );
    const fDown = (async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    await expect(new HttpEngine(url, 5000, fDown).transcribe({ path: audio, mime: "audio/webm" })).rejects.toThrow(
      /could not be reached at http:\/\/127.0.0.1:8090/,
    );
  });

  it("cleans up", () => {
    rmSync(dir, { recursive: true, force: true });
  });
});
