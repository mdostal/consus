// Starts the built app with made-up sample data, so `ariadne pages` can
// measure its screens. It works in a temporary folder and never reaches
// another service. Build the app first: npm run build
//
//   node docs/ariadne/tools/serve.mjs <full|sign-in|new|project|failing> <port>
//
// full     two projects with decisions, docs, events and knowledge base entries
// sign-in  the same data, for a visitor who has not signed in yet
// new      no project and no data
// project  one project that has not been read yet
// failing  the same app with an API that always fails
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const kinds = ["full", "sign-in", "new", "project", "failing"];
const [kind, port] = [process.argv[2], Number(process.argv[3])];
if (!kinds.includes(kind) || !port) {
  console.error(`usage: node docs/ariadne/tools/serve.mjs <${kinds.join("|")}> <port>`);
  process.exit(2);
}

const temp = fs.mkdtempSync(path.join(os.tmpdir(), "consus-ariadne-"));
process.on("exit", () => fs.rmSync(temp, { recursive: true, force: true }));
process.on("SIGTERM", () => process.exit(0));
process.on("SIGINT", () => process.exit(0));

// Keep only what node itself needs: no tokens, no addresses of real services.
for (const name of Object.keys(process.env)) if (name !== "PATH") delete process.env[name];
Object.assign(process.env, { HOME: temp, TZ: "UTC" });

const { buildServer } = await import("../../../dist-server/index.js");
const { createKbEntry } = await import("../../../dist-server/kb/store.js");
const { default: Database } = await import("better-sqlite3");

const seeded = kind === "full" || kind === "sign-in";
const repos = {};
if (kind !== "new" && kind !== "failing") repos["harbor-club"] = writeHarborClub();
if (seeded) repos["paper-atlas"] = writePaperAtlas();

const dbPath = path.join(temp, "consus.db");
const options = {
  dbPath,
  repos,
  attachmentsDir: path.join(temp, "attachments"),
  projectsConfigPath: path.join(temp, "projects.json"),
};
if (seeded) {
  // Seeding needs no sign-in, so it runs before the server that asks for one.
  const app = buildServer(options);
  await seed(app);
  await app.close();
}
const app = buildServer(kind === "sign-in" ? { ...options, operatorToken: async () => "sample-token" } : options);

if (kind === "failing") {
  await app.ready();
  http
    .createServer((req, res) => {
      if (req.url.startsWith("/api/")) {
        res.writeHead(500, { "content-type": "application/json" }).end('{"error":"sample failure"}');
      } else {
        app.server.emit("request", req, res);
      }
    })
    .listen(port, "127.0.0.1");
} else {
  await app.listen({ port, host: "127.0.0.1" });
}

function write(root, files) {
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  return root;
}

function writeHarborClub() {
  const page = (title, body) =>
    `<!doctype html><html lang="en"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>` +
    `<body style="font:16px/1.5 sans-serif;margin:24px;color:#1b2733;background:#fff"><h1>${title}</h1>${body}</body></html>\n`;
  return write(path.join(temp, "harbor-club"), {
    "README.md": "# Harbor club\n\nA sign-up page and a small calendar for a sailing club.\n",
    "docs/overview.md": [
      "# How the club site works",
      "",
      "Members pick a course, pay at the desk and get a confirmation by mail.",
      "",
      "## The parts",
      "",
      "| Part | What it does | Owner |",
      "| --- | --- | --- |",
      "| Sign-up page | Takes names and the chosen course | Alex Example |",
      "| Calendar | Shows free places per week | Robin Example |",
      "",
      "```mermaid",
      "flowchart LR",
      "  Visitor --> Signup[Sign-up page]",
      "  Signup --> Calendar",
      "  Signup --> Mail[Confirmation mail]",
      "```",
      "",
      "## Running it",
      "",
      "```sh",
      "npm start -- --port 8080",
      "```",
      "",
      "- The calendar reads `courses.json` once an hour.",
      "- See the [course list](https://example.com/courses).",
      "",
      "> A full course still takes names for the waiting list.",
      "",
    ].join("\n"),
    "docs/diagrams/system.mmd": "flowchart TD\n  Visitor --> Signup\n  Signup --> Calendar\n  Signup --> Mail\n  Calendar --> Courses[(courses.json)]\n",
    ".pHive/planning/roadmap.md": "# Roadmap\n\n1. Sign-up page\n2. Calendar\n3. Waiting list\n",
    ".pHive/epics/course-signup/epic.yaml": JSON.stringify({
      name: "course-signup",
      title: "Sign up for a sailing course",
      status: "in_progress",
      stories: [
        { id: "s1", title: "Course form", complexity: "low", status: "done" },
        { id: "s2", title: "Free places per week", complexity: "medium", status: "in_progress", depends_on: ["s1"] },
        { id: "s3", title: "Waiting list", complexity: "medium", status: "planned", depends_on: ["s2"] },
      ],
    }),
    ".pHive/epics/course-signup/docs/prd.md": "# Course sign-up\n\n## Goal\n\nA visitor signs up in under a minute.\n\n## Not in scope\n\nOnline payment.\n",
    ".pHive/epics/course-signup/docs/architecture.md": "# Architecture\n\nOne page, one JSON file and a mail queue.\n",
    ".pHive/epics/waiting-list/epic.yaml": JSON.stringify({
      name: "waiting-list",
      title: "Waiting list for full courses",
      status: "planned",
      stories: [{ id: "s1", title: "Offer a free place by mail", complexity: "high", status: "planned" }],
    }),
    ".pHive/brand/harbor-colors.html": page("Harbor colors", "<p>Deep blue for actions, sand for surfaces.</p>"),
    ".pHive/design/calendar/week-view.html": page("Week view", "<p>Seven columns, one row per course.</p>"),
  });
}

