/**
 * session-runner — Core session lifecycle for in-process agent sessions.
 *
 * Creates a session via createAgentSession(), monitors via subscribe(),
 * implements two-stage timeout (steer -> grace -> abort), collects results
 * from submit_result or final message, and guarantees dispose() in all paths.
 */

import {
  AuthStorage,
  DefaultResourceLoader,
  ModelRegistry,
  SettingsManager,
  createAgentSession,
  getAgentDir,
  SessionManager,
} from "@mariozechner/pi-coding-agent";
import * as path from "node:path";

import type {
  AgentDefinition,
  PairReviewCycle,
  PairReviewOutcome,
  RunResult,
  SessionConfig,
  UsageStats,
  SubmitResultPayload,
} from "./types.js";
import type { LedgerDatabase } from "./db/api.js";
import { createTaskTools } from "./tools/index.js";
import { resolveBuiltinTools } from "./tool-resolver.js";
import { createSubmitResultTool } from "./submit-result-tool.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function emptyUsage(): UsageStats {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 };
}

function formatElapsed(ms: number): string {
  const seconds = Math.max(1, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remSeconds = seconds % 60;
  return remSeconds === 0 ? `${minutes}m` : `${minutes}m ${remSeconds}s`;
}

function isAbortSignalLike(value: unknown): value is AbortSignal {
  return !!value
    && typeof value === "object"
    && typeof (value as AbortSignal).aborted === "boolean"
    && typeof (value as AbortSignal).addEventListener === "function"
    && typeof (value as AbortSignal).removeEventListener === "function";
}

function isUpdateCallback(value: unknown): value is UpdateCallback {
  return typeof value === "function";
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type UpdateCallback = (partial: {
  content: Array<{ type: "text"; text: string }>;
  details: Partial<RunResult>;
}) => void;

export interface RunAgentSessionOptions {
  ledger?: LedgerDatabase;
  taskId?: string;
}

function mergeUsage(...statsList: UsageStats[]): UsageStats {
  const total = emptyUsage();
  for (const stats of statsList) {
    total.input += stats.input;
    total.output += stats.output;
    total.cacheRead += stats.cacheRead;
    total.cacheWrite += stats.cacheWrite;
    total.cost += stats.cost;
    total.contextTokens = Math.max(total.contextTokens, stats.contextTokens);
    total.turns += stats.turns;
  }
  return total;
}

function uniqueFiles(...fileLists: string[][]): string[] {
  return [...new Set(fileLists.flat())];
}

function buildReviewerTask(
  originalTask: string,
  currentResult: RunResult,
  cycle: number,
): string {
  const blockers = currentResult.structuredResult?.blockers?.length
    ? `\nOpen blockers already reported:\n- ${currentResult.structuredResult.blockers.join("\n- ")}\n`
    : "";
  const filesChanged = currentResult.filesChanged.length > 0
    ? currentResult.filesChanged.map((file) => `- ${file}`).join("\n")
    : "- (none reported)";
  return `You are performing pair review cycle ${cycle}.

Original task:
${originalTask}

Current specialist summary:
${currentResult.structuredResult?.summary || currentResult.output}
${blockers}
Files changed:
${filesChanged}

Review this work for material issues only.

If the work is ready, call submit_result with:
- status: "completed"
- summary: concise approval summary

If material issues remain, call submit_result with:
- status: "partial"
- summary: concise review summary
- blockers: actionable material issues the primary specialist must address

Do not ask for more polish once no material benefit remains.`;
}

function buildRevisionTask(
  originalTask: string,
  previousResult: RunResult,
  reviewerResult: RunResult,
  cycle: number,
): string {
  const reviewerSummary = reviewerResult.structuredResult?.summary || reviewerResult.output;
  const reviewerBlockers = reviewerResult.structuredResult?.blockers?.length
    ? reviewerResult.structuredResult.blockers.map((blocker) => `- ${blocker}`).join("\n")
    : "- Address the reviewer's material concerns.";

  return `You are revising your previous work after pair review cycle ${cycle}.

Original task:
${originalTask}

Your previous summary:
${previousResult.structuredResult?.summary || previousResult.output}

Reviewer summary:
${reviewerSummary}

Material issues to address:
${reviewerBlockers}

Revise only the material issues above. Avoid unnecessary churn.
When the issues are addressed or you are blocked, call submit_result and stop.`;
}

function finalizePairReviewedResult(
  currentResult: RunResult,
  cycles: PairReviewCycle[],
  outcome: PairReviewOutcome,
): RunResult {
  const usage = mergeUsage(
    currentResult.usage,
    ...cycles.flatMap((cycle) => [
      cycle.reviewer.usage,
      ...(cycle.revision ? [cycle.revision.usage] : []),
    ]),
  );
  const filesChanged = uniqueFiles(
    currentResult.filesChanged,
    ...cycles.flatMap((cycle) => (cycle.revision ? [cycle.revision.filesChanged] : [])),
  );

  const result: RunResult = {
    ...currentResult,
    usage,
    filesChanged,
    pairReviewCycles: cycles,
    pairReviewOutcome: outcome,
  };

  if (outcome === "approved") {
    return result;
  }

  if (outcome === "reviewer_failed") {
    const lastReviewer = cycles[cycles.length - 1]?.reviewer;
    result.status = currentResult.status === "completed" ? "partial" : currentResult.status;
    result.output = `${currentResult.output}\n\nPair review did not complete cleanly.`;
    const structuredStatus = result.status === "partial" ? "partial" : "failed";
    result.structuredResult = {
      status: structuredStatus,
      summary: result.output,
      files_changed: filesChanged,
      blockers: uniqueFiles(
        currentResult.structuredResult?.blockers ?? [],
        lastReviewer?.structuredResult?.blockers ?? [],
      ),
      recommended_followups: currentResult.structuredResult?.recommended_followups,
    };
    return result;
  }

  if (outcome === "max_rounds_reached") {
    const lastReviewer = cycles[cycles.length - 1]?.reviewer;
    result.status = "partial";
    result.output = currentResult.output;
    result.structuredResult = {
      status: "partial",
      summary: currentResult.structuredResult?.summary || currentResult.output,
      files_changed: filesChanged,
      blockers: [
        ...(currentResult.structuredResult?.blockers ?? []),
        ...(lastReviewer?.structuredResult?.blockers ?? []),
      ],
      recommended_followups: currentResult.structuredResult?.recommended_followups,
    };
  }

  return result;
}

// ---------------------------------------------------------------------------
// Shared singletons — created once per regista session
// ---------------------------------------------------------------------------

let _authStorage: any;
let _modelRegistry: any;

export function initSharedServices() {
  if (!_authStorage) {
    const agentDir = getAgentDir();
    _authStorage = AuthStorage.create(path.join(agentDir, "auth.json"));
    _modelRegistry = ModelRegistry.create(_authStorage, path.join(agentDir, "models.json"));
  }
  return { authStorage: _authStorage, modelRegistry: _modelRegistry };
}

export function disposeSharedServices() {
  _authStorage = undefined;
  _modelRegistry = undefined;
}

// ---------------------------------------------------------------------------
// Run a single agent session
// ---------------------------------------------------------------------------

async function runSingleAgentSession(
  definition: AgentDefinition,
  task: string,
  cwd: string,
  config: SessionConfig,
  signal: AbortSignal | undefined,
  onUpdate: UpdateCallback | undefined,
  options: RunAgentSessionOptions = {},
): Promise<RunResult> {
  const { authStorage, modelRegistry } = initSharedServices();
  const externalSignal = isAbortSignalLike(signal) ? signal : undefined;
  const emitUpdate = isUpdateCallback(onUpdate) ? onUpdate : undefined;

  const result: RunResult = {
    agent: definition.name,
    model: `${definition.model.provider}/${definition.model.modelId}`,
    task,
    status: "completed",
    output: "",
    usage: emptyUsage(),
    filesChanged: [],
    steerAttempted: false,
  };

  // Resolve model from the discovered runtime registry, not the bundled static
  // model list. This allows project sessions to use custom or newer model IDs
  // that appear in `/model` but are not present in the bundled pi-ai registry.
  const model = modelRegistry.find(definition.model.provider, definition.model.modelId);
  if (!model) {
    throw new Error(
      `Configured model not found in runtime registry: ${definition.model.provider}/${definition.model.modelId}`,
    );
  }

  // Create submit_result handle — the promise resolves when the agent calls the tool
  const submitHandle = createSubmitResultTool();

  // Resolve SDK builtin tools from frontmatter and bind ledger tools as custom tools.
  const builtinTools = resolveBuiltinTools(definition.tools, cwd);
  const ledgerTools = options.ledger ? createTaskTools(options.ledger, definition.name) : [];
  const customTools = [submitHandle.tool, ...ledgerTools];

  // Create an isolated resource loader that suppresses all global discovery
  // (extensions, skills, prompt templates, themes). Without this, the SDK's
  // DefaultResourceLoader auto-loads global packages (e.g. npm:pi-subagents)
  // which breaks the project contract that only regista handles distribution.
  const agentDir = getAgentDir();
  const isolatedLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager: SettingsManager.create(cwd, agentDir),
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    systemPrompt: definition.systemPrompt,
    agentsFilesOverride: () => ({ agentsFiles: [] }),
    appendSystemPromptOverride: () => [],
  });
  await isolatedLoader.reload();

  const { session } = await createAgentSession({
    model,
    thinkingLevel: definition.thinking,
    tools: builtinTools,
    customTools,
    cwd,
    sessionManager: SessionManager.inMemory(cwd),
    authStorage,
    modelRegistry,
    resourceLoader: isolatedLoader,
  });

  // ---------------------------------------------------------------------------
  // Timers and monitoring
  // ---------------------------------------------------------------------------

  let lastActivity = Date.now();
  let wallClockTimer: ReturnType<typeof setTimeout> | null = null;
  let idleTimer: ReturnType<typeof setInterval> | null = null;
  let graceTimer: ReturnType<typeof setTimeout> | null = null;
  let steered = false;
  let aborted = false;
  let lastText = "";

  const resetIdleTimer = () => {
    lastActivity = Date.now();
  };

  // Subscribe to session events for idle detection + progress
  const unsubscribe = session.subscribe((event: any) => {
    if (
      event.type === "tool_execution_start" ||
      event.type === "tool_execution_update" ||
      event.type === "tool_execution_end"
    ) {
      resetIdleTimer();
      const toolName = event.toolName || "tool";
      emitUpdate?.({
        content: [{ type: "text", text: `Running ${toolName}...` }],
        details: result,
      });
    }

    if (event.type === "message_update" && event.assistantMessageEvent?.type === "text_delta") {
      resetIdleTimer();
      lastText += event.assistantMessageEvent.delta;
    }

    // Count turns from turn_end events
    if (event.type === "turn_end") {
      result.usage.turns++;
    }
  });

  // Steer intervention — ask the agent to wrap up
  const steerAgent = async (reason: string) => {
    if (steered || aborted) return;
    steered = true;
    result.steerAttempted = true;

    emitUpdate?.({
      content: [{ type: "text", text: `Steering ${definition.name}: ${reason}` }],
      details: result,
    });

    try {
      await session.steer(
        `You have been working for a while. ${reason}. ` +
        `Please call submit_result immediately with your current progress ` +
        `(status: "partial" if incomplete, "completed" if done). ` +
        `Include a summary of what you accomplished, any files you changed, ` +
        `and any recommended_followups if another specialist should continue.`
      );
    } catch {
      // steer may fail if session is already ending — that's fine
    }

    // Start grace timer — abort if agent doesn't finish in time
    graceTimer = setTimeout(() => {
      if (!aborted) {
        aborted = true;
        emitUpdate?.({
          content: [{ type: "text", text: `Aborting ${definition.name}: grace period expired` }],
          details: result,
        });
        session.abort();
      }
    }, config.steerGraceMs);
  };

  // Start timers
  const startTimers = () => {
    // Wall-clock timeout
    wallClockTimer = setTimeout(() => {
      steerAgent(`Wall-clock timeout after ${formatElapsed(config.wallClockTimeoutMs)}`);
    }, config.wallClockTimeoutMs);

    // Idle check — poll every 10 seconds
    idleTimer = setInterval(() => {
      const idle = Date.now() - lastActivity;
      if (idle > config.idleTimeoutMs) {
        steerAgent(`Idle for ${formatElapsed(idle)} with no output`);
      }
    }, 10_000);
  };

  // Clean up all timers
  const clearTimers = () => {
    if (wallClockTimer) { clearTimeout(wallClockTimer); wallClockTimer = null; }
    if (idleTimer) { clearInterval(idleTimer); idleTimer = null; }
    if (graceTimer) { clearTimeout(graceTimer); graceTimer = null; }
  };

  // Handle external abort signal
  const onAbort = () => {
    aborted = true;
    clearTimers();
    session.abort();
  };
  if (externalSignal) {
    if (externalSignal.aborted) { onAbort(); }
    else { externalSignal.addEventListener("abort", onAbort, { once: true }); }
  }

  // ---------------------------------------------------------------------------
  // Execute
  // ---------------------------------------------------------------------------

  try {
    startTimers();
    resetIdleTimer();

    emitUpdate?.({
      content: [{ type: "text", text: `Starting ${definition.name}...` }],
      details: result,
    });

    // session.prompt() resolves when the agent finishes all turns
    await session.prompt(
      `Repository root: ${cwd}

Use this repository root as your working directory for all reads, writes, and shell commands.
Create or update files only inside this repository unless the task explicitly requires another location.
If a requested repo-local write fails, report the exact path and blocker via submit_result instead of switching to a temp or scratch path.
${options.taskId ? `
Ledger task ID: ${options.taskId}

Use submit_result to report the final outcome of this distributed task.
Use the task-management tools only to inspect related work or record follow-up tasks. Do not directly mark this distributed task complete, blocked, or canceled in the ledger.` : ""}

Task: ${task}`,
    );

    // Collect usage from session stats (the authoritative source)
    try {
      const stats = session.getSessionStats();
      result.usage.input = stats.tokens.input;
      result.usage.output = stats.tokens.output;
      result.usage.cacheRead = stats.tokens.cacheRead;
      result.usage.cacheWrite = stats.tokens.cacheWrite;
      result.usage.cost = stats.cost;
    } catch {
      // stats may not be available — usage stays at whatever turns counted
    }

    // Check if submit_result was called — use a short timeout to not block
    let structured: SubmitResultPayload | undefined;
    try {
      structured = await Promise.race([
        submitHandle.promise,
        new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 100)),
      ]);
    } catch {
      // submit_result was never called — that's fine
    }

    // Build the result
    if (structured) {
      result.structuredResult = structured;
      result.status = structured.status;
      result.output = structured.summary;
      result.filesChanged = structured.files_changed || [];
    } else {
      // Fall back to last assistant text
      result.output = lastText.trim() || "(no output)";
      result.status = aborted ? "timeout" : "completed";
    }

    if (aborted && !structured) {
      result.status = "timeout";
      result.output = lastText.trim() || "(agent timed out with no output)";
    }

  } catch (err: any) {
    result.status = externalSignal?.aborted ? "aborted" : "failed";
    result.errorMessage = err?.message || String(err);
    result.output = lastText.trim() || result.errorMessage || "(no output)";
  } finally {
    clearTimers();
    unsubscribe();
    externalSignal?.removeEventListener("abort", onAbort);

    // Always dispose the session
    try {
      session.dispose();
    } catch {
      // ignore disposal errors
    }
  }

  return result;
}

