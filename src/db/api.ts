import type Database from "better-sqlite3";

import {
  appendTaskEvent,
  blockTask,
  cancelTask,
  claimTask,
  completeTask,
  countTasksInRootTree,
  createFollowups,
  createTask,
  failTask,
  getTask,
  getTaskTree,
  listOpenTasks,
} from "./queries.js";

export interface LedgerDatabase {
  raw: Database.Database;
  createTask: (opts: Parameters<typeof createTask>[1]) => string;
  appendTaskEvent: (opts: Parameters<typeof appendTaskEvent>[1]) => void;
  claimTask: (taskId: string, agent: string | null) => boolean;
  countTasksInRootTree: (rootTaskId: string) => number;
  completeTask: (taskId: string, opts: Parameters<typeof completeTask>[2]) => void;
  failTask: (taskId: string, opts: Parameters<typeof failTask>[2]) => void;
  blockTask: (taskId: string, reason: string, metadata?: Record<string, unknown>) => void;
  cancelTask: (taskId: string, reason: string, metadata?: Record<string, unknown>) => void;
  createFollowups: (
    parentTaskId: string,
    followups: Parameters<typeof createFollowups>[2],
  ) => string[];
  listOpenTasks: (filters?: Parameters<typeof listOpenTasks>[1]) => ReturnType<typeof listOpenTasks>;
  getTask: (taskId: string) => ReturnType<typeof getTask>;
  getTaskTree: (rootRequestId: string) => ReturnType<typeof getTaskTree>;
}

export function createLedgerDatabase(db: Database.Database): LedgerDatabase {
  return {
    raw: db,
    createTask: (opts) => createTask(db, opts),
    appendTaskEvent: (opts) => appendTaskEvent(db, opts),
    claimTask: (taskId, agent) => claimTask(db, taskId, agent),
    countTasksInRootTree: (rootTaskId) => countTasksInRootTree(db, rootTaskId),
    completeTask: (taskId, opts) => completeTask(db, taskId, opts),
    failTask: (taskId, opts) => failTask(db, taskId, opts),
    blockTask: (taskId, reason, metadata) => blockTask(db, taskId, reason, metadata),
    cancelTask: (taskId, reason, metadata) => cancelTask(db, taskId, reason, metadata),
    createFollowups: (parentTaskId, followups) => createFollowups(db, parentTaskId, followups),
    listOpenTasks: (filters) => listOpenTasks(db, filters),
    getTask: (taskId) => getTask(db, taskId),
    getTaskTree: (rootRequestId) => getTaskTree(db, rootRequestId),
  };
}
