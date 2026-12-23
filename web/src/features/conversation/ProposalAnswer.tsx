import { useEffect, useId, useState } from "react";

export type AnswerChoice = "agree" | "disagree" | "talk";

export interface ItemAnswer {
  itemId: string;
  choice: AnswerChoice | null;
  actor: string | null;
  answeredAt: string | null;
  actedAt: string | null;
  actedBy: string | null;
  actedNote: string | null;
  locked: boolean;
}

const CHOICES: { value: AnswerChoice; label: string; hint: string }[] = [
  { value: "agree", label: "Agree", hint: "Approves only what is written under “If you agree”." },
  { value: "disagree", label: "Disagree", hint: "Do not go ahead." },
  { value: "talk", label: "Talk about it", hint: "Not a yes or a no. The item stays open." },
];

export interface ProposalAnswerProps {
  itemId: string;
  /** What happens if the operator agrees: Agree approves exactly this. */
  then: string;
  /** Called after "Talk about it" is chosen, to move focus to the conversation. */
  onTalk?: () => void;
  /** Called after any answer change lands, so lists can refresh. */
  onChanged?: (answer: ItemAnswer) => void;
  /** PANT-3301: set when the agent marked the item done. A done item asks nothing. */
  done?: { outcome: string; at: string | null; by?: string | null } | null;
}

/** PANT-3301: what the agent did, shown in place of the choices once an item is done. */
export function DoneNote({ outcome, at, by }: { outcome: string; at: string | null; by?: string | null }) {
  return (
    <div className="item-done" role="status">
      <p className="item-done__title">Done{at ? ` · ${new Date(at).toLocaleString()}` : ""}{by ? ` · ${by}` : ""}</p>
      <p className="item-done__outcome">{outcome}</p>
    </div>
  );
}

/**
 * PANT-3297 (consus#230): Agree / Disagree / Talk about it on a proposal.
 * The answer is stored through PUT /api/decisions/:id/answer, never as a
 * verdict. It can change until the agent marks it acted on; after that the
 * server answers 409 and this control shows the answer as locked.
 */
export function ProposalAnswer({ itemId, then, onTalk, onChanged, done }: ProposalAnswerProps) {
  const [answer, setAnswer] = useState<ItemAnswer | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const name = useId();
  const url = `/api/decisions/${encodeURIComponent(itemId)}/answer`;

  useEffect(() => {
    let cancelled = false;
    setAnswer(null);
    setLoadFailed(false);
    void (async () => {
      try {
        const res = await fetch(url);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const body = (await res.json()) as ItemAnswer;
        if (!cancelled) setAnswer(body);
      } catch {
        if (!cancelled) setLoadFailed(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [url]);

  async function choose(choice: AnswerChoice) {
    if (saving || answer?.locked || answer?.choice === choice) {
      if (choice === "talk") onTalk?.();
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const res = await fetch(url, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ choice }),
      });
      const body = (await res.json().catch(() => ({}))) as { error?: string; answer?: ItemAnswer } & Partial<ItemAnswer>;
      if (res.status === 409 && body.answer) {
        setAnswer(body.answer);
        setError("The agent already acted on this answer, so it can no longer change.");
        return;
      }
      if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
      const next = body as ItemAnswer;
      setAnswer(next);
      onChanged?.(next);
      if (choice === "talk") onTalk?.();
    } catch (e) {
      setError(`Answer not saved: ${(e as Error).message || "network error"}.`);
    } finally {
      setSaving(false);
    }
  }

  const locked = answer?.locked ?? false;

  if (done) {
    return (
      <div className="proposal-answer proposal-answer--done">
        <div className="proposal-answer__then">
          <h4 className="proposal-answer__then-title">If you agree</h4>
          <p>{then}</p>
        </div>
        {answer?.choice ? (
          <p className="proposal-answer__state">
            You answered: {CHOICES.find((c) => c.value === answer.choice)?.label}
          </p>
        ) : null}
        <DoneNote outcome={done.outcome} at={done.at} by={done.by} />
      </div>
    );
  }

  return (
    <div className="proposal-answer">
      <div className="proposal-answer__then">
        <h4 className="proposal-answer__then-title">If you agree</h4>
        <p>{then}</p>
      </div>
      {loadFailed ? (
        <p className="state state--err" role="alert">
          Could not load your answer.
        </p>
      ) : null}
      <fieldset className="proposal-answer__choices" disabled={answer === null || locked}>
        <legend>Your answer</legend>
        {CHOICES.map((c) => (
          <label key={c.value} className="proposal-answer__choice" data-checked={answer?.choice === c.value || undefined}>
            <input
              type="radio"
              name={name}
              value={c.value}
              checked={answer?.choice === c.value}
              onChange={() => void choose(c.value)}
              onClick={() => {
                // Re-clicking the already chosen "Talk about it" still jumps to the conversation.
                if (c.value === "talk" && answer?.choice === "talk") onTalk?.();
              }}
            />
            <span className="proposal-answer__label">{c.label}</span>
            <span className="proposal-answer__hint">{c.hint}</span>
          </label>
        ))}
      </fieldset>
      <p className="proposal-answer__state" role="status">
        {saving
          ? "Saving answer…"
          : locked
            ? `The agent acted on this${answer?.actedNote ? `: ${answer.actedNote}` : ""}. The answer is locked.`
            : answer?.choice === "talk"
              ? "You want to talk about it. The item stays open; write below."
              : answer?.choice
                ? "Answer saved. You can change it until the agent acts on it."
                : ""}
      </p>
      {error ? (
        <p className="state state--err" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
