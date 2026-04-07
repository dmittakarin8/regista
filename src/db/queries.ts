import crypto from "node:crypto";
import type Database from "better-sqlite3";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface Task {
  id: string;
  parent_id: string | null;
  root_task_id: string | null;
  continued_from_root_task_id: string | null;
  root_request_id: string | null;
  title: string;
  agent: string | null;
  status: string;
  priority: number;
  depends_on: string | null;
  artifact_path: string | null;
  retry_count: number;
  max_retries: number;
  created_at: string;
  updated_at: string;
  claimed_at: string | null;
  completed_at: string | null;
  events?: TaskEvent[];
}

export interface TaskEvent {
  id: number;
  task_id: string;
  event_type: string;
  agent: string | null;
  summary: string | null;
  metadata: string | null;
  created_at: string;
}

export type TaskEventType =
  | "created"
  | "claimed"
  | "completed"
  | "failed"
  | "blocked"
  | "unblocked"
  | "retried"
  | "canceled"
  | "followup_created"
  | "budget_exhausted"
  | "continued";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const now = () => new Date().toISOString().replace("T", " ").slice(0, 19);

function parseDepsArray(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

/**
 * Insert a new task and its 'created' event. Returns the generated task ID.
 */
export function createTask(
  db: Database.Database,
  opts: {
    title: string;
    agent?: string;
    parentId?: string;
    rootTaskId?: string;
    continuedFromRootTaskId?: string;
    rootRequestId?: string;
    priority?: number;
    dependsOn?: string[];
    maxRetries?: number;
    summary?: string;
    metadata?: Record<string, unknown>;
  },
): string {
  const id = crypto.randomUUID();
  const rootTaskId = opts.rootTaskId ?? id;
  const ts = now();
  const status = opts.dependsOn?.length ? "blocked" : "pending";

  const run = db.transaction(() => {
    db.prepare(
      `INSERT INTO tasks
         (id, parent_id, root_task_id, continued_from_root_task_id, root_request_id, title, agent, status, priority,
          depends_on, max_retries, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      opts.parentId ?? null,
      rootTaskId,
      opts.continuedFromRootTaskId ?? null,
      opts.rootRequestId ?? null,
      opts.title,
      opts.agent ?? null,
      status,
      opts.priority ?? 0,
      opts.dependsOn ? JSON.stringify(opts.dependsOn) : null,
      opts.maxRetries ?? 3,
      ts,
      ts,
    );

    db.prepare(
      `INSERT INTO task_events (task_id, event_type, agent, summary, metadata, created_at)
       VALUES (?, 'created', ?, ?, ?, ?)`,
    ).run(
      id,
      opts.agent ?? null,
      opts.summary ?? `Task created: ${opts.title}`,
      opts.metadata ? JSON.stringify(opts.metadata) : null,
      ts,
    );
  });

  run();
  return id;
}

/**
 * Claim a pending task for an agent. Returns false if the task is not
 * in 'pending' status (already claimed or otherwise unavailable).
 */
export function claimTask(
  db: Database.Database,
  taskId: string,
  agent: string | null,
): boolean {
  const ts = now();

  const run = db.transaction(() => {
    const result = db
      .prepare(
        `UPDATE tasks
            SET status = 'in_progress', agent = ?, claimed_at = ?, updated_at = ?
          WHERE id = ? AND status = 'pending'`,
      )
      .run(agent, ts, ts, taskId);

    if (result.changes === 0) return false;

    db.prepare(
      `INSERT INTO task_events (task_id, event_type, agent, summary, created_at)
       VALUES (?, 'claimed', ?, 'Task claimed', ?)`,
    ).run(taskId, agent, ts);

    return true;
  });

  return run();
}

/**
 * Mark a task as completed. Automatically unblocks any dependent tasks
 * whose dependencies are now fully satisfied.
 */
export function completeTask(
  db: Database.Database,
  taskId: string,
  opts: {
    summary: string;
    artifactPath?: string;
    filesChanged?: string[];
    metadata?: Record<string, unknown>;
  },
): void {
  const ts = now();

  const run = db.transaction(() => {
    db.prepare(
      `UPDATE tasks
          SET status = 'completed', completed_at = ?, artifact_path = ?, updated_at = ?
        WHERE id = ?`,
    ).run(ts, opts.artifactPath ?? null, ts, taskId);

    const metadata = opts.filesChanged || opts.metadata
      ? JSON.stringify({
        ...(opts.metadata ?? {}),
        ...(opts.filesChanged ? { filesChanged: opts.filesChanged } : {}),
      })
      : null;

    db.prepare(
      `INSERT INTO task_events
         (task_id, event_type, summary, metadata, created_at)
       VALUES (?, 'completed', ?, ?, ?)`,
    ).run(taskId, opts.summary, metadata, ts);

    // --- Unblock dependents ---
    const blocked = db
      .prepare(
        `SELECT id, depends_on FROM tasks
          WHERE status = 'blocked' AND depends_on IS NOT NULL`,
      )
      .all() as Pick<Task, "id" | "depends_on">[];

    for (const row of blocked) {
      const deps = parseDepsArray(row.depends_on);
      if (!deps.includes(taskId)) continue;

      // Check whether *all* deps are now completed.
      const placeholders = deps.map(() => "?").join(",");
      const completedCount = db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM tasks
            WHERE id IN (${placeholders}) AND status = 'completed'`,
        )
        .get(...deps) as { cnt: number };

      if (completedCount.cnt === deps.length) {
        db.prepare(
          `UPDATE tasks SET status = 'pending', updated_at = ? WHERE id = ?`,
        ).run(ts, row.id);

        db.prepare(
          `INSERT INTO task_events
             (task_id, event_type, summary, created_at)
           VALUES (?, 'unblocked', 'All dependencies completed', ?)`,
        ).run(row.id, ts);
      }
    }
  });

  run();
}