export async function runAgentSession(
  definition: AgentDefinition,
  task: string,
  cwd: string,
  config: SessionConfig,
  signal: AbortSignal | undefined,
  onUpdate: UpdateCallback | undefined,
  options: RunAgentSessionOptions = {},
): Promise<RunResult> {
  const primaryResult = await runSingleAgentSession(
    definition,
    task,
    cwd,
    config,
    signal,
    onUpdate,
    options,
  );

  if (!definition.review) {
    return primaryResult;
  }

  if (primaryResult.status === "failed" || primaryResult.status === "aborted" || primaryResult.status === "timeout") {
    return {
      ...primaryResult,
      pairReviewCycles: [],
      pairReviewOutcome: "primary_failed",
    };
  }

  const reviewDefinition: AgentDefinition = {
    ...definition,
    name: `${definition.name}/reviewer`,
    model: definition.review.model,
    tools: definition.review.tools,
    thinking: definition.review.thinking,
    systemPrompt: definition.review.systemPrompt,
    review: null,
  };

  const cycles: PairReviewCycle[] = [];
  let currentPrimary = primaryResult;

  for (let cycle = 1; cycle <= definition.review.maxRounds; cycle++) {
    const reviewerResult = await runSingleAgentSession(
      reviewDefinition,
      buildReviewerTask(task, currentPrimary, cycle),
      cwd,
      config,
      signal,
      onUpdate,
      options,
    );
    const cycleRecord: PairReviewCycle = { reviewer: reviewerResult };
    cycles.push(cycleRecord);

    if (reviewerResult.status === "completed") {
      return finalizePairReviewedResult(currentPrimary, cycles, "approved");
    }

    if (
      reviewerResult.status === "failed"
      || reviewerResult.status === "aborted"
      || reviewerResult.status === "timeout"
    ) {
      return finalizePairReviewedResult(currentPrimary, cycles, "reviewer_failed");
    }

    if (cycle >= definition.review.maxRounds) {
      return finalizePairReviewedResult(currentPrimary, cycles, "max_rounds_reached");
    }

    const revisionResult = await runSingleAgentSession(
      definition,
      buildRevisionTask(task, currentPrimary, reviewerResult, cycle),
      cwd,
      config,
      signal,
      onUpdate,
      options,
    );
    cycleRecord.revision = revisionResult;
    currentPrimary = revisionResult;

    if (
      revisionResult.status === "failed"
      || revisionResult.status === "aborted"
      || revisionResult.status === "timeout"
    ) {
      return finalizePairReviewedResult(revisionResult, cycles, "primary_failed");
    }
  }

  return finalizePairReviewedResult(currentPrimary, cycles, "max_rounds_reached");
}
