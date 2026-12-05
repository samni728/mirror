import type { DatabaseSync } from "node:sqlite";

// Append migrations; never edit a migration after releasing it.
// Version 0 is the legacy, unversioned SQLite schema.
const migrations = [
  function baseline(db: DatabaseSync): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY, account_id TEXT NOT NULL DEFAULT 'default', upstream_id TEXT,
        current_node_id TEXT NOT NULL, model TEXT NOT NULL, gizmo_id TEXT, title TEXT NOT NULL,
        initialized INTEGER NOT NULL DEFAULT 0, init_json TEXT, is_private INTEGER NOT NULL DEFAULT 0,
        is_branch INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS conversations_updated_idx ON conversations(account_id, updated_at DESC);
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        upstream_node_id TEXT, role TEXT NOT NULL, content TEXT NOT NULL, status TEXT NOT NULL,
        events_json TEXT NOT NULL DEFAULT '[]', attachments_json TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS messages_conversation_idx ON messages(conversation_id, created_at);
      CREATE TABLE IF NOT EXISTS openai_contexts (
        conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
        instructions_hash TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS openai_transcripts (
        conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
        account_id TEXT NOT NULL, transcript_hash TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS openai_transcripts_hash_idx ON openai_transcripts(account_id, transcript_hash);
      CREATE TABLE IF NOT EXISTS conversation_instructions (conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE, messages_json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS files (
        id TEXT PRIMARY KEY, account_id TEXT NOT NULL, metadata_json TEXT NOT NULL, created_at TEXT NOT NULL
      );
    `);
    const messageColumns = db
      .prepare("PRAGMA table_info(messages)")
      .all() as Array<{ name: string }>;
    if (!messageColumns.some((column) => column.name === "attachments_json")) {
      db.exec(
        "ALTER TABLE messages ADD COLUMN attachments_json TEXT NOT NULL DEFAULT '[]'",
      );
    }
    const conversationColumns = db
      .prepare("PRAGMA table_info(conversations)")
      .all() as Array<{ name: string }>;
    if (!conversationColumns.some((column) => column.name === "is_private")) {
      db.exec(
        "ALTER TABLE conversations ADD COLUMN is_private INTEGER NOT NULL DEFAULT 0",
      );
    }
    if (!conversationColumns.some((column) => column.name === "is_branch")) {
      db.exec(
        "ALTER TABLE conversations ADD COLUMN is_branch INTEGER NOT NULL DEFAULT 0",
      );
    }

  },
  function workbench(db: DatabaseSync): void {
    db.exec(`
      CREATE TABLE workbench_projects (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        name TEXT NOT NULL,
        folder TEXT NOT NULL,
        model TEXT NOT NULL,
        instructions TEXT NOT NULL,
        memory TEXT NOT NULL
      );
      CREATE INDEX workbench_projects_account_idx ON workbench_projects(account_id);
      CREATE TABLE workbench_threads (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL UNIQUE REFERENCES conversations(id) ON DELETE CASCADE,
        project_id TEXT NOT NULL REFERENCES workbench_projects(id) ON DELETE CASCADE,
        title TEXT NOT NULL
      );
      CREATE INDEX workbench_threads_project_idx ON workbench_threads(project_id);
    `);
  },
  function workbenchProjectBinding(db: DatabaseSync): void {
    db.exec(`
      ALTER TABLE workbench_projects ADD COLUMN upstream_project_id TEXT;
      ALTER TABLE workbench_projects ADD COLUMN require_project_only_memory INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE workbench_threads ADD COLUMN verified_project_id TEXT;
    `);
  },
  function workbenchFollowReceipts(db: DatabaseSync): void {
    db.exec(`
      CREATE TABLE workbench_follow_receipts (
        idempotency_key TEXT PRIMARY KEY,
        scope_hash TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('entered', 'completed', 'uncertain', 'not_dispatched')),
        reason TEXT CHECK (reason IN ('active_turn', 'preflight_rejected', 'outcome_unknown')),
        updated_at TEXT NOT NULL
      );
    `);
  },
  function workbenchFollowNativeEvidence(db: DatabaseSync): void {
    db.exec(`
      ALTER TABLE workbench_follow_receipts ADD COLUMN nexus_tool_verified INTEGER
        CHECK (nexus_tool_verified IN (0, 1));
    `);
  },
  function workbenchFollowDispatchOwner(db: DatabaseSync): void {
    db.exec(`
      ALTER TABLE workbench_follow_receipts ADD COLUMN dispatch_owner TEXT
        CHECK (dispatch_owner IS NULL OR dispatch_owner = 'released'
          OR dispatch_owner LIKE 'preflight:%' OR dispatch_owner LIKE 'sending:%')
    `);
  },
  function workbenchBoard(db: DatabaseSync): void {
    db.exec(`
      ALTER TABLE workbench_projects ADD COLUMN repository TEXT;
      ALTER TABLE workbench_projects ADD COLUMN branch TEXT NOT NULL DEFAULT 'main';
      ALTER TABLE workbench_projects ADD COLUMN local_commit TEXT;
      ALTER TABLE workbench_threads ADD COLUMN mode TEXT NOT NULL DEFAULT 'chat' CHECK (mode IN ('chat', 'work'));
      CREATE TABLE workbench_board_tasks (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES workbench_projects(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('planned', 'in_progress', 'blocked', 'review', 'completed')),
        due_date TEXT,
        thread_id TEXT REFERENCES workbench_threads(id) ON DELETE SET NULL,
        updated_at TEXT NOT NULL,
        progress INTEGER NOT NULL CHECK (progress BETWEEN 0 AND 100)
      );
      CREATE INDEX workbench_board_tasks_project_idx ON workbench_board_tasks(project_id);
      CREATE INDEX workbench_board_tasks_thread_idx ON workbench_board_tasks(thread_id);
      CREATE TABLE workbench_board_relations (
        source_id TEXT NOT NULL REFERENCES workbench_projects(id) ON DELETE CASCADE,
        target_id TEXT NOT NULL REFERENCES workbench_projects(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('depends_on', 'affects', 'related')),
        summary TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (source_id, target_id),
        CHECK (source_id <> target_id)
      );
      CREATE INDEX workbench_board_relations_target_idx ON workbench_board_relations(target_id);
      CREATE TRIGGER workbench_board_detach_moved_thread AFTER UPDATE OF project_id ON workbench_threads
      WHEN NEW.project_id <> OLD.project_id
      BEGIN
        UPDATE workbench_board_tasks SET thread_id = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        WHERE thread_id = NEW.id AND project_id <> NEW.project_id;
      END;
    `);
  },
  function workbenchLiveNexusTasks(db: DatabaseSync): void {
    db.exec(`
      CREATE TABLE workbench_live_nexus_tasks (
        account_id TEXT NOT NULL,
        project_id TEXT NOT NULL REFERENCES workbench_projects(id) ON DELETE CASCADE,
        node_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        nexus_project TEXT NOT NULL,
        endpoint_fingerprint TEXT NOT NULL,
        evidence_json TEXT NOT NULL,
        evidence_version TEXT NOT NULL,
        available INTEGER NOT NULL DEFAULT 1 CHECK (available IN (0, 1)),
        enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
        PRIMARY KEY (account_id, project_id, node_id, task_id, nexus_project, endpoint_fingerprint)
      );
    `);
  },
  function workbenchLocalAgentProfile(db: DatabaseSync): void {
    db.exec(`
      CREATE TABLE workbench_local_agent_profiles (
        project_id TEXT PRIMARY KEY REFERENCES workbench_projects(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        role TEXT NOT NULL,
        instructions TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE workbench_local_notes (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES workbench_projects(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX workbench_local_notes_project_idx ON workbench_local_notes (project_id, updated_at DESC);
    `);
  },
  function workbenchProjectThreadMode(db: DatabaseSync): void {
    db.exec(`ALTER TABLE workbench_projects ADD COLUMN default_thread_mode TEXT NOT NULL DEFAULT 'chat'
      CHECK (default_thread_mode IN ('chat', 'work'));`);
  },
  function workbenchFollowRecovery(db: DatabaseSync): void {
    db.exec(`
      ALTER TABLE workbench_follow_receipts ADD COLUMN upstream_user_id TEXT;
      ALTER TABLE workbench_follow_receipts ADD COLUMN nexus_proofs_json TEXT NOT NULL DEFAULT '[]';
    `);
  },
  function workbenchNexusTaskLinks(db: DatabaseSync): void {
    db.exec(`
      CREATE TABLE workbench_nexus_task_links (
        account_id TEXT NOT NULL,
        node_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        local_task_id TEXT NOT NULL UNIQUE REFERENCES workbench_board_tasks(id) ON DELETE CASCADE,
        observed_summary TEXT NOT NULL,
        PRIMARY KEY (account_id, node_id, task_id)
      );
    `);
  },
  function workbenchExternalFollowScope(db: DatabaseSync): void {
    db.exec(`
      ALTER TABLE workbench_follow_receipts ADD COLUMN external_account_id TEXT;
      ALTER TABLE workbench_follow_receipts ADD COLUMN external_scope_json TEXT;
      CREATE INDEX workbench_external_follow_account_idx ON workbench_follow_receipts(external_account_id, updated_at DESC)
        WHERE external_account_id IS NOT NULL;
    `);
  },
  function workbenchTaskFollowUpThreads(db: DatabaseSync): void {
    db.exec(`
      CREATE TABLE workbench_task_follow_up_threads (
        task_id TEXT NOT NULL REFERENCES workbench_board_tasks(id) ON DELETE CASCADE,
        thread_id TEXT NOT NULL REFERENCES workbench_threads(id) ON DELETE CASCADE,
        PRIMARY KEY (task_id, thread_id)
      );
      CREATE INDEX workbench_follow_up_thread_idx ON workbench_task_follow_up_threads(thread_id);
      CREATE TRIGGER workbench_detach_moved_follow_up_thread AFTER UPDATE OF project_id ON workbench_threads
      WHEN NEW.project_id <> OLD.project_id
      BEGIN
        DELETE FROM workbench_task_follow_up_threads
        WHERE thread_id = NEW.id AND task_id IN (SELECT id FROM workbench_board_tasks WHERE project_id <> NEW.project_id);
      END;
    `);
  },
];

export const DATABASE_SCHEMA_VERSION = migrations.length;

export function databaseSchemaVersion(db: DatabaseSync): number {
  return (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
}

export function migrateDatabase(db: DatabaseSync): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    const version = databaseSchemaVersion(db);
    if (version > DATABASE_SCHEMA_VERSION || version < 0) {
      throw new Error("Unsupported database schema version; use a compatible Mirror release or restore a pre-upgrade backup.");
    }
    for (let index = version; index < migrations.length; index++) {
      migrations[index](db);
      db.exec(`PRAGMA user_version = ${index + 1}`);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
