/**
 * chain-executor — Sequential agent handoff with artifact passing.
 *
 * Reads chain definitions (architect -> developer -> qa), executes steps
 * sequentially, substitutes {task} and {previous} in task templates,
 * and short-circuits on step failure.
 */

import * as fs from "node:fs";
import * as path from "node:path";

import type { ChainDefinition, ChainResult, RunResult, SessionConfig, UsageStats } from "./types.js";
import { loadChainDefinition, loadAgentDefinition } from "./agent-loader.js";
import {
  runAgentSession,
  type RunAgentSessionOptions,
  type UpdateCallback,
} from "./session-runner.js";

export type ConfigResolver = (agentName: string) => SessionConfig;

export interface ChainStepContext {
  chainName: string;
  stepIndex: number;
  totalSteps: number;
  step: ChainDefinition["steps"][number];
  task: string;
}

export interface ChainExecutionHooks {
  beforeStep?: (context: ChainStepContext) => Promise<RunAgentSessionOptions | void> | RunAgentSessionOptions | void;
  afterStep?: (context: ChainStepContext & { result: RunResult }) => Promise<void> | void;
}

function isUpdateCallback(value: unknown): value is UpdateCallback {
  return typeof value === "function";
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function emptyUsage(): UsageStats {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 };
}

function aggregateUsage(steps: RunResult[]): UsageStats {
  const total = emptyUsage();
  for (const step of steps) {
    total.input += step.usage.input;
    total.output += step.usage.output;
    total.cacheRead += step.usage.cacheRead;
    total.cacheWrite += step.usage.cacheWrite;
    total.cost += step.usage.cost;
    total.contextTokens = Math.max(total.contextTokens, step.usage.contextTokens);
    total.turns += step.usage.turns;
  }
  return total;
}

// ---------------------------------------------------------------------------
// Execute a chain
// ---------------------------------------------------------------------------

export async function executeChain(
  chainName: string,
  task: string,
  cwd: string,
  getConfig: ConfigResolver,
  signal: AbortSignal | undefined,
  onUpdate: UpdateCallback | undefined,
  hooks: ChainExecutionHooks = {},
): Promise<ChainResult> {
  const chain = loadChainDefinition(cwd, chainName);
  const steps: RunResult[] = [];
  let previousOutput = "";
  const emitUpdate = isUpdateCallback(onUpdate) ? onUpdate : undefined;

  for (let i = 0; i < chain.steps.length; i++) {
    const step = chain.steps[i];

    // Check for abort between steps
    if (signal?.aborted) {
      return {
        chainName,
        steps,
        aggregateUsage: aggregateUsage(steps),
        success: false,
      };
    }

    // Build the task from template with substitutions
    let stepTask = step.taskTemplate
      .replace(/\{task\}/g, task)
      .replace(/\{previous\}/g, previousOutput);

    // If the step reads an artifact file, prepend instructions to read it
    if (step.reads) {
      const artifactPath = path.resolve(cwd, step.reads);
      if (fs.existsSync(artifactPath)) {
        const artifactContent = fs.readFileSync(artifactPath, "utf-8");
        stepTask = `Context from previous step (${step.reads}):\n\n${artifactContent}\n\n---\n\n${stepTask}`;
      }
    }

    emitUpdate?.({
      content: [{ type: "text", text: `Chain ${chainName}: step ${i + 1}/${chain.steps.length} — ${step.agent}` }],
      details: {},
    });

    const stepContext: ChainStepContext = {
      chainName,
      stepIndex: i,
      totalSteps: chain.steps.length,
      step,
      task: stepTask,
    };
    const runOptions = await hooks.beforeStep?.(stepContext) ?? {};

    // Load agent definition and run with that agent's timeout config
    const agentDef = loadAgentDefinition(cwd, step.agent);
    const stepConfig = getConfig(step.agent);
    const stepResult = await runAgentSession(
      agentDef,
      stepTask,
      cwd,
      stepConfig,
      signal,
      emitUpdate,
      runOptions,
    );
    await hooks.afterStep?.({ ...stepContext, result: stepResult });

    steps.push(stepResult);

    // Capture output for next step's {previous} substitution
    previousOutput = stepResult.structuredResult?.summary || stepResult.output;

    // Short-circuit on failure
    if (stepResult.status === "failed" || stepResult.status === "aborted") {
      return {
        chainName,
        steps,
        aggregateUsage: aggregateUsage(steps),
        success: false,
      };
    }

    // If step has an output artifact, check it was written
    if (step.output) {
      const outputPath = path.resolve(cwd, step.output);
      if (fs.existsSync(outputPath)) {
        // Read the artifact for passing to next step if needed
        previousOutput = fs.readFileSync(outputPath, "utf-8");
      }
    }
  }

  return {
    chainName,
    steps,
    aggregateUsage: aggregateUsage(steps),
    success: true,
  };
}
