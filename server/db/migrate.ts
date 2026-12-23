import type Database from "better-sqlite3";

function addColumnIfMissing(
  db: Database.Database,
  table: string,
  column: string,
  definition: string,
): void {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (!columns.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

/**
 * Idempotent base-schema migration. Safe to call on every server start —
 * every statement is CREATE TABLE IF NOT EXISTS (or a guarded ALTER TABLE),
 * so re-running never errors, never duplicates, and never touches existing
 * rows or data.
 */
export function runMigration(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS items (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      title TEXT NOT NULL,
      status TEXT NOT NULL,
      source_repo TEXT,
      source_ref TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      decided_at TEXT
    );

    CREATE TABLE IF NOT EXISTS audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      item_id TEXT NOT NULL REFERENCES items(id),
      actor TEXT NOT NULL,
      field TEXT NOT NULL,
      old_value TEXT,
      new_value TEXT,
      timestamp TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_audit_log_item_id ON audit_log(item_id);

    CREATE TABLE IF NOT EXISTS doc_index (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      repo TEXT NOT NULL,
      epic TEXT,
      phase TEXT,
      file_path TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      last_scanned_at TEXT NOT NULL,
      UNIQUE(repo, file_path)
    );

    CREATE TABLE IF NOT EXISTS kb_entries (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      current_version_id INTEGER,
      created_at TEXT NOT NULL,
      collection TEXT NOT NULL DEFAULT 'general' CHECK(collection IN ('marketing', 'boundary-decisions', 'plans', 'artifacts', 'general'))
    );

    CREATE TABLE IF NOT EXISTS kb_versions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kb_entry_id TEXT NOT NULL REFERENCES kb_entries(id),
      content TEXT NOT NULL,
      author TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_kb_versions_entry_id ON kb_versions(kb_entry_id);

    CREATE TABLE IF NOT EXISTS comments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      item_id TEXT NOT NULL REFERENCES items(id),
      author TEXT NOT NULL,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL,
      external_ref TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_comments_item_id ON comments(item_id);

    CREATE TABLE IF NOT EXISTS triage_overrides (
      item_id TEXT PRIMARY KEY REFERENCES items(id),
      bucket TEXT NOT NULL,
      author TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS artifact_links (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      item_id TEXT NOT NULL REFERENCES items(id),
      url TEXT NOT NULL,
      label TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_artifact_links_item_id ON artifact_links(item_id);

    -- s3-propose-dispatch-mechanism: a change proposal (diff + description)
    -- fired to a generic harness (server/harness/transport.ts). Consus never
    -- writes the underlying content directly — the harness applies it and
    -- reports back via POST /api/proposals/:id/result, which is what
    -- transitions status out of 'pending' and (on 'applied') writes an
    -- audit_log entry.
    CREATE TABLE IF NOT EXISTS proposals (
      id TEXT PRIMARY KEY,
      item_id TEXT NOT NULL REFERENCES items(id),
      target_type TEXT NOT NULL,
      diff TEXT NOT NULL,
      description TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'applied', 'failed')),
      requested_by TEXT NOT NULL,
      requested_at TEXT NOT NULL,
      resolved_at TEXT,
      applied_diff TEXT,
      failure_reason TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_proposals_item_id ON proposals(item_id);

    -- p14-1: a pre-decision review-queue item, deliberately separate from
    -- proposals — an event may never become a proposal at all. Detected by
    -- the (not-yet-built) multi-repo scan/detection step and surfaced to an
    -- operator for triage; updateEventStatus (server/events/store.ts) is
    -- what drives archived_at as status moves in/out of the terminal
    -- done/dismissed states.
    CREATE TABLE IF NOT EXISTS events (
      id TEXT PRIMARY KEY,
      project TEXT NOT NULL,
      trigger_kind TEXT NOT NULL CHECK(trigger_kind IN ('doc_changed', 'decision_needed')),
      source_repo TEXT NOT NULL,
      source_path TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      previous_hash TEXT,
      diff TEXT,
      item_id TEXT REFERENCES items(id),
      composed_prompt TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'new' CHECK(status IN ('new','in_progress','done','dismissed')),
      detected_at TEXT NOT NULL,
      status_updated_at TEXT NOT NULL,
      archived_at TEXT,
      proposal_id TEXT REFERENCES proposals(id)
    );

    CREATE INDEX IF NOT EXISTS idx_events_project ON events(project);
    CREATE INDEX IF NOT EXISTS idx_events_status ON events(status);
    CREATE INDEX IF NOT EXISTS idx_events_archived_at ON events(archived_at);

    -- s1-attachment-storage-and-api: files (screenshots, PDFs, exported
    -- docs) attached to a decision item, stored on local disk via
    -- FilesystemStorage (server/storage/) under CONSUS_ATTACHMENTS_DIR /
    -- .pHive/attachments -- never S3 (standalone/local-first, no current
    -- cloud-deploy need). Ported from origin/feat/PAN-7819's
    -- server/db/migrate.ts (attachments table), re-derived against this
    -- build's current schema/house-style rather than cherry-picked:
    -- uploaded_by (a hardcoded "authenticated_user" placeholder on the old
    -- branch) is actor here and NOT NULL, matching the audit_log.actor /
    -- decideItem convention every other Consus write path already uses for
    -- "who did this" in a no-auth-layer, standalone tool. Soft-delete only
    -- (deleted_at) -- no cleanup job removes the underlying file, matching
    -- the old branch's own documented scope.
    CREATE TABLE IF NOT EXISTS attachments (
      id TEXT PRIMARY KEY,
      item_id TEXT NOT NULL REFERENCES items(id),
      file_name TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      size INTEGER NOT NULL,
      actor TEXT NOT NULL,
      created_at TEXT NOT NULL,
      deleted_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_attachments_item_id ON attachments(item_id);

    -- s5-survey-grouping: a named container that groups multiple decision
    -- records into a single answering session. Created by POST /api/surveys;
    -- items link back via the nullable survey_id FK added below.
    CREATE TABLE IF NOT EXISTS surveys (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      description TEXT,
      created_at TEXT NOT NULL
    );
  `);

  // Guarded ALTER TABLE for columns added after a table already existed on
  // some deployment — CREATE TABLE IF NOT EXISTS alone won't add these to a
  // pre-existing items table.
  addColumnIfMissing(db, "items", "source_body", "TEXT");
  // s2-branch-scoped-decisions: records which branch a decision item was
  // scanned from (ref-aware ingest, server/routes/projects.ts). Deliberately
  // NOT a reuse of source_ref -- that column is already populated with the
  // source doc's file path at two real call sites (server/events/detect.ts,
  // server/routes/events.ts), not a git ref; repurposing it would silently
  // corrupt existing decision-item upsert behavior. NULL means "scanned from
  // the working-tree disk state" (today's only scan path, unchanged).
  addColumnIfMissing(db, "items", "source_branch", "TEXT");
  addColumnIfMissing(db, "items", "decided_at", "TEXT");
  addColumnIfMissing(db, "items", "decision_payload", "TEXT");
  addColumnIfMissing(db, "items", "decision_type", "TEXT");
  addColumnIfMissing(db, "items", "triage_bucket", "TEXT");
  // PANT-964: the claude.ai artifact a doc/diagram was published as from an
  // "Open in Claude" session, shown as a link on the item. NULL = none yet.
  addColumnIfMissing(db, "items", "claude_artifact_url", "TEXT");
  addColumnIfMissing(db, "kb_entries", "source_repo", "TEXT");
  addColumnIfMissing(db, "audit_log", "chat_summary", "TEXT");
  // REQ (kb-01): collection grouping for KB entries. Ported from
  // hive:~/.review-bootstrap/consus-kb01 (feat/PAN-6478), re-derived
  // against this build's current schema rather than cherry-picked.
  addColumnIfMissing(
    db,
    "kb_entries",
    "collection",
    "TEXT NOT NULL DEFAULT 'general' CHECK(collection IN ('marketing', 'boundary-decisions', 'plans', 'artifacts', 'general'))",
  );
  // p11-01: draft/published storage split (REQ-17, "Save != Submit").
  // Defaults to 'published' so every existing row and every existing
  // createKbEntry() call remains valid published content with zero backfill.
  addColumnIfMissing(
    db,
    "kb_versions",
    "state",
    "TEXT NOT NULL DEFAULT 'published' CHECK(state IN ('published', 'draft'))",
  );

  db.exec("CREATE INDEX IF NOT EXISTS idx_kb_entries_collection ON kb_entries(collection)");

  // s5-survey-grouping: nullable FK linking a decision item to a survey.
  // NULL means "not part of any survey" — existing rows are untouched.
  addColumnIfMissing(db, "items", "survey_id", "TEXT REFERENCES surveys(id)");

  // PANT-938: when Consus sent its needs-context event for an
  // item created without supporting material. Set at most once per item; NULL
  // means never requested (has material, standalone mode, or predates this).
  addColumnIfMissing(db, "items", "needs_context_requested_at", "TEXT");

  // s2-consus-pantheon-change-adapter: the ticket id the harness returned
  // from a successful dispatch (a `ticket_id` field in the webhook response),
  // so proposals can be cross-referenced against the harness's ticket.
  addColumnIfMissing(db, "proposals", "harness_ticket_id", "TEXT");

  // d9-consus-generic-webhook-transport: why the last dispatch never reached
  // the harness (non-2xx, timeout, network error), so a delivery failure is
  // distinguishable from a harness-reported failure and can be redelivered
  // via POST /api/proposals/:id/redeliver. NULL once delivery succeeds.
  addColumnIfMissing(db, "proposals", "delivery_error", "TEXT");

  // consus#203: the pull request the harness opened for an applied change
  // (Pantheon's result.pr_url), so the item can link to it next to the
  // applied diff. NULL when the harness reported none.
  addColumnIfMissing(db, "proposals", "pr_url", "TEXT");

  // s6-consus-pantheon-question-adapter: tracks the mapping between a
  // Consus decision item and a Pantheon question ticket/qid pair. One row
  // per question — (ticket_id, qid) is unique so idempotent re-pulls never
  // duplicate an item.
  db.exec(`
    CREATE TABLE IF NOT EXISTS question_links (
      item_id  TEXT PRIMARY KEY REFERENCES items(id),
      ticket_id TEXT NOT NULL,
      qid       TEXT NOT NULL,
      survey_id TEXT NOT NULL REFERENCES surveys(id),
      UNIQUE(ticket_id, qid)
    );
    CREATE INDEX IF NOT EXISTS idx_question_links_ticket_id ON question_links(ticket_id);
    CREATE INDEX IF NOT EXISTS idx_question_links_survey_id ON question_links(survey_id);
  `);

  // PANT-806: durable poll cursors for the harness pullers (keyed by puller
  // name). Unused since the Pantheon pullers were removed (PANT-969); kept so
  // existing databases migrate without dropping anything.
  db.exec(`
    CREATE TABLE IF NOT EXISTS harness_cursors (
      name       TEXT PRIMARY KEY,
      cursor     TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);

  // PANT-807: delivery outbox for question answers (consus.question.answered /
  // consus.questions.submitted on CONSUS_EVENTS_WEBHOOK_URL). A row is
  // written in the same transaction as the verdict, then delivered; a non-2xx
  // or thrown fetch leaves it 'failed' with last_error so it can be redelivered
  // (at startup or via POST /api/questions/redeliver) instead of being lost.
  db.exec(`
    CREATE TABLE IF NOT EXISTS question_deliveries (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      item_id    TEXT NOT NULL,
      ticket_id  TEXT NOT NULL,
      qid        TEXT,
      kind       TEXT NOT NULL CHECK(kind IN ('partial', 'submit')),
      body       TEXT NOT NULL,
      status     TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'delivered', 'failed')),
      attempts   INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_question_deliveries_status ON question_deliveries(status);
    CREATE INDEX IF NOT EXISTS idx_question_deliveries_ticket_id ON question_deliveries(ticket_id);
  `);

  // d4-consus-threads-generic (PANT-962): agent-answerable comment threads.
  // Deliberately keyed by a generic (item_type, item_id) pair with no FK to
  // items — a thread can sit on a doc, a section/line anchor within it, a
  // diagram, a decision or a proposal. Operator messages carry their own
  // outbound delivery state (server/threads/notifier.ts); agent replies come
  // back through POST /api/threads/:id/replies and may link a proposal.
  db.exec(`
    CREATE TABLE IF NOT EXISTS threads (
      id         TEXT PRIMARY KEY,
      item_type  TEXT NOT NULL,
      item_id    TEXT NOT NULL,
      anchor     TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_threads_item ON threads(item_type, item_id);

    CREATE TABLE IF NOT EXISTS thread_messages (
      id                  INTEGER PRIMARY KEY AUTOINCREMENT,
      thread_id           TEXT NOT NULL REFERENCES threads(id),
      role                TEXT NOT NULL CHECK(role IN ('operator', 'agent')),
      author              TEXT NOT NULL,
      body                TEXT NOT NULL,
      proposal_id         TEXT,
      proposal_url        TEXT,
      delivery_status     TEXT CHECK(delivery_status IN ('pending', 'delivered', 'failed')),
      delivery_error      TEXT,
      delivery_target     TEXT,
      delivery_attempted_at TEXT,
      created_at          TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_thread_messages_thread_id ON thread_messages(thread_id);
  `);

  // PANT-809: last success / failure per outbound event direction
  // (server/webhooks/sync-status.ts), read by GET /api/metrics and /health.
  // Rows for the removed pull directions are left in place and ignored.
  db.exec(`
    CREATE TABLE IF NOT EXISTS sync_status (
      direction       TEXT PRIMARY KEY,
      last_success_at TEXT,
      last_failure_at TEXT,
      last_error      TEXT
    );

    -- PANT-809: when each project was last scanned (server/adapters/
    -- doc-scanner scanRepo), independent of whether any doc changed.
    CREATE TABLE IF NOT EXISTS project_ingests (
      repo           TEXT PRIMARY KEY,
      last_ingest_at TEXT NOT NULL
    );
  `);

  // PANT-960: the optional client (group) each project belongs to, so the
  // web UI can switch by client. Kept here rather than in the project
  // registry file so that file's name -> path shape stays unchanged. No row =
  // ungrouped.
  db.exec(`
    CREATE TABLE IF NOT EXISTS project_clients (
      project    TEXT PRIMARY KEY,
      client     TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_project_clients_client ON project_clients(client);
  `);

  // PANT-960: when the operator last opened each item's thread, so the
  // cross-client inbox can list threads with a newer reply. On first
  // creation every existing thread is marked seen, so the inbox starts from
  // replies that arrive after this feature ships rather than all history.
  const hadInboxSeen = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'inbox_seen'")
    .get();
  db.exec(`
    CREATE TABLE IF NOT EXISTS inbox_seen (
      item_id TEXT PRIMARY KEY,
      seen_at TEXT NOT NULL
    );
  `);
  if (!hadInboxSeen) {
    db.exec(`
      INSERT INTO inbox_seen (item_id, seen_at)
      SELECT item_id, MAX(at) FROM (
        SELECT item_id, created_at AS at FROM comments
        UNION ALL
        SELECT t.item_id, m.created_at AS at FROM thread_messages m JOIN threads t ON t.id = m.thread_id
      ) GROUP BY item_id
    `);
  }

  // PANT-3297 (consus#230): Agree / Disagree / Talk about it on a proposal.
  // Not a verdict: one row per item, changeable until the agent records that
  // it acted (acted_at), every change also written to audit_log.
  db.exec(`
    CREATE TABLE IF NOT EXISTS item_answers (
      item_id    TEXT PRIMARY KEY REFERENCES items(id),
      choice     TEXT NOT NULL CHECK(choice IN ('agree', 'disagree', 'talk')),
      actor      TEXT NOT NULL,
      answered_at TEXT NOT NULL,
      acted_at   TEXT,
      acted_by   TEXT,
      acted_note TEXT
    );

    -- PANT-3297: unsent text in an item's conversation, kept on the server so
    -- it survives a closed tab. Deleted when a message on that item is sent.
    CREATE TABLE IF NOT EXISTS thread_drafts (
      item_type  TEXT NOT NULL,
      item_id    TEXT NOT NULL,
      body       TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (item_type, item_id)
    );
  `);

  // PANT-3299 (consus#232): a voice message, saved while it records. The
  // message (a thread_messages row) exists from the first click; each ~5 s
  // part is stored through the attachments StorageAdapter as it arrives, in
  // order, so a closed tab or a dropped connection loses at most the part in
  // flight. Delivery to the agent waits for finish (see server/recordings).
  db.exec(`
    CREATE TABLE IF NOT EXISTS recordings (
      message_id   INTEGER PRIMARY KEY REFERENCES thread_messages(id),
      mime_type    TEXT NOT NULL,
      state        TEXT NOT NULL CHECK(state IN ('recording', 'done')),
      parts        INTEGER NOT NULL DEFAULT 0,
      bytes        INTEGER NOT NULL DEFAULT 0,
      duration_ms  INTEGER,
      cut_short    INTEGER NOT NULL DEFAULT 0,
      started_at   TEXT NOT NULL,
      last_part_at TEXT,
      finished_at  TEXT
    );

    CREATE TABLE IF NOT EXISTS recording_parts (
      message_id INTEGER NOT NULL REFERENCES recordings(message_id),
      n          INTEGER NOT NULL,
      storage_id TEXT NOT NULL,
      size       INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (message_id, n)
    );
  `);

  // PANT-3300 (consus#233): a recording's text, written out on the operator's
  // machine. `text` is what the engine heard and is never overwritten by a
  // correction; corrections are appended to recording_transcript_corrections
  // (the latest one is what is shown). `parts` is how many recording parts
  // the text covers, so a recording that grows after being cut short is
  // written out again.
  db.exec(`
    CREATE TABLE IF NOT EXISTS recording_transcripts (
      message_id  INTEGER PRIMARY KEY REFERENCES recordings(message_id),
      state       TEXT NOT NULL CHECK(state IN ('pending', 'working', 'done', 'failed')),
      engine      TEXT,
      text        TEXT,
      error       TEXT,
      parts       INTEGER NOT NULL DEFAULT 0,
      attempts    INTEGER NOT NULL DEFAULT 0,
      requested_at TEXT NOT NULL,
      started_at  TEXT,
      finished_at TEXT
    );

    CREATE TABLE IF NOT EXISTS recording_transcript_corrections (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      message_id INTEGER NOT NULL REFERENCES recordings(message_id),
      text       TEXT NOT NULL,
      author     TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_recording_transcript_corrections_message
      ON recording_transcript_corrections(message_id);
  `);
  migrateMessageAttachments(db);

  // PANT-3301 (consus#234): agents hear about messages, reply on the item and
  // close it out.
  //  - thread_messages.answer: the operator's Agree / Disagree / Talk about it
  //    (or 'cleared') sent as a message, so it rides the same delivery
  //  - thread_messages.deliver_after = 'transcript': a finished recording
  //    held until its text is written out (or fails), then sent once
  //  - thread_messages.reply_key: the eventId an agent reply answers, so a
  //    repeated delivery never adds (or applies) a reply twice
  //  - items.situation / outcome / done_at / done_by: what the agent says the
  //    situation is now, and what happened when it marked the item done
  addColumnIfMissing(db, "thread_messages", "answer", "TEXT");
  addColumnIfMissing(db, "thread_messages", "deliver_after", "TEXT");
  addColumnIfMissing(db, "thread_messages", "reply_key", "TEXT");
  db.exec(
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_thread_messages_reply_key ON thread_messages(thread_id, reply_key) WHERE reply_key IS NOT NULL",
  );
  addColumnIfMissing(db, "items", "situation", "TEXT");
  addColumnIfMissing(db, "items", "situation_at", "TEXT");
  addColumnIfMissing(db, "items", "outcome", "TEXT");
  addColumnIfMissing(db, "items", "done_at", "TEXT");
  addColumnIfMissing(db, "items", "done_by", "TEXT");

  // PANT-3302 (consus#235): the same item on a Claude decide-together page
  // and in Consus. Consus can't reach claude.ai, so an agent carries a
  // snapshot of the page's db to POST /api/artifact-sync/import.
  //  - artifact_syncs: one row per (page, Consus item it shows); the page URL
  //    stays here, private to Consus, plus the last error reported for it
  //  - artifact_sync_records: (page, kind, the page's record id) -> the Consus
  //    record it became, so importing the same snapshot twice adds nothing
  //    twice and a Consus record exported to the page keeps one id
  db.exec(`
    CREATE TABLE IF NOT EXISTS artifact_syncs (
      artifact       TEXT NOT NULL,
      item_type      TEXT NOT NULL,
      item_id        TEXT NOT NULL,
      created_at     TEXT NOT NULL,
      last_synced_at TEXT,
      last_error     TEXT,
      last_error_at  TEXT,
      PRIMARY KEY (artifact, item_type, item_id)
    );
    CREATE TABLE IF NOT EXISTS artifact_sync_records (
      artifact   TEXT NOT NULL,
      kind       TEXT NOT NULL,
      remote_id  TEXT NOT NULL,
      consus_id  TEXT NOT NULL,
      item_id    TEXT NOT NULL,
      remote_at  TEXT,
      created_at TEXT NOT NULL,
      PRIMARY KEY (artifact, kind, remote_id)
    );
    CREATE INDEX IF NOT EXISTS idx_artifact_sync_records_consus ON artifact_sync_records(kind, consus_id);
  `);
}

/**
 * PANT-3298 (consus#231): a file can belong to a conversation message, not
 * only to an item. `attachments.item_id` was `NOT NULL REFERENCES items(id)`,
 * which no conversation on a doc, a diagram or "Anything else" can satisfy,
 * and SQLite cannot drop a NOT NULL. So the table is rebuilt once, with:
 *  - item_id nullable (still set for files attached to an item itself)
 *  - thread_item_type / thread_item_id: the conversation the file was added
 *    to (a pending file waits in that conversation's draft)
 *  - thread_message_id: the message that carries it, null until sent
 * Existing rows are copied unchanged. Guarded on thread_message_id, so it
 * runs once and is a no-op afterwards.
 */
function migrateMessageAttachments(db: Database.Database): void {
  const columns = db.prepare("PRAGMA table_info(attachments)").all() as Array<{ name: string }>;
  if (columns.some((c) => c.name === "thread_message_id")) return;
  db.transaction(() => {
    db.exec(`
      CREATE TABLE attachments_pant3298 (
        id                TEXT PRIMARY KEY,
        item_id           TEXT REFERENCES items(id),
        file_name         TEXT NOT NULL,
        mime_type         TEXT NOT NULL,
        size              INTEGER NOT NULL,
        actor             TEXT NOT NULL,
        created_at        TEXT NOT NULL,
        deleted_at        TEXT,
        thread_item_type  TEXT,
        thread_item_id    TEXT,
        thread_message_id INTEGER REFERENCES thread_messages(id),
        CHECK (item_id IS NOT NULL OR (thread_item_type IS NOT NULL AND thread_item_id IS NOT NULL))
      );
      INSERT INTO attachments_pant3298 (id, item_id, file_name, mime_type, size, actor, created_at, deleted_at)
        SELECT id, item_id, file_name, mime_type, size, actor, created_at, deleted_at FROM attachments;
      DROP TABLE attachments;
      ALTER TABLE attachments_pant3298 RENAME TO attachments;
      CREATE INDEX IF NOT EXISTS idx_attachments_item_id ON attachments(item_id);
      CREATE INDEX IF NOT EXISTS idx_attachments_thread_item ON attachments(thread_item_type, thread_item_id);
      CREATE INDEX IF NOT EXISTS idx_attachments_thread_message ON attachments(thread_message_id);
    `);
  })();
}
