import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import type { StorageAdapter } from "../storage/adapter.js";
import { readAudio } from "../recordings/store.js";
import type { TranscriptionEngine } from "./engine.js";
import { claimTranscript, completeTranscript, dueRecordings, failTranscript, resetWorking } from "./store.js";

/** How often ended recordings nobody kicked (cut short, or due after a
 *  restart) are looked for. */
export const SWEEP_MS = 15_000;

export interface TranscriptionQueueOptions {
  db: Database.Database;
  storage: StorageAdapter;
  engine: TranscriptionEngine;
  /** Called after a recording's text changed state, with its message id. */
  onChange?: (messageId: number) => void;
  sweepMs?: number;
  /** Where the joined audio is written for the engine; deleted afterwards. */
  tmpDir?: string;
}

/**
 * PANT-3300 (consus#233): writes recordings out one at a time, on this
 * machine. `kick()` after a recording is finished; a timer sweeps up the
 * rest (cut short with no Stop, or left over from before a restart). One at
 * a time on purpose: speech models are heavy and this runs next to the
 * operator's own work.
 */
export class TranscriptionQueue {
  private running: Promise<void> | null = null;
  private again = false;
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(private readonly options: TranscriptionQueueOptions) {}

  /** Puts anything left 'working' by a previous process back in line and
   *  starts the sweep timer. */
  start(): void {
    resetWorking(this.options.db);
    const every = this.options.sweepMs ?? SWEEP_MS;
    this.timer = setInterval(() => this.kick(), every);
    this.timer.unref();
    this.kick();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Look for due recordings now. Safe to call often. */
  kick(): void {
    if (this.stopped) return;
    if (this.running) {
      this.again = true;
      return;
    }
    this.running = this.drain()
      .catch(() => undefined)
      .finally(() => {
      this.running = null;
      if (this.again && !this.stopped) {
        this.again = false;
        this.kick();
      }
    });
  }

  /** Resolves when nothing is being written out (for tests). */
  async idle(): Promise<void> {
    while (this.running) await this.running;
  }

  private async drain(): Promise<void> {
    for (;;) {
      if (this.stopped) return;
      const due = dueRecordings(this.options.db);
      if (due.length === 0) return;
      for (const messageId of due) {
        if (this.stopped) return;
        await this.runOne(messageId);
      }
    }
  }

  private async runOne(messageId: number): Promise<void> {
    const { db, storage, engine, onChange } = this.options;
    const claim = claimTranscript(db, messageId, engine.name);
    if (!claim) return;
    onChange?.(messageId);
    let dir: string | null = null;
    try {
      const { mime, data } = await readAudio(db, storage, messageId);
      dir = await mkdtemp(join(this.options.tmpDir ?? tmpdir(), "consus-transcribe-"));
      // "audio/webm;codecs=opus" -> "webm": engines (and ffmpeg) go by the extension.
      const ext = (mime.split(";")[0].split("/")[1] ?? "").replace(/[^a-z0-9]/gi, "") || "audio";
      const path = join(dir, `recording-${messageId}.${ext}`);
      await writeFile(path, data, { mode: 0o600 });
      const text = await engine.transcribe({ path, mime });
      completeTranscript(db, messageId, text, claim.parts);
    } catch (error) {
      failTranscript(db, messageId, (error as Error).message || "speech-to-text failed");
    } finally {
      if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
    onChange?.(messageId);
  }
}
