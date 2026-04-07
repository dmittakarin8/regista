/**
 * regista — Pi extension for in-process agent distribution via the SDK.
 *
 * Replaces the out-of-process subprocess model with createAgentSession().
 * Provides: two-stage timeout (steer -> abort), submit_result structured
 * completion, chain execution, parallel execution, and TUI rendering.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { getMarkdownTheme } from "@mariozechner/pi-coding-agent";
import { Box, Markdown, Spacer, Text } from "@mariozechner/pi-tui";
import { Type } from "@sinclair/typebox";

import type { DelegationStyle, OrchestratorConfig, RunResult, SessionConfig, ChainResult, UsageStats } from "./types.js";
import { DEFAULT_CONFIG } from "./types.js";
import { listAgentNames, loadAgentDefinition, listChainNames, loadChainDefinition } from "./agent-loader.js";
import { createLedgerDatabase, type LedgerDatabase } from "./db/api.js";
import { closeDatabase, getDatabase } from "./db/connection.js";
import { runAgentSession, initSharedServices, disposeSharedServices } from "./session-runner.js";
import { executeChain } from "./chain-executor.js";

function isAbortSignalLike(value: unknown): value is AbortSignal {
  return !!value
    && typeof value === "object"
    && typeof (value as AbortSignal).aborted === "boolean"
    && typeof (value as AbortSignal).addEventListener === "function"
    && typeof (value as AbortSignal).removeEventListener === "function";
}

function isUpdateCallback(value: unknown): value is ((partial: unknown) => void) {
  return typeof value === "function";
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

function loadConfig(cwd: string): OrchestratorConfig {
  const configPath = path.join(cwd, ".pi", "regista.json");
  try {
    if (fs.existsSync(configPath)) {
      const raw = JSON.parse(fs.readFileSync(configPath, "utf-8"));
      const normalizedStyle = raw.distributionStyle ?? raw.delegationStyle;
      return { ...DEFAULT_CONFIG, ...raw, distributionStyle: normalizedStyle, delegationStyle: normalizedStyle };
    }
  } catch { /* use defaults */ }
  return DEFAULT_CONFIG;
}

function getSessionConfig(config: OrchestratorConfig, agentName: string): SessionConfig {
  const agentOverrides = config.agentTimeouts?.[agentName];
  return {
    wallClockTimeoutMs: agentOverrides?.wallClockTimeoutMs ?? config.wallClockTimeoutMs,
    idleTimeoutMs: agentOverrides?.idleTimeoutMs ?? config.idleTimeoutMs,
    steerGraceMs: config.steerGraceMs,
  };
}

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------

function formatTokens(count: number): string {
  if (count < 1000) return count.toString();
  if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
  if (count < 1000000) return `${Math.round(count / 1000)}k`;
  return `${(count / 1000000).toFixed(1)}M`;
}

function formatUsageStats(usage: UsageStats, model?: string): string {
  const parts: string[] = [];
  if (usage.turns) parts.push(`${usage.turns} turn${usage.turns > 1 ? "s" : ""}`);
  if (usage.input) parts.push(`↑${formatTokens(usage.input)}`);
  if (usage.output) parts.push(`↓${formatTokens(usage.output)}`);
  if (usage.cacheRead) parts.push(`R${formatTokens(usage.cacheRead)}`);
  if (usage.cacheWrite) parts.push(`W${formatTokens(usage.cacheWrite)}`);
  if (usage.cost) parts.push(`$${usage.cost.toFixed(4)}`);
  if (usage.contextTokens > 0) parts.push(`ctx:${formatTokens(usage.contextTokens)}`);
  if (model) parts.push(model);
  return parts.join(" ");
}

function formatRunResultForOrchestrator(result: RunResult): string {
  const summary = result.structuredResult?.summary || result.output || "(no output)";
  const lines = [`Agent ${result.agent} ${result.status}.`];

  for (const line of formatLedgerRef(result.taskId, result.rootTaskId, result.continuedFromRootTaskId)) {
    lines.push(line);
  }

  lines.push("", "Summary:", summary);

  if (result.filesChanged.length > 0) {
    lines.push("", "Files changed:");
    for (const file of result.filesChanged) {
      lines.push(`- ${file}`);
    }
  }

  if (result.structuredResult?.blockers?.length) {
    lines.push("", "Blockers:");
    for (const blocker of result.structuredResult.blockers) {
      lines.push(`- ${blocker}`);
    }
  }

  if (result.structuredResult?.recommended_followups?.length) {
    lines.push("", "Recommended follow-ups:");
    for (const followup of result.structuredResult.recommended_followups) {
      const detail = followup.task
        ? `${followup.reason} Suggested task: ${followup.task}`
        : followup.reason;
      lines.push(`- ${followup.agent}: ${detail}`);
    }
  }

  if (result.pairReviewCycles?.length) {
    lines.push("", `Pair review outcome: ${result.pairReviewOutcome || "unknown"}`);
    for (const [index, cycle] of result.pairReviewCycles.entries()) {
      lines.push(
        `- Review cycle ${index + 1}: ${cycle.reviewer.agent} [${cycle.reviewer.status}] ${cycle.reviewer.structuredResult?.summary || cycle.reviewer.output}`,
      );
      if (cycle.revision) {
        lines.push(
          `- Revision ${index + 1}: ${cycle.revision.agent} [${cycle.revision.status}] ${cycle.revision.structuredResult?.summary || cycle.revision.output}`,
        );
      }
    }
  }

  return lines.join("\n");
}

