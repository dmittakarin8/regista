/**
 * Parses agent definition files (.pi/agents/*.md) and chain definitions
 * (.pi/agents/*.chain.md), assembling composite system prompts with skill
 * content and distribution guardrails.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import yaml from "js-yaml";
import type { AgentDefinition, ChainDefinition, ChainStep, ThinkingLevel } from "./types.js";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const DISTRIBUTION_GUARDRAILS = `

---

## Distribution Guardrails

- You are a specialist. Do NOT distribute work to other agents.
- When your task is complete, call the \`submit_result\` tool with your status, summary, and list of files changed.
- If you are blocked or cannot complete the task, call \`submit_result\` with status "failed" and describe the blocker.
- If another specialist should likely continue the work, include \`recommended_followups\` in \`submit_result\` with the agent name, the reason, and a suggested next task when you can.
- Do not start background jobs, watch commands, or long-lived shells.
- Use the distributed repository working directory for all reads, writes, and shell commands.
- Write artifacts only inside the repository working tree unless the task explicitly says otherwise.
- Use repo-relative paths or absolute paths rooted in the repository, never temporary scratch paths.
- Do not ask the user what should happen next. Return findings, artifacts, blockers, or recommended follow-ups only; Regista decides routing.
- Write your output artifact and stop.`;

const DEFAULT_THINKING: ThinkingLevel = "medium";

// ---------------------------------------------------------------------------
// Internal Helpers
// ---------------------------------------------------------------------------

interface Frontmatter {
  name?: string;
  description?: string;
  model?: string;
  tools?: string;
  skill?: string;
  thinking?: string;
  extensions?: string;
  defaultProgress?: boolean;
}

function parseModelSpec(spec: string): { provider: string; modelId: string } {
  const slashIndex = spec.indexOf("/");
  if (slashIndex === -1) {
    throw new Error(`Invalid model spec "${spec}": expected "provider/model-id"`);
  }
  return {
    provider: spec.slice(0, slashIndex),
    modelId: spec.slice(slashIndex + 1),
  };
}

function parseFrontmatter(content: string): { frontmatter: Frontmatter; body: string } {
  const match = content.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  if (!match) {
    return { frontmatter: {}, body: content };
  }
  const frontmatter = yaml.load(match[1]) as Frontmatter;
  return { frontmatter, body: match[2].trim() };
}

function loadSkillContent(cwd: string, skillName: string, agentName: string): string {
  // Try skill SKILL.md first
  const skillPath = path.join(cwd, ".pi", "skills", skillName, "SKILL.md");
  if (fs.existsSync(skillPath)) {
    return fs.readFileSync(skillPath, "utf-8");
  }

  // Fall back to legacy expertise file
  const expertisePath = path.join(cwd, ".pi", "expertise", `${agentName}_expert.md`);
  if (fs.existsSync(expertisePath)) {
    return fs.readFileSync(expertisePath, "utf-8");
  }

  return "";
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export function loadAgentDefinition(cwd: string, agentName: string): AgentDefinition {
  const agentDir = path.join(cwd, ".pi", "agents");
  const filePath = path.join(agentDir, `${agentName}.md`);

  if (!fs.existsSync(filePath)) {
    throw new Error(`Agent definition not found: ${filePath}`);
  }

  const content = fs.readFileSync(filePath, "utf-8");
  const { frontmatter, body } = parseFrontmatter(content);

  if (!frontmatter.name) {
    throw new Error(`Agent file ${filePath} missing required frontmatter field: name`);
  }
  if (!frontmatter.model) {
    throw new Error(`Agent file ${filePath} missing required frontmatter field: model`);
  }
  if (!frontmatter.description) {
    throw new Error(`Agent file ${filePath} missing required frontmatter field: description`);
  }

  const model = parseModelSpec(frontmatter.model);

  const tools = frontmatter.tools
    ? frontmatter.tools.split(",").map((t) => t.trim()).filter(Boolean)
    : ["read", "write", "edit", "bash"];

  const thinking = (frontmatter.thinking as ThinkingLevel) || DEFAULT_THINKING;

  const skill = frontmatter.skill || null;

  // Assemble composite system prompt
  let systemPrompt = body;

  // Append skill/expertise content
  if (skill) {
    const skillContent = loadSkillContent(cwd, skill, agentName);
    if (skillContent) {
      systemPrompt += `\n\n---\n\n${skillContent}`;
    }
  }

  // Append distribution guardrails
  systemPrompt += DISTRIBUTION_GUARDRAILS;

  return {
    name: frontmatter.name,
    description: frontmatter.description,
    model,
    tools,
    skill,
    thinking,
    systemPrompt,
  };
}

export function listAgentNames(cwd: string): string[] {
  const agentDir = path.join(cwd, ".pi", "agents");
  if (!fs.existsSync(agentDir)) return [];

  return fs.readdirSync(agentDir)
    .filter((f) => f.endsWith(".md") && !f.endsWith(".chain.md") && !f.startsWith("_"))
    .map((f) => f.replace(/\.md$/, ""))
    .sort();
}

export function loadChainDefinition(cwd: string, chainName: string): ChainDefinition {
  const agentDir = path.join(cwd, ".pi", "agents");
  const filePath = path.join(agentDir, `${chainName}.chain.md`);

  if (!fs.existsSync(filePath)) {
    throw new Error(`Chain definition not found: ${filePath}`);
  }

  const content = fs.readFileSync(filePath, "utf-8");
  const { frontmatter, body } = parseFrontmatter(content);

  // Parse steps from ## headers
  const steps: ChainStep[] = [];
  const sections = body.split(/^## /m).filter(Boolean);

  for (const section of sections) {
    const lines = section.trim().split("\n");
    const agentName = lines[0].trim();

    let output: string | null = null;
    let reads: string | null = null;
    const taskLines: string[] = [];

    for (let i = 1; i < lines.length; i++) {
      const line = lines[i].trim();
      if (line.startsWith("output:")) {
        output = line.slice("output:".length).trim();
      } else if (line.startsWith("reads:")) {
        reads = line.slice("reads:".length).trim();
      } else if (line) {
        taskLines.push(lines[i]); // preserve original indentation
      }
    }

    steps.push({
      agent: agentName,
      output,
      reads,
      taskTemplate: taskLines.join("\n").trim(),
    });
  }

  return {
    name: chainName,
    description: (frontmatter as any)?.description || "",
    steps,
  };
}

export function listChainNames(cwd: string): string[] {
  const agentDir = path.join(cwd, ".pi", "agents");
  if (!fs.existsSync(agentDir)) return [];

  return fs.readdirSync(agentDir)
    .filter((f) => f.endsWith(".chain.md"))
    .map((f) => f.replace(/\.chain\.md$/, ""))
    .sort();
}
