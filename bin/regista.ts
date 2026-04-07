#!/usr/bin/env node
/**
 * regista — CLI for initializing and managing the Regista orchestration system.
 *
 * Commands:
 *   init    — Scaffold .pi/ directory with config and empty agents folder
 *   status  — Show open tasks from regista.db
 */

import * as fs from "node:fs";
import * as path from "node:path";

// ---------------------------------------------------------------------------
// Default regista.json config
// ---------------------------------------------------------------------------

const DEFAULT_CONFIG = {
  wallClockTimeoutMs: 900000,
  idleTimeoutMs: 180000,
  steerGraceMs: 60000,
  maxDistributionsPerSession: 20,
  maxDistributionsPerRootTask: 20,
  autoInject: true,
  distributionStyle: "balanced",
  delegationStyle: "balanced",
  agentTimeouts: {},
};

const AGENTS_TEMPLATE = `# AGENTS.md — Orchestrator Directives

> Loaded automatically as project context.

## Core Identity

You are the **Orchestrator** for this project.

Do not do specialist work yourself when a matching specialist exists. Route specialist work through Regista.

## Active Delegation System

This project uses **Regista** as its orchestration layer.

Use the active Regista distribution tool for specialist work.
Do not invent a second distribution mechanism.

Project agents live under [\`.pi/agents\`](./.pi/agents).

## Routing Rules

1. Classify the task from the request itself.
2. For single-domain work, route one specialist.
3. For multi-step dependent work, use chain mode.
4. For independent work items, use parallel mode.
5. Include full context in every handoff: paths, constraints, prior decisions, expected output, and validation commands.

## Mandatory Distribution

- Do not run non-trivial diagnosis, implementation, testing, or research yourself when a matching specialist exists.
- The orchestrator may do only lightweight triage itself: read the request, inspect distributed outputs, inspect agent definitions, and choose the next specialist.
- If the work needs more than one command, more than one subsystem, or any root-cause analysis, distribute it first.

## Post-Result Routing Loop

After every distributed result:
1. Review the result yourself.
2. Decide whether the user's goal is complete.
3. If the next specialist is clear, distribute immediately.
4. Ask the user only for real product decisions or unresolved ambiguity.

The orchestrator owns follow-up routing.

## Runtime Contract

- Specialists do not distribute.
- Specialists may recommend follow-up specialists in their result.
- Keep specialist tasks bounded and artifact-driven.
- No background jobs or long-lived shells inside specialist runs.

## Project Rules

Replace these examples with project-specific rules:

- Use the project's supported query, database, or diagnostic tooling instead of ad-hoc access when such tooling exists.
- After code changes, always route to QA.
- Design, architecture, or interface-contract changes should go through the relevant design or architecture specialist first.
`;

// ---------------------------------------------------------------------------
// init command
// ---------------------------------------------------------------------------

