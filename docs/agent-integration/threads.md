# Agent Threads

An operator comments on a doc, a section or line range of a doc, a diagram, a decision or a proposal. Consus sends that message out as one generic event. An agent answers in the same thread, and can link a change proposal it opened. The UI shows the reply as soon as it arrives.

Consus has no knowledge of who answers. This page is the contract the other side implements (for Pantheon, the `d5-pantheon-thread-adapter`). Consus never edits a repo itself: an agent that wants to change something opens a proposal through the normal path and links it in its reply.

---

## Flow

```mermaid
sequenceDiagram
    participant O as Operator (Consus UI)
    participant C as Consus
    participant A as Agent side (webhook / harness)
    O->>C: POST /api/threads (or /api/threads/:id/messages)
    C->>A: consus.thread.message event (one attempt)
    C-->>O: SSE: thread, state awaiting_agent
    A->>C: POST replyUrl {author, body, proposalId?}
    C-->>O: SSE: thread, state answered
```

---

## Outbound: the `consus.thread.message` event

Sent once for every operator message, every answer change (Agree, Disagree, Talk about it or taking it back) and every finished recording, to:

1. `CONSUS_THREAD_WEBHOOK_URL`, as the JSON request body of a `POST`, with an `Idempotency-Key: <eventId>` header. Any 2xx counts as delivered, and the response body is ignored. Timeout is 10 seconds.
2. Otherwise the configured harness transport, as `invoke("threadMessage", <event>)`:
    - **file** (`CONSUS_HARNESS_FILE_DIR`): written to `<dir>/threads/<threadId>.<messageId>.json`
    - **stdio** (`CONSUS_HARNESS_COMMAND`): `{"method":"threadMessage","params":<event>}` on stdin. The harness answers on stdout with a `HarnessResult` (`{"ok":true,"result":null}`).
    - **webhook** (`CONSUS_HARNESS=webhook`): `{"method":"threadMessage","params":<event>}` POSTed to `CONSUS_HARNESS_WEBHOOK_URL`
    - **pantheon** and **none**: not delivered. The message is marked failed with the reason.

```json
{
  "type": "consus.thread.message",
  "version": 1,
  "eventId": "consus:thread-message:17",
  "threadId": "2f1c…",
  "item": { "type": "doc", "id": "doc:consus:docs/index.md" },
  "anchor": { "section": "Getting started", "line": 4, "lineEnd": 9 },
  "message": {
    "id": 17,
    "role": "operator",
    "author": "operator",
    "body": "Can you tighten this section?",
    "attachments": [
      {
        "id": "9a2e….png",
        "fileName": "screenshot.png",
        "mimeType": "image/png",
        "size": 48213,
        "createdAt": "2026-10-10T21:39:52.000Z",
        "path": "/api/attachments/9a2e….png",
        "url": "http://127.0.0.1:8722/api/attachments/9a2e….png"
      }
    ],
    "createdAt": "2026-10-10T21:40:00.000Z"
  },
  "context": [
    { "id": 15, "role": "operator", "author": "operator", "body": "…", "proposalId": null, "createdAt": "…" },
    { "id": 16, "role": "agent", "author": "pantheon:auriga", "body": "…", "proposalId": "p-1", "createdAt": "…" }
  ],
  "replyUrl": "http://127.0.0.1:8722/api/threads/2f1c…/replies"
}
```