/**
 * Fail a task, optionally retrying if under the retry limit.
 */
export function failTask(
  db: Database.Database,
  taskId: string,
  opts: { reason: string; retry?: boolean; metadata?: Record<string, unknown> },
): void {
  const ts = now();

  const run = db.transaction(() => {
    if (opts.retry) {
      const task = db
        .prepare(`SELECT retry_count, max_retries FROM tasks WHERE id = ?`)
        .get(taskId) as Pick<Task, "retry_count" | "max_retries"> | undefined;

      if (task && task.retry_count < task.max_retries) {
        db.prepare(
          `UPDATE tasks
              SET status = 'pending', retry_count = retry_count + 1, updated_at = ?
            WHERE id = ?`,
        ).run(ts, taskId);

        db.prepare(
          `INSERT INTO task_events
             (task_id, event_type, summary, metadata, created_at)
           VALUES (?, 'retried', ?, ?, ?)`,
        ).run(
          taskId,
          `Retry after failure: ${opts.reason}`,
          opts.metadata ? JSON.stringify(opts.metadata) : null,
          ts,
        );

        return;
      }
    }

    // Terminal failure
    db.prepare(
      `UPDATE tasks SET status = 'failed', updated_at = ? WHERE id = ?`,
    ).run(ts, taskId);

    db.prepare(
      `INSERT INTO task_events
         (task_id, event_type, summary, metadata, created_at)
       VALUES (?, 'failed', ?, ?, ?)`,
    ).run(taskId, opts.reason, opts.metadata ? JSON.stringify(opts.metadata) : null, ts);
  });

  run();
}

/**
 * Mark a task as blocked with a reason.
 */
export function blockTask(
  db: Database.Database,
  taskId: string,
  reason: string,
  metadata?: Record<string, unknown>,
): void {
  const ts = now();

  const run = db.transaction(() => {
    db.prepare(
      `UPDATE tasks SET status = 'blocked', updated_at = ? WHERE id = ?`,
    ).run(ts, taskId);

    db.prepare(
      `INSERT INTO task_events
         (task_id, event_type, summary, metadata, created_at)
       VALUES (?, 'blocked', ?, ?, ?)`,
    ).run(taskId, reason, metadata ? JSON.stringify(metadata) : null, ts);
  });

  run();
}

/**
 * List tasks matching optional filters. Defaults to open statuses.
 */
export function listOpenTasks(
  db: Database.Database,
  filters: {
    rootRequestId?: string;
    agent?: string;
    status?: string | string[];
  } = {},
): Task[] {
  const conditions: string[] = [];
  const params: unknown[] = [];

  if (filters.rootRequestId) {
    conditions.push("root_request_id = ?");
    params.push(filters.rootRequestId);
  }

  if (filters.agent) {
    conditions.push("agent = ?");
    params.push(filters.agent);
  }

  if (filters.status) {
    const statuses = Array.isArray(filters.status)
      ? filters.status
      : [filters.status];
    const placeholders = statuses.map(() => "?").join(",");
    conditions.push(`status IN (${placeholders})`);
    params.push(...statuses);
  } else {
    conditions.push("status IN ('pending','in_progress','blocked')");
  }

  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";

  return db
    .prepare(
      `SELECT * FROM tasks ${where} ORDER BY priority ASC, created_at ASC`,
    )
    .all(...params) as Task[];
}

