/**
 * block_task — Tool for agents to mark a task as blocked.
 */

import { Type } from "@sinclair/typebox";
import type { LedgerDatabase } from "../db/api.js";

export function blockTaskTool(db: LedgerDatabase) {
  return {
    name: "block_task",
    label: "Block Task",
    description: "Mark a task as blocked with a reason",
    parameters: Type.Object({
      task_id: Type.String({ description: "ID of the task to block" }),
      reason: Type.String({ description: "Reason the task is blocked" }),
    }),

    async execute(
      _toolCallId: string,
      params: Record<string, unknown>,
      _signal: AbortSignal | undefined,
      _onUpdate: any,
      _ctx: any,
    ) {
      db.blockTask(params.task_id as string, params.reason as string);

      return {
        content: [
          {
            type: "text" as const,
            text: `Task ${params.task_id} marked as blocked: ${params.reason}`,
          },
        ],
        details: undefined,
      };
    },
  };
}
