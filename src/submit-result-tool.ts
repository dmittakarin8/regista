import { Type } from "@sinclair/typebox";
import { StringEnum } from "@mariozechner/pi-ai";
import type { SubmitResultPayload } from "./types.js";

export interface SubmitResultHandle {
  tool: any;
  promise: Promise<SubmitResultPayload>;
}

export function createSubmitResultTool(): SubmitResultHandle {
  let resolve: (payload: SubmitResultPayload) => void;
  const promise = new Promise<SubmitResultPayload>((r) => { resolve = r; });

  const tool = {
    name: "submit_result",
    label: "Submit Result",
    description:
      "Call this tool when your task is complete, failed, or partially done. " +
      "Provide a structured summary of your work.",
    parameters: Type.Object({
      status: StringEnum(["completed", "failed", "partial"] as const, {
        description: "Task completion status",
      }),
      summary: Type.String({
        description: "Summary of work done or reason for failure",
      }),
      files_changed: Type.Optional(
        Type.Array(Type.String(), {
          description: "Files created or modified",
        }),
      ),
      blockers: Type.Optional(
        Type.Array(Type.String(), {
          description: "Blockers preventing completion",
        }),
      ),
      recommended_followups: Type.Optional(
        Type.Array(
          Type.Object({
            agent: Type.String({
              description: "Suggested next specialist agent",
            }),
            reason: Type.String({
              description: "Why this follow-up specialist is needed",
            }),
            task: Type.Optional(
              Type.String({
                description: "Suggested handoff task for the next specialist",
              }),
            ),
          }),
          {
            description:
              "Optional follow-up recommendations for the orchestrator. " +
              "Use this when another specialist should likely continue the work.",
          },
        ),
      ),
    }),

    async execute(
      _toolCallId: string,
      params: Record<string, unknown>,
      _signal: AbortSignal | undefined,
      _onUpdate: any,
      _ctx: any,
    ) {
      const payload: SubmitResultPayload = {
        status: params.status as SubmitResultPayload["status"],
        summary: params.summary as string,
        files_changed: params.files_changed as string[] | undefined,
        blockers: params.blockers as string[] | undefined,
        recommended_followups: params.recommended_followups as SubmitResultPayload["recommended_followups"],
      };
      resolve!(payload);
      return {
        content: [{ type: "text" as const, text: "Result submitted. You may now stop." }],
        details: undefined,
      };
    },
  };

  return { tool, promise };
}