function cmdInit(): void {
  const root = process.cwd();
  const created: string[] = [];

  // Ensure .pi/ and .pi/agents/
  const piDir = path.join(root, ".pi");
  const agentsDir = path.join(piDir, "agents");

  if (!fs.existsSync(piDir)) {
    fs.mkdirSync(piDir, { recursive: true });
    created.push(".pi/");
  }
  if (!fs.existsSync(agentsDir)) {
    fs.mkdirSync(agentsDir, { recursive: true });
    created.push(".pi/agents/");
  }

  const agentsFilePath = path.join(root, "AGENTS.md");
  if (!fs.existsSync(agentsFilePath)) {
    fs.writeFileSync(agentsFilePath, AGENTS_TEMPLATE + "\n");
    created.push("AGENTS.md");
  }

  // regista.json
  const configPath = path.join(piDir, "regista.json");
  if (!fs.existsSync(configPath)) {
    fs.writeFileSync(configPath, JSON.stringify(DEFAULT_CONFIG, null, 2) + "\n");
    created.push(".pi/regista.json");
  }

  // Create example agent file
  const examplePath = path.join(agentsDir, "_example.md");
  if (!fs.existsSync(examplePath)) {
    fs.writeFileSync(examplePath, `---
name: example
description: Short description of what this agent does
model: anthropic/claude-sonnet-4-6
# Optional pair-review model:
# review_model: provider/another-model-id
# max_review_rounds: 1
tools: read, write, edit, bash, grep, find
thinking: medium
---

You are an agent working on this project.

## Responsibilities

- Describe what this agent is responsible for

## Guidelines

- Focus on your assigned task only
- Use submit_result when done with status, summary, and files changed
- If blocked, submit with status "failed" and describe the blocker
`);
    created.push(".pi/agents/_example.md");
  }

  // Register as a project-local Pi extension
  const extensionDir = path.join(piDir, "extensions", "regista");
  const extensionShim = path.join(extensionDir, "index.ts");
  if (!fs.existsSync(extensionShim)) {
    fs.mkdirSync(extensionDir, { recursive: true });
    fs.writeFileSync(extensionShim, `export { default } from "regista";\n`);
    created.push(".pi/extensions/regista/index.ts");
  }

  // Add regista.db to .gitignore
  const gitignorePath = path.join(root, ".gitignore");
  const ledgerIgnoreEntries = [".pi/regista.db", ".pi/regista.db-shm", ".pi/regista.db-wal"];
  if (fs.existsSync(gitignorePath)) {
    const content = fs.readFileSync(gitignorePath, "utf-8");
    const missingEntries = ledgerIgnoreEntries.filter((entry) => !content.includes(entry));
    if (missingEntries.length > 0) {
      fs.appendFileSync(gitignorePath, `\n${missingEntries.join("\n")}\n`);
      created.push(".gitignore (appended Regista ledger entries)");
    }
  } else {
    fs.writeFileSync(gitignorePath, `${ledgerIgnoreEntries.join("\n")}\n`);
    created.push(".gitignore");
  }

  // Summary
  console.log();
  if (created.length > 0) {
    console.log("  Created:");
    for (const item of created) {
      console.log(`    ✓ ${item}`);
    }
  } else {
    console.log("  Already initialized — nothing to create.");
  }

  console.log();
  console.log("  ✓ Regista initialized.");
  console.log();
  console.log("  Next step: open Pi in this directory and use one of these prompts:");
  console.log();
  console.log("  New project:");
  console.log();
  console.log('    "This is a brand new project. I need you to interview me —');
  console.log('     ask me what I\'m building, the tech stack, the scope, and');
  console.log('     anything else you need to know. Based on my answers, set');
  console.log('     up a team of agents in .pi/agents/. Design agents around');
  console.log('     distinct skill domains — not narrow tasks. Fewer agents');
  console.log('     with deeper expertise beats many shallow ones. Follow the');
  console.log('     format in .pi/agents/_example.md as the standard."');
  console.log();
  console.log("  Existing project:");
  console.log();
  console.log('    "Review this project and set up a team of agents for it.');
  console.log('     Design agents around distinct skill domains — not narrow');
  console.log('     tasks. Fewer agents with deeper expertise beats many');
  console.log('     shallow ones. Follow the format in .pi/agents/_example.md');
  console.log('     as the standard."');
  console.log();
}

// ---------------------------------------------------------------------------
// status command
// ---------------------------------------------------------------------------

async function cmdStatus(): Promise<void> {
  let Database: any;
  try {
    Database = (await import("better-sqlite3")).default;
  } catch {
    console.error("better-sqlite3 not installed. Run: npm install better-sqlite3");
    process.exit(1);
  }

  const dbPath = path.join(process.cwd(), ".pi", "regista.db");
  if (!fs.existsSync(dbPath)) {
    console.log("No tasks yet. The ledger is created when Regista first distributes work.");
    process.exit(0);
  }

  const db = new Database(dbPath);

  const rows = db
    .prepare(
      `SELECT status, COUNT(*) as count
       FROM tasks
       GROUP BY status
       ORDER BY CASE status
         WHEN 'in_progress' THEN 1
         WHEN 'blocked' THEN 2
         WHEN 'pending' THEN 3
         WHEN 'completed' THEN 4
         ELSE 5
       END`,
    )
    .all() as { status: string; count: number }[];

  if (rows.length === 0) {
    console.log("No tasks found.");
    return;
  }

  console.log("\n  Status        Count");
  console.log("  ─────────────────────");
  for (const row of rows) {
    console.log(`  ${row.status.padEnd(14)} ${row.count}`);
  }
  console.log();

  const openTasks = db
    .prepare(
      `SELECT id, title, status, agent, priority
       FROM tasks
       WHERE status IN ('pending', 'in_progress', 'blocked')
       ORDER BY priority ASC, created_at ASC`,
    )
    .all() as { id: string; title: string; status: string; agent: string | null; priority: number }[];

  if (openTasks.length > 0) {
    console.log("  Open tasks:");
    console.log("  ─────────────────────────────────────────────────────");
    for (const t of openTasks) {
      const agent = t.agent ? ` [${t.agent}]` : "";
      const prio = `P${t.priority}`;
      console.log(`  ${t.id.slice(0, 8)}  ${prio}  ${t.status.padEnd(12)} ${t.title}${agent}`);
    }
    console.log();
  }

  db.close();
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

const command = process.argv[2];

switch (command) {
  case "init":
    cmdInit();
    break;
  case "status":
    cmdStatus();
    break;
  default:
    console.log("Usage: regista <command>");
    console.log("");
    console.log("Commands:");
    console.log("  init     Initialize Regista in this project");
    console.log("  status   Show open tasks from the ledger");
    process.exit(command ? 1 : 0);
}
