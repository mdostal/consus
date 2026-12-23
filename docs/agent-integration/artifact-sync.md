# Artifact sync: one item on a Claude page and in Consus

PANT-3302 (consus#235). An agent working for the operator keeps a Consus decision or survey and
the operator's Claude `decide-together` page in step. Consus cannot reach the page's storage, so
the agent carries the records both ways. The routes are in
[api-reference.md](../api-reference.md#artifact-sync-a-decision-or-survey-on-a-claude-decide-together-page).

## One sync

1. **Consus to the page.** `GET /api/artifact-sync/<decision|survey>/<id>?artifact=<page url>`
   and `db_write` every record in `docs` to the page at its path. Records keyed by Consus ids
   overwrite themselves, so repeating this is harmless. Leave `drafts/*` on the page alone.
2. **The page to Consus.** `db_list` the page (with file contents as files), read each file a
   message names from the page's blob store, and `POST /api/artifact-sync/import` with
   `{ artifact, itemType, itemId, docs, assets }` (`assets`: file id → base64). Send the
   operator token: it is an operator route.
3. **If the page cannot be read** (deleted, not shared with the agent, a tool error), still post
   `{ artifact, itemType, itemId, error: "<what failed>" }`. Consus writes it on the item, so the
   operator learns about it in Consus instead of the sync failing silently.
4. Read the response. `messages.pending` lists messages to send again next time (still
   recording, or a file missing from the snapshot); `problems` is what Consus told the operator.

Run step 2 again after step 1 when the export added messages, or simply on the next sync:
Consus remembers every page record it imported and ignores its own `consus-*` messages, so
syncing twice creates nothing twice.

## Rules

- **Keep the page private.** Never publish, share or link the page; the sync never needs it.
  The page URL stays in Consus's sync tables and is not shown on the item.
- **Don't decide for the operator.** Only copy answers the operator gave. Agree approves only
  what the item says will happen; Talk about it is not approval.
- **Drop nothing silently.** If a record cannot be sent, post it as `error` or leave it on the
  page for the next sync. Consus reports every record or file it could not take on the item.
- Replies to the operator's messages go through the normal thread reply (`replyUrl`, see
  [threads.md](threads.md)); they reach the page on the next export.