| Field | Meaning |
|---|---|
| `type`, `version` | Always `consus.thread.message` and `1` for this shape. Additive fields may appear later without a version bump. |
| `eventId` | `consus:thread-message:<message id>`. The same on every delivery of this message (a **Retry** or resend sends it again). Use it to drop repeats; send it back as `eventId` on your reply so a repeat reply is not applied twice. Also sent as the webhook's `Idempotency-Key` header. |
| `threadId` | Stable id of the thread; the same for every message in it. |
| `item.type` | What the thread is on. The UI uses `doc`, `diagram` and `decision`; any lowercase slug is accepted (e.g. `proposal`, `kb`). |
| `item.id` | The Consus item id. For docs it is `itemId` from `GET /api/docs/content`, for diagrams `diagram:<repo>`, for decisions the decision id, for proposals the proposal id. |
| `item.title`, `item.status`, `item.situation`, `item.then`, `item.answer`, `item.done` | Decisions only (PANT-3301): what the item is now. `situation` is your latest situation note, else the decision's own context. `then` is what Agree approves (proposals). `answer` is `{choice, answeredAt, locked}` (`choice` `agree` / `disagree` / `talk` / `null`). `done` is `{at, by, outcome}` once the item is done, else `null`. Absent for other item types. |
| `anchor` | Where in the item, or `null` for the whole item. Free-form JSON object (max 2 KB). The UI writes `section` (heading text) + `line` (1-based start line) for doc sections and `nodeId` for diagram nodes; other callers may also use `lineEnd` and `quote` (selected text), which the UI displays. |
| `message` | The operator message that triggered this event. |
| `message.answer` | Set when the message records an answer change: `agree`, `disagree`, `talk` or `cleared` (taken back). The `body` says the same in words ("Agree", "Took back my answer"). Absent on ordinary messages. |
| `message.attachments` | Files on the message (PANT-3298), oldest first; `[]` when none. `body` may be empty when there are files. `url` is absolute (same base as `replyUrl`): `GET` it for the bytes, with the server-decided `Content-Type`. Images (PNG, JPEG, GIF, WebP) and PDFs come back `inline`, other files as a download. |
| `context` | Up to 10 earlier messages in the thread, oldest first, including earlier agent replies. Each carries its `attachments` the same way. |
| `replyUrl` | Where to POST the answer. Built from `CONSUS_PUBLIC_URL` when set, else from the host the operator's request came in on. |

### Voice messages (`message.recording`)

