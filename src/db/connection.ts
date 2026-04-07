import * as fs from "node:fs";
import * as path from "node:path";
import Database from "better-sqlite3";
import { SCHEMA_SQL } from "./schema.js";

let _db: Database.Database | null = null;
let _dbPath: string | null = null;

function migrateSchema(db: Database.Database) {
  const taskColumns = db.prepare("PRAGMA table_info(tasks)").all() as Array<{ name: string }>;
  const taskColumnNames = new Set(taskColumns.map((column) => column.name));

  if (!taskColumnNames.has("root_task_id")) {
    db.exec("ALTER TABLE tasks ADD COLUMN root_task_id TEXT");
    db.exec("UPDATE tasks SET root_task_id = id WHERE root_task_id IS NULL");
    db.exec("CREATE INDEX IF NOT EXISTS idx_tasks_root_task_id ON tasks(root_task_id)");
  }

  if (!taskColumnNames.has("continued_from_root_task_id")) {
    db.exec("ALTER TABLE tasks ADD COLUMN continued_from_root_task_id TEXT REFERENCES tasks(id)");
    db.exec(
      "CREATE INDEX IF NOT EXISTS idx_tasks_continued_from_root_task_id ON tasks(continued_from_root_task_id)",
    );
  }

  const taskEventsSchema = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'task_events'")
    .get() as { sql?: string } | undefined;

  const eventsSql = taskEventsSchema?.sql ?? "";
  const needsTaskEventsMigration = !eventsSql.includes("budget_exhausted")
    || !eventsSql.includes("continued");

  if (needsTaskEventsMigration) {
    db.exec(`
      CREATE TABLE task_events_new (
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
        metadata    TEXT,
        created_at  TEXT NOT NULL DEFAULT (datetime('now'))
      );

      INSERT INTO task_events_new (id, task_id, event_type, agent, summary, metadata, created_at)
      SELECT id, task_id, event_type, agent, summary, metadata, created_at
      FROM task_events;

      DROP TABLE task_events;
      ALTER TABLE task_events_new RENAME TO task_events;

      CREATE INDEX IF NOT EXISTS idx_task_events_task_id ON task_events(task_id);
      CREATE INDEX IF NOT EXISTS idx_task_events_event_type ON task_events(event_type);
    `);
  }
}

/**
 * Open (or create) the SQLite database at `dbPath`, apply the schema
 * if the tables don't exist yet, and enable WAL mode for concurrency.
 */
export function initDatabase(dbPath: string): Database.Database {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);

  // WAL gives better concurrent read performance and crash safety.
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");

  // Schema DDL is idempotent (IF NOT EXISTS), safe to run every boot.
  db.exec(SCHEMA_SQL);
  migrateSchema(db);

  return db;
}

/**
 * Singleton accessor. First call initialises the database; subsequent
 * calls return the same handle.
 */
export function getDatabase(
  dbPath: string = ".pi/regista.db",
): Database.Database {
  const resolvedPath = path.resolve(dbPath);
  if (_db && _dbPath !== resolvedPath) {
    _db.close();
    _db = null;
    _dbPath = null;
  }
  if (!_db) {
    _db = initDatabase(resolvedPath);
    _dbPath = resolvedPath;
  }
  return _db;
}

/**
 * Close the singleton database handle (idempotent).
 */
export function closeDatabase(): void {
  if (_db) {
    _db.close();
    _db = null;
    _dbPath = null;
  }
}
