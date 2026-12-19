# Inbox and clients

If you work across several clients, give each repo a **client** and read everything that needs you in one list.

## Group projects by client

Set a project's client in one of three ways:

- the **Client** field on the project's page;
- `client` on `POST /api/projects`;
- `PATCH /api/projects/:project` with `{ "client": "Juniper" }`.

The grouping is stored in the database (`project_clients`), so the projects config keeps its simple `name -> path` shape. `GET /api/projects` returns a `clients` map and `GET /api/clients` returns the grouping.

## The client switcher

Once any client exists, the masthead shows a **client switcher**. Pick a client and the Projects, Docs, Decisions, Events and KB views show only that client's repos. The choice is remembered per browser. Projects without a client appear under **All clients**.

## The Inbox

The **Inbox** tab is the one view that spans every client. It lists three kinds of entry, each labelled with its client and repo:

| Entry | Means |
|---|---|
| Open question | a decision or survey question waiting for your answer |
| Proposal waiting | a change you proposed that has no result from the harness yet |
| New reply | a comment, or an agent's reply on an [agent thread](../agent-integration/threads.md), that you have not seen |

Opening an entry switches to its client and jumps straight to the item. Seen entries drop off the list (`POST /api/inbox/seen`). The list itself is `GET /api/inbox`.

## Related

- [Decisions and surveys](decisions-and-surveys.md)
- [Agent threads](../agent-integration/threads.md)
