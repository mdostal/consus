# Docs, diagrams and send out

Consus reads a repo's planning tree and gives it a real surface. Reading and editing happen here; applying a change never does. Consus never writes your repo.

## Browse docs

After an [index](../concepts/core-loop.md#1-index), the **Docs** tab groups a repo's files:

- **By feature**, from `.pHive/planning/` and `.pHive/epics/**`;
- **Overview**, for `README.md`, `VISION.md` and the repo's root `docs/*.md`;
- **Design**, the wireframe topics under `.pHive/design/`, with the wireframe images a doc references;
- **Brand**, the artifacts under `.pHive/brand/`, which also feed a decidable brand decision;
- **Diagrams**, every standalone `.mmd` file.

Search spans every project (`GET /api/docs/search`). On a feature branch, the branch picker in the Projects tab scopes the decision list to that branch's own open decisions, and **view diff** shows what a doc changed against the repo's real default branch. Both are git-local: no GitHub API, nothing fetched.

## Edit a doc and propose the change

Click a section to edit it in place. Consus tracks a changeset of pending edits and shows a rendered visual diff. **Fire to harness** sends `{diff, description}` through the [harness transport](../agent-integration/harness-transport.md). The harness applies it and reports back, and the history panel shows the result, with a link to the pull request when the harness sends one. A failed delivery shows **Retry delivery**.

**New doc** starts a file from a template (blank, ADR, architecture overview) and fires a new-file proposal whose diff begins with `--- /dev/null`.

## Diagrams

There are two kinds of diagram surface.

**The canvas.** The epic cascade and the architecture diagram are an editable React Flow canvas: drag, relabel, connect and delete nodes, with a live changeset of what is pending and a derived Mermaid source preview.

**Mermaid.** A ```` ```mermaid ```` fence in a doc renders as a diagram. A syntax error shows Mermaid's message and the failing source, never a blank. Each fence, and every `.mmd` file, opens in a split source and preview editor that re-renders as you type. Saving fires a change proposal. **New diagram** offers a flowchart or a sequence template.

## Send out and import back

Every doc and diagram has a **Send out** panel:

| Choice | Result |
|---|---|
| Download `.md` | the markdown source |
| Download HTML | one self-contained page with Mermaid flowcharts rendered to inline SVG, no scripts and no network |
| Download `.mmd` or SVG | a diagram on its own |
| Copy as markdown | straight to the clipboard |
| **Open in Claude** | copies a ready-to-paste prompt (content plus the Consus item id) for an interactive Claude Code session to publish as an artifact and iterate on |

The published artifact URL is stored on the item and shown as a link. **Import back** (paste or upload `.md` / `.mmd`) creates a proposal against the original item with the computed diff. It is never a direct write.

Routes: `GET /api/export/doc`, `GET /api/export/diagram`, `GET|PUT /api/items/:id/claude-artifact`, `POST /api/items/:id/import`.
