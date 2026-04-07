/**
 * list_tasks — Tool for agents to list open tasks.
 */

import { Type } from "@sinclair/typebox";
import type { LedgerDatabase } from "../db/api.js";

export function listTasksTool(db: LedgerDatabase) {
  return {
    name: "list_tasks",
    label: "List Tasks",
    description: "List open tasks, optionally filtered by status or agent",
    parameters: Type.Object({
      status: Type.Optional(
        Type.String({
          description:
            "Filter by status (pending, in_progress, blocked, completed). Defaults to showing pending/in_progress/blocked.",
        }),
      ),
      agent: Type.Optional(
        Type.String({ description: "Filter by assigned agent name" }),
      ),
    }),

    async execute(
      _toolCallId: string,
      params: Record<string, unknown>,
      _signal: AbortSignal | undefined,
      _onUpdate: any,
      _ctx: any,
    ) {
      const tasks = db.listOpenTasks({
        status: params.status as string | undefined,
        agent: params.agent as string | undefined,
      });

      if (tasks.length === 0) {
        return {
          content: [{ type: "text" as const, text: "No tasks found matching filters." }],
          details: undefined,
        };
      }

      const lines = tasks.map((t) => {
        const agent = t.agent ? ` [${t.agent}]` : "";
        return `- ${t.id.slice(0, 8)} P${t.priority} ${t.status.padEnd(12)} ${t.title}${agent}`;
      });

      return {
        content: [{ type: "text" as const, text: lines.join("\n") }],
        details: undefined,
      };
    },
  };
}
