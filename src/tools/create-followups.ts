/**
 * create_followups — Tool for agents to create follow-up tasks from an existing task.
 */

import { Type } from "@sinclair/typebox";
import type { LedgerDatabase } from "../db/api.js";

export function createFollowupsTool(db: LedgerDatabase) {
  return {
    name: "create_followups",
    label: "Create Follow-ups",
    description:
      "Create follow-up tasks that stem from a completed or in-progress task",
    parameters: Type.Object({
      parent_task_id: Type.String({
        description: "ID of the parent task these follow-ups stem from",
      }),
      followups: Type.Array(
        Type.Object({
          title: Type.String({ description: "Title of the follow-up task" }),
          agent: Type.Optional(
            Type.String({ description: "Agent to assign the follow-up to" }),
          ),
          priority: Type.Optional(
            Type.Number({
              description: "Priority level (1 = highest, 5 = lowest)",
            }),
          ),
        }),
        { description: "List of follow-up tasks to create" },
      ),
    }),

    async execute(
      _toolCallId: string,
      params: Record<string, unknown>,
      _signal: AbortSignal | undefined,
      _onUpdate: any,
      _ctx: any,
    ) {
      const followups = params.followups as Array<{
        title: string;
        agent?: string;
        priority?: number;
      }>;

      const ids = db.createFollowups(
        params.parent_task_id as string,
        followups,
      );

      return {
        content: [
          {
            type: "text" as const,
            text: `Created ${ids.length} follow-up task(s): ${ids.join(", ")}`,
          },
        ],
        details: undefined,
      };
    },
  };
}
