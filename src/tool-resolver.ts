import {
  createCodingTools,
  createReadOnlyTools,
} from "@mariozechner/pi-coding-agent";

const FRONTMATTER_TO_SDK: Record<string, string> = {
  read: "read",
  write: "write",
  edit: "edit",
  bash: "bash",
  grep: "grep",
  find: "find",
  ls: "ls",
};

export function resolveBuiltinTools(
  toolNames: string[],
  cwd: string,
): any[] {
  const toolMap = new Map<string, any>();
  for (const tool of [...createReadOnlyTools(cwd), ...createCodingTools(cwd)]) {
    const name = (tool as any).name ?? (tool as any).definition?.name;
    if (name) toolMap.set(name, tool);
  }
  const requested = [...new Set(
    toolNames
      .map((t) => FRONTMATTER_TO_SDK[t.trim()] ?? t.trim())
      .filter(Boolean),
  )];
  const missing = requested.filter((name) => !toolMap.has(name));
  if (missing.length > 0) {
    throw new Error(`Unknown or unavailable tools: ${missing.join(", ")}`);
  }
  return requested
    .map((name) => toolMap.get(name))
    .filter(Boolean);
}
