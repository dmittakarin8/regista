/**
 * SQLite schema for the Regista task ledger.
 *
 * Two tables: tasks (work items) and task_events (audit log).
 * All DDL is idempotent (IF NOT EXISTS).
 */

export const SCHEMA_SQL = `
-- Task lifecycle ledger
CREATE TABLE IF NOT EXISTS tasks (
  id              TEXT PRIMARY KEY,
  parent_id       TEXT REFERENCES tasks(id),
  root_task_id    TEXT,
  continued_from_root_task_id TEXT REFERENCES tasks(id),
  root_request_id TEXT,
  title           TEXT NOT NULL,
  agent           TEXT,
  status          TEXT NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending','in_progress','blocked','completed','failed','canceled')),
  priority        INTEGER DEFAULT 0,
  depends_on      TEXT,           -- JSON array of task IDs
  artifact_path   TEXT,
  retry_count     INTEGER DEFAULT 0,
  max_retries     INTEGER DEFAULT 3,
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at      TEXT NOT NULL DEFAULT (datetime('now')),
  claimed_at      TEXT,
  completed_at    TEXT
);

CREATE INDEX IF NOT EXISTS idx_tasks_status          ON tasks(status);
CREATE INDEX IF NOT EXISTS idx_tasks_agent           ON tasks(agent);
CREATE INDEX IF NOT EXISTS idx_tasks_parent_id       ON tasks(parent_id);
CREATE INDEX IF NOT EXISTS idx_tasks_root_task_id    ON tasks(root_task_id);
CREATE INDEX IF NOT EXISTS idx_tasks_continued_from_root_task_id ON tasks(continued_from_root_task_id);
CREATE INDEX IF NOT EXISTS idx_tasks_root_request_id ON tasks(root_request_id);

-- Immutable event log for every state transition
CREATE TABLE IF NOT EXISTS task_events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id     TEXT NOT NULL REFERENCES tasks(id),
  event_type  TEXT NOT NULL
                CHECK (event_type IN (
                  'created','claimed','completed','failed',
                  'blocked','unblocked','retried','canceled','followup_created',
                  'budget_exhausted','continued'
                )),
  agent       TEXT,
  summary     TEXT,
  metadata    TEXT,              -- JSON blob
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_task_events_task_id    ON task_events(task_id);
CREATE INDEX IF NOT EXISTS idx_task_events_event_type ON task_events(event_type);
`;