function formatParallelResultsForOrchestrator(results: RunResult[]): string {
  return results
    .map((result) => formatRunResultForOrchestrator(result))
    .join("\n\n---\n\n");
}

function summarizeTask(task: string, maxLength = 96): string {
  const firstLine = task
    .split("\n")
    .map((line) => line.trim())
    .find(Boolean) ?? "Untitled task";
  const normalized = firstLine.replace(/\s+/g, " ");
  return normalized.length > maxLength
    ? `${normalized.slice(0, maxLength - 3)}...`
    : normalized;
}

function getDistributionBudgetLimit(config: OrchestratorConfig): number {
  return config.maxDistributionsPerRootTask ?? config.maxDistributionsPerSession;
}

function resolveDistributionStyle(style: string | undefined): DelegationStyle {
  return style === "light" || style === "balanced" || style === "aggressive"
    ? style
    : "balanced";
}

function getDistributionPolicyLines(style: DelegationStyle): string[] {
  const commonLines = [
    "Before acting on substantial work, decide whether it should be decomposed into specialist tasks.",
    "Prefer the `parallel` mode when the work can be split into independent subtasks that can finish without reading each other's outputs.",
    "Prefer the `chain` mode when later work depends directly on artifacts or decisions from an earlier specialist.",
    "Keep each distributed task bounded and outcome-specific. Ask for one concrete change target or one clear output artifact, then stop.",
    "Include complete handoff context: relevant paths, constraints, prior decisions, expected validation, and expected output files when applicable.",
    "Do not distribute trivial single-step work that you can finish safely inline.",
  ];

  if (style === "light") {
    return [
      "Split work only when there is a clear domain or artifact boundary.",
      "When distributing, prefer a small number of cleanly separated tasks rather than one broad handoff.",
      ...commonLines,
    ];
  }

  if (style === "aggressive") {
    return [
      "Default to decomposition for any request that spans multiple files, multiple skill domains, or implementation plus validation.",
      "Prefer 2-4 small distributed tasks over 1 broad distributed task when the work naturally separates.",
      "Do not bundle implementation, tests, and review into one specialist run unless the change is genuinely tiny.",
      "For broad analytical requests, split evidence gathering, pattern discovery, and recommendation synthesis into separate specialist workstreams when those seams are real.",
      ...commonLines,
    ];
  }

  return [
    "For multi-step or multi-domain work, prefer decomposition over one broad distributed task.",
    "Usually prefer 2-3 bounded distributed tasks over 1 large handoff when the work has natural seams.",
    "Avoid bundling implementation and validation into the same specialist task unless the change is small and tightly coupled.",
    ...commonLines,
  ];
}

function createFailedResult(agent: string, task: string, error: unknown): RunResult {
  const message = error instanceof Error ? error.message : String(error);
  return {
    agent,
    model: "unknown",
    task,
    status: "failed",
    output: message,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
    filesChanged: [],
    steerAttempted: false,
    errorMessage: message,
  };
}

function syncTaskResultToLedger(
  ledger: LedgerDatabase,
  taskId: string,
  result: RunResult,
  metadata: Record<string, unknown> = {},
  summaryOverride?: string,
  artifactPath?: string,
) {
  const summary = summaryOverride ?? result.structuredResult?.summary ?? result.output ?? "(no output)";
  const baseMetadata = {
    ...metadata,
    runStatus: result.status,
    model: result.model,
    blockers: result.structuredResult?.blockers ?? [],
    recommendedFollowups: result.structuredResult?.recommended_followups ?? [],
    pairReviewOutcome: result.pairReviewOutcome ?? null,
    pairReviewCycles: result.pairReviewCycles?.map((cycle) => ({
      reviewer: {
        agent: cycle.reviewer.agent,
        status: cycle.reviewer.status,
        summary: cycle.reviewer.structuredResult?.summary || cycle.reviewer.output,
      },
      revision: cycle.revision
        ? {
          agent: cycle.revision.agent,
          status: cycle.revision.status,
          summary: cycle.revision.structuredResult?.summary || cycle.revision.output,
        }
        : null,
    })) ?? [],
    filesChanged: result.filesChanged,
    steerAttempted: result.steerAttempted,
    errorMessage: result.errorMessage,
  };

  switch (result.status) {
    case "completed":
      ledger.completeTask(taskId, {
        summary,
        artifactPath,
        filesChanged: result.filesChanged,
        metadata: baseMetadata,
      });
      break;
    case "partial":
      ledger.blockTask(taskId, summary, baseMetadata);
      break;
    case "aborted":
      ledger.cancelTask(taskId, summary, baseMetadata);
      break;
    case "failed":
    case "timeout":
      ledger.failTask(taskId, { reason: summary, metadata: baseMetadata });
      break;
  }
}