function writePaperAtlas() {
  return write(path.join(temp, "paper-atlas"), {
    "README.md": "# Paper atlas\n\nPrintable maps for hikers.\n",
    "docs/printing.md": "# Printing\n\nMaps print on A3. Fold along the dotted line.\n",
    ".pHive/epics/map-legend/epic.yaml": JSON.stringify({
      name: "map-legend",
      title: "A legend on every map",
      stories: [{ id: "s1", title: "List the symbols", complexity: "low" }],
    }),
  });
}

async function seed(app) {
  const call = async (method, url, payload) => {
    const reply = await app.inject({ method, url, payload });
    if (reply.statusCode >= 400) throw new Error(`${method} ${url}: ${reply.statusCode} ${reply.body}`);
    return reply.body ? reply.json() : null;
  };
  const post = (url, payload) => call("POST", url, payload);

  for (const project of Object.keys(repos)) await post(`/api/projects/${project}/ingest`, {});
  await call("PATCH", "/api/projects/harbor-club", { client: "Example Sailing" });

  const decide = (id, title, source_repo, version, payload) =>
    post("/api/decisions", { id, title, source_repo, decision_payload: { version, title, ...payload } });
  await decide("signup-storage", "Where do sign-ups live?", "harbor-club", "dostal:decision-request/v1", {
    context: "The club needs the list on two laptops. **Nobody** wants to run a server.",
    research: [
      {
        title: "What the club uses today",
        body: "A shared spreadsheet, copied by hand each Friday.",
        sources: ["https://example.com/club-notes"],
      },
    ],
    options: [
      { id: "file", title: "One file in the shared folder", tradeoffs: "Nothing to run. Two people can't edit at the same time." },
      { id: "database", title: "A small hosted database", tradeoffs: "Safe for many editors. Costs a little every month." },
      { id: "sheet", title: "Keep the spreadsheet", tradeoffs: "No work now. The copying stays." },
    ],
    recommended: "file",
    diagram: "flowchart LR\n  Form --> File\n  File --> Laptop1[Front desk]\n  File --> Laptop2[Office]\n",
  });
  await decide("reminder-mail", "Send a reminder the day before", "harbor-club", "dostal:proposal/v1", {
    context: "One in five people forget their first lesson.",
    then: "I add a reminder mail that goes out at 9:00 the day before a course starts.",
  });
  await decide("welcome-text", "What should the welcome mail say?", "harbor-club", "dostal:free-text/v1", {
    context: "It goes to every new member.",
    prompt: "Write one or two sentences in the club's own voice.",
  });
  await decide("form-length", "How does the sign-up form feel?", "harbor-club", "dostal:rating/v1", {
    context: "The form now has six fields.",
    prompt: "Rate the length of the form.",
    scale: { min: 1, max: 5, labels: { 1: "Far too long", 5: "Just right" } },
  });
  await decide("next-features", "Which part comes first?", "harbor-club", "dostal:ranking/v1", {
    context: "There is room for one part a month.",
    prompt: "Put the most useful part on top.",
    items: [
      { id: "calendar", label: "Calendar" },
      { id: "waiting", label: "Waiting list" },
      { id: "photos", label: "Photo page" },
    ],
  });
  await decide("first-release", "What goes in the first release?", "harbor-club", "dostal:feature-selection/v1", {
    context: "The season starts in spring.",
    features: [
      { id: "form", name: "Course form", description: "Name, mail address and course.", default: true },
      { id: "calendar", name: "Calendar", description: "Free places per week.", default: true },
      { id: "photos", name: "Photo page", description: "Pictures from last summer." },
    ],
  });
  await decide("map-intro", "New text for the map page", "paper-atlas", "dostal:edit-proposal/v1", {
    context: "The old text is hard to read.",
    original: "Maps may be printed by the user on A3.",
    proposed: "Print the map on A3 and fold it along the dotted line.",
  });
  await decide("paper-choice", "Which paper do we print on?", "paper-atlas", "dostal:cba/v1", {
    context: "Hikers use the maps in the rain.",
    options: [
      { option: "Plain paper", cost: "Low", benefit: "Every printer takes it", notes: "Tears when wet" },
      { option: "Waterproof paper", cost: "High", benefit: "Lasts a season" },
    ],
  });
  const compass = (extra) =>
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 80"><circle cx="60" cy="40" r="30" fill="none" stroke="#335577" stroke-width="4"/>${extra}</svg>`;
  await decide("cover-mark", "Pick a mark for the cover", "paper-atlas", "dostal:concept-selection/v1", {
    context: "It is printed small, in one color.",
    concepts: [
      {
        id: "needle",
        name: "Needle",
        description: "A compass needle in a ring.",
        preview: { kind: "svg", markup: compass('<path d="M60 16l8 24-8 24-8-24z" fill="#335577"/>') },
      },
      {
        id: "path",
        name: "Path",
        description: "A winding path in a ring.",
        preview: { kind: "svg", markup: compass('<path d="M40 56c10-30 30-2 40-32" fill="none" stroke="#335577" stroke-width="4"/>') },
      },
    ],
  });
  await decide("course-colors", "Do course levels get colors?", "harbor-club", "dostal:decision-request/v1", {
    context: "Beginners often book the wrong level.",
    options: [
      { id: "yes", title: "One color per level", tradeoffs: "Easy to see. Needs a legend." },
      { id: "no", title: "Text only", tradeoffs: "Nothing to learn." },
    ],
    recommended: "yes",
  });
  await post("/api/decisions/course-colors/verdict", { verdict: { kind: "accepted" }, actor: "operator" });

  await post("/api/items/signup-storage/comments", { author: "Alex Example", body: "The office laptop is offline on Sundays." });
  await post("/api/items/signup-storage/artifact-links", { url: "https://example.com/club-notes", label: "Club notes" });
  const thread = await post("/api/threads", {
    itemType: "decision",
    itemId: "signup-storage",
    author: "operator",
    body: "Can both laptops read the file at once?",
  });
  await post(`/api/threads/${thread.id}/replies`, { author: "agent", body: "Yes. Only one can save at a time." });

  const db = new Database(dbPath);
  const insert = (table, row) =>
    db
      .prepare(`INSERT INTO ${table} (${Object.keys(row)}) VALUES (${Object.keys(row).map(() => "?")})`)
      .run(...Object.values(row));

  insert("surveys", {
    id: "club-survey",
    title: "Before the season starts",
    description: "Three short questions about the sign-up page.",
    created_at: "2026-12-02T09:00:00.000Z",
  });
  db.exec("UPDATE items SET survey_id = 'club-survey' WHERE id IN ('welcome-text', 'form-length', 'next-features')");

  createKbEntry(db, {
    id: "tone",
    title: "How the club writes",
    author: "Alex Example",
    content: "# How the club writes\n\nShort sentences. Say *you*, not *the member*.\n",
    sourceRepo: "harbor-club",
    collection: "marketing",
  });
  createKbEntry(db, {
    id: "no-payments",
    title: "No online payments",
    author: "Robin Example",
    content: "Members pay at the desk. The site never asks for a card.\n",
    sourceRepo: "harbor-club",
    collection: "boundary-decisions",
  });
  createKbEntry(db, {
    id: "folding",
    title: "Folding a map",
    author: "Alex Example",
    content: "Fold along the dotted line, then in half.\n",
    sourceRepo: "paper-atlas",
    collection: "general",
  });

  const doc = db.prepare("SELECT id FROM items WHERE source_ref LIKE '%overview.md' OR id LIKE '%overview.md'").get();
  if (doc) {
    insert("proposals", {
      id: "proposal-1",
      item_id: doc.id,
      target_type: "doc",
      diff: "- once an hour\n+ every ten minutes",
      description: "Read the course list more often",
      status: "pending",
      requested_by: "operator",
      requested_at: "2026-12-03T09:00:00.000Z",
    });
  }

  db.exec("DELETE FROM events");
  const event = (id, project, trigger_kind, source_path, status, extra) =>
    insert("events", {
      id,
      project,
      trigger_kind,
      source_repo: project,
      source_path,
      content_hash: id,
      composed_prompt: `Read ${source_path} again and update the page that uses it.`,
      status,
      detected_at: "2026-12-03T10:00:00.000Z",
      status_updated_at: "2026-12-03T10:00:00.000Z",
      ...extra,
    });
  event("event-1", "harbor-club", "doc_changed", "docs/overview.md", "new", {
    previous_hash: "earlier",
    diff: "- The calendar reads courses.json once a day.\n+ The calendar reads courses.json once an hour.",
  });
  event("event-2", "harbor-club", "decision_needed", ".pHive/planning/roadmap.md", "in_progress", { item_id: "next-features" });
  event("event-3", "paper-atlas", "doc_changed", "docs/printing.md", "done", { diff: "+ Fold along the dotted line." });
  event("event-4", "paper-atlas", "doc_changed", "README.md", "dismissed", { archived_at: "2026-12-04T10:00:00.000Z" });

  // Every time the server wrote itself becomes one fixed time.
  for (const { name: table } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND sql NOT LIKE '%VIRTUAL%'").all()) {
    for (const { name: column } of db.prepare(`PRAGMA table_info("${table}")`).all()) {
      if (!/(_at|timestamp)$/.test(column)) continue;
      db.prepare(`UPDATE "${table}" SET "${column}" = '2026-12-05T09:00:00.000Z' WHERE "${column}" > '2026-12-05T09:00:00.000Z'`).run();
    }
  }
  db.close();
}