A message the operator recorded (PANT-3299) carries a `recording` object. Its `body` stays
empty; what was said is in `recording.text` (consus#233):

```json
"message": {
  "id": 21, "role": "operator", "author": "operator", "body": "", "createdAt": "…",
  "recording": {
    "url": "http://127.0.0.1:8722/api/recordings/21/audio",
    "mime": "audio/webm",
    "seconds": 42,
    "cutShort": false,
    "text": "ship it on monday",
    "originalText": "ship it on friday",
    "corrected": true,
    "transcriptState": "done"
  }
}
```

`url` plays the whole recording (open `GET`, like attachments). `cutShort: true` means the tab
closed before Stop and send, and the operator sent what was saved; it may stop mid-sentence.
The event is sent once, when the operator presses Stop and send, never while recording.

`text` is what was said: the operator's correction when there is one, else what the speech-to-text
engine heard (`originalText`). `corrected: true` means the operator changed it; trust `text`, and
use `originalText` only to see what the machine heard. `transcriptState` is where writing it out
stood when the event was built: `off` (no engine set up on the operator's machine; `text` is
`null`, listen to `url`), `pending` / `working` (not ready yet; `text` is `null`), `done` or
`failed`. When a speech-to-text engine is set up, the event waits for the text (consus#234): it goes
out once, when writing out finished (`transcriptState: "done"`, `text` set) or failed
(`transcriptState: "failed"`, `text` `null`; listen to `url`). While it waits the message shows
`delivery.status: "waiting"` and the UI says "Sends when the text is ready". Held recordings left by
a restart are sent when Consus starts listening again. With no engine (`off`) the event goes out at
once.

Delivery is one attempt. The outcome is stored on the message (`delivery.status` `delivered` / `failed`, `delivery.error`) and each operator message in the UI says Delivered, Sending…, Sends when the text is ready, or Not delivered. A failed message is retried only by hand: **Retry** (the latest message) or **Resend** (an earlier one) in the UI, or `POST /api/threads/:id/redeliver` with an optional `{"messageId": n}`. Consus runs no retry timer, so a receiver that wants at-least-once handling should accept quickly and do the work asynchronously.

---

## Inbound: replying

```http
POST {replyUrl}
Content-Type: application/json

{
  "author": "pantheon:auriga",
  "body": "Opened a change that cuts this to three steps.",
  "proposalId": "8b0e…",
  "proposalUrl": "https://github.com/mdostal/consus/pull/240"
}
```

| Field | Required | Meaning |
|---|---|---|
| `author` | yes | Who answered, shown in the thread. |
| `body` | yes | The reply text, shown as plain text. |
| `proposalId` | no | A change the agent opened. When it names a Consus proposal (`POST /api/proposals`), the UI shows its status and a **View change** toggle with the diff. |
| `proposalUrl` | no | Absolute URL to the change elsewhere (a PR, a Pantheon ticket). Shown as an external link. |
| `eventId` | no | The `eventId` of the event you are answering. A second reply with the same `eventId` on this thread is not applied again: it answers **200** with the thread unchanged. |
| `situation` | no | Decisions only. Where things stand now, in a sentence or a paragraph (max 8000 characters). Shown on the item in place of its original context, and sent as `item.situation` in later events. |
| `done` | no | Decisions only. `true` marks the item done; needs `outcome`. |
| `outcome` | with `done` | What happened (max 4000 characters). Shown on the item as "Done". |

A done item asks nothing: the Agree / Disagree / Talk about it choices and the verdict form are
replaced by what happened, it leaves "needs an answer", and its answer can no longer change (`PUT
/api/decisions/:id/answer` answers 409). It stays readable with its whole conversation, and the
operator can still write in it. The reply message, the situation and the close-out are stored in one
transaction, each change writes an `audit_log` row, and repeating `done` changes nothing.

```json
{
  "author": "pantheon:auriga",
  "body": "Moved the launch to 3 March and told the venue.",
  "eventId": "consus:thread-message:17",
  "situation": "Launch is on 3 March; the venue confirmed.",
  "done": true,
  "outcome": "Moved the launch to 3 March."
}
```

Responses: **201** with the full thread (`state: "answered"`), **200** for a repeated `eventId`,
**400** for a missing `author`/`body`, an empty `proposalId`, a non-absolute `proposalUrl`, a bad
`eventId`, `situation` or `outcome`, `done` without `outcome` (or the reverse), or `situation`/`done`
on a thread that is not on a decision, **404** for an unknown thread or a missing decision.

An agent may reply more than once, and may reply without being asked. Each reply is pushed to open UIs immediately.

---

## Where threads come from in the UI

- Every decision shows an inline conversation (`itemType: "decision"`). Messages there are
  ordinary thread messages, so they arrive as `consus.thread.message` events like any other.
- The Decisions tab has a standing **Anything else** conversation: `itemType: "general"`,
  `itemId: "anything-else"`. Treat its messages as general instructions that fit no single item.
- A proposal-style decision (`dostal:proposal/v1`) is answered with Agree, Disagree or Talk about it
  (`PUT /api/decisions/:id/answer`). Talk about it is not a verdict: the item stays open and the
  operator writes in the conversation. Every answer change arrives as a `consus.thread.message` event
  on the item's conversation, with `message.answer` set. Report that you acted with
  `POST /api/decisions/:id/answer/acted`; after that the answer is locked. Close the item out with
  `done` + `outcome` on your reply.

## Thread state

| `state` | When |
|---|---|
| `awaiting_agent` | The last message is the operator's and it was delivered, is being sent, or waits for its text. The UI shows "Waiting for agent…", "Sending to agent…" or "Sends to the agent when the text is ready". |
| `delivery_failed` | The last message is the operator's and it never reached an agent. The UI shows the error and **Retry**. |
| `answered` | The last message is an agent reply. |
| `recording` | The last message is the operator's voice message and it is not sent yet: still recording, or cut short and waiting for **Send what was saved**. Nothing has gone to an agent. |

---

## Live updates

The UI opens `GET /api/threads/stream?itemType=<type>&itemId=<id>` (server-sent events) for the item on screen. Every change to a matching thread is pushed as `event: thread` carrying the full thread JSON. Nothing polls.

---

## Standalone: the file harness

```bash
CONSUS_HARNESS_FILE_DIR=.pHive/handoffs npm start

# in another shell, as the agent:
CONSUS_HANDOFF_DIR=.pHive/handoffs node bin/handoff.mjs threads
CONSUS_HANDOFF_DIR=.pHive/handoffs CONSUS_AGENT_NAME=claude \
  node bin/handoff.mjs reply <threadId> [--proposal <proposalId>] "your answer"
```

`threads` lists every message awaiting a reply with its item, anchor and context. `reply` posts to the thread's `replyUrl` and removes that thread's pending files.

---

## Implementing the other side (checklist)

1. Accept `POST` of the event at a URL and set `CONSUS_THREAD_WEBHOOK_URL` to it. Answer 2xx fast. Drop an `eventId` you already handled.
2. Route on `item.type` / `item.id` / `anchor` to whatever agent should answer. Use `context` for the conversation so far.
3. To change content, open a proposal (`POST /api/proposals` or your own change pipeline). Never write the repo from the thread handler.
4. `POST` the answer to `replyUrl` with `author`, `body`, `eventId` and, if you opened one, `proposalId` and/or `proposalUrl`.
5. On a decision, send `situation` when things changed, and `done: true` with `outcome` once it is finished.
6. To keep an item in step with the operator's Claude decide-together page, follow [artifact-sync.md](artifact-sync.md).
