# Regista

The deep-lying playmaker for your codebase.

Regista turns [Pi](https://github.com/mariozechner/pi-coding-agent) into a team. It hands off work to specialist agents, tracks everything in a local ledger, and only pulls you in when it genuinely needs you.

Named after the football role made famous by Pirlo: reads the game, sends the ball, directs the team, keeps things moving forward.

## How It Works

You talk to Pi. Pi has a `distribute` tool provided by Regista. When work needs to go to a specialist, Pi distributes it. Each agent runs in its own isolated session with its own model, tools, and instructions. When it finishes (or gets stuck), the result comes back to Pi. Pi figures out what's next.

If an agent gets blocked, Pi reads the blocker and tries to resolve it — maybe by sending work to another agent, maybe by providing context. You only hear about it when Pi genuinely can't unblock things on its own.

Everything is tracked in a SQLite ledger. What was sent, to whom, what happened, what's still open. "Are we done?" is a query, not a guess.

**Each project gets its own agents, its own config, its own ledger.** Regista is not global — it lives inside your project directory alongside your code.

## Agent Run Limits

This part matters before you use Regista on a large task.

There's a hard cap on how many agents can run within a single job. A "root task" is the top-level job that ties everything together — every agent run that branches off from it counts toward the same limit. After this point, we'll just call it "the job."

Regista tracks this limit per job, not per chat message. That means the count follows the actual work, not when you happened to send a message.

Say the limit is `20`.

You start a job:

- Pi sends work to 3 agents in parallel
- later it sends work to 4 more
- later it runs a 2-step chain

That job has now used `9` agent runs.

If Pi keeps working on the **same job**, the next run counts against that same `9/20`.

If Pi starts a **new job**, the count starts fresh.

### What Happens At The Limit

If a job reaches its cap, Regista stops sending more agents for that job.

It does **not** silently raise the cap.
It does **not** keep sending agents after the limit.
It does **not** let the agent override the limit on its own.

Instead:

- the old job gets a `budget_exhausted` event in the ledger
- that old job stays capped
- if you want to continue, you start a **new** root task
- the new root task can point back to the old one so the audit trail stays connected

Think of it like this:

- `root_task_id`: keep using the same job
- `continue_from_root_task_id`: start a new job that explicitly continues an older one

### What Counts Toward The Limit

- one single-agent `distribute` call counts as `1`
- a parallel fan-out counts as the real number of child agents
- a chain counts as the real number of agent steps in that chain

Regista does **not** pretend 3 parallel children cost `1`. If 3 agents run, that counts as `3`.

## Continuing Work Later

When Regista runs a task, it returns:

- `Ledger task ID`
- `Ledger root task ID`

The important one is `Ledger root task ID`.

If Pi wants to keep working on the same job later, and that job is still under its cap, it passes that back as `root_task_id` on a later `distribute` call. That means:

- the new tasks are attached to the same job
- they count against the same limit
- you keep a complete record of everything that happened

If Pi does **not** pass `root_task_id`, Regista starts a new job.

If the old job has already hit its cap, Pi should **not** reuse `root_task_id`. It should start a new job with `continue_from_root_task_id`.

### Simple Rule

- same piece of ongoing work and still under cap: reuse `root_task_id`
- same piece of ongoing work but capped: use `continue_from_root_task_id`
- genuinely separate piece of work: start a new job

## Prerequisites

1. **Pi installed** — [github.com/mariozechner/pi-coding-agent](https://github.com/mariozechner/pi-coding-agent)
2. **A model registered in Pi** — Anthropic, OpenAI, or any provider Pi supports. You need at least one working model before Regista can do anything.

## Getting Started

### 1. Install Regista

```bash
npm install regista
```

### 2. Initialize Your Project

```bash
cd your-project
regista init
```

This sets up everything Regista needs inside your project:

```
your-project/
├── AGENTS.md                         # Orchestrator contract template — customize this
├── .pi/
│   ├── agents/
│   │   └── _example.md              # Example agent format — your reference
│   ├── extensions/
│   │   └── regista/
│   │       └── index.ts             # Loads Regista into Pi automatically
│   └── regista.json                 # Default config (timeouts, limits)
└── .gitignore                       # regista.db added here
```

Pi auto-discovers extensions in `.pi/extensions/`, so the next time you open Pi in this directory, Regista is loaded and the `distribute` tool is available. No extra registration step needed.

No agents exist yet — just the structure. Files prefixed with `_` are templates, not real agents.

`AGENTS.md` is scaffolded too. Keep it short: it should define the orchestrator contract for the project, not restate all project documentation. The default template gives you a generic routing policy plus placeholder project rules to customize.

### 3. Create Your Agents

Open Pi in your project directory and ask it to set up your team:

**New project:**

> "This is a brand new project. I need you to interview me — ask me what I'm building, the tech stack, the scope, and anything else you need to know. Based on my answers, set up a team of agents in .pi/agents/. Design agents around distinct skill domains — not narrow tasks. Fewer agents with deeper expertise beats many shallow ones. Follow the format in .pi/agents/_example.md as the standard."

**Existing project:**

> "Review this project and set up a team of agents for it. Design agents around distinct skill domains — not narrow tasks. Fewer agents with deeper expertise beats many shallow ones. Follow the format in .pi/agents/_example.md as the standard."

Pi will create the agent markdown files with the right models, tools, and prompts.

### 4. Use It

That's it. From now on, every time you open Pi in this project:

1. Pi starts a session and loads Regista
2. Regista reads your config and scans `.pi/agents/` for available agents
3. Before Pi responds to you, Regista tells Pi what agents are available and what they do
4. When Pi decides work should go to a specialist, it calls `distribute` on its own
5. The agent runs in an isolated session, and the result comes back to Pi
6. Everything gets logged to the ledger

You don't need to say "use distribute" — Pi knows about the team automatically (that's what `autoInject: true` does in your config). Just talk to Pi normally.

Regista also injects a default distribution policy. By default (`distributionStyle: "balanced"`), Pi is told to break multi-step work into small bounded tasks, prefer `parallel` for independent work, and prefer `chain` when one specialist needs another specialist's output.

```
You: "Add retry logic to the API client and write tests for it"

Pi distributes:
  → developer: "Add retry logic to api/client.ts..."
  → qa: "Write tests for the new retry logic..."

Both work in parallel. Results come back. Pi reports to you.
```

Leaf specialists still do not redistribute work themselves. If a specialist concludes that another specialist should continue, it should return that through `submit_result` as a structured follow-up recommendation, and Pi remains responsible for the next handoff.

If you'd rather control distribution yourself, set `autoInject` to `false` in `.pi/regista.json`. The `distribute` tool stays available — you just have to tell Pi when to use it.

### Continuing The Same Job

Later, if Pi wants to continue the same job, it should call `distribute` with the earlier root id:

```json
{
  "agent": "developer",
  "task": "Address the blocker found in the previous pass",
  "root_task_id": "abc123..."
}
```

If Pi wants to attach a new child task under a specific existing task, it can also pass:

```json
{
  "agent": "qa",
  "task": "Verify the fix and report regressions",
  "root_task_id": "abc123...",
  "parent_task_id": "def456..."
}
```

Use `parent_task_id` only when the child relationship matters in the ledger. Most of the time, reusing `root_task_id` is enough.

### Continuing After A Hard Stop

If the old job hit its cap, start a brand new root task and link it back to the old one:

```json
{
  "agent": "developer",
  "task": "Continue the remaining work from the capped job",
  "continue_from_root_task_id": "abc123...",
  "continuation_reason": "Original job hit the 20-run cap"
}
```

That gives you:

- a fresh limit on the new job
- a link back to the old job in the ledger
- a complete audit trail without reopening the old job

## Agent Design

Agents are markdown files in `.pi/agents/` with YAML frontmatter:

```markdown
---
name: developer
description: Implements features and fixes bugs
model: anthropic/claude-sonnet-4-6
tools: read, write, edit, bash, grep, find
thinking: medium
---

You are a developer agent. You implement code changes,
fix bugs, and add features. Write clean, working code.
```

**Frontmatter fields:**

- **name** — identifier, matches the filename
- **description** — Pi reads this to decide which agent gets which task
- **model** — which LLM runs this agent (must be registered in Pi)
- **review_model** — optional second model for bounded pair review on this role
- **max_review_rounds** — optional cap for reviewer revision loops; default `1`
- **tools** — exactly which tools this agent can use. No more, no less.
- **thinking** — reasoning level: off, minimal, low, medium, high, xhigh

The body is the system prompt — project-specific context, conventions, instructions.

**Design principle:** build agents around distinct skill domains, not narrow tasks. A developer agent can handle both writing features and fixing bugs. You don't need separate agents for each. The specialization lives in the system prompt, not in the number of agents. 3-6 agents is the sweet spot for most projects.

**Adding agents:** create a new `.md` file in `.pi/agents/`. Regista discovers agents by scanning that directory.

**Removing agents:** delete the file.

## Pair Review

Regista can run a bounded two-model workflow for any specialist role without duplicating agent files. Add `review_model` to an agent's frontmatter to enable it.

```markdown
---
name: developer
description: Implements features and fixes bugs
model: openai/gpt-5.4
review_model: anthropic/claude-opus-4-6
max_review_rounds: 1
tools: read, write, edit, bash, grep, find
thinking: medium
---
```

How it works:

- the primary model does the work
- the reviewer model checks for material issues only
- if the reviewer finds material issues, the primary gets a bounded revision pass
- review stops when the work is approved or the round cap is reached

This is intentionally not an open-ended loop. Regista treats pair review as a bounded check, not a perfection chase.

## AGENTS.md Template

Regista scaffolds a root `AGENTS.md` file on `regista init`. This file is optional for basic use, but strongly recommended if you want consistent orchestration behavior across projects.

Keep it generic. The goal is to define:

- what the orchestrator should and should not do itself
- when to use single-agent, chain, and parallel distribution
- how follow-up routing should work after distributed results
- a short `Project Rules` section for repo-specific routing constraints

The scaffolded template includes generic example rules:

- use the project's supported query or diagnostic tooling instead of ad-hoc access when such tooling exists
- after code changes, always route to QA
- design, architecture, or interface-contract changes should go through the relevant specialist first

## When You Get Involved

Most of the time, you don't. Regista manages the game. But sometimes an agent hits a blocker that Regista can't resolve on its own:

- A product decision only you can make
- Credentials or access it doesn't have
- An ambiguous requirement that needs clarification

That's when Regista escalates to you. Not before.

## Configuration

`.pi/regista.json` controls runtime behavior per project:

```json
{
  "wallClockTimeoutMs": 900000,    // 15 minutes
  "idleTimeoutMs": 180000,         // 3 minutes
  "steerGraceMs": 60000,           // 60 seconds
  "maxDistributionsPerRootTask": 20,
  "autoInject": true,
  "distributionStyle": "balanced",
  "agentTimeouts": {
    "architect": { "wallClockTimeoutMs": 600000 }
  }
}
```

| Setting | Default | What it does |
|---|---|---|
| `wallClockTimeoutMs` | 15 min | Max time any agent can run |
| `idleTimeoutMs` | 3 min | Kill if no output for this long |
| `steerGraceMs` | 60s | How long an agent gets to finish up after hitting its time limit |
| `maxDistributionsPerRootTask` | 20 | Hard cap on agent runs within a single job |
| `autoInject` | `true` | Regista automatically tells Pi about your agents at the start of every turn, so Pi uses `distribute` on its own without you having to ask. Set to `false` if you want to control when Pi distributes — the `distribute` tool stays available either way, you just have to tell Pi to use it yourself. |
| `distributionStyle` | `"balanced"` | How strongly Regista pushes Pi to decompose work before distributing. `light` splits only when boundaries are obvious. `balanced` prefers a few bounded tasks for multi-step work. `aggressive` strongly favors small specialist tasks and parallel fan-out when safe. Regista still accepts the legacy `delegationStyle` key for compatibility. |
| `agentTimeouts` | `{}` | Per-agent timeout overrides |

## The Ledger

`regista.db` is a local SQLite database created automatically the first time Regista sends work to an agent. Regista logs every step as it happens. It tracks:

- **tasks** — every task sent to an agent, including chain parents and chain steps
- **task_events** — append-only log of what happened and when

Each `distribute` call writes to the ledger as it runs. Single-agent runs, parallel runs, chain parents, and chain steps all get recorded as they happen.

The ledger also records:

- when a job hits its budget cap (`budget_exhausted`)
- when a new root task continues an older root task (`continued`)

When Regista returns a `Ledger root task ID`, you can:

- pass it back as `root_task_id` to continue the same uncapped job
- pass it as `continue_from_root_task_id` to start a new job that continues the old one

Check the ledger from the command line:

```bash
regista status
```

The ledger stays in `.pi/regista.db`, never leaves your machine, and `.pi/regista.db*` is gitignored.

## What Lives Where

| What | Where | Committed to git? |
|---|---|---|
| Regista package | `node_modules/regista` in your project | No |
| Extension loader | `.pi/extensions/regista/index.ts` in your project | Yes |
| Agent definitions | `.pi/agents/` in your project | Yes |
| Config | `.pi/regista.json` in your project | Yes |
| Example agent | `.pi/agents/_example.md` in your project | Yes |
| Task ledger | `.pi/regista.db` in your project | No (gitignored) |

## License

MIT
