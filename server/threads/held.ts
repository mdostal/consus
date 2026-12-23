import type Database from "better-sqlite3";
import type { ThreadBus } from "./bus.js";
import type { ThreadNotifier } from "./notifier.js";
import { deliverMessage, getThread, heldMessagesReady, releaseHeldMessage } from "./store.js";
import { threadIdOf } from "../recordings/store.js";

/**
 * PANT-3301 (consus#234): a finished recording is held until its text is
 * written out or fails, then sent as one event carrying the text.
 * releaseHeldMessage is true once per message, so it is sent once however
 * many times the queue reports a change.
 */
export class HeldRecordingSender {
  private readonly inflight = new Set<Promise<void>>();

  constructor(
    private readonly opts: {
      db: Database.Database;
      notifier: ThreadNotifier;
      bus: ThreadBus;
      /** Base URL for the event's replyUrl. */
      baseUrl: () => string;
    },
  ) {}

  /** TranscriptionQueue's onChange: sends the message once its text is done or failed. */
  transcriptChanged(messageId: number): void {
    const { db } = this.opts;
    const threadId = threadIdOf(db, messageId);
    const thread = threadId ? getThread(db, threadId) : null;
    const state = thread?.messages.find((m) => m.id === messageId)?.recording?.transcript?.state;
    if (state === "done" || state === "failed") this.send(messageId);
  }

  /** After a restart: sends every held recording that has its text now,
   *  or all of them when speech-to-text is no longer set up. */
  sweep(transcriptionOn: boolean): void {
    for (const id of heldMessagesReady(this.opts.db, transcriptionOn)) this.send(id);
  }

  /** Resolves once every send started so far has finished (tests, shutdown). */
  async idle(): Promise<void> {
    while (this.inflight.size) await Promise.all([...this.inflight]);
  }

  private send(messageId: number): void {
    const { db, notifier, bus, baseUrl } = this.opts;
    if (!releaseHeldMessage(db, messageId)) return;
    const threadId = threadIdOf(db, messageId);
    if (!threadId) return;
    const publish = () => {
      const thread = getThread(db, threadId);
      if (thread) bus.publish(thread);
    };
    publish();
    const p: Promise<void> = deliverMessage(db, notifier, threadId, messageId, baseUrl())
      .then(publish, publish)
      .finally(() => this.inflight.delete(p));
    this.inflight.add(p);
  }
}