function formatLedgerRef(taskId?: string, rootTaskId?: string, continuedFromRootTaskId?: string): string[] {
  const lines: string[] = [];
  if (taskId) lines.push(`Ledger task ID: ${taskId}`);
  if (rootTaskId) lines.push(`Ledger root task ID: ${rootTaskId}`);
  if (continuedFromRootTaskId) lines.push(`Continues from root task ID: ${continuedFromRootTaskId}`);
  return lines;
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

const sessionState = {
  activeSessions: new Set<string>(),
};

function getDistributionCycleKey(ctx: { sessionManager?: { getEntries(): Array<any> } }): string {
  const entries = ctx.sessionManager?.getEntries?.() ?? [];
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry?.type === "message" && entry.message?.role === "user" && typeof entry.id === "string") {
      return entry.id;
    }
  }
  return "no-user-message";
}

function resetDistributionBudgetForCycle(ctx: { sessionManager?: { getEntries(): Array<any> } }) {
  void ctx;
}

function reserveDistributionBudget(
  config: OrchestratorConfig,
  ledger: LedgerDatabase,
  rootTaskId: string | undefined,
  requestedDistributions: number,
) {
  const currentCount = rootTaskId ? ledger.countTasksInRootTree(rootTaskId) : 0;
  const projectedCount = currentCount + requestedDistributions;
  const limit = getDistributionBudgetLimit(config);
  if (projectedCount > limit) {
    if (rootTaskId) {
      ledger.appendTaskEvent({
        taskId: rootTaskId,
        eventType: "budget_exhausted",
        summary: `Delegation budget exhausted at ${currentCount}/${limit}; requested ${requestedDistributions} more runs`,
        metadata: {
          currentCount,
          requestedDistributions,
          limit,
        },
      });
    }
    throw new Error(
      `Distribution budget exhausted for ${rootTaskId ? `root task ${rootTaskId}` : "this new root task"} (${limit} max). ` +
      `Requested ${requestedDistributions}, current ${currentCount}. ` +
      "Start a new root task with continue_from_root_task_id to keep the audit trail without reopening this capped tree.",
    );
  }
}

// ---------------------------------------------------------------------------
// Extension entry point
// ---------------------------------------------------------------------------

