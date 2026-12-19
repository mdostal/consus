# Trust and security

Consus is a local tool. This page says what it can reach, what it sends and when, and what it refuses.

## Network

- **Binds to `127.0.0.1:8722` by default.** Nothing outside the machine can reach it until you set `HOST` yourself. In the Docker image `HOST` is `0.0.0.0` inside the container, so publish the port on the loopback (`-p 127.0.0.1:8722:8722`) unless you mean to expose it.
- **No outbound calls by default.** A fresh install reads and writes local SQLite and the local filesystem only.
- **Outbound traffic is always opt-in, and always to a URL you set:**

  | You set | Consus sends |
  |---|---|
  | `CONSUS_HARNESS=webhook` + `CONSUS_HARNESS_WEBHOOK_URL` | each proposal, once |
  | `CONSUS_HARNESS_COMMAND` | each proposal to a local process over stdio |
  | `CONSUS_EVENTS_WEBHOOK_URL` | answers, verdicts and needs-context events |
  | `CONSUS_THREAD_WEBHOOK_URL` | each operator message on an agent thread |

  A failed delivery is recorded on the item and retried by hand. There is no retry loop and Consus never polls another system.
- The web UI, the exported HTML, the diagrams and the fonts all load from the server itself.

## Files

- Consus **never writes your repo**. A change is a proposal: a diff handed to your harness, which applies it.
- Doc, search, export and design-asset reads compare **real paths**, so a symlink inside a project that points outside it is refused or skipped. Working-tree reads serve only `.md`, `.html` and `.mmd` files, so a registered checkout's `.env` is never returned.
- Attachments are served with a content type derived from the file extension on the server, non-image types are forced to download, and `X-Content-Type-Options: nosniff` is set.
- A project path that is, sits in or contains the shared secrets directory is refused in every mode.

## Under Pantheon

When `PANTHEON_API_URL` or `PANTHEON_OPERATOR_TOKEN` is set, every route that answers, decides, closes, proposes or relays something needs the operator token (`X-Pantheon-Operator-Token` or `Authorization: Bearer`). One table, `server/auth/operator-routes.ts`, lists them, and a test fails on any write route it does not classify. Project registration also needs a path inside `CONSUS_DISCOVERY_ROOTS`. The built-in web UI asks for the operator token once, on the first action that needs it, and trades it for a signed, HttpOnly, SameSite=Strict session cookie that only works on same-origin requests carrying Consus's CSRF header. The token itself is never stored, and rotating it ends every session. Janus keeps working as before. Details are in the [API reference](../api-reference.md#operator-routes-under-pantheon).

## Reporting a problem

Do not open a public issue for a vulnerability. Follow [SECURITY.md](https://github.com/mdostal/consus/blob/main/SECURITY.md).
