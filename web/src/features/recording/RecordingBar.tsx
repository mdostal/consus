import { useEffect, useState } from "react";
import { clock, stopAndSend, useRecorder } from "./recorder";

/**
 * PANT-3299: the bar shown while a recording runs, mounted once for the
 * whole app so it stays put whatever the operator does on the page. It names
 * the item, counts the time, says how much is saved, and holds the only
 * control that ends a recording: Stop and send.
 */
export function RecordingBar() {
  const state = useRecorder();
  const [now, setNow] = useState(() => Date.now());
  const active = state.status === "recording" || state.status === "sending";

  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, [active]);

  if (state.status === "starting") {
    return (
      <div className="recording-bar" role="region" aria-label="Recording">
        <p className="recording-bar__line" role="status">
          Starting the microphone for <b>{state.itemName}</b>…
        </p>
      </div>
    );
  }
  if (!active) return null;

  const elapsed = Math.max(0, (Math.min(now, Date.now()) - state.startedAt) / 1000);
  const sending = state.status === "sending";
  return (
    <div className="recording-bar" role="region" aria-label="Recording">
      <span className={`recording-bar__dot${sending ? " recording-bar__dot--off" : ""}`} aria-hidden="true" />
      <div className="recording-bar__text">
        <p className="recording-bar__line">
          {sending ? "Sending recording about " : "Recording about "}
          <b className="recording-bar__item">{state.itemName}</b>{" "}
          {sending ? null : <time className="recording-bar__clock">{clock(elapsed)}</time>}
        </p>
        <p className="recording-bar__saved" role="status">
          {state.notSaving
            ? `Not saving right now (${state.notSaving}). Keep this page open, it is retrying. Saved up to ${clock(state.savedSeconds)}.`
            : state.limitReached
              ? `This recording reached the size limit. Saved up to ${clock(state.savedSeconds)}; sending that.`
              : `Saved up to ${clock(state.savedSeconds)}`}
        </p>
      </div>
      <button type="button" className="recording-bar__stop" onClick={stopAndSend} disabled={sending}>
        {sending ? "Sending…" : "Stop and send"}
      </button>
    </div>
  );
}
