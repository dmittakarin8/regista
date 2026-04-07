/**
 * create_task — Tool for agents to create new tasks.
 */

import { Type } from "@sinclair/typebox";
import type { LedgerDatabase } from "../db/api.js";

export function createTaskTool(db: LedgerDatabase) {
  return {
    name: "create_task",
    label: "Create Task",
    description: "Create a new task for another agent to work on",
    parameters: Type.Object({
      title: Type.String({ description: "Title of the task" }),
      agent: Type.Optional(
        Type.String({ description: "Agent to assign the task to" }),
      ),
      priority: Type.Optional(
        Type.Number({ description: "Priority level (1 = highest, 5 = lowest)" }),
      ),
    }),

    async execute(
      _toolCallId: string,
      params: Record<string, unknown>,
      _signal: AbortSignal | undefined,
      _onUpdate: any,
      _ctx: any,
    ) {
      const id = db.createTask({
        title: params.title as string,
        agent: params.agent as string | undefined,
        priority: params.priority as number | undefined,
      });

      return {
        content: [{ type: "text" as const, text: `Task created: ${id}` }],
        details: undefined,
      };
    },
  };
}
