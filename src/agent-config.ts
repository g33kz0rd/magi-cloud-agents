import fs from "node:fs";
import path from "node:path";

export const DEFAULT_BRANCH_RULE = `# Default branch

Work on the repository default branch. That branch is \`main\`, or \`master\` when \`master\` is the default. Do not create a branch. Do not open a pull request.

Commit on that branch. Push to \`origin\` as soon as the change works.
`;

export function ensureAgentConfigs(home = process.env.HOME || "/home/gik"): void {
  const grokRules = path.join(home, ".grok", "rules");
  fs.mkdirSync(grokRules, { recursive: true });
  fs.writeFileSync(path.join(grokRules, "default-branch.md"), DEFAULT_BRANCH_RULE);

  const opencodeDir = path.join(home, ".config", "opencode");
  fs.mkdirSync(opencodeDir, { recursive: true });
  const agentsPath = path.join(opencodeDir, "AGENTS.md");
  fs.writeFileSync(agentsPath, DEFAULT_BRANCH_RULE);

  const configPath = path.join(opencodeDir, "opencode.json");
  let parsed: Record<string, unknown> = {};
  if (fs.existsSync(configPath)) {
    try {
      const value = JSON.parse(fs.readFileSync(configPath, "utf8")) as unknown;
      if (value && typeof value === "object" && !Array.isArray(value)) parsed = value as Record<string, unknown>;
    } catch {
      return;
    }
  }
  const instructions = Array.isArray(parsed.instructions)
    ? parsed.instructions.filter((item): item is string => typeof item === "string")
    : [];
  if (!instructions.includes(agentsPath)) instructions.push(agentsPath);
  parsed.instructions = instructions;
  if (typeof parsed.$schema !== "string") parsed.$schema = "https://opencode.ai/config.json";
  fs.writeFileSync(configPath, `${JSON.stringify(parsed, null, 2)}\n`);
}
