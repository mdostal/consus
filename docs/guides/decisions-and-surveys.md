# Decisions and surveys

The **Decisions** tab is the open queue: every unanswered question that a repo's docs, an agent or an outside system has put in front of you. Pick one, read its context, answer it. The verdict is stored with an audit row and, if you configured an events webhook, sent on.

## Answer a decision

1. Open **Decisions**. The left pane is the queue, the right pane is the selected card.
2. Read the **context**, any **research** and the attachments. A card with no supporting material shows a "no context attached" warning, so you know you are answering blind.
3. Choose an answer and submit it. Nothing is ever deleted: the audit log keeps every status change. A rejection with commentary ("iteration requested") reopens the item instead of closing it.

`?selected=<id>` opens a decision directly and `?survey=<id>` opens a survey, so you can link to either from a chat message or an agent's reply.

## Answer shapes

Every shape flows through the same queue and the same verdict call.

| Shape | What you do |
|---|---|
| `decision-request` | Pick one of the A/B/C options. The recommended option is marked, each option lists its tradeoffs. |
| `cba` | Weigh a cost-benefit analysis and pick an option. |
| `feature-selection` | Tick the features to include. Each one has a short description. |
| `edit-proposal` | Approve or deny a proposed change to a doc or diagram, with a rendered visual diff. |
| `free-text` | Write a prose answer. |
| `rating` | Rate something on a scale. |
| `ranking` | Put a list in order. |
| `concept-selection` | Choose between conceptual directions, usually with images. |

Attach a screenshot, PDF or exported doc to a decision (drag and drop, or the file picker). Images preview inline, deleting needs a confirmation step, and files are stored on local disk (`CONSUS_ATTACHMENTS_DIR`).

## Surveys and question tickets

A **survey** groups related questions, one per screen, with back and next and a progress indicator. Create one from **New Survey** in the UI, with `POST /api/surveys`, or by importing a question ticket.

An outside system pushes a **question ticket** with `POST /api/questions/import`. Consus creates one survey per ticket and one decision item per question, mapped to the right answer shape. Each question can carry:

- `context`, shown on the question card;
- `recommended`, the label of the recommended option (default `A`);
- `tradeoffs`, one per option (or a description per feature on a multi-select);
- `research`, shown on the card and when the decision is opened on its own.

A repeat import answers 200 and changes nothing, an import that maps to no question answers 422. Open question tickets are pinned first under **Needs you**, labelled with their identifier and grouped in the ticket's order. When a ticket is cancelled or answered somewhere else, `POST /api/questions/:ticket/close` closes its open items (audited, idempotent, never deletes).

## What leaves the machine

Nothing, until you set `CONSUS_EVENTS_WEBHOOK_URL`. Then Consus POSTs these events to that one URL:

| Event | When |
|---|---|
| `consus.question.answered` | a question-linked item is answered |
| `consus.questions.submitted` | every question in a ticket is answered |
| `consus.decision.decided` | an unlinked decision gets a verdict |
| `consus.decision.needs_context` | a decision is filed with no supporting material |

Answers queue in an outbox, so a receiver that is down never loses one. Redeliver with `POST /api/questions/redeliver`. The contract is in the [API reference](../api-reference.md#events-webhook-consus_events_webhook_url).

## Edit a decision's context

An unanswered decision's `research`, `doc` and `context` can be replaced with `PATCH /api/decisions/:id/context` (409 once answered, 422 for a bad shape, audited with before and after). A dead artifact link is removed with `DELETE /api/items/:id/artifact-links/:linkId`. `POST /api/items/:id/close` closes a decision, or every open member of a survey.

## From an agent

An agent reads the queue with `GET /api/decisions` and files a decision with `POST /api/decisions`. See the [Claude Code skill](../agent-integration/skill.md).