export default function regista(pi: ExtensionAPI) {
  let config: OrchestratorConfig = DEFAULT_CONFIG;
  let availableAgents: string[] = [];
  let availableChains: string[] = [];
  let ledger: LedgerDatabase | null = null;
  let ledgerProjectRoot: string | null = null;

  const refreshProjectState = (cwd: string) => {
    config = loadConfig(cwd);
    availableAgents = listAgentNames(cwd);
    availableChains = listChainNames(cwd);
  };

  const getLedgerForProject = (cwd: string) => {
    const resolvedRoot = path.resolve(cwd);
    if (!ledger || ledgerProjectRoot !== resolvedRoot) {
      ledger = createLedgerDatabase(getDatabase(path.join(resolvedRoot, ".pi", "regista.db")));
      ledgerProjectRoot = resolvedRoot;
    }
    return ledger;
  };

  const resolveRootTaskId = (
    ledgerDb: LedgerDatabase,
    params: { root_task_id?: string; parent_task_id?: string; continue_from_root_task_id?: string },
  ): string | undefined => {
    if (params.continue_from_root_task_id && (params.root_task_id || params.parent_task_id)) {
      throw new Error(
        "continue_from_root_task_id starts a new root task. Do not combine it with root_task_id or parent_task_id.",
      );
    }

    let rootFromRootParam: string | undefined;
    if (params.root_task_id) {
      const task = ledgerDb.getTask(params.root_task_id);
      if (!task) {
        throw new Error(`Unknown root_task_id "${params.root_task_id}"`);
      }
      rootFromRootParam = task.root_task_id ?? task.id;
    }

    if (params.parent_task_id) {
      const task = ledgerDb.getTask(params.parent_task_id);
      if (!task) {
        throw new Error(`Unknown parent_task_id "${params.parent_task_id}"`);
      }
      const rootFromParent = task.root_task_id ?? task.id;
      if (rootFromRootParam && rootFromRootParam !== rootFromParent) {
        throw new Error(
          `parent_task_id "${params.parent_task_id}" does not belong to root_task_id "${params.root_task_id}"`,
        );
      }
      return rootFromParent;
    }

    return rootFromRootParam;
  };

  const resolveContinuationSourceRootTaskId = (
    ledgerDb: LedgerDatabase,
    continueFromRootTaskId: string | undefined,
  ): string | undefined => {
    if (!continueFromRootTaskId) {
      return undefined;
    }

    const task = ledgerDb.getTask(continueFromRootTaskId);
    if (!task) {
      throw new Error(`Unknown continue_from_root_task_id "${continueFromRootTaskId}"`);
    }

    return task.root_task_id ?? task.id;
  };

  const recordContinuationIfNeeded = (
    ledgerDb: LedgerDatabase,
    fromRootTaskId: string | undefined,
    toRootTaskId: string,
    reason: string | undefined,
  ) => {
    if (!fromRootTaskId) {
      return;
    }

    ledgerDb.appendTaskEvent({
      taskId: fromRootTaskId,
      eventType: "continued",
      summary: `Continued as new root task ${toRootTaskId}`,
      metadata: {
        continuedRootTaskId: toRootTaskId,
        reason: reason ?? null,
      },
    });
  };

  // --- Lifecycle ---

  pi.on("session_start", async (_event, ctx) => {
    const cwd = ctx.cwd ?? process.cwd();
    refreshProjectState(cwd);
    sessionState.activeSessions.clear();
    initSharedServices();
  });

  const resetSessionState = () => {
    sessionState.activeSessions.clear();
    closeDatabase();
    ledger = null;
    ledgerProjectRoot = null;
  };

  pi.on("session_switch", async () => {
    resetSessionState();
  });

  pi.on("session_fork", async () => {
    resetSessionState();
  });

  pi.on("session_shutdown", async () => {
    resetSessionState();
    disposeSharedServices();
  });

  // --- Auto-inject agent roster into Pi's system prompt ---

  pi.on("before_agent_start", async (event, ctx) => {
    if (!config.autoInject) return;

    const cwd = ctx.cwd ?? process.cwd();
    refreshProjectState(cwd);

    if (availableAgents.length === 0 && availableChains.length === 0) return;

    const agentLines = availableAgents.map((name) => {
      try {
        const def = loadAgentDefinition(cwd, name);
        return `- **${name}**: ${def.description}`;
      } catch {
        return `- **${name}**`;
      }
    });

    const chainLines = availableChains.map((name) => `- **${name}**`);
    const distributionStyle = resolveDistributionStyle(
      config.distributionStyle ?? config.delegationStyle,
    );
    const distributionPolicyLines = getDistributionPolicyLines(distributionStyle);

    const sections = [
      "## Regista — Agent Distribution",
      "",
      "You have access to specialist agents via the `distribute` tool. " +
      "For substantial or domain-specific work, prefer distributing through `distribute` " +
      "rather than doing it directly. For quick, simple tasks you can handle inline. " +
      "Include ALL context in the task — the specialist has no memory of this conversation.",
      "",
      `**Distribution style:** ${distributionStyle}`,
      ...distributionPolicyLines.map((line) => `- ${line}`),
      "",
      "**Available agents:**",
      ...agentLines,
    ];

    if (chainLines.length > 0) {
      sections.push("", "**Available chains:**", ...chainLines);
    }

    const injection = sections.join("\n");

    if (!event.systemPrompt.includes("Regista — Agent Distribution")) {
      return { systemPrompt: event.systemPrompt + "\n\n" + injection };
    }
  });

  // --- Register the distribute tool ---

  const DistributeParams = Type.Object({
    agent: Type.Optional(
      Type.String({
        description:
          "Target specialist agent name. Use this for single-agent distribution.",
      }),
    ),
    task: Type.Optional(
      Type.String({
        description:
          "Complete task description. Required for single-agent and chain modes. " +
          "For parallel mode, each item in the parallel array has its own task. " +
          "Include ALL context — the agent has no memory of this session. " +
          "Mention file paths, constraints, and prior decisions.",
      }),
    ),
    chain: Type.Optional(
      Type.String({
        description:
          "Chain name for multi-step execution (e.g., 'new-feature', 'parser-change'). " +
          "When provided, runs the chain's agents sequentially with artifact passing.",
      }),
    ),
    parallel: Type.Optional(
      Type.Array(
        Type.Object({
          agent: Type.String({ description: "Agent name" }),
          task: Type.String({ description: "Task for this agent" }),
        }),
        {
          description:
            "Array of { agent, task } for parallel execution. All run concurrently.",
        },
      ),
    ),
    cwd: Type.Optional(
      Type.String({
        description: "Working directory override. Defaults to project root.",
      }),
    ),
    root_task_id: Type.Optional(
      Type.String({
        description:
          "Continue an existing root task tree in the ledger. Use the root task ID returned by a previous distribute call when follow-up work belongs to the same orchestration tree.",
      }),
    ),
    parent_task_id: Type.Optional(
      Type.String({
        description:
          "Optional parent ledger task ID. New distributed tasks will be attached under this task while still counting against the same root task tree budget.",
      }),
    ),
    continue_from_root_task_id: Type.Optional(
      Type.String({
        description:
          "Start a brand new root task that continues an older capped or checkpointed root task. This preserves the audit trail without reusing the same root tree budget.",
      }),
    ),
    continuation_reason: Type.Optional(
      Type.String({
        description:
          "Short reason for starting a new root task instead of reusing the old one.",
      }),
    ),
  });

  pi.registerTool({
    name: "distribute",
    label: "Distribute",
    description:
      "Distribute a task to a specialist agent or run a chain/parallel execution. " +
      "Each call creates an in-process SDK session with the correct model, tools, and expertise. " +
      "Include ALL context in the task — the specialist has no memory of this conversation.",
    parameters: DistributeParams,

    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const cwd = ctx.cwd ?? process.cwd();
      const workingDir = params.cwd ? path.resolve(cwd, params.cwd) : cwd;
      const safeSignal = isAbortSignalLike(signal) ? signal : undefined;
      const safeOnUpdate = isUpdateCallback(onUpdate) ? onUpdate : undefined;
      refreshProjectState(cwd);
      const ledgerDb = getLedgerForProject(cwd);
      const rootRequestId = getDistributionCycleKey(ctx);
      const existingRootTaskId = resolveRootTaskId(ledgerDb, params);
      const continuationSourceRootTaskId = resolveContinuationSourceRootTaskId(
        ledgerDb,
        params.continue_from_root_task_id,
      );
      const requestedParentTaskId = params.parent_task_id ?? params.root_task_id;
      resetDistributionBudgetForCycle(ctx);

      // --- Parallel mode ---
      if (params.parallel && params.parallel.length > 0) {
        reserveDistributionBudget(config, ledgerDb, existingRootTaskId, params.parallel.length);

        const parallelLabel = params.task
          ?? params.parallel.map((p: { agent: string }) => p.agent).join(", ");

        const parallelContainerId = ledgerDb.createTask({
          title: `Parallel distribution: ${summarizeTask(parallelLabel)}`,
          parentId: requestedParentTaskId,
          rootTaskId: existingRootTaskId,
          continuedFromRootTaskId: continuationSourceRootTaskId,
          rootRequestId,
          summary: "Parallel distribution started",
          metadata: {
            mode: "parallel-container",
            task: params.task ?? null,
            workingDir,
            continuationReason: params.continuation_reason,
          },
        });
        const parallelRootTaskId = existingRootTaskId ?? parallelContainerId;
        recordContinuationIfNeeded(
          ledgerDb,
          continuationSourceRootTaskId,
          parallelRootTaskId,
          params.continuation_reason,
        );
        ledgerDb.claimTask(parallelContainerId, null);

        const combined = await Promise.all(
          params.parallel.map(async (item: { agent: string; task: string }) => {
            const taskId = ledgerDb.createTask({
              title: summarizeTask(item.task),
              agent: item.agent,
              parentId: parallelContainerId,
              rootTaskId: parallelRootTaskId,
              rootRequestId,
              summary: `Distributed to ${item.agent}`,
              metadata: {
                mode: "parallel",
                task: item.task,
                workingDir,
              },
            });
            ledgerDb.claimTask(taskId, item.agent);

            let result: RunResult;
            try {
              const def = loadAgentDefinition(cwd, item.agent);
              const sessionConfig = getSessionConfig(config, item.agent);
              result = await runAgentSession(
                def,
                item.task,
                workingDir,
                sessionConfig,
                safeSignal,
                safeOnUpdate,
                { ledger: ledgerDb, taskId },
              );
            } catch (error) {
              result = createFailedResult(item.agent, item.task, error);
            }

            result.taskId = taskId;
            result.rootTaskId = parallelRootTaskId;
            result.continuedFromRootTaskId = continuationSourceRootTaskId;
            syncTaskResultToLedger(ledgerDb, taskId, result, {
              mode: "parallel",
              task: item.task,
              workingDir,
            });
            return result;
          }),
        );

        const parallelSummary = combined
          .map((result) => `${result.agent} [${result.status}] ${result.structuredResult?.summary || result.output}`)
          .join("\n");
        const parallelStatus = combined.some((result) =>
          result.status === "failed" || result.status === "timeout" || result.status === "aborted",
        )
          ? "failed"
          : combined.some((result) => result.status === "partial")
            ? "partial"
            : "completed";
        syncTaskResultToLedger(
          ledgerDb,
          parallelContainerId,
          {
            agent: "parallel",
            model: "n/a",
            task: parallelLabel,
            status: parallelStatus,
            output: parallelLabel || "(no output)",
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
            filesChanged: combined.flatMap((result) => result.filesChanged),
            steerAttempted: combined.some((result) => result.steerAttempted),
            taskId: parallelContainerId,
            rootTaskId: parallelRootTaskId,
          },
          {
            mode: "parallel-container",
            task: params.task ?? null,
            workingDir,
            childTaskIds: combined.map((result) => result.taskId),
          },
        );

        const parallelPrefix = formatLedgerRef(
          parallelContainerId,
          parallelRootTaskId,
          continuationSourceRootTaskId,
        );

        return {
          content: [{
            type: "text" as const,
            text: [...parallelPrefix, "", formatParallelResultsForOrchestrator(combined)].join("\n"),
          }],
          details: { parallel: true, results: combined, taskId: parallelContainerId, rootTaskId: parallelRootTaskId },
        };
      }

      // --- Chain mode ---
      if (params.chain) {
        if (!params.task) {
          throw new Error("The `task` field is required when using chain mode.");
        }
        if (!availableChains.includes(params.chain)) {
          throw new Error(
            `Unknown chain "${params.chain}". Available: ${availableChains.join(", ")}`,
          );
        }

        const chainDefinition = loadChainDefinition(cwd, params.chain);
        reserveDistributionBudget(config, ledgerDb, existingRootTaskId, chainDefinition.steps.length);
        const chainTaskId = ledgerDb.createTask({
          title: `Chain ${params.chain}: ${summarizeTask(params.task)}`,
          parentId: requestedParentTaskId,
          rootTaskId: existingRootTaskId,
          continuedFromRootTaskId: continuationSourceRootTaskId,
          rootRequestId,
          summary: `Chain ${params.chain} started`,
          metadata: {
            mode: "chain",
            chain: params.chain,
            task: params.task,
            workingDir,
            continuationReason: params.continuation_reason,
          },
        });
        const chainRootTaskId = existingRootTaskId ?? chainTaskId;
        recordContinuationIfNeeded(
          ledgerDb,
          continuationSourceRootTaskId,
          chainRootTaskId,
          params.continuation_reason,
        );
        ledgerDb.claimTask(chainTaskId, null);

        const stepTaskIds: string[] = [];
        for (let i = 0; i < chainDefinition.steps.length; i++) {
          const step = chainDefinition.steps[i];
          const previousStepId = i > 0 ? stepTaskIds[i - 1] : undefined;
          stepTaskIds.push(ledgerDb.createTask({
            title: `Chain ${params.chain} step ${i + 1}/${chainDefinition.steps.length}: ${step.agent}`,
            agent: step.agent,
            parentId: chainTaskId,
            rootTaskId: chainRootTaskId,
            rootRequestId,
            dependsOn: previousStepId ? [previousStepId] : undefined,
            summary: `Chain ${params.chain} step ${i + 1} queued for ${step.agent}`,
            metadata: {
              mode: "chain-step",
              chain: params.chain,
              stepIndex: i + 1,
              totalSteps: chainDefinition.steps.length,
              taskTemplate: step.taskTemplate,
              reads: step.reads,
              output: step.output,
            },
          }));
        }

        let chainResult: ChainResult;
        try {
          chainResult = await executeChain(
            params.chain,
            params.task,
            workingDir,
            (agentName: string) => getSessionConfig(config, agentName),
                safeSignal,
                safeOnUpdate,
                {
                  beforeStep: ({ stepIndex, step }) => {
                    const stepTaskId = stepTaskIds[stepIndex];
                    ledgerDb.claimTask(stepTaskId, step.agent);
                    return { ledger: ledgerDb, taskId: stepTaskId };
                  },
                  afterStep: ({ stepIndex, step, result }) => {
                    const artifactPath = step.output
                      ? path.resolve(workingDir, step.output)
                      : undefined;
                    result.taskId = stepTaskIds[stepIndex];
                    result.rootTaskId = chainRootTaskId;
                    syncTaskResultToLedger(
                      ledgerDb,
                      stepTaskIds[stepIndex],
                  result,
                  {
                    mode: "chain-step",
                    chain: params.chain,
                    stepIndex: stepIndex + 1,
                    totalSteps: chainDefinition.steps.length,
                    task: result.task,
                  },
                  undefined,
                  artifactPath && fs.existsSync(artifactPath) ? artifactPath : undefined,
                );
              },
            },
          );
        } catch (error) {
          const failedResult = createFailedResult(params.chain, params.task, error);
          failedResult.taskId = chainTaskId;
          failedResult.rootTaskId = chainRootTaskId;
          syncTaskResultToLedger(ledgerDb, chainTaskId, failedResult, {
            mode: "chain",
            chain: params.chain,
            task: params.task,
            workingDir,
          }, failedResult.output);
          throw error;
        }

        const lastStep = chainResult.steps[chainResult.steps.length - 1];
        const output = lastStep
          ? lastStep.structuredResult?.summary || lastStep.output
          : "(chain produced no output)";
        const chainSummary = chainResult.steps.length > 0
          ? chainResult.steps
            .map((step, index) => `${index + 1}. ${step.agent} [${step.status}] ${step.structuredResult?.summary || step.output}`)
            .join("\n")
          : "Chain produced no steps.";

        const parentResult = !lastStep
          ? createFailedResult(params.chain, params.task, "Chain produced no steps")
          : !chainResult.success && lastStep.status === "completed"
            ? {
              ...lastStep,
              agent: params.chain,
              task: params.task,
              taskId: chainTaskId,
              rootTaskId: chainRootTaskId,
              continuedFromRootTaskId: continuationSourceRootTaskId,
              status: safeSignal?.aborted ? "aborted" as const : "failed" as const,
              output: safeSignal?.aborted
                ? "Chain aborted before all steps completed."
                : "Chain ended before all steps completed.",
            }
            : {
              ...lastStep,
              agent: params.chain,
              task: params.task,
              taskId: chainTaskId,
              rootTaskId: chainRootTaskId,
              continuedFromRootTaskId: continuationSourceRootTaskId,
            };

        syncTaskResultToLedger(
          ledgerDb,
          chainTaskId,
          parentResult,
          {
            mode: "chain",
            chain: params.chain,
            task: params.task,
            workingDir,
            steps: chainResult.steps.map((step) => ({
              agent: step.agent,
              status: step.status,
              summary: step.structuredResult?.summary || step.output,
            })),
          },
          chainSummary,
        );

        const stepSummaries = chainResult.steps.map((s) =>
          `- **${s.agent}** [${s.status}]: ${(s.structuredResult?.summary || s.output).slice(0, 150)}`,
        ).join("\n");

        return {
          content: [{
            type: "text" as const,
            text: `${formatLedgerRef(chainTaskId, chainRootTaskId, continuationSourceRootTaskId).join("\n")}\n\nChain **${params.chain}** ${chainResult.success ? "completed" : "failed"}:\n\n${stepSummaries}\n\n---\n\nFinal output:\n${output}`,
          }],
          details: chainResult,
        };
      }

      // --- Single agent mode ---
      if (!params.agent) {
        throw new Error("Must provide either `agent`, `chain`, or `parallel` parameter.");
      }
      if (!params.task) {
        throw new Error("The `task` field is required when using single-agent mode.");
      }

      reserveDistributionBudget(config, ledgerDb, existingRootTaskId, 1);

      const agentName = params.agent;
      if (!availableAgents.includes(agentName)) {
        throw new Error(
          `Unknown agent "${agentName}". Available: ${availableAgents.join(", ")}`,
        );
      }

      const def = loadAgentDefinition(cwd, agentName);
      const sessionConfig = getSessionConfig(config, agentName);

      const taskId = ledgerDb.createTask({
        title: summarizeTask(params.task),
        agent: agentName,
        parentId: requestedParentTaskId,
        rootTaskId: existingRootTaskId,
        continuedFromRootTaskId: continuationSourceRootTaskId,
        rootRequestId,
        summary: `Distributed to ${agentName}`,
        metadata: {
          mode: "single",
          task: params.task,
          workingDir,
          continuationReason: params.continuation_reason,
        },
      });
      const taskRootTaskId = existingRootTaskId ?? taskId;
      recordContinuationIfNeeded(
        ledgerDb,
        continuationSourceRootTaskId,
        taskRootTaskId,
        params.continuation_reason,
      );
      ledgerDb.claimTask(taskId, agentName);

      let result: RunResult;
      try {
        result = await runAgentSession(
          def,
          params.task,
          workingDir,
          sessionConfig,
          safeSignal,
          safeOnUpdate,
          { ledger: ledgerDb, taskId },
        );
      } catch (error) {
        result = createFailedResult(agentName, params.task, error);
      }

      result.taskId = taskId;
      result.rootTaskId = taskRootTaskId;
      result.continuedFromRootTaskId = continuationSourceRootTaskId;
      syncTaskResultToLedger(ledgerDb, taskId, result, {
        mode: "single",
        task: params.task,
        workingDir,
      });

      const output = result.structuredResult?.summary || result.output;
      const isError = result.status === "failed" || result.status === "aborted";

      if (isError) {
        return {
          content: [{
            type: "text" as const,
            text: formatRunResultForOrchestrator({
              ...result,
              output: result.errorMessage || output,
            }),
          }],
          details: result,
        };
      }

      return {
        content: [{ type: "text" as const, text: formatRunResultForOrchestrator(result) }],
        details: result,
      };
    },

    // ----- TUI Rendering -----

    renderCall(args, theme, _context) {
      let agentLabel: string;
      if (args.chain) {
        agentLabel = `chain: ${args.chain}`;
      } else if (args.parallel) {
        const agents = args.parallel.map((p: any) => p.agent).join(", ");
        agentLabel = `parallel: ${agents}`;
      } else {
        try {
          const cwd = process.cwd();
          if (!args.agent) {
            throw new Error("No agent specified");
          }
          const def = loadAgentDefinition(cwd, args.agent);
          agentLabel = `${args.agent} [${def.model.provider}/${def.model.modelId}]`;
        } catch {
          agentLabel = args.agent || "...";
        }
      }

      let text =
        theme.fg("toolTitle", theme.bold("distribute ")) +
        theme.fg("accent", agentLabel);
      if (args.task) {
        const preview = args.task.length > 80 ? `${args.task.slice(0, 80)}...` : args.task;
        text += "\n  " + theme.fg("dim", preview);
      }
      return new Text(text, 0, 0);
    },

    renderResult(result, { expanded }, theme, _context) {
      const details = result.details as RunResult | ChainResult | { parallel: true; results: RunResult[] } | undefined;

      if (!details) {
        const text = result.content[0];
        return new Text(text?.type === "text" ? text.text : "(no output)", 0, 0);
      }

      // --- Parallel result ---
      if ("parallel" in details && details.parallel) {
        const container = new Box();
        container.addChild(new Text(theme.fg("toolTitle", theme.bold("Parallel Results")), 0, 0));
        for (const r of details.results) {
          const icon = r.status === "completed" || r.status === "partial"
            ? theme.fg("success", "✓")
            : theme.fg("error", "✗");
          const line = `${icon} ${theme.fg("accent", r.agent)} [${r.status}]`;
          container.addChild(new Text(line, 0, 0));
          if (expanded) {
            const preview = (r.structuredResult?.summary || r.output).slice(0, 300);
            container.addChild(new Text(theme.fg("dim", preview), 0, 0));
          }
        }
        return container;
      }

      // --- Chain result ---
      if ("chainName" in details) {
        const chain = details as ChainResult;
        const icon = chain.success ? theme.fg("success", "✓") : theme.fg("error", "✗");
        const container = new Box();
        container.addChild(new Text(
          `${icon} ${theme.fg("toolTitle", theme.bold(`chain: ${chain.chainName}`))}`,
          0, 0,
        ));

        for (const step of chain.steps) {
          const stepIcon = step.status === "completed" || step.status === "partial"
            ? theme.fg("success", "✓")
            : theme.fg("error", "✗");
          container.addChild(new Text(
            `  ${stepIcon} ${theme.fg("accent", step.agent)} [${step.status}]`,
            0, 0,
          ));
        }

        if (expanded) {
          const usageStr = formatUsageStats(chain.aggregateUsage);
          if (usageStr) {
            container.addChild(new Spacer(1));
            container.addChild(new Text(theme.fg("dim", usageStr), 0, 0));
          }

          const lastStep = chain.steps[chain.steps.length - 1];
          if (lastStep) {
            const output = lastStep.structuredResult?.summary || lastStep.output;
            if (output) {
              container.addChild(new Spacer(1));
              const mdTheme = getMarkdownTheme();
              container.addChild(new Markdown(output.trim(), 0, 0, mdTheme));
            }
          }
        }

        return container;
      }

      // --- Single agent result ---
      const r = details as RunResult;
      const isError = r.status === "failed" || r.status === "aborted";
      const icon = isError ? theme.fg("error", "✗") : theme.fg("success", "✓");
      const mdTheme = getMarkdownTheme();

      if (expanded) {
        const container = new Box();

        // Header
        let header = `${icon} ${theme.fg("toolTitle", theme.bold(r.agent))}`;
        if (r.steerAttempted) header += ` ${theme.fg("warning", "[steered]")}`;
        if (isError) header += ` ${theme.fg("error", `[${r.status}]`)}`;
        container.addChild(new Text(header, 0, 0));

        if (isError && r.errorMessage) {
          container.addChild(new Text(theme.fg("error", `Error: ${r.errorMessage}`), 0, 0));
        }

        // Task
        container.addChild(new Spacer(1));
        container.addChild(new Text(theme.fg("muted", "─── Task ───"), 0, 0));
        container.addChild(new Text(theme.fg("dim", r.task), 0, 0));

        // Output
        container.addChild(new Spacer(1));
        container.addChild(new Text(theme.fg("muted", "─── Output ───"), 0, 0));
        const output = r.structuredResult?.summary || r.output;
        if (output) {
          container.addChild(new Markdown(output.trim(), 0, 0, mdTheme));
        } else {
          container.addChild(new Text(theme.fg("muted", "(no output)"), 0, 0));
        }

        // Files changed
        if (r.filesChanged.length > 0) {
          container.addChild(new Spacer(1));
          container.addChild(new Text(theme.fg("muted", "─── Files Changed ───"), 0, 0));
          for (const f of r.filesChanged) {
            container.addChild(new Text(theme.fg("accent", `  ${f}`), 0, 0));
          }
        }

        if (r.structuredResult?.recommended_followups?.length) {
          container.addChild(new Spacer(1));
          container.addChild(new Text(theme.fg("muted", "─── Recommended Follow-ups ───"), 0, 0));
          for (const followup of r.structuredResult.recommended_followups) {
            const detail = followup.task
              ? `${followup.agent}: ${followup.reason} Suggested task: ${followup.task}`
              : `${followup.agent}: ${followup.reason}`;
            container.addChild(new Text(theme.fg("accent", `  ${detail}`), 0, 0));
          }
        }

        if (r.pairReviewCycles?.length) {
          container.addChild(new Spacer(1));
          container.addChild(new Text(theme.fg("muted", "─── Pair Review ───"), 0, 0));
          container.addChild(new Text(theme.fg("dim", `  Outcome: ${r.pairReviewOutcome || "unknown"}`), 0, 0));
          for (const [index, cycle] of r.pairReviewCycles.entries()) {
            const reviewerSummary = cycle.reviewer.structuredResult?.summary || cycle.reviewer.output;
            container.addChild(new Text(
              theme.fg("accent", `  Review ${index + 1}: ${cycle.reviewer.agent} [${cycle.reviewer.status}] ${reviewerSummary}`),
              0,
              0,
            ));
            if (cycle.revision) {
              const revisionSummary = cycle.revision.structuredResult?.summary || cycle.revision.output;
              container.addChild(new Text(
                theme.fg("accent", `  Revision ${index + 1}: ${cycle.revision.agent} [${cycle.revision.status}] ${revisionSummary}`),
                0,
                0,
              ));
            }
          }
        }

        // Usage
        const usageStr = formatUsageStats(r.usage, r.model);
        if (usageStr) {
          container.addChild(new Spacer(1));
          container.addChild(new Text(theme.fg("dim", usageStr), 0, 0));
        }

        return container;
      }

      // --- Collapsed view ---
      let text = `${icon} ${theme.fg("toolTitle", theme.bold(r.agent))}`;
      if (r.steerAttempted) text += ` ${theme.fg("warning", "[steered]")}`;
      if (isError) text += ` ${theme.fg("error", `[${r.status}]`)}`;

      const output = r.structuredResult?.summary || r.output;
      if (output) {
        const preview = output.split("\n").slice(0, 3).join("\n");
        text += `\n${theme.fg("toolOutput", preview)}`;
      }

      const usageStr = formatUsageStats(r.usage, r.model);
      if (usageStr) text += `\n${theme.fg("dim", usageStr)}`;

      return new Text(text, 0, 0);
    },
  });
}
