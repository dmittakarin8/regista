/**
 * Task tools — creates all 6 task-management tools for agent injection.
 */

import type { LedgerDatabase } from "../db/api.js";
import { createTaskTool } from "./create-task.js";
import { claimTaskTool } from "./claim-task.js";
import { completeTaskTool } from "./complete-task.js";
import { blockTaskTool } from "./block-task.js";
import { listTasksTool } from "./list-tasks.js";
import { createFollowupsTool } from "./create-followups.js";

/**
 * Returns an array of all 6 task-management tools, bound to the given
 * database instance and agent name.
 */
export function createTaskTools(db: LedgerDatabase, agentName: string) {
  return [
    createTaskTool(db),
    claimTaskTool(db, agentName),
    completeTaskTool(db),
    blockTaskTool(db),
    listTasksTool(db),
    createFollowupsTool(db),
  ];
}
