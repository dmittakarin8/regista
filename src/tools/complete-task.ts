/**
 * complete_task — Tool for agents to mark a task as completed.
 */

import { Type } from "@sinclair/typebox";
import type { LedgerDatabase } from "../db/api.js";

export function completeTaskTool(db: LedgerDatabase) {
  return {
    name: "complete_task",
    label: "Complete Task",
    description: "Mark a task as completed with a summary of work done",
    parameters: Type.Object({
      task_id: Type.String({ description: "ID of the task to complete" }),
      summary: Type.String({ description: "Summary of work done" }),
      artifact_path: Type.Optional(
        Type.String({ description: "Path to a produced artifact" }),
      ),
      files_changed: Type.Optional(
        Type.Array(Type.String(), {
          description: "List of files created or modified",
        }),
      ),
    }),

    async execute(
      _toolCallId: string,
      params: Record<string, unknown>,
      _signal: AbortSignal | undefined,
      _onUpdate: any,
      _ctx: any,
    ) {
      db.completeTask(params.task_id as string, {
        summary: params.summary as string,
        artifactPath: params.artifact_path as string | undefined,
        filesChanged: params.files_changed as string[] | undefined,
      });

      return {
        content: [
          { type: "text" as const, text: `Task ${params.task_id} marked as completed` },
        ],
        details: undefined,
      };
    },
  };
}