export function cancelTask(
  db: Database.Database,
  taskId: string,
  reason: string,
  metadata?: Record<string, unknown>,
): void {
  const ts = now();

  const run = db.transaction(() => {
    db.prepare(
      `UPDATE tasks SET status = 'canceled', updated_at = ? WHERE id = ?`,
    ).run(ts, taskId);

    db.prepare(
      `INSERT INTO task_events
         (task_id, event_type, summary, metadata, created_at)
       VALUES (?, 'canceled', ?, ?, ?)`,
    ).run(taskId, reason, metadata ? JSON.stringify(metadata) : null, ts);
  });

  run();
}

/**
 * Create multiple follow-up tasks as children of a parent task.
 * Returns the generated task IDs.
 */
export function createFollowups(
  db: Database.Database,
  parentTaskId: string,
  followups: Array<{ title: string; agent?: string; priority?: number }>,
): string[] {
  const ts = now();

  // Inherit root_request_id and root_task_id from parent.
  const parent = db
    .prepare(`SELECT root_request_id, root_task_id FROM tasks WHERE id = ?`)
    .get(parentTaskId) as Pick<Task, "root_request_id" | "root_task_id"> | undefined;

  const rootRequestId = parent?.root_request_id ?? null;
  const rootTaskId = parent?.root_task_id ?? parentTaskId;

  const ids: string[] = [];

  const run = db.transaction(() => {
    for (const f of followups) {
      const id = crypto.randomUUID();
      ids.push(id);

      db.prepare(
        `INSERT INTO tasks
           (id, parent_id, root_task_id, root_request_id, title, agent, priority, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        parentTaskId,
        rootTaskId,
        rootRequestId,
        f.title,
        f.agent ?? null,
        f.priority ?? 0,
        ts,
        ts,
      );

      db.prepare(
        `INSERT INTO task_events
           (task_id, event_type, summary, created_at)
         VALUES (?, 'created', ?, ?)`,
      ).run(id, `Follow-up created from ${parentTaskId}: ${f.title}`, ts);
    }

    // Record a followup_created event on the parent.
    db.prepare(
      `INSERT INTO task_events
         (task_id, event_type, summary, metadata, created_at)
       VALUES (?, 'followup_created', ?, ?, ?)`,
    ).run(
      parentTaskId,
      `Created ${followups.length} follow-up task(s)`,
      JSON.stringify({ followup_ids: ids }),
      ts,
    );
  });

  run();
  return ids;
}

/**
 * Retrieve a single task with its full event history.
 */
export function getTask(
  db: Database.Database,
  taskId: string,
): (Task & { events: TaskEvent[] }) | null {
  const task = db
    .prepare(`SELECT * FROM tasks WHERE id = ?`)
    .get(taskId) as Task | undefined;

  if (!task) return null;

  const events = db
    .prepare(
      `SELECT * FROM task_events WHERE task_id = ? ORDER BY created_at ASC`,
    )
    .all(taskId) as TaskEvent[];

  return { ...task, events };
}

/**
 * Return every task belonging to a root request, ordered for tree display.
 */
export function getTaskTree(
  db: Database.Database,
  rootTaskId: string,
): Task[] {
  return db
    .prepare(
      `SELECT * FROM tasks
        WHERE root_task_id = ?
        ORDER BY created_at ASC`,
    )
    .all(rootTaskId) as Task[];
}

export function countTasksInRootTree(
  db: Database.Database,
  rootTaskId: string,
): number {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS count
         FROM tasks
        WHERE root_task_id = ?
          AND agent IS NOT NULL`,
    )
    .get(rootTaskId) as { count: number };

  return row.count;
}

export function appendTaskEvent(
  db: Database.Database,
  opts: {
    taskId: string;
    eventType: TaskEventType;
    agent?: string | null;
    summary: string;
    metadata?: Record<string, unknown>;
  },
): void {
  const ts = now();
  db.prepare(
    `INSERT INTO task_events
       (task_id, event_type, agent, summary, metadata, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(
    opts.taskId,
    opts.eventType,
    opts.agent ?? null,
    opts.summary,
    opts.metadata ? JSON.stringify(opts.metadata) : null,
    ts,
  );
}
