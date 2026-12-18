# Consus

**The architect tool for any repo.**

A local decision queue, doc browser, diagram editor and knowledge base for a repo's own planning tree, with an agent-facing HTTP API so any harness can read it and answer back. Consus never writes your repo: every change leaves as a proposal.

[Quickstart](getting-started/installation.md){ .md-button .md-button--primary } [GitHub](https://github.com/mdostal/consus){ .md-button } [Landing page](https://mdostal.github.io/consus/){ .md-button }

---

## What it does

A repo accumulates decisions, briefs, PRDs, architecture docs, and plans as files on disk. Reading those cleanly, or tracking which decisions are still open, is tedious. Consus indexes a repo's own `.pHive/` planning tree and gives it a real interactive surface — without coupling to any external system.

**The core loop: index → open → interact → propose**

| Step | What happens |
|------|-------------|
| **Index** | Scan a repo's `.pHive/planning/` tree on demand — populates a local SQLite doc index |
| **Open** | A per-project view shows diagrams, docs, and KB entries together |
| **Interact** | Read and edit docs in place; drag, relabel, and rewire diagrams on a live canvas |
| **Propose** | "Fire to harness" sends a `{diff, description}` to whatever local harness is configured |

The core loop closes with a **shared-truth KB** — approved decisions and docs become durable, versioned `kb_entries` rows, grouped by collection.

---

## What is in it

| Area | Guide |
|---|---|
| Answer the open queue: eight answer shapes, attachments, surveys and question tickets | [Decisions and surveys](guides/decisions-and-surveys.md) |
| One Inbox across every client, with a client switcher | [Inbox and clients](guides/inbox-and-clients.md) |
| Browse docs, edit them in place, edit Mermaid and canvas diagrams, export and import back | [Docs, diagrams and send out](guides/docs-diagrams-send-out.md) |
| Versioned shared-truth KB | [Knowledge Base](concepts/knowledge-base.md) |
| Hand changes to your agent: file, webhook or stdio transport | [Harness Transport](agent-integration/harness-transport.md) |
| Comment threads an outside agent answers | [Agent Threads](agent-integration/threads.md) |
| Four skins, light and dark, command palette | [Skins](visual/skins.md), [Command palette](guides/command-palette.md) |
| macOS desktop app | [Desktop App](getting-started/desktop-app.md) |

---

## Key properties

- **Local-first.** Binds to `127.0.0.1:8722`. No outbound calls unless you configure a webhook or transport. See [Trust and security](concepts/trust-and-security.md).
- **Standalone.** It reads and writes only local SQLite and the local filesystem. Nothing needs another system.
- **Agent-ready.** Any harness that understands `skills/consus/SKILL.md` (Claude Code or Codex CLI) can drive it over plain HTTP. `npm run agent:init` installs the skill.
- **Visual system built in.** Four switchable skins (Granary, Drafting Table, Case Board, Harness) x light, dark or system theme.

---

## Quick links

- [Installation](getting-started/installation.md): prerequisites, install, run, Docker, verify
- [API Reference](api-reference.md): the full HTTP contract; a harness author can use Consus from this doc alone
- [Agent Integration: Claude Code Skill](agent-integration/skill.md): wire up a session in one command
- [Configuration](configuration.md): environment variables and config files
- [Architecture](concepts/architecture.md): Fastify, SQLite, Vite + React
- [Changelog](project/changelog.md)
