/**
 * claim_task — Tool for agents to claim a pending task.
 */

import { Type } from "@sinclair/typebox";
import type { LedgerDatabase } from "../db/api.js";

export function claimTaskTool(db: LedgerDatabase, agentName: string) {
  return {
    name: "claim_task",
    label: "Claim Task",
    description: "Claim a pending task to work on",
    parameters: Type.Object({
      task_id: Type.String({ description: "ID of the task to claim" }),
    }),

    async execute(
      _toolCallId: string,
      params: Record<string, unknown>,
      _signal: AbortSignal | undefined,
      _onUpdate: any,
      _ctx: any,
    ) {
      const ok = db.claimTask(params.task_id as string, agentName);

      return {
        content: [
          {
            type: "text" as const,
            text: ok
              ? `Task ${params.task_id} claimed by ${agentName}`
              : `Failed to claim task ${params.task_id} — it may already be claimed or not exist`,
          },
        ],
        details: undefined,
      };
    },
  };
}
