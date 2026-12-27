# Consus API Reference

Every route Consus's server registers, kept current through v0.17.2. `server/routes/api-reference.drift.test.ts`
fails CI if a route registered in `server/routes/*.ts` has no heading here. A harness author should be able to use Consus from this doc alone, without reading
source. All routes are relative to the server's base URL (default `http://localhost:8722`,
override via `PORT`/`HOST`).

By default Consus is standalone: it reads and writes only local SQLite (`server/db/`) and the
local filesystem (doc scanner, epic/story YAML), and makes no outbound network calls. The
integration seam is `HarnessTransport` (`server/harness/transport.ts`), used by the Proposals
routes below. Outbound HTTP happens only when you opt in: a harness transport that calls out
(`CONSUS_HARNESS=webhook`, see [Harness transports](#harness-transports)), the thread webhook,
or the events webhook (`CONSUS_EVENTS_WEBHOOK_URL`, see [Events webhook](#events-webhook-consus_events_webhook_url))
for answers, verdicts and needs-context requests.

## Operator routes (under Pantheon)

Pantheon registers Consus as a `liaison`: an answer Consus relays to core-api is recorded as the
operator's, `relayed_by: consus`. So under Pantheon (`PANTHEON_API_URL` or
`PANTHEON_OPERATOR_TOKEN` set) every route below needs Pantheon's **operator token**, as
`X-Pantheon-Operator-Token: <token>` or `Authorization: Bearer <token>` (pantheon-v2
first-cut-trust t1e and the t2 review follow-up; `server/auth/operator-routes.ts`), or Consus's own
web UI session (below). Each one
answers, verdicts, decides, closes, or relays something to core-api under Consus's own token:

| Route | Why |
|---|---|
| `POST /api/decisions/:id/verdict` | a verdict; relays `consus.question.answered` / `consus.questions.submitted` or `consus.decision.decided` |
| `PUT /api/decisions/:id/answer` | the operator's Agree / Disagree / Talk about it on a decision |
| `POST /api/items/:id/decide` | a decision |
| `POST /api/items/:id/close` | closes a decision or a survey |
| `POST /api/questions/:ticket/close` | closes an imported question ticket |
| `POST /api/decisions` | files a decision; one with no material relays `consus.decision.needs_context` |
| `POST /api/questions/redeliver` | resends recorded answers |
| `POST /api/proposals`, `POST /api/proposals/:id/redeliver`, `POST /api/events/:id/propose`, `POST /api/docs/new`, `POST /api/items/:id/import` | relay a proposed change, which core-api turns into a change ticket |
| `POST /api/threads`, `POST /api/threads/:id/messages`, `POST /api/threads/:id/redeliver` | relay an operator message, which core-api files or comments on a ticket |
| `POST /api/projects` | registers a directory whose files Consus then serves |

**401** without the token, or with any other token (Consus's own caller token included). **503**
when Consus can't resolve the operator token itself: it refuses rather than guess. Standalone
(neither variable set), all of them stay open, as before. Every other write route stays open and is
listed with its reason in `OPEN_WRITE_ROUTES`; `server/routes/operator-routes.test.ts` fails on a
write route in neither list. The startup answer redelivery presents the token itself.

**Consus's own web UI signs in once.** The first action that needs the token (or the masthead's
**Sign in** button) opens a dialog that asks for the operator token. The UI posts it to
[`POST /api/session`](#post-apisession), which checks it and sets a session cookie; the token is not
stored anywhere. Reading never needs a sign-in. The cookie:

- is `consus_operator_session=v1.<expiry>.<nonce>.<mac>`, an HMAC-SHA256 keyed by the operator token
  over its expiry and a random nonce. Only someone who holds the operator token can mint one, so an
  agent that reaches Consus over the network gains nothing. Nothing is kept server-side: a restart
  keeps the operator signed in, and rotating the operator token ends every session;
- is `HttpOnly`, `SameSite=Strict`, `Path=/`, and `Secure` when the request came over https
  (`X-Forwarded-Proto: https` counts);
- lasts `CONSUS_OPERATOR_SESSION_HOURS` (default 12, at most 720);
- is accepted on an operator route only with `X-Consus-CSRF: 1` and, when the browser sends one,
  `Sec-Fetch-Site: same-origin` (403 otherwise). A cross-site page can't add that header without a
  CORS preflight, and Consus grants none. The UI adds it to every request it makes.

A refused cookie (forged, expired, or minted before a token rotation) answers 401 with
`"code": "operator_sign_in_required"` and clears it, and the UI asks for the token again, then
sends the refused action once more. Same scheme as the session cookie of Pantheon's pause button.

Janus works as before: it sends the operator token to core-api's `/api/consus/*` facade, and
core-api forwards the call to Consus with the operator token. A shell works too, with the token:
`curl -X POST .../api/decisions/<id>/verdict -H "X-Pantheon-Operator-Token: $TOKEN" ...`.

### `GET /api/session`
Whether the web UI must sign in, and whether this browser is signed in:
`{ "required": boolean, "signedIn": boolean, "expiresAt": string|null }`. Standalone, `required`
is `false` and `signedIn` is `true`. The operator token header also counts as signed in.

### `POST /api/session`
**Body:** `{ "token": string }`, Pantheon's operator token. Needs `X-Consus-CSRF: 1` (403 without
it, or with `Sec-Fetch-Site` other than `same-origin`). **200** with the session status above and a
`Set-Cookie` for `consus_operator_session`. **400** without a token, **401** for a wrong one, **503**
when Consus can't resolve the operator token itself. Standalone it answers 200 and sets no cookie.

### `DELETE /api/session`
Signs this browser out: clears the cookie. Always 200. A copied cookie stays valid until it expires
or the operator token rotates.

Outbound, Consus sends its own caller token when `CONSUS_CALLER_TOKEN_TAGS` is set (see
[`PANTHEON_API_URL`](#pantheon_api_url)), so core-api can tell a Consus relay from the operator.

## Health

### `GET /health`
Confirms the server and SQLite connection are up. Always 200 while the process is serving;
`status` and `sqlite` are stable, so existing healthchecks (Tauri sidecar, Pantheon compose) can
keep matching on them.

**Response 200:**
```json
{ "status": "ok", "sqlite": "connected", "transport": "webhook", "degraded": false }
```

- `transport`: the active harness transport: `webhook`, `file`, `stdio`, `noop` (none configured)
  or `custom` (an injected transport).
- `degraded`: `true` only when `CONSUS_EVENTS_WEBHOOK_URL` is set and any event direction's last
  failure is newer than its last success (see `events_webhook.directions` under `GET /api/metrics`).
  Always `false` otherwise.

### `GET /api/metrics`
Operational snapshot for dashboards (Janus, Pantheon). Computed from SQLite on each request, with
no background work or caching.

**Response 200:**
```json
{
  "generated_at": "2026-09-27T12:00:00.000Z",
  "decisions": { "open": 2, "oldest_open_age_seconds": 7200 },
  "proposals": { "pending": 2, "oldest_pending_age_seconds": 3600, "failed_24h": 1, "applied_24h": 2 },
  "events": { "pending": 3, "in_review": 1 },
  "projects": [{ "name": "consus", "last_ingest_at": "2026-09-27T11:55:00.000Z", "doc_count": 2 }],
  "harness": { "transport": "webhook" },
  "events_webhook": {
    "degraded": true,
    "last_error": "partial T-1: HTTP 502: bad gateway",
    "last_error_at": "2026-09-27T11:59:00.000Z",
    "last_error_direction": "question_push",
    "directions": {
      "question_push": { "last_success_at": null, "last_failure_at": "2026-09-27T11:59:00.000Z", "last_error": "partial T-1: HTTP 502: bad gateway", "failing": true },
      "decision_push": { "last_success_at": null, "last_failure_at": null, "last_error": null, "failing": false },
      "needs_context_push": { "last_success_at": null, "last_failure_at": null, "last_error": null, "failing": false }
    },
    "undelivered_answers": { "pending": 0, "failed": 1, "oldest_age_seconds": 300 }
  }
}
```

- `decisions.open`: items with a `decision_payload` and no `decided_at` (the same queue
  `GET /api/decisions` returns). Ages are whole seconds, or `null` when nothing is queued.
- `proposals.failed_24h` / `applied_24h`: count by `resolved_at` within the last 24 hours.
- `events.pending` / `in_review`: events with status `new` / `in_progress`.
- `projects[]`: every registered project, plus any repo with indexed docs. `last_ingest_at` is
  when the project was last scanned (ingest or registration), whether or not any doc changed.
  It is `null` if the project has never been scanned since this field was added.
- `events_webhook` is present only when `CONSUS_EVENTS_WEBHOOK_URL` is set (it was `pantheon`,
  keyed on `PANTHEON_API_URL`, before PANT-998). Directions: `question_push`
  (`consus.question.answered` / `consus.questions.submitted`), `decision_push`
  (`consus.decision.decided`), and `needs_context_push` (`consus.decision.needs_context`, see
  `POST /api/decisions`). They're kept in the
  `sync_status` table, so they survive restarts. A non-2xx response counts as a failure, with
  the HTTP status in `last_error`. `question_push` is recorded per delivery attempt from the
  question-answer outbox (`question_deliveries`). The pull directions (`question_pull`,
  `result_pull`) went with the Pantheon pullers (PANT-969); leftover rows for them are ignored.
- `events_webhook.undelivered_answers`: outbox rows with status `pending` / `failed`, and the age of the
  oldest one not yet delivered (`null` when the outbox is drained). Retry them with
  `POST /api/questions/redeliver`.

## Projects

### `GET /api/projects`
Lists the configured project names (from `CONSUS_PROJECTS_CONFIG`, default
`.pHive/consus-projects.json`; defaults to `{ consus: <cwd> }` when no config file exists).

**Response 200:** `{ "projects": string[], "paths": Record<string, string>, "clients": Record<string, string | null> }`
— `paths` maps every registered project name to its absolute repo path on disk (same map
`CONSUS_PROJECTS_CONFIG` loads into); `clients` maps every project to its client (group), or `null`
when it is ungrouped, e.g.:
```json
{ "projects": ["consus"], "paths": { "consus": "/Users/example/repos/consus" }, "clients": { "consus": null } }
```

### `PATCH /api/projects/:project`
Sets or clears a project's client (group). Clients are how the web UI's header switcher scopes the
docs, decisions, diagrams and events views to several repos at once. Stored in the Consus database
(`project_clients`), not in `CONSUS_PROJECTS_CONFIG`, so that file keeps its `name -> path` shape.

**Body:** `{ "client": string | null }` — the name is trimmed (max 80 characters); `null` or `""`
makes the project ungrouped again.

**Response 200:** `{ "project": string, "client": string | null }`. **400** when `client` is missing
or not a string/null. **404** for an unregistered project.

### `GET /api/clients`
Registered projects grouped by client, for the header client switcher.

**Response 200:** `{ "clients": [{ "name": string, "projects": string[] }], "ungrouped": string[] }`
— clients and their projects sorted by name; `ungrouped` lists projects with no client.

### `GET /api/projects/discover`
> **Loopback-only.** Built directly on `GET /api/fs/list`'s exposure category (see its callout
> below) — it reads filesystem structure beyond registered projects via the same
> `listSubdirectories` primitive. Same guidance applies: fine on the default `HOST=127.0.0.1`
> binding, not safe to expose on `HOST=0.0.0.0` without your own auth/network controls in front.

Zero-configuration repo discovery. Resolves candidate root directories from two sources: (a) the
parent directory of every already-registered project's path (e.g. once `consus` is registered at
`/Users/x/work/pantheon/consus`, siblings under `/Users/x/work/pantheon/` become free candidates),
and (b) `CONSUS_DISCOVERY_ROOTS` — an optional, comma-separated list of absolute paths (same
comma-split convention as `CONSUS_HARNESS_ARGS`). For each resolved root, lists its immediate
subdirectories (reusing `GET /api/fs/list`'s `listSubdirectories` directly — no duplicated
readdir/isRepo logic), filters to entries where `isRepo` is `true` and the path isn't already
registered, and returns the deduplicated result.

Candidates `POST /api/projects` would refuse (outside `CONSUS_DISCOVERY_ROOTS` under Pantheon, or
touching the secrets dir) are left out.

**Response 200:** `{ "candidates": [{ "name": string, "path": string }] }`. Returns
`{ "candidates": [] }` (never an error) when no roots resolve to anything — e.g. an empty registry
and no `CONSUS_DISCOVERY_ROOTS`.

### `POST /api/projects`
Registers a new project: names it, points it at a repo path on disk, persists that to
`CONSUS_PROJECTS_CONFIG` so it survives a restart, and immediately runs the same scan
`POST /api/projects/:project/ingest` does.

**Body:** `{ "name": string, "path": string, "client"?: string | null }` — `name` may only contain
letters, numbers, `-` and `_` (it doubles as a URL segment and part of internal item ids); `path` is
resolved to an absolute path and must exist on disk; `client` optionally puts the project in a
client group (see `PATCH /api/projects/:project`).

**Auth and allowed paths** (first-cut-trust t1e). Under Pantheon (`PANTHEON_API_URL` or
`PANTHEON_OPERATOR_TOKEN` set) this route needs Pantheon's operator token, as
`X-Pantheon-Operator-Token: <token>` or `Authorization: Bearer <token>`, and `path` must sit inside
one of `CONSUS_DISCOVERY_ROOTS` (with none set, nothing can be registered). Standalone, neither
applies. Always, in both modes: a `path` that is, sits inside, or contains the shared secrets dir
(`PANTHEON_SECRETS_SHARED_DIR`, default `/pantheon-secrets`, when it exists) is refused. Every
check uses the real path (symlinks resolved), and the real path is what gets registered.

**Response 201:** `{ "project": string, "path": string, "client": string | null, "docsScanned": number, "eventsCreated": number }`.
**401** under Pantheon without the operator token, or with a wrong one. **403** for a path outside
`CONSUS_DISCOVERY_ROOTS` (under Pantheon) or touching the secrets dir. **503** under Pantheon when
Consus can't resolve the token itself (it refuses rather than guess).
**400** for a missing/invalid `name`, a `path` that doesn't exist, or an invalid `client`. **409** if `name` is already
registered, or if the resolved `path` is already registered under a *different* name (found live:
registering the same repo under two names silently produced duplicate decisions, one per name,
since decision ids are `decision:<project-name>:<file-path>` — this is a real path-identity check,
not just a name check).

### `POST /api/projects/scan-all`
Sweeps every configured project in one action — the same scan `POST /api/projects/:project/ingest`
runs, plus the same event-detection pass (`doc_changed`/`decision_needed`, see **Events** below),
applied per-project. A single project failing (e.g. a bad path) doesn't abort the sweep for the
rest.

**Response 200:**
```json
{ "results": [{ "project": "consus", "ok": true, "docsScanned": 21, "eventsCreated": 2 }] }
```
A failed project reports `{ "project": "...", "ok": false, "error": "..." }` instead of the counts.

### `POST /api/projects/:project/ingest`
Operator-triggered, on-demand scan: walks the project's `.pHive/planning/` and `.pHive/epics/**`
for `.md`/`.html` files and (re)populates `doc_index`, then runs the same event-detection pass
`scan-all` runs for every project (see **Events** below) — a doc that's new or changed since the
last scan, or an unresolved decision-request block, becomes a reviewable event. Not a background
poll — nothing scans automatically; this is the only way `doc_index` gets populated or refreshed.

**Response 200:** `{ "project": string, "docsScanned": number, "eventsCreated": number }`.
**404** if `:project` isn't a configured repo.

### `GET /api/projects/:project/branches`
Lists a registered project's local and remote-tracking branches (`git for-each-ref refs/heads
refs/remotes`, `*/HEAD` symrefs excluded, sorted). Backs the web UI's branch picker. A repo with
no other branches (or where git fails) returns an empty list rather than an error.

**Response 200:** `{ "branches": string[] }`, e.g. `{ "branches": ["dev", "main", "origin/dev"] }`.
**404** if `:project` isn't a configured repo.

### `GET /api/fs/list?path=<dir>`
> **Loopback-only.** Unlike every other route in this reference, this one reads filesystem
> structure beyond any project the operator has explicitly registered — it will list whatever
> directories the server process can see, not just registered-repo paths. It's intended for the
> default `HOST=127.0.0.1` binding (server/index.ts), where only processes on the same machine can
> reach it. Do **not** expose this route on a `HOST=0.0.0.0` containerized deploy without adding
> your own auth/network controls in front of it.

Lists `path`'s immediate subdirectories only — one level, not recursive, not files. A caller
wanting to go deeper calls again with a returned subdirectory `path`. Each entry reports whether it
looks like a repo (`.git` or `.pHive` present directly inside it), as a hint only — this route never
filters on it. `path` is resolved with the same `resolve()` + `existsSync` + `statSync` validation
`POST /api/projects` uses; a raw value containing a `..` segment is rejected before resolution ever
runs. A subdirectory entry that can't be stat'd (permission denied, broken symlink) is silently
omitted rather than failing the whole listing.

Under Pantheon (`PANTHEON_API_URL` or `PANTHEON_OPERATOR_TOKEN` set) listing is confined to
`CONSUS_DISCOVERY_ROOTS` (real paths) and defaults to the first root; standalone it is unconfined.
The shared secrets dir is never listed.

**Query:** `path` (optional) — absolute or relative directory path. Defaults to the OS home
directory (`os.homedir()`) when omitted, or to the first `CONSUS_DISCOVERY_ROOTS` entry under Pantheon.

**Response 200:** `{ "path": string, "entries": [{ "name": string, "path": string, "isRepo": boolean }] }`.
**400** if `path` doesn't exist, isn't a directory, or contains a `..` segment. **403** for a path
outside `CONSUS_DISCOVERY_ROOTS` under Pantheon, or inside the secrets dir.

## Decisions (the queue an agent harness reads)

### `GET /api/decisions`
Plain local read — no external sync of any kind. Returns every item in the local `items` table
that carries a `decision_payload` (`dostal:decision-request/v1` shape — see
`server/decision-contract/parser.ts`). By default only the *open* queue (`decided_at IS NULL`) so
a harness never re-surfaces something already resolved (the decided-store amnesia fix). Pass
`?all=1` to additionally include already-decided items, ordered decided-last. `?survey=<id>`
restricts the result to one survey's members, in the order they joined it (`created_at`), which
for an imported question ticket is the ticket's question order. Each row carries
`answer_choice` (`"agree"`, `"disagree"`, `"talk"` or `null`; see
[Answers and drafts](#answers-and-drafts-pant-3297)).

Items land in the `items` table via `POST /api/decisions` (below) or the propose-a-change
mechanism — there is no background or on-read sync from any external system.

**Response 200:** array of
```json
{
  "id": "consus:my-decision",
  "type": "decision_request",
  "title": "Ship v1 with the flex-scope KB backlog cut?",
  "status": "open",
  "source_repo": "consus",
  "source_body": null,
  "created_at": "2026-10-08T04:00:00.000Z",
  "decided_at": null,
  "decision_payload": {
    "version": "dostal:decision-request/v1",
    "title": "...", "context": "...",
    "options": [{ "id": "A", "title": "...", "tradeoffs": "..." }],
    "recommended": "A"
  },
  "decision_type": "cba",
  "triage_bucket": "open_question",
  "survey_id": null,
  "supporting_material_count": 0,
  "needs_context_requested_at": "2026-10-08T05:00:00.000Z",
  "revision": "3f9a1c0e7b2d4a61"
}
```
`revision` (PANT-3683) is an opaque string that changes whenever the decision's content (title,
body, payload, situation, survey, supporting material) or state (status, `decided_at`, done,
answer, any new audit entry) changes. Pass it back as `expected_revision` on
`POST /api/decisions/:id/verdict` so a verdict never lands on something other than what was read.
`POST /api/decisions`, `PATCH /api/decisions/:id/context` and the verdict response return the new
one.
`supporting_material_count` is live attachments + artifact links + research sections that cite at
least one source + a `doc` pointer (1). The web shell shows a "No context attached" warning when
it is `0`. `needs_context_requested_at` is when Consus sent `decision:needs-context` for the item
(see `POST /api/decisions`), or `null` if it never did; the warning then reads "Research requested
<time>", and disappears once material arrives.
`decision_type`/`triage_bucket` are populated by a heuristic classifier
(`server/decision-contract/classifier.ts`), wired into `GET /api/decisions` and
`POST /api/decisions`: rows that predate classification are classified on read
(opportunistic backfill, not a background job), and already-classified rows are
returned as-is.

### `POST /api/decisions`
Creates a new decision item — the counterpart to `GET /api/decisions` above. This is how an
outside agent/harness pushes a decision or CBA into Consus's queue; today's other write paths (the
KB store, the propose-a-change mechanism) are Consus-internal only. Stores what the caller
supplies — it does not compose or classify the payload itself.

**Request body:** `{ "id": string, "title": string, "source_repo"?: string, "decision_payload": DecisionPayload }`.
`id` is caller-supplied and required (never server-generated). `decision_payload` must already be
a valid object of one of eight supported `version`s (`server/decision-contract/parser.ts`):
- `"dostal:decision-request/v1"` — `options` with at least 2 entries, `recommended` matching one
  of `options[].id`.
- `"dostal:feature-selection/v1"` — `features` with at least 1 entry.
- `"dostal:edit-proposal/v1"` (s4-edit-and-cba-answer-shapes) — `original` and `proposed` plain-text
  strings; the diff is computed by the renderer, not shipped in the payload.
- `"dostal:cba/v1"` (s4-edit-and-cba-answer-shapes) — `options` with at least 1 entry, each
  `{ option: string, cost: string, benefit: string, notes?: string }`; renders as a structured
  comparison table only (no computation/recommendation engine).
- `"dostal:free-text/v1"` (s5-freetext-rating-ranking-answer-shapes) — `prompt`, a non-empty string;
  renders as a single open-ended text response control.
- `"dostal:rating/v1"` (s5-freetext-rating-ranking-answer-shapes) — `prompt` (non-empty string) and
  `scale: { min: number, max: number, labels?: Record<number, string> }` with `min` less than `max`;
  renders as a numeric rating scale, one button per value, using `labels[value]` where given.
- `"dostal:ranking/v1"` (s5-freetext-rating-ranking-answer-shapes) — `prompt` (non-empty string) and
  `items` with at least 1 entry, each `{ id: string, label: string }`; renders as a drag-to-reorder
  list (with an up/down-button fallback).
- `"dostal:proposal/v1"` (PANT-3297) — `then`, a non-empty string: what happens if the operator
  agrees. The UI shows Agree, Disagree and Talk about it (see `PUT /api/decisions/:id/answer`); Agree
  approves only what `then` says.
- `"dostal:concept-selection/v1"` (s2-concept-selection-answer-shape) — `concepts` with at least 1
  entry, each `{ id: string, name: string, description: string, preview: { kind: "svg", markup: string } }`;
  deliberately generalized ("pick one of N named options, each with a visual preview"), not
  logo-specific — `preview` is a discriminated union on `kind` so a future `"image"` variant is
  additive. Renders each concept's name, description, and SVG preview side by side with a Select
  action per concept, firing a `{ kind: "concept_selected", conceptId: string }` verdict.
  `preview.markup` must only ever be server/operator-authored SVG, never end-user input.

**Response 201:** the created item, same shape `GET /api/decisions` returns for it (`id`, `type`,
`title`, `status`, `source_repo`, `decided_at`, `decision_payload` parsed, `decision_type`,
`triage_bucket`).

**Response 400:** `{ "error": "<which field/rule failed>" }` — missing `id`, missing `title`, or
a `decision_payload` validation failure (wrong version, too few options, `recommended` not
matching an option).

**Response 409:** `{ "error": "item already exists: <id>" }` — no row is modified. A duplicate
`id` is never silently upserted; the caller owns its own idempotency/dedup scheme.

**Missing context is warn-only (PANT-938).** A decision with no supporting material (the
`supporting_material_count` rule above) is always created and listed — never blocked or hidden.
When `CONSUS_EVENTS_WEBHOOK_URL` is set, Consus also sends a fire-and-forget
`consus.decision.needs_context` event (see [Events webhook](#events-webhook-consus_events_webhook_url))
and stamps the item's `needs_context_requested_at`. It is sent at most once per item, with no
retry loop or timer; a failed delivery is recorded as `needs_context_push` in
`GET /api/metrics`' sync status and is not resent. Standalone mode (no `CONSUS_EVENTS_WEBHOOK_URL`)
sends nothing. The 201 response carries `supporting_material_count` and `needs_context_requested_at`.

**Operator notification (PANT-2953).** When `CONSUS_DECISION_NOTIFY_WEBHOOK_URL` is set, every
201 also sends one fire-and-forget `consus.decision.created` POST to it (see
[Decision notifications](#decision-notifications-consus_decision_notify_webhook_url)). A 400 or
409 sends nothing, and a failed delivery never changes the response.

### `PATCH /api/decisions/:id/context`
Fixes or fills a decision's context after it was created (PANT-937). Replaces whichever of
`research`, `doc` and `context` the body carries in `decision_payload`; omitted fields are left
as they are, and `doc: null` removes the pointer. Only while the decision is unanswered: once a
verdict has decided it (`decided_at` set), the context it was answered against is frozen.

**Request body:** `{ "research"?: ResearchSection[], "doc"?: { repo, path, ref? } | null, "context"?: string, "actor": string }`
where `ResearchSection` is `{ "title": string, "body": string, "sources"?: string[] }`. A research
section that cites at least one source counts toward `supporting_material_count`, as does a `doc`
pointer, so filling them in clears the "No context attached" warning.

Writes one `audit_log` row (`field: "decision_context"`, `old_value`/`new_value` the edited
fields as JSON before and after).

**Response 200:** the updated decision, same shape as `GET /api/decisions` returns for it.
**400** without `actor` or with none of `research`/`doc`/`context`. **404** for an unknown
decision. **409** if the decision is already answered. **422** for an invalid `research`, `doc`
or `context` shape (nothing is written).

### `POST /api/items/:id/close`
The generic close (PANT-937): `:id` is a decision id, which closes that decision, or a survey id,
which closes every open member of the survey. Like `POST /api/questions/:ticket/close`, nothing is
deleted: each closed item gets `status: "closed"`, an `audit_log` row (`field: "status"`,
`old_value` the prior status, `new_value: "closed"`), and a comment `Closed: <reason>`.
Already-decided and already-closed items are left alone. Closed items drop out of the pending
`GET /api/decisions` queue (still listed under `?all=1`), and a verdict on one returns **409**.

**Body:** `{ "reason": string, "actor": string }`

**Response 200:** `{ id, kind: "item" | "survey", closed_item_ids }`. A repeat call is a no-op
that returns 200 with `closed_item_ids: []`. **400** without `reason` or `actor`. **404** if `:id`
is neither an item nor a survey.

### `POST /api/items/:id/decide`
Submits a verdict on any item (not just decisions — any item with a `decision_payload`, or
without one). Writes an append-only `audit_log` entry and marks the item decided.

**Request body:** `{ "actor": string, "newStatus": string }`

**Response 200:** `{ "item": <full item row>, "auditLog": [<audit_log rows for this item>] }`.
**404** if the item doesn't exist.

### `POST /api/decisions/:id/verdict`
The web UI's structured alternative to the generic decide endpoint above: records one of four
verdict shapes and, for a reject, reopens the item (clears `decided_at`) instead of closing it —
the only path that puts a decision back into the open queue. Also appends a system comment
summarizing the verdict.

An [operator route](#operator-routes-under-pantheon): under Pantheon it needs the operator token
(401 without, 503 when Consus can't resolve it), since a question-linked verdict is relayed to
core-api as the operator's answer.

**Request body:** `{ "verdict": Verdict, "actor"?: string, "expected_revision"?: string, "replace"?: boolean }`
(`actor` defaults to `"operator"`) where `Verdict` is one of:
```json
{ "kind": "accepted" }
{ "kind": "option_chosen", "optionId": "A" }
{ "kind": "mix", "optionIds": ["A", "B"], "why": "..." }
{ "kind": "rejected_iteration_requested", "commentary": "..." }
{ "kind": "features_selected", "selected": ["dark-mode", "oauth"] }
{ "kind": "text_response", "text": "..." }
{ "kind": "rated", "value": 4 }
{ "kind": "ranked", "order": ["item-a", "item-b"] }
{ "kind": "concept_selected", "conceptId": "concept-a" }
```

**A second verdict does not replace the first unnoticed** (PANT-3683). With `expected_revision`
(the `revision` from `GET /api/decisions`), a verdict on a decision that has changed since is
refused. A verdict on an already-decided item (`decided_at` set) is refused unless it sends
`replace: true`; a reject reopens the item, so the next verdict needs no `replace`. The check and
the write share one transaction. Either refusal is a **409** that writes nothing and carries the
current state:
```json
{
  "error": "decision is already decided; send replace: true to replace the verdict",
  "current": {
    "id": "consus:my-decision", "status": "done", "decided_at": "2026-12-27T18:00:00.000Z",
    "revision": "3f9a1c0e7b2d4a61", "verdict": { "kind": "option_chosen", "optionId": "A" }
  }
}
```
(`error` is `"decision has changed since it was read"` for a stale `expected_revision`;
`current.verdict` is the recorded verdict while the item is decided, else `null`.) The web UI sends
the revision it rendered and, when you revise a decided item there, `replace: true`.

**Response 200:** `{ "ok": true, "status": "done"|"in_progress", "decided_at": string|null, "revision": string }`.
**400** if `verdict`/`verdict.kind` is missing, if `expected_revision` is not a string or `replace`
not a boolean, or if the item is question-linked and the verdict
has no meaningful answer for it (`accepted` on anything other than a decision-request with a
`recommended` option, e.g. a feature-selection or free-text question). **404** if the item doesn't
exist. **409** if the item is closed, decided (without `replace: true`), or changed since
`expected_revision`.

**Verdict events (only when `CONSUS_EVENTS_WEBHOOK_URL` is set).** After a verdict that decides the
item (anything except `rejected_iteration_requested`), Consus sends an event to the
[events webhook](#events-webhook-consus_events_webhook_url) without delaying the response. The
verdict is always recorded locally first and never changes the response.
- **Question-linked item** (imported through `POST /api/questions/import`): a
  `consus.question.answered` event with the ticket, `qid`, answer and actor. The first time every
  decision item in that ticket's survey is decided, a second `consus.questions.submitted` event
  follows. Submitted is sent at most once per ticket (a later reopen and re-decide sends only an
  answer), and never while that ticket still has an undelivered answer.
  Both calls go through the `question_deliveries` outbox, written in the same transaction as the
  verdict: a non-2xx response or network error marks the row `failed` with `attempts` and
  `last_error`, and logs a warning with the ticket and qid. Failed rows are retried at server
  startup and by [`POST /api/questions/redeliver`](#post-apiquestionsredeliver).
- **Any other item**: one fire-and-forget `consus.decision.decided` event. Question-linked items
  never take this path.

### `POST /api/questions/redeliver`
Retries every `pending` or `failed` row in the question-answer delivery outbox (see the verdict
events above), oldest first. Also runs once at server startup when `CONSUS_EVENTS_WEBHOOK_URL` is
set. There is no background retry timer; call this to retry after the receiver recovers.

**Response 200:** `{ "delivered": number, "failed": number, "skipped": number, "remaining": number }`
— `skipped` counts rows held back this pass (already in flight, or a submit waiting on an
undelivered partial); `remaining` is every row still not delivered afterwards.
**409** if `CONSUS_EVENTS_WEBHOOK_URL` is not configured.

## Comments

### `GET /api/items/:id/comments`
Lists an item's comment thread, oldest first.

**Response 200:** array of `{ id, author, body, createdAt }`

### `POST /api/items/:id/comments`
Appends a comment to an item's thread.

**Request body:** `{ "author"?: string, "body": string }` (`author` defaults to `"operator"`)

**Response 201:** `{ id, author, body, createdAt }`. **400** if `body` is empty/missing. Posting also
marks the thread seen for the inbox (below), so your own comment is never a "new reply".

## Inbox (one queue across every client)

### `GET /api/inbox?client=<name>`
Everything waiting on the operator, across all clients, newest first:

- `question` — a decision item with no verdict that isn't closed
- `proposal` — a proposal still `pending` its harness result
- `reply` — an item whose newest comment arrived after it was last marked seen (or never seen), or
  an agent thread (`/api/threads`) whose last message is an agent reply newer than that mark
  (`key` is `reply:thread:<threadId>`; once the operator answers in the thread it drops out).
  Recording a verdict or posting a comment marks the item seen. When this feature first migrates
  an existing database, every existing thread is marked seen, so only later replies show up.

`client` (optional) keeps only entries whose repo belongs to that client.

**Response 200:** `{ "items": [{ "kind": "question" | "proposal" | "reply", "key": string,
"itemId": string, "itemType": string, "isDecision": boolean, "title": string, "repo": string | null,
"client": string | null, "at": string, "detail": string | null, "proposalId"?: string }] }` —
`client` is `null` when the repo is ungrouped, unregistered, or unknown (e.g. Pantheon-imported
questions).

### `POST /api/inbox/seen`
Marks an item's comments and agent threads seen now, clearing its `reply` entries until something
newer arrives. `itemId` may also be the item id of an agent thread with no item row. The web
UI calls this when an inbox entry is opened.

**Body:** `{ "itemId": string }`

**Response 200:** `{ "itemId": string, "seen": true }`. **400** without `itemId`. **404** when no
item or thread has that id.

## Agent threads (comment threads an outside agent answers)

Threads attach to any item by `itemType` + `itemId` (doc, section, diagram, decision, proposal, …)
plus an optional `anchor` object. Each operator message is sent out once as a
`consus.thread.message` event; the agent answers with `POST /api/threads/:id/replies`. The full
wire contract (event payload, delivery, reply rules, standalone CLI) is in
[`agent-integration/threads.md`](agent-integration/threads.md).

Every decision (alone or inside a survey) shows its conversation inline: the UI lists the
messages of all unanchored threads for `itemType: "decision"` + the item id, and a new message goes
to the most recently updated one (a first message creates it). The standing **Anything else**
conversation on the Decisions tab is `itemType: "general"`, `itemId: "anything-else"`, for messages
that fit no item. Unsent text is kept server-side as a draft (`/api/drafts/:itemType/:itemId`, see
"Answers and drafts") and cleared when the message is sent.

Every route below returns a **thread**:

```json
{
  "id": "<uuid>",
  "itemType": "doc",
  "itemId": "doc:consus:docs/index.md",
  "anchor": { "section": "Install", "line": 4 } | null,
  "state": "awaiting_agent" | "delivery_failed" | "answered",
  "createdAt": "<iso>",
  "updatedAt": "<iso>",
  "messages": [
    {
      "id": 1, "threadId": "<uuid>", "role": "operator" | "agent", "author": "operator", "body": "…",
      "proposalId": null, "proposalUrl": null, "proposal": null,
      "delivery": { "status": "pending" | "waiting" | "delivered" | "failed", "error": null, "target": "webhook", "attemptedAt": "<iso>" } | null,
      "answer": "agree" | "disagree" | "talk" | "cleared" | null,
      "attachments": [
        { "id": "<id>.png", "fileName": "screenshot.png", "mimeType": "image/png", "size": 48213,
          "createdAt": "<iso>", "path": "/api/attachments/<id>.png", "url": "https://consus.example/api/attachments/<id>.png" }
      ],
      "createdAt": "<iso>"
    }
  ]
}
```

`attachments` (PANT-3298) lists the files a message carries, oldest first (`[]` when none). `path`
is same-origin; `url` is absolute (base `CONSUS_PUBLIC_URL`, else the request's host) so an agent can
fetch the file with `GET /api/attachments/:id`.

`delivery.status: "waiting"` (PANT-3301) is a recording held until its text is ready; it is sent
once the text is done or failed. `answer` is set on the message an answer change adds to the
item's conversation (Agree, Disagree, Talk about it, or `cleared` when taken back); each one is sent
to the agent like any other message.

### `GET /api/threads?itemType=<type>&itemId=<id>`
Threads for an item, oldest first, each with its messages. Both filters are optional.

### `GET /api/threads/stream?itemType=<type>&itemId=<id>`
Server-sent events. Each change to a matching thread (new thread, operator message, delivery
outcome, agent reply) is pushed as `event: thread` with the full thread JSON as `data`. Push only,
nothing polls; the UI keeps one stream open per item it shows.

### `GET /api/threads/:id`
One thread. **404** for an unknown id.

### `POST /api/threads`
Starts a thread and sends its first message out.

**Request body:** `{ "itemType": string, "itemId": string, "body": string, "anchor"?: object, "author"?: string, "attachmentIds"?: string[] }`.
`itemType` is lowercase letters, digits, `-` or `_` (max 32). `anchor` is a JSON object of at most
2 KB. `author` defaults to `operator`. `attachmentIds` (at most 20) names files waiting in this
item's compose box (`POST /api/drafts/:itemType/:itemId/attachments`); sending ties them to the
message. `body` may be empty when `attachmentIds` is not.

**Response 201:** the thread after the delivery attempt. **400** on a missing/invalid field, or an
id that is not a file waiting in this conversation. **409** when a file was sent or removed meanwhile.

### `POST /api/threads/:id/messages`
The operator's next message in a thread; sent out the same way.

**Request body:** `{ "body": string, "author"?: string, "attachmentIds"?: string[] }` (files as in
`POST /api/threads`). **Response 201:** the thread. **404** for an unknown thread, **400** for an empty
body with no files or an invalid `attachmentIds`, **409** when a file was sent or removed meanwhile.

### `POST /api/threads/:id/replies`
The inbound side: an agent appends its reply. The `replyUrl` in every outbound event points here.

**Request body:** `{ "author": string, "body": string, "proposalId"?: string, "proposalUrl"?: string, "eventId"?: string, "situation"?: string, "done"?: boolean, "outcome"?: string }`.
`eventId` (max 200) is the outbound event's id; a second reply with the same one is not applied
again. `situation` (max 8000) records where a decision stands now. `done: true` with `outcome` (max
4000) marks the decision done: `status: "done"`, `decided_at` set, answer locked, and its fields
`situation`, `situation_at`, `outcome`, `done_at`, `done_by` show on `GET /api/decisions?all=1`.
Each change writes `audit_log` rows (`field` `situation`, and `status` / `done` / `outcome` / `answer_acted` on close-out); the message and the changes
are one transaction.
`proposalId` links a proposal the agent opened; when it names a proposal in this Consus, the
message's `proposal` field carries `{ id, status, description, targetType }` and the UI shows the
diff inline. `proposalUrl` (absolute URL) is shown as an external link.

**Response 201:** the thread (`state: "answered"`). **200** with the thread unchanged for a repeated
`eventId`. **404** for an unknown thread or decision, **400** when `author` or `body` is missing,
`proposalId` is empty, `proposalUrl` is not absolute, `eventId`/`situation`/`outcome` is invalid,
`done` comes without `outcome` (or the reverse), or `situation`/`done` is sent on a thread that is not
on a decision.

### `POST /api/threads/:id/redeliver`
Manual retry when an operator message failed to deliver. One attempt, no timer. The resent event
keeps its `eventId`.

**Request body (optional):** `{ "messageId"?: integer }`. Without it, the thread's latest operator
message is retried; with it, that message, which must be a failed operator message in this thread.

**Response 200:** the thread after the attempt. **400** for a `messageId` that is not an integer,
**404** for an unknown thread, **409** when there is nothing to redeliver.

## Answers and drafts (PANT-3297)

Agree, Disagree and Talk about it on a decision, and the unsent text of an item's conversation.
An answer is **not a verdict**: it never changes the item's `status` and never fires
`consus.decision.decided`. Agree and Disagree set `decided_at` (the item leaves "needs an answer");
Talk about it keeps the item open (`decided_at` cleared). Agree approves only what the proposal's
`then` says will happen.

### `GET /api/decisions/:id/answer`
**Response 200:** `{ itemId, choice: "agree"|"disagree"|"talk"|null, actor, answeredAt, actedAt,
actedBy, actedNote, locked }`. **404** for an unknown item.

### `PUT /api/decisions/:id/answer`
Records, changes or (with `choice: null`) clears the operator's answer. Every change writes one
`audit_log` row (`field: "answer"`, old → new), so it shows in `GET /api/items/:id/audit-trail`.
An [operator route](#operator-routes-under-pantheon).

**Request body:** `{ "choice": "agree"|"disagree"|"talk"|null, "actor"?: string }`.
**Response 200:** the answer. A change also adds a message to the item's conversation (`answer` set)
and sends it to the agent as a `consus.thread.message` event (PANT-3301). **400** for any other
`choice`, **404** for an unknown item, **409** once the agent has acted on the answer (`locked: true`;
the body carries the current answer) or the item is done.

### `POST /api/decisions/:id/answer/acted`
The agent side: it acted on the current answer, which locks it. A repeat call is a no-op.
Writes an `audit_log` row (`field: "answer_acted"`).

**Request body:** `{ "author": string, "note"?: string }`. **Response 200:** the answer.
**400** without `author`, **404** for an unknown item, **409** when there is no answer.

### `GET /api/drafts/:itemType/:itemId`
**Response 200:** `{ itemType, itemId, body, updatedAt, files }` (`body: ""` when there is no draft).
`files` are the files waiting in the compose box (PANT-3298), in the message `attachments` shape
without `url`.

### `PUT /api/drafts/:itemType/:itemId`
Saves the unsent text of the item's conversation; an empty or blank `body` deletes it. A message
sent to the item's unanchored thread (`POST /api/threads`, `POST /api/threads/:id/messages`) deletes
the draft too.

**Request body:** `{ "body": string }`. **Response 200:** the draft. **400** for an invalid
`itemType` or a non-string body, **413** over 64 KB.

### `DELETE /api/drafts/:itemType/:itemId`
**Response 204.** Deletes the text only; waiting files stay until removed with
`DELETE /api/attachments/:id` or sent.

### `POST /api/drafts/:itemType/:itemId/attachments`
Adds one file to the item's compose box (PANT-3298), on any item type. It is stored at once, so it
survives a closed tab with the draft, and is sent by naming its id in `attachmentIds`. Same
`multipart/form-data` upload, allowlist, size limit and server-derived type as
`POST /api/items/:id/attachments`; `actor` is optional (default `operator`). The file does not show
in `GET /api/items/:id/attachments`.

**Response 201:** `{ id, fileName, mimeType, size, createdAt, path }`. **400** for an invalid
`itemType`, no file or an extension that isn't allowed, **413** if the file is too large.

## Docs (generated briefs/PRDs/architecture/specs)

### `GET /api/docs?project=<name>`
Lists generated docs grouped `repo -> phase -> [doc]`, from whatever the most recent
`POST /api/projects/:project/ingest` populated into `doc_index` — this route never scans disk
itself. Omit `project` for every configured project (the global cross-project view); pass it to
scope to one.

**Response 200:**
```json
{
  "consus": {
    "planning": [{ "epic": null, "file_path": ".pHive/planning/prd.md", "content_hash": "...", "last_scanned_at": "..." }]
  }
}
```

### `GET /api/docs/content?repo=<name>&path=<file_path>&ref=<git-ref>`
Returns a specific doc's rendered content, read live off disk. Also upserts a target item
(`itemId`, e.g. `doc:consus:docs/api-reference.md`) so the doc always has something to target a
`POST /api/proposals` change proposal against — Consus never writes to the doc's source directly.

Optional `ref` reads the doc's content at that git ref instead of the working tree (`git show
ref:path`, via `execFileSync`'s argument-array form — no shell, immune to metacharacter
injection). **400** if `ref` doesn't resolve (bad ref, path not present at that ref).

**Response 200:** `{ "repo": string, "path": string, "format": "md"|"html"|"mmd", "content": string, "itemId": string, "phase": string|null, "ref"?: string }`
(`ref` present only when the request included one). `phase` is the doc's current `doc_index`
tag (`planning`, `overview`, `brand`, `diagram`, …), or `null` if the working-tree file isn't indexed.
`format` is `mmd` for a standalone Mermaid diagram file (`.mmd`).
**404** if `repo` isn't configured or the file doesn't exist; **400** if `path` escapes the repo,
including through a symlink: the file's real path must stay inside the project's real path
(t1e), and a working-tree read serves only `.md`, `.html` and `.mmd` files (what the scan
indexes), so a checkout's `.env` or keys are never returned (400). The same holds for `GET /api/docs/search`, `GET /api/export/doc`, `GET /api/design-assets`
and `GET /api/docs/resolve`, and the scan never indexes a file whose real path is outside the
project (nor does the diagram cascade read such an `epic.yaml`).

### `GET /api/docs/features?project=<name>`
The same `doc_index` rows as `GET /api/docs`, regrouped for the feature-review UI: one bucket per
epic, plus separate `overview`, `brand` (`.pHive/brand/**`) and `diagrams` (every `.mmd` file)
buckets. Omit `project` for every configured project. Never scans disk.

**Response 200:**
```json
{
  "features": [{ "epic": "consus-phase24", "docCount": 2, "docs": [{ "file_path": "...", "content_hash": "...", "last_scanned_at": "..." }] }],
  "overview": [{ "file_path": "...", "content_hash": "...", "last_scanned_at": "..." }],
  "brand": [],
  "diagrams": [{ "file_path": "docs/architecture/system.mmd", "content_hash": "...", "last_scanned_at": "..." }]
}
```

### `GET /api/docs/templates`
The starter templates for a new doc or diagram: `blank`, `adr`, `architecture-overview` (all
`.md`), and `mmd-flowchart`, `mmd-sequence` (`.mmd`).

**Response 200:** `{ "templates": [{ "id": string, "label": string, "kind": "doc"|"diagram", "extension": ".md"|".mmd", "content": string }] }`

### `POST /api/docs/new`
Proposes a new doc or diagram file. Consus does not create the file: it fires a change proposal
through the active harness transport, like any other edit, and the harness creates the file.

**Body:** `{ "repo": string, "path": string, "template"?: string, "content"?: string, "description"?: string, "requestedBy"?: string }`
— `path` is repo-relative and must end in `.md` or `.mmd`. `content` (when given) replaces the
template's starter text. `description` defaults to `Create <path>`.

The proposal targets item `doc:<repo>:<path>` with `targetType: "doc"`. Its diff marks a new
file: a `--- /dev/null` / `+++ b/<path>` header, then every line prefixed `+ `.

**Response 201:** `{ "repo": string, "path": string, "itemId": string, "proposal": <proposal row> }`.
**400** if `repo`/`path` is missing, `path` escapes the repo or has another extension, the
template is unknown or doesn't match the extension, or neither `template` nor `content` is given.
**404** if `repo` isn't configured. **409** if the file already exists or a proposal for that
path is still pending.

### `GET /api/docs/diff?repo=<name>&path=<file_path>&ref=<git-ref>&base=<git-ref>`
What changed in one doc on `ref` relative to `base` (`git diff <base>...<ref> -- <path>`).
`base` defaults to the repo's default branch, read from the local `refs/remotes/origin/HEAD`
symref; it is never assumed to be `main`.

**Response 200:** `{ "diff": string|null }` — `null` when the doc is identical on both refs.
**400** if `path` or `ref` is missing, a ref doesn't resolve, or `base` was omitted and the
default branch can't be determined. **404** if `repo` isn't configured or the doc doesn't exist
on one of the refs.

### `GET /api/docs/resolve?text=<free-form text>`
Given free-form text (e.g. a doc's prose), extracts path-shaped substrings and resolves each
against *every* configured repo — not just the one currently open — so a reference like
`server/adapters/foo.ts` found in one repo's doc can be traced to whichever configured repo it
actually lives in.

**Response 200:**
```json
{ "candidates": [{ "candidate": "server/adapters/foo.ts", "resolved": true, "repo": "consus", "path": "server/adapters/foo.ts" }] }
```
An unresolvable candidate reports `{ "candidate": "...", "resolved": false }` instead of `repo`/`path`.

### `GET /api/docs/search?q=<query>&project=<name>`
Cross-repo doc search — matches on file path and on live doc content (not just the last-indexed
snapshot). Omit `project` to search every configured repo; **400** if `q` is omitted. An empty
`scopedRepos` list (an unrecognized `project`) returns `{ "query": "...", "results": [] }`, not
an error.

### Scan roots (what `doc_index` is actually populated from)
The doc scanner (`server/adapters/doc-scanner/index.ts`) walks four sources on every
`POST /api/projects/:project/ingest`: `.pHive/planning/**` (`phase: "planning"`, `epic: null`),
`.pHive/epics/<epic>/<phase>/**` (`epic`/`phase` derived from the path), repo-root
`README.md`/`VISION.md`/`docs/**` (`phase: "overview"`, `epic: null`), and — as of
`consus-phase28-interaction-completeness` — `.pHive/design/<topic>/**` (`phase: "design"`,
`epic: <topic>`, the topic directory name). The last of these is the Hive `/design` skill's
wireframe output directory, registered per-topic in `.pHive/design/index.yaml`
(`hive/references/wireframe-protocol.md`); only its `.md`/`.html` artifacts (e.g. `brief.md`,
`accessibility-constraints.md`) are indexed as docs — the `.f0`/`.png` wireframe files themselves
are served separately, see `GET /api/design-assets` below. A design topic whose name matches a
real feature's epic folds into that feature's existing doc group in
`GET /api/docs/features` (below), rather than appearing as a separate bucket. A repo with no
`.pHive/design/` directory is entirely unaffected — this scan root is purely additive.

Every `.mmd` file anywhere in the repo is indexed as a diagram (`phase: "diagram"`, `epic: null`),
skipping `.git`, `node_modules`, and build/vendor directories (`dist`, `dist-server`, `build`,
`coverage`, `target`, `vendor`, `.venv`, `venv`).

### Brand manifest decision synthesis (`.pHive/brand/logo-concepts.yaml`)
As of `consus-phase29-brand-decision-review` (s4), every scan (`POST /api/projects`,
`POST /api/projects/:project/ingest`, `POST /api/projects/scan-all`) also runs a brand-manifest
synthesis pass (`server/adapters/doc-scanner/brand-manifest.ts`'s `synthesizeBrandManifestDecision`,
called from `server/events/detect.ts`'s `detectEvents` — the same entrypoint every scan route already
shares) immediately after `scanRepo`. This is a different mechanism from the **Events** doc-scanned
`decision_needed` pass above: instead of surfacing a reviewable event, it synthesizes a real decision
item directly, so a design artifact that already carries its own set of named options (e.g. a set of
logo concepts) becomes something the operator can open and decide on in Consus without a
`decision-request` block ever needing to be hand-authored into a doc.

**Manifest format** — `.pHive/brand/logo-concepts.yaml`, a YAML object:
```yaml
version: dostal:concept-selection/v1
title: "Consus brand: select the logo concept direction"
context: "Five logo concepts were produced for Consus's first real brand system..."
concepts:
  - id: pure-wordmark
    name: Pure Wordmark
    description: "Consus set in Fraunces Bold — ..."
    preview:
      kind: svg
      markup: "<svg>...</svg>"
  # ... one entry per concept
```
`title`/`context` are required non-empty strings. `concepts` must have at least 1 entry, each
conforming exactly to `dostal:concept-selection/v1`'s `concepts[]` shape (`id`, `name`, `description`
all required non-empty strings; `preview.kind` must be `"svg"`; `preview.markup` a required non-empty
string, server/operator-authored SVG only — see `POST /api/decisions`'s concept-selection entry above
for the security note on `preview.markup`). `version`, if present in the file, is ignored — the
synthesized payload's `version` is always fixed to `"dostal:concept-selection/v1"` server-side, never
trusted from the file.

**Synthesis behavior:**
- No manifest on disk, a YAML parse failure, or a manifest that fails the shape validation above all
  degrade gracefully — no decision item is created or updated, and the scan itself never crashes
  (the same defensive posture as every other optional scan input in this codebase, e.g. a missing
  `.pHive/design/` directory).
- On a valid manifest, an `items` row is created with `id` following the exact same
  `decision:<repo>:<file_path>` scheme every other doc-derived decision uses (`server/events/
  detect.ts`'s `decisionItemIdFor`), keyed off the manifest's own repo-relative path
  (`.pHive/brand/logo-concepts.yaml`) — idempotent by construction: re-scanning resolves to the same
  id every time, never a duplicate row.
- Re-scanning an already-existing brand decision refreshes its `decision_payload`/`updated_at` from
  the manifest's current contents, but never clears `decided_at` — once the operator has recorded a
  verdict (e.g. `concept_selected` with `conceptId: "monogram"`, via `POST /api/decisions/:id/verdict`
  above), the decision stays decided across every future scan.

## Design Assets

### `GET /api/design-assets?repo=<name>&path=<repo-relative path>`
Serves an image asset (a wireframe rendition, e.g. `v1.png`) from a repo's `.pHive/design/`
tree — the one gap `GET /api/attachments/:id` doesn't cover, since attachments are keyed by an
opaque id in a DB table while design images are keyed by their repo-relative path on disk. Mirrors
`server/routes/attachments.ts`'s safety posture: an extension-based mime allowlist (`.png`,
`.jpg`/`.jpeg`, `.gif` — image types only, narrower than attachments' full allowlist), a
Content-Type always derived server-side from the extension (never trusted from any client input),
and `X-Content-Type-Options: nosniff`. `path` must resolve inside `<repo>/.pHive/design/` —
anything else (including a `../` traversal attempt) is rejected with **400**, not served.

**Response 200:** the raw image bytes, `Content-Type` set from the extension,
`Content-Disposition: inline`. **404** for an unconfigured `repo` or a `path` that doesn't exist
on disk. **400** for a disallowed extension or a `path` escaping `.pHive/design/`.

## Knowledgebase

### `GET /api/kb-entries?project=<name>&q=<search>&collection=<name>`
Lists KB entries. All params optional and combinable: omit `project` for every project
(global view); omit `q` for no text filter (searches title + every *published* version's
content — draft content never leaks into search results); omit `collection` for every
collection. `collection` must be one of `marketing`, `boundary-decisions`, `plans`, `artifacts`,
`general` (`general` is the default for entries created without one) — an unrecognized value
returns `400`, not `500` or an empty/wrong result.

**Response 200:** array of `{ id, title, current_version_id, created_at, source_repo, collection }`

### `PUT /api/kb-entries/:id`
Creates or edits a KB entry directly, publishing immediately — every call appends a new
*published* version, never overwrites history.

**Request body:** `{ "author": string, "content": string }`

**Response 200:** `{ "ok": true }`

### `PUT /api/kb-entries/:id/draft`
Saves a draft version without publishing it — "Save ≠ Submit." A draft never appears in
`GET /api/kb-entries` search results and doesn't change `current_version_id` until explicitly
submitted (below).

**Request body:** `{ "author": string, "content": string, "title"?: string }`

**Response 200:** `{ "draft": <kb_versions row>, "currentVersionId": number|null }`

### `POST /api/kb-entries/:id/submit`
Explicitly promotes a draft version to published, via the same approval pipeline
(`server/kb/pipeline.ts`) `PUT /api/kb-entries/:id` uses internally.

**Request body:** `{ "actor": string, "versionId"?: number }` — omit `versionId` to submit the
most recent draft.

**Response 200:** `{ "ok": true, ... }`. **404** if the entry has no draft version (when
`versionId` is omitted) or `versionId` doesn't exist.

### `GET /api/kb-entries/:id/versions`
Full *published* version history for one entry, oldest first.

**Response 200:** array of `{ id, kb_entry_id, content, author, created_at }`

### `GET /api/kb-entries/:id/drafts`
Full draft version history for one entry, oldest first (drafts are kept even after one is
submitted, so this can show more than just the current unsaved draft).

**Response 200:** array of `{ id, kb_entry_id, content, author, created_at, ... }`

## Surveys (grouping decision items into a named batch)

A survey is a lightweight named container over existing decision items (rows with a non-null
`decision_payload`) — batching, say, every decision from one planning session so the UI can show
"3 of 7 answered" instead of a flat list. It does not create or change any decision itself.

### `GET /api/surveys`
Lists every survey with its member counts.

**Response 200:** array of
`{ id, title, description, created_at, total, answered, question_ticket }` — `total` counts member
items with a `decision_payload`; `answered` further restricts to `decided_at IS NOT NULL`.
`question_ticket` is `{ ticket_id, identifier }` for a survey created by `POST /api/questions/import`
(`identifier` falls back to `ticket_id` when the import carried none) and `null` otherwise; the web
UI pins those surveys at the top of "Needs you".

### `POST /api/surveys`
Creates a named survey. Optionally assigns pre-existing decision items to it via `decision_ids`.

**Body:** `{ "title": string, "description"?: string, "decision_ids"?: string[] }`. An id in
`decision_ids` that doesn't exist, or belongs to an item with no `decision_payload`, is silently
skipped — not a 404 — keeping create+assign a single side-effect-free call.

**Response 201:** `{ id, title, description, created_at, members: [{ id, title, status, decided_at }] }`.
**400** if `title` is missing.

### `GET /api/surveys/:id`
Returns one survey and its current member decisions.

**Response 200:** `{ id, title, description, created_at, members: [...] }` (same member shape as
above). **404** if the survey doesn't exist.

## Questions (push-in seam for question tickets)

An external system (Pantheon, or anything else) pushes a question ticket in, or tells Consus the
ticket was cancelled or answered elsewhere, over plain REST. Consus never polls for questions
(`importQuestionTicket` in `server/questions/import.ts`). Answers to an imported ticket go back
as events through the question-answer outbox when `CONSUS_EVENTS_WEBHOOK_URL` is set — see
`POST /api/decisions/:id/verdict` and `POST /api/questions/redeliver`.

### `POST /api/questions/import`
Imports one question ticket as a survey with one decision item per question that maps to an answer
shape (`single-select` with ≥2 options → `dostal:decision-request/v1`, `multi` with ≥1 option →
`dostal:feature-selection/v1`, `free-text` → `dostal:free-text/v1`; anything else is skipped).

**Body:** `{ "ticket_id": string, "identifier"?: string, "questions": [{ "qid": string, "text": string, "kind": string, "options"?: string[], "context"?: string, "recommended"?: string, "tradeoffs"?: string[], "research"?: [{ "title": string, "body": string, "sources"?: string[] }] }] }`
— Pantheon pushes this shape from its question tickets.

The optional per-question fields make a question answerable on its own: `context` (why it is asked
and what each answer leads to) becomes the payload's `context` (default: the question text);
`tradeoffs` (one per option, same order) fill each option's `tradeoffs` on a `single-select` and
each feature's `description` on a `multi` (default: the label); `recommended` is one of the
`options` labels, matched exactly and then case-insensitively, and becomes that option's letter
(default `A`); `research` is copied onto the payload. A malformed optional field is dropped, not
rejected — the question still imports without it.

**Response 201:** `{ ticket_id, survey_id, item_ids }` on first import. **200**
`{ ticket_id, survey_id }` if the ticket is already imported — nothing is
written. **422** if no question maps to a decision shape. **400** for a missing `ticket_id` or
malformed `questions`.

### `POST /api/questions/:ticket/close`
Closes every still-open item linked to the ticket, for a ticket cancelled or answered outside
Consus. Nothing is deleted: each closed item gets `status: "closed"`, an `audit_log` row
(`field: "status"`, `old_value` the prior status, `new_value: "closed"`), and a comment
`Closed upstream: <reason>`. Already-decided items are left alone. Closed items drop out of the
pending `GET /api/decisions` queue (still listed under `?all=1`), and a verdict on one returns
**409**.

**Body:** `{ "reason": string, "actor"?: string }` — `actor` defaults to `"upstream"` (Pantheon
sends `"pantheon"`).

**Response 200:** `{ ticket_id, survey_id, closed_item_ids }`. A repeat call is a no-op that
returns 200 with `closed_item_ids: []`. **404** if no survey is linked to the ticket. **400**
without a `reason`.

## Proposals (propose a change, fire it to a harness)

Consus never writes `.pHive`/repo content directly. Editing a diagram or a doc means composing a
diff + description and firing it to whatever `HarnessTransport` is configured
(`server/harness/transport.ts`) — a generic `invoke(method, params)` call with no knowledge of
what's on the other end. A harness applies the real change and reports back via
`POST /api/proposals/:id/result`. One route family shared by decisions, diagrams, and docs —
`targetType` is a label, never branched on server-side.

**Transport selection** (env, mutually exclusive, first match wins — full detail under
[Harness transports](#harness-transports)):
- `CONSUS_HARNESS=webhook` (requires `CONSUS_HARNESS_WEBHOOK_URL`) — **webhook transport**. POSTs
  each proposal to the URL; the receiver reports results via `POST /api/proposals/:id/result`.
- `CONSUS_HARNESS_FILE_DIR` — **file transport** (standalone, no Pantheon). Writes each proposal as
  `<dir>/<proposalId>.json`. A harness reads those files and posts results via `node bin/handoff.mjs`.
- `CONSUS_HARNESS_COMMAND` — **stdio transport**. Spawns the given command; `CONSUS_HARNESS_ARGS`
  (comma-separated) adds CLI arguments.
- _(none set)_ — NOOP transport. Proposals fail immediately with `NO_ADAPTER`.

### `POST /api/proposals`
Fires a new change proposal.

**Request body:** `{ "itemId": string, "targetType": string, "diff": string, "description": string, "requestedBy": string }`

**Response 201:** the created proposal row, `status: "pending"` — or already `"failed"` with a
`failure_reason` and `delivery_error` if dispatch to the harness itself failed (e.g. no harness
configured, or the webhook answered non-2xx). Such a proposal can be retried with
`POST /api/proposals/:id/redeliver`.
**404** if `itemId` doesn't reference an existing item.

### `POST /api/proposals/:id/result`
Called by the harness once it's actually applied (or failed to apply) the proposed change.

**Request body:** `{ "status": "applied"|"failed", "appliedDiff"?: string, "reason"?: string, "prUrl"?: string }`

On `"applied"`, writes an `audit_log` entry (`field: "proposal:<targetType>"`, `new_value` the
applied diff). On `"failed"`, no audit_log entry.

`prUrl` (also accepted as `pr_url`) is the pull request the harness opened for the change. It is
stored on the proposal as `pr_url` and shown as a link on the item; it must be an `http(s)` URL
(**400** otherwise) and is ignored on `"failed"`. Without it, `pr_url` stays `null`.

Only a `pending` proposal changes. The endpoint is safe to retry: reporting the same status again
for a proposal that is already resolved does nothing (no second `audit_log` row, `resolved_at` and
the diff/reason are left as they are) and returns the current row with 200. The one exception: a
repeated `"applied"` that carries a PR link fills in `pr_url` if the proposal has none yet; an
existing `pr_url` is never replaced.

**Response 200:** the updated proposal row, or the unchanged row for a repeated identical result.
**404** for an unknown proposal id. **409** if the proposal is already resolved with the other
status (`applied` then `failed`, or `failed` then `applied`). The row stays unchanged and the body is
`{ "error": "proposal <id> is already <status>; cannot report <status>" }`. A proposal whose
dispatch failed is already `failed`, so a later `applied` for it also gets 409.

### `POST /api/proposals/:id/redeliver`
Manual retry for a proposal whose dispatch never reached the harness (`status: "failed"` with
`delivery_error` set). Resets it to `pending` and dispatches the original payload once more
through the active transport. One attempt per call: Consus never retries on its own.

**Request body:** none.

**Response 200:** the proposal row after the attempt: `pending` with `delivery_error: null` when
delivery succeeded, or `failed` again with the new `delivery_error`. **404** for an unknown
proposal id. **409** when there is no delivery failure to retry (the proposal is pending, applied,
or failed by the harness's own report).

The audit-trail panel shows a **Retry delivery** button on such proposals that calls this route.

### `GET /api/proposals?itemId=<id>`
Lists every proposal for an item, most recent first — pending, applied, and failed all included
(this is what the audit-trail panel surfaces).

**Response 200:** array of proposal rows. **400** if `itemId` is omitted.

### `GET /api/proposals/:id`
One proposal row by id. A thread reply's **View change** link opens this.

**Response 200:** the proposal row. **404** for an unknown id.

With no transport configured the server uses `NOOP_HARNESS_TRANSPORT` and every proposal
resolves to `"failed"` immediately with a clear reason (no startup error).

## Diagrams (epic/story cascade + architecture)

Both diagram kinds below are read-only over HTTP — read the current graph, edit it in the web UI's
React Flow canvas, then fire the change through the same `POST /api/proposals` every other edit
surface uses (`targetType: "diagram"`, `itemId` from whichever route below you're editing). There
is no diagram-specific write route; the diff sent is a plain text summary of the added/removed/
changed/moved nodes and edges, legible without the live graph.

### `GET /api/diagrams?repo=<name>`
The cascade org-tree for a repo: every epic under its `.pHive/epics/`, each with its stories'
id/title/complexity and dependency edges (`dependsOn`). Read-only, read live off disk on every
call (no ingest step needed for this route). A repo with no `.pHive/epics/` yet returns
`{ epics: [] }`, not an error. **404** for an unconfigured repo, **400** without `?repo=`.

Every fetch upserts a target item (`itemId`, e.g. `diagram:consus`) so the diagram always has
something to target a `POST /api/proposals` change proposal against. One item per repo's diagram,
not per epic/story node.

**Response 200:**
```json
{
  "repo": "consus",
  "itemId": "diagram:consus",
  "epics": [
    {
      "id": "epic-id",
      "title": "Epic Title",
      "stories": [
        { "id": "story-id", "title": "Story Title", "complexity": "medium", "dependsOn": ["other-story-id"] }
      ]
    }
  ]
}
```

### `GET /api/diagrams/:repo/architecture`
A second, independent diagram kind — a real per-repo architecture diagram derived from the repo's
actual directory structure (not planning docs), fully separate from the epic/story cascade above.
Generated fresh on every request (depth-2 walk, capped at 50 components, common build/vcs
directories ignored) — no cache table. Also folds in file-path-shaped mentions found in
`.pHive/epics/*/docs/design-discussion.md` files, best-effort (a malformed doc is skipped, never
a 500).

**Response 200:** `{ "repo": string, "topLevel": string, "fullComponent": string }` — both a
Mermaid `graph TD` source string, one shallow (top-level dirs only) and one richer (depth-2 plus
design-doc mentions). **404** with `{ "error": "unknown repo: <repo>" }` for an unconfigured repo
— the same shape the cascade endpoint above uses.

## Send out (export, Open in Claude, import back)

PANT-964. Every doc and diagram can leave Consus as a file, go to an interactive Claude session,
and come back as a proposal. Consus still never writes a repo: import-back only ever creates a
proposal through the configured harness transport, exactly like `POST /api/proposals`.

Diagram `kind` is one of `cascade` (the epic/story org-tree), `architecture` (top-level dirs) or
`architecture-full` (depth-2 plus design-doc mentions). All three are Mermaid flowcharts; SVG and
HTML are rendered server-side by a built-in flowchart renderer, so exported files need no
mermaid.js, CDN or network to display.

### `GET /api/export/doc?repo=<name>&path=<file_path>&format=<md|html|claude-prompt>`
Exports one doc. `format` defaults to `md`.

- `md`: the raw source, byte for byte, as an attachment named after the file (an `.html` doc's
  raw source is its HTML).
- `html`: a self-contained page (inline CSS, no scripts, no external URLs). Markdown is rendered;
  each ` ```mermaid ` block becomes an inline SVG with its source in a `<details>` beside it (a
  non-flowchart Mermaid block is kept as visible source). The page carries the item id in
  `<meta name="consus-item-id">` and its footer. An `.html` doc that is already a full page ships
  unchanged.
- `claude-prompt`: the "Open in Claude" prompt as inline `text/plain` (no download header): the
  content, its Consus item id, and the `PUT …/claude-artifact` and `POST …/import` calls a Claude
  Code session uses to record the published artifact and send the final back as a proposal.

Upserts the doc's item (`doc:<repo>:<path>`). **400** for a missing `repo`/`path`, an unknown
`format` or a path escaping the repo; **404** for an unknown repo or missing file.

### `GET /api/export/diagram?repo=<name>&kind=<kind>&format=<mmd|svg|md|html|claude-prompt>`
Exports one diagram. `kind` defaults to `cascade`, `format` to `mmd`. `mmd` is the Mermaid
source (for the cascade, identical to the UI's source panel); `svg` a standalone SVG; `md` a
markdown file with the source in a ` ```mermaid ` fence; `html` a self-contained page with the
SVG and the source; `claude-prompt` as above, with `kind` included in the import call.
Downloads are named `<repo>-<kind>.<ext>`. Upserts `diagram:<repo>`. **400** for a missing repo,
unknown kind or format; **404** for an unknown repo.

### `GET /api/items/:id/claude-artifact`
The claude.ai artifact URL this item was published as from an "Open in Claude" session
(`items.claude_artifact_url`). **Response 200:** `{ "itemId": string, "url": string | null }`.
**404** for an unknown item.

### `PUT /api/items/:id/claude-artifact`
Sets the URL, or clears it with `url: null` / `""`. Writes an `audit_log` row
(`field: "claude_artifact_url"`, old and new value).

**Request body:** `{ "url": "https://…" | null, "actor": string }`

**Response 200:** `{ "itemId": string, "url": string | null }`. **400** for a missing `actor` or a
URL that isn't `https://`; **404** for an unknown item.

### `POST /api/items/:id/import`
Import back: the edited content (pasted or uploaded) becomes a proposal against a `doc` or
`diagram` item. The diff is a line diff (the same format the in-app editor sends) between the
item's current content and the import. Before diffing, the import is normalized: CRLF → LF; for
a doc, a whole-document ` ```markdown ` fence is stripped; for a diagram, the first
` ```mermaid ` block is used when the import is markdown; the trailing newline follows the
original's.

**Request body:**
```json
{ "content": "string", "filename": "arch.md", "description": "what changed", "requestedBy": "mathew", "kind": "cascade" }
```
`filename` and `description` are optional and only shape the proposal description
(`Imported from outside Consus (<filename | pasted content>): <description>`). `kind` applies to
diagram items only (default `cascade`).

**Response 201:** the new proposal row, as `POST /api/proposals` returns it (`target_type` is the
item's type). **400** for missing `content`/`requestedBy`, an unknown diagram `kind`, or an item
that is neither a doc nor a diagram; **404** for an unknown item, repo or file; **422** when the
import is identical to the current content (nothing to propose).

## Audit Trail (the shared history panel's data source)

### `GET /api/items/:id/audit-trail`
Every history entry for an item — plain `audit_log` writes (accept/mix/reject verdicts, KB
decides) merged with `proposals` (any status: pending/applied/failed) — most recent first.
One route for decisions, diagrams, and docs alike; no branching by item type. Each entry carries
a `kind: "audit" | "proposal"` so a caller never has to guess which kind of record it's looking
at from shape alone.

**Response 200:** array of
```json
[
  { "kind": "audit", "id": 1, "actor": "mathew", "field": "status", "old_value": "open", "new_value": "approved", "timestamp": "..." },
  { "kind": "proposal", "id": "uuid", "target_type": "diagram", "description": "...", "status": "applied", "requested_by": "mathew", "timestamp": "...", "applied_diff": "...", "failure_reason": null, "pr_url": "https://github.com/..." }
]
```

## Events (the pre-decision review queue)

An event is deliberately a different concept from a proposal: a proposal always means "fired at a
harness"; an event is a pre-decision review-queue item created by scanning (`doc_changed` — a
doc's content changed or is new; `decision_needed` — an unresolved decision-request block found in
a doc) that may never become a proposal. Every scan (`POST /api/projects/:project/ingest` or
`POST /api/projects/scan-all`) can create events.

### `GET /api/events?project=<name>&status=<status>&sort=<field>&order=<asc|desc>`
Lists active (non-archived) events. All query params optional. `status` must be one of `new`,
`in_progress`, `done`, `dismissed`; `sort` one of `detected_at`, `status`, `project`; `order` one
of `asc`, `desc`. **400** for an unrecognized value on any of them.

**Response 200:** array of event rows — `{ id, project, trigger_kind, source_repo, source_path,
content_hash, previous_hash, diff, item_id, composed_prompt, status, detected_at,
status_updated_at, archived_at, proposal_id }`. `trigger_kind` is `"doc_changed"` or
`"decision_needed"`; `diff` and `composed_prompt` are built once at detection time (diff +
surrounding doc content + area context).

### `GET /api/events/history?project=<name>&status=<status>&sort=<field>&order=<asc|desc>`
Same filters, same response shape as above, but scoped to **archived** events —
`done`/`dismissed` events are automatically archived out of the active queue `GET /api/events`
returns.

### `PATCH /api/events/:id/status`
Manual status lifecycle: `new -> in_progress -> done/dismissed`.

**Request body:** `{ "status": "new"|"in_progress"|"done"|"dismissed" }`

**Response 200:** the updated event row. **400** for an unrecognized status. **404** for an
unknown event id.

### `POST /api/events/:id/propose`
Graduates an event into a real proposal — reuses `POST /api/proposals`'s own `proposeChange`
mechanism unmodified, so a graduated event's proposal behaves identically to any other proposal
(same audit trail, same harness dispatch). The seam a future Pantheon L2 ticket-adapter would
consume for automatic dispatch in paired mode — deliberately not built here; this route is the
manual, standalone-mode path.

**Request body:** `{ "description": string, "requestedBy": string }`

**Response 200:** `{ event: <updated event row, now carrying proposal_id>, proposal: <the created
proposal row> }`. **400** if the event has no diff (nothing to propose), or if `description`/
`requestedBy` is missing. **404** for an unknown event id.

## Artifact Links

### `POST /api/items/:id/artifact-links`
Associates a claude.ai Artifact URL with an item — link only, Consus never re-renders the
Artifact's content.

**Request body:** `{ "url": string, "label"?: string }`

**Response 201:** `{ "ok": true }`

### `GET /api/items/:id/artifact-links`
Lists an item's linked Artifacts.

**Response 200:** array of `{ id, url, label }`

### `DELETE /api/items/:id/artifact-links/:linkId`
Removes one link (PANT-937), where `:linkId` is the numeric `id` from the list above. The link
row is deleted; an `audit_log` row (`field: "artifact_link"`, `old_value` the removed
`{ id, url, label }` as JSON, `new_value: null`) keeps the history.

**Request:** `actor` in the JSON body (`{ "actor": string }`) or as `?actor=<name>`.

**Response 204** (no body). **400** without `actor`. **404** if the link doesn't exist on this item.

## Attachments

Files attached to an item (decision, doc, …). Stored under `CONSUS_ATTACHMENTS_DIR` (default
`.pHive/attachments`).

### `POST /api/items/:id/attachments`
Uploads one file as `multipart/form-data`: a file part plus a required `actor` form field.
Allowed extensions: `.png .jpg .jpeg .gif .webp .pdf .txt .md .csv .json .zip`, max 10 MB. The stored
`mime_type` is derived from the extension, never from the client.

**Response 201:** `{ "id", "item_id", "file_name", "mime_type", "size", "created_at" }`.
**400** if no file, the extension isn't allowed, or `actor` is missing. **404** if the item
doesn't exist. **413** if the file is too large.

### `GET /api/items/:id/attachments`
Lists an item's non-deleted attachments, oldest first.

**Response 200:** array of `{ id, item_id, file_name, mime_type, size, actor, created_at }`.

### `GET /api/attachments/:id`
Downloads an attachment's bytes with its stored `Content-Type` and `X-Content-Type-Options:
nosniff`. PNG/JPEG/GIF/WebP/PDF are served `inline`; everything else as `attachment`.

**404** if the attachment is unknown, deleted, or missing from storage.

### `DELETE /api/attachments/:id`
Deletes the stored file and tombstones the row (`deleted_at` set; it no longer appears in list or
download). Idempotent for an already-deleted attachment.

**Response 204** (no body). **404** if the attachment id was never known.

## Recordings (voice messages on any item)

PANT-3299 (consus#232). A voice message is an operator message in the item's conversation
thread (the item's latest thread with no anchor, else a new one). It exists from the first
click and fills up while the operator talks: the browser uploads a part about every 5 seconds,
so closing the tab keeps everything up to the last saved part. The message is sent to the agent
once, on Stop and send (`consus.thread.message` with `message.recording`, see
[agent-integration/threads.md](agent-integration/threads.md)).

Parts are stored through the same storage as attachments (`CONSUS_ATTACHMENTS_DIR`), and the
audio is read the same way: an open `GET` with a server-chosen type and `nosniff`. Starting,
adding to and sending a recording, and retrying or correcting its text, are operator routes.

**Size limits:** a part may be at most 1 MiB (1,048,576 bytes) and a whole recording at most
50 MiB (52,428,800 bytes), about 4.5 hours at the 24 kbit/s the UI asks for. Over either gets **413**.

**Cut short:** a recording that gets no new part for 30 seconds without Stop and send (the tab
closed, the machine slept) reads `recording.state: "cut_short"`. Everything saved plays; the UI
offers **Send what was saved** (`finish` with `cutShort: true`). `CONSUS_RECORDING_CUT_SHORT_MS`
changes the 30 seconds (at least 6000; the browser tests use 8000).

### `POST /api/recordings`
Starts a recording. Body: `{ "itemType", "itemId", "mime", "author"? }`. `mime` is the
browser's MediaRecorder type; only `audio/webm`, `audio/ogg` and `audio/mp4` are accepted (codec
parameters are dropped), and that is the type the audio is later served as.

**Response 201:** `{ "messageId", "threadId", "maxPartBytes", "maxBytes", "thread" }`. The
thread's `state` is `recording` and the message has `delivery: null` and a `recording` summary.
**400** for a bad `itemType`, a missing `itemId`, or a type outside the list.

### `PUT /api/recordings/:messageId/parts/:n`
Adds part `n` (0, 1, 2, …) as the raw request body (`Content-Type: application/octet-stream`).
Parts must arrive in order. Sending a part that is already stored again is harmless, so a client
retries the same `n` after a dropped connection without checking first.

**Response 201** (stored) or **200** (already stored): `{ "n", "stored", "parts", "bytes" }`.
**409** `{ "expected" }` when `n` skips ahead, or the recording was already sent. **413** over a
size limit. **400** for an empty part. **404** for an unknown recording.

### `POST /api/recordings/:messageId/finish`
Stop and send. Body: `{ "parts", "durationMs"?, "cutShort"? }`, where `parts` is how many parts
the client sent. Refused with **409** `{ "expected" }` when fewer are stored, so nothing the
operator said is dropped without them knowing, and with **409** when nothing was recorded.
Sends the message to the agent the first time; a repeated call returns the thread without
sending again. A failed send is retried like any message (`POST /api/threads/:id/redeliver`).

**Response 200:** the thread.

### `GET /api/recordings/:messageId/audio`
The whole recording so far, its parts joined in order, with the stored type,
`X-Content-Type-Options: nosniff` and `Content-Disposition: inline`. While it is still
recording, `Cache-Control: no-store`.

**404** for an unknown recording.

### Recording text (speech to text, consus#233)

With `CONSUS_TRANSCRIBE_COMMAND` or `CONSUS_TRANSCRIBE_URL` set (see
[configuration](configuration.md#environment-variables)), every recording that ended (Stop and
send, or cut short) is written out on this machine, one at a time, and the text shows under it.
No sound leaves the machine unless `CONSUS_TRANSCRIBE_ALLOW_REMOTE=1`. A recording that gets
more sound after its text was made is written out again. The recording summary in a thread
carries `transcript` once the recording has ended (or has text):

```json
"transcript": {
  "state": "done",
  "text": "ship it on monday",
  "original": "ship it on friday",
  "corrected": true,
  "correctedBy": "operator",
  "correctedAt": "…",
  "engine": "command",
  "error": null,
  "parts": 3,
  "finishedAt": "…"
}
```

`state` is `off` (no engine set up: the recording is sent and plays, and says it was not written
out), `pending`, `working`, `done` or `failed` (`error` says why; the sound is kept). `text` is the
latest correction when there is one, else `original`, what the engine heard. Neither is ever
overwritten by a correction: every correction is kept (`recording_transcript_corrections`) and
written to the audit log when the item exists.

### `POST /api/recordings/:messageId/transcript/retry`
Writes the recording out again, after a failure or on request. **202** with the thread.
**409** when no engine is set up, the recording is still running, nothing was recorded, or it is
being written out now. **404** for an unknown recording. A failure is never retried on its own.

### `PUT /api/recordings/:messageId/transcript`
The operator's correction. Body: `{ "text", "author"? }` (at most 100,000 characters, trimmed).
**200** `{ "changed", "thread" }`; `changed` is `false` when the text matches the current one.
**409** while the recording is still running. Works with no engine too (the operator types what
was said; `original` stays `null`).

## Artifact sync (a decision or survey on a Claude decide-together page)

PANT-3302 (consus#235). The same item can be answered and talked about on the operator's own
Claude `decide-together` page and in Consus, and both stay in step. Consus cannot reach the
page's storage (it lives on claude.ai), so an agent working for the operator moves the records
both ways: it writes the export below to the page, then reads the page back and posts it to the
import. The full procedure is in [agent-integration/artifact-sync.md](agent-integration/artifact-sync.md).

- **Stable ids:** page records are keyed by the Consus item id (`items/<id>`, `answers/<id>`).
  A message keeps the page's id when it came from the page, and is exported as `consus-<n>` when
  it came from Consus; Consus remembers every page record it imported, so syncing the same
  snapshot twice adds nothing twice, and `consus-*` messages are never imported back.
- **Newer answer wins:** a page answer is applied only when it is newer than Consus's latest
  answer for the item. The losing answer is kept in the item's audit log
  (`answer_artifact_older`, or `answer_artifact_refused` when the item is done or locked).
  Agree on the page approves only what the item says will happen, the same as in Consus.
- **Files and recordings are copied:** files become Consus attachments and recordings become
  Consus recordings (with their text, when speech to text is on), so a deleted page loses nothing.
- **Problems are reported on the item:** a page that cannot be read, a record that cannot be
  read, a file Consus does not take, or an answer that was not applied is written to the item's
  conversation thread (author `artifact-sync`) and its audit log (`artifact_sync_error`), once
  per distinct problem.
- **Private:** the page URL is stored only in Consus's sync tables. Nothing is shared, published
  or linked on the item by the sync.

### `GET /api/artifact-sync/:type/:id?artifact=<page url>`
`type` is `decision` or `survey`. Returns `{ "target", "artifact", "docs" }`, where `docs` maps a
page path to its record: `items/<id>` (`title`, `why`, `then`, `group`, `order`, `links`,
`kind: "chat"`, `done`, `closed`), `answers/<id>` (only when answered), and `messages/<mid>`
(`item`, `from: "me" | "claude"`, `at`, `text`, `files[{id,type,name,url}]`, `audio{mime,seconds,parts,state,url}`).
A survey exports one item per question. `artifact` (optional) is the page's `https://` URL, used
to give messages that came from that page their page id back.

**400** for an unknown `type` or a non-`https` `artifact`. **404** for an unknown item or survey.

### `POST /api/artifact-sync/import`
Operator route. Body: `{ "artifact", "itemType", "itemId", "docs"?, "assets"?, "error"? }`.
`docs` is the page's records by path (what `db_list` returns), `assets` maps a file id to its
bytes in base64 (a `data:` prefix is accepted), and `error` reports that the page could not be
read (`docs` is then not needed). Body limit 160 MiB.

Answers and messages for items outside the target are skipped. A message whose file or recording
part is not in the snapshot, or that is still recording on the page, is left for the next sync.
Operator messages are sent to the agent like any message; Claude's messages are added as agent
replies.

**Response 200:** `{ "artifact", "target", "answers": { "applied", "kept", "unchanged" },
"messages": { "added", "already", "fromConsus", "pending" }, "skipped", "problems" }`.
**400** for a missing or non-`https` `artifact`, a bad `itemType`, a missing `itemId`, or neither
`docs` nor `error`. **404** for an unknown item. **422** when `docs` is not an object of records
(reported on the item too).

## Harness transports

Selected once at server startup from env (`selectHarnessTransport` in `server/index.ts`).
Mutually exclusive; the first match wins.

| Priority | Env | Transport | Behaviour |
|---|---|---|---|
| 1 | `CONSUS_HARNESS=webhook` + `CONSUS_HARNESS_WEBHOOK_URL` | Webhook | `POST {CONSUS_HARNESS_WEBHOOK_URL}` per proposal, one attempt. Startup fails if the URL is missing or invalid. |
| 2 | `CONSUS_HARNESS_FILE_DIR=<dir>` | File | Writes `<dir>/<proposalId>.json`; a harness reads it with the handoff CLI below. |
| 3 | `CONSUS_HARNESS_COMMAND=<cmd>` (+ `CONSUS_HARNESS_ARGS`, comma-separated) | Stdio | Spawns the command per proposal, one JSON object per line over stdin/stdout. |
| 4 | _(none)_ | NOOP | Proposals fail immediately with `NO_ADAPTER`. |

### Proposal payload contract

The webhook, stdio, and file transports all carry the same `proposeChange` call. Webhook and stdio
send it as one envelope (webhook: the request body; stdio: one line on the child's stdin):

```json
{
  "method": "proposeChange",
  "params": {
    "proposalId": "3f6c0f1e-…",
    "itemId": "diagram:consus",
    "targetType": "diagram",
    "diff": "- old line\n+ new line",
    "description": "removed the load balancer node",
    "sourceRepo": "consus"
  }
}
```

| Field | Type | Meaning |
|---|---|---|
| `method` | `"proposeChange"` | The only method Consus sends today. |
| `params.proposalId` | string (UUID) | Proposal id. Use it to report back: `POST /api/proposals/:proposalId/result`. |
| `params.itemId` | string | The Consus item the change is for. |
| `params.targetType` | string | A label (`decision`, `diagram`, `doc`, …). Consus never branches on it. |
| `params.diff` | string | The proposed change. A new file (`POST /api/docs/new`) starts with a `--- /dev/null` / `+++ b/<path>` header. |
| `params.description` | string | Human-readable summary of the change. |
| `params.sourceRepo` | string \| null | The item's source repo, or `null` when it has none. |

The file transport writes `params` alone (pretty-printed) to `<dir>/<proposalId>.json`.

### Webhook transport (`CONSUS_HARNESS=webhook`)

For any receiver (Pantheon or anything else) that should get proposals pushed over HTTP:

- **Request.** `POST {CONSUS_HARNESS_WEBHOOK_URL}` with `Content-Type: application/json` and the
  envelope above as the body. 30-second timeout.
- **Accepted.** Any 2xx. The body is optional; if it is JSON with a `ticket_id` string, Consus
  stores it as the proposal's `harness_ticket_id`. The proposal stays `pending`.
- **Delivery failure.** A non-2xx, a timeout, or a network error. The proposal is set to `failed`
  with `failure_reason` and `delivery_error` both holding the cause, for example
  `INTERNAL_ERROR: HTTP 502: bad gateway`, `AUTH_FAILURE: HTTP 401`, `RATE_LIMIT: HTTP 429`,
  or `TIMEOUT: webhook did not respond: <url>`. There is one attempt and no retry loop: retry by
  hand with `POST /api/proposals/:id/redeliver` (the **Retry delivery** button in the history panel).
- **Results.** The receiver reports the outcome through `POST /api/proposals/:id/result`
  (`applied` / `failed`). Nothing is polled.

`CONSUS_HARNESS=pantheon` (the Pantheon board-feed transport and its 60-second result and question
pullers) was removed (PANT-969): setting it now fails at startup. Point the webhook transport at
Pantheon core-api instead (`CONSUS_HARNESS_WEBHOOK_URL=<core-api>/api/feed/changes/webhook?origin=consus`);
Pantheon pushes results to `POST /api/proposals/:id/result` and question tickets to
`POST /api/questions/import`.

### Events webhook (`CONSUS_EVENTS_WEBHOOK_URL`)

Not a transport. When set, Consus POSTs four kinds of event to that one URL, each a JSON body with
a `type` and a `version` (`server/webhooks/events.ts`). Consus doesn't know what's on the other
end; the receiver maps each `type` onto its own model. To run under Pantheon, point it at
core-api's receiver for these events (`?origin=consus` names the sender, as on the harness webhook).

| `type` | When | Body (besides `type`, `version: 1`) |
|---|---|---|
| `consus.question.answered` | A verdict decides an item imported through `POST /api/questions/import` | `ticketId` (the imported `ticket_id`), `qid`, `answer` (string), `actor` |
| `consus.questions.submitted` | Every question in that ticket is decided and every answer was accepted; at most once per ticket | `ticketId`, `actor` |
| `consus.decision.decided` | A verdict decides any other item | `decisionId`, `title`, `summary`? (the item's source body), `decidedAt` |
| `consus.decision.needs_context` | `POST /api/decisions` creates a decision with no supporting material; at most once per item | `decisionId`, `surveyId`, `title`, `sourceRepo`, `missing` (`["research", "attachments", "doc"]`) |

- **Accepted.** Any 2xx; the body is ignored.
- **Failure.** A non-2xx (recorded as `HTTP <status>: <body>`), a 10-second timeout, or a network
  error. There is one attempt per event and no retry loop. The two question events go through the
  `question_deliveries` outbox, so a failed one is retried at startup and by
  `POST /api/questions/redeliver`; the other two are recorded in `GET /api/metrics`' sync status
  (`decision_push`, `needs_context_push`) and not resent.
- **Status.** Each direction is reported under `events_webhook` in `GET /api/metrics`, and a
  failing one sets `/health`'s `degraded`.

Startup fails if the URL is not a valid URL. Unset, Consus sends nothing.

### Decision notifications (`CONSUS_DECISION_NOTIFY_WEBHOOK_URL`)

Tells a person that something in the Decisions queue is waiting on them (PANT-2953), so the queue
is not pull-only. When set, Consus POSTs one JSON body per event to that URL
(`server/webhooks/decision-notify.ts`). It is separate from the events webhook above: point it at a
Slack incoming webhook, ntfy, or any endpoint of your own. Unset, Consus sends nothing.

| `type` | When | Body (besides `type`, `version: 1`) |
|---|---|---|
| `consus.decision.created` | `POST /api/decisions` returns 201 | `decisionId`, `title`, `sourceRepo`, `surveyId`, `url` (`<base>/?selected=<id>`), `text` |
| `consus.questions.imported` | `POST /api/questions/import` creates a survey (201); one per ticket, not per question, and none on a re-import | `ticketId`, `identifier`, `surveyId`, `decisionIds`, `url` (`<base>/?survey=<id>`), `text` |

- `<base>` is `CONSUS_PUBLIC_URL`, else the protocol and host of the request that created it.
- `text` is a one-line summary plus the link, the field Slack incoming webhooks post.
- One attempt, 10-second timeout, never retried and never on a timer. A failure is logged and does
  not affect the response or `/health`.
- A webhook on `PANTHEON_API_URL`'s origin carries the Pantheon token, as the other webhooks do.

Startup fails if the URL is not a valid URL.

### `PANTHEON_API_URL`

Not a transport, and no longer used for any outbound event (PANT-998 moved answers, verdicts and
needs-context to the events webhook above). It now only enables a check in
`POST /api/projects/:project/ingest`: a path shaped like `<REPOS_BASE_DIR>/<tenant>/<repo>`
(`REPOS_BASE_DIR` defaults to `/repos`) is first validated against
`GET {PANTHEON_API_URL}/api/repos/tenants/:tenant/repos/:repo/path`. It does not poll.

It also turns on a Pantheon token for Consus's outbound webhooks (consus#213). core-api answers
401 to a mutating `/api` call without one, which would drop every proposal
(`CONSUS_HARNESS_WEBHOOK_URL`), every answer, verdict and needs-context event
(`CONSUS_EVENTS_WEBHOOK_URL`) and every thread message. Any of the three webhooks whose URL is on
`PANTHEON_API_URL`'s origin is sent with `X-Pantheon-Operator-Token`; a webhook to any other
origin never is. Which token:

- **`CONSUS_CALLER_TOKEN_TAGS` set** (Pantheon sets
  `provider=pantheon,kind=caller-token,caller=consus`): Consus's own caller token, resolved
  through `POST {PANTHEON_API_URL}/api/secrets/inject` with those tags into a fresh file under
  `PANTHEON_SECRETS_SHARED_DIR` (Pantheon: Consus's own dir, `/pantheon-secrets/consus`).
  core-api records what Consus relays as the operator's with `relayed_by: consus`.
  `PANTHEON_OPERATOR_TOKEN` is never sent then.
- **Unset**: the operator token (tags `provider=pantheon,kind=operator-token`), from
  `PANTHEON_SECRETS_SHARED_DIR`, or `PANTHEON_OPERATOR_TOKEN` as-is. This is the behaviour before
  the variable existed.

The file is read, then deleted; the token is held in memory only and re-resolved at most once a
minute, on demand. If it can't be resolved the webhook goes out without it and the reason is logged
once. `CONSUS_OPERATOR_TOKEN_SOURCE=none` turns all of it off. The webhook senders themselves stay
generic: they send whatever the registered header provider (`server/webhooks/outbound-headers.ts`)
returns, and this is the only one.

Inbound, the [operator routes](#operator-routes-under-pantheon) check the **operator token**, never
the caller token (`server/auth/operator-token-guard.ts`). Consus looks it up the same way, with the
operator tags, in `CONSUS_OPERATOR_TOKEN_DIR`. That defaults to the shared `/pantheon-secrets` when
`CONSUS_CALLER_TOKEN_TAGS` is set (core-api never injects the operator token into a caller's own
dir), else to `PANTHEON_SECRETS_SHARED_DIR`, so without caller tags one cached lookup serves both
directions. `PANTHEON_OPERATOR_TOKEN` overrides the lookup. `CONSUS_OPERATOR_TOKEN_SOURCE=none` only
stops it: without an explicit token every operator route then answers 503. Under Pantheon,
`POST /api/projects` also needs a path inside `CONSUS_DISCOVERY_ROOTS`, and `GET /api/fs/list` stays
inside those roots. At startup a persisted project that is, sits in, or contains a secrets dir
(`PANTHEON_SECRETS_SHARED_DIR`, `CONSUS_OPERATOR_TOKEN_DIR` or `/pantheon-secrets`) is dropped, and
one outside `CONSUS_DISCOVERY_ROOTS` is logged for the operator to remove.

### Handoff CLI (file transport)

`bin/handoff.mjs` (also `npm run handoff`, or the `consus-handoff` bin) is the harness side of the
file transport:

```bash
node bin/handoff.mjs list                                # pending handoffs, with diffs
node bin/handoff.mjs result <proposalId> applied         # POST /api/proposals/:id/result, then delete the file
node bin/handoff.mjs result <proposalId> failed "reason"
```

Env: `CONSUS_HANDOFF_DIR` (default `.pHive/handoffs`; set it to the same dir as
`CONSUS_HARNESS_FILE_DIR`), `CONSUS_URL` (default `http://localhost:${PORT}`), `PORT` (default
`8722`).
