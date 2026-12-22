/**
 * PANT-3297 (consus#230): whether an item still waits on the operator.
 *
 * A verdict or an Agree / Disagree sets `decided_at`. "Talk about it" leaves
 * the item open but is an answer too: the next move is the conversation's,
 * so the "needs an answer" filter hides it, the same as the decide-together
 * reference (`waiting = asks(i) && !ans[i.id]?.choice`).
 */
export function needsAnswer(item: { decided_at: string | null; answer_choice?: string | null }): boolean {
  return !item.decided_at && !item.answer_choice;
}
