export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
export type DelegationStyle = "light" | "balanced" | "aggressive";

export interface AgentDefinition {
  name: string;
  description: string;
  model: { provider: string; modelId: string };
  tools: string[];
  skill: string | null;
  thinking: ThinkingLevel;
  systemPrompt: string;
}

export interface ChainStep {
  agent: string;
  output: string | null;
  reads: string | null;
  taskTemplate: string;
}

export interface ChainDefinition {
  name: string;
  description: string;
  steps: ChainStep[];
}

export interface SubmitResultPayload {
  status: "completed" | "failed" | "partial";
  summary: string;
  files_changed?: string[];
  blockers?: string[];
  recommended_followups?: Array<{
    agent: string;
    reason: string;
    task?: string;
  }>;
}

export interface UsageStats {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  contextTokens: number;
  turns: number;
}

export interface SessionConfig {
  wallClockTimeoutMs: number;
  idleTimeoutMs: number;
  steerGraceMs: number;
}

export interface RunResult {
  agent: string;
  model: string;
  task: string;
  status: "completed" | "failed" | "partial" | "timeout" | "aborted";
  output: string;
  structuredResult?: SubmitResultPayload;
  usage: UsageStats;
  filesChanged: string[];
  taskId?: string;
  rootTaskId?: string;
  continuedFromRootTaskId?: string;
  errorMessage?: string;
  steerAttempted: boolean;
}

export interface ChainResult {
  chainName: string;
  steps: RunResult[];
  aggregateUsage: UsageStats;
  success: boolean;
}

export interface OrchestratorConfig {
  wallClockTimeoutMs: number;
  idleTimeoutMs: number;
  steerGraceMs: number;
  maxDistributionsPerSession: number;
  maxDistributionsPerRootTask?: number;
  autoInject?: boolean;
  delegationStyle?: DelegationStyle;
  agentTimeouts?: Record<string, { wallClockTimeoutMs?: number; idleTimeoutMs?: number }>;
}

export const DEFAULT_CONFIG: OrchestratorConfig = {
  wallClockTimeoutMs: 15 * 60 * 1000,
  idleTimeoutMs: 3 * 60 * 1000,
  steerGraceMs: 60 * 1000,
  maxDistributionsPerSession: 20,
  maxDistributionsPerRootTask: 20,
  autoInject: true,
  delegationStyle: "balanced",
  agentTimeouts: {},
};
