import fs from "node:fs";
import path from "node:path";
import { GIT_IDENTITY_EMAIL, GIT_IDENTITY_NAME } from "./git.js";

export const DEFAULT_BRANCH_RULE = `# Default branch

Work on the repository default branch. That branch is \`main\`, or \`master\` when \`master\` is the default. Do not create a branch. Do not open a pull request.

Commit on that branch. Push to \`origin\` as soon as the change works.

Every commit and merge is authored and committed by ${GIT_IDENTITY_NAME} <${GIT_IDENTITY_EMAIL}>. Do not set another author or committer. Do not change git user.name or user.email.
`;

export const PULL_BEFORE_WORK_RULE = `# Pull before work

Before starting any work, pull the latest changes from origin so this agent and session are on the current default branch.

Stay on \`main\`, or \`master\` when \`master\` is the default. Fetch origin, then fast-forward with \`git pull --ff-only\`. Do this at the start of the session and again before each later piece of work.

If the pull cannot fast-forward, or local changes block it, stop and report that. Do not discard local work, force-push, reset, or rewrite history to make the pull succeed.
`;

export const AGENT_RULES = `${DEFAULT_BRANCH_RULE}\n${PULL_BEFORE_WORK_RULE}`;

export function ensureAgentConfigs(home = process.env.HOME || "/home/gik"): void {
  const grokRules = path.join(home, ".grok", "rules");
  fs.mkdirSync(grokRules, { recursive: true });
  fs.writeFileSync(path.join(grokRules, "default-branch.md"), DEFAULT_BRANCH_RULE);
  fs.writeFileSync(path.join(grokRules, "pull-before-work.md"), PULL_BEFORE_WORK_RULE);

  const opencodeDir = path.join(home, ".config", "opencode");
  fs.mkdirSync(opencodeDir, { recursive: true });
  const agentsPath = path.join(opencodeDir, "AGENTS.md");
  fs.writeFileSync(agentsPath, AGENT_RULES);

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

const MANTLE_MODELS = {
  "moonshot.kimi-k3": { name: "Kimi K3 - 1M Context (Mantle)" },
  "qwen.qwen3-coder-480b-a35b-instruct": { name: "Qwen3 Coder 480B (Mantle)" },
  "deepseek.v3.2": { name: "DeepSeek V3.2 (Mantle)" },
};

/** Point OpenCode at the same Bedrock Mantle provider used in the local OpenCode config. */
export function configureOpenCode(options: { region: string; model: string }, home = process.env.HOME || "/home/gik"): void {
  const region = /^[a-z]{2}-[a-z]+-\d+$/.test(options.region) ? options.region : "us-east-2";
  const opencodeDir = path.join(home, ".config", "opencode");
  fs.mkdirSync(opencodeDir, { recursive: true });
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
  const providers = parsed.provider && typeof parsed.provider === "object" && !Array.isArray(parsed.provider)
    ? (parsed.provider as Record<string, unknown>)
    : {};
  delete providers["bedrock-runtime"];
  providers["bedrock-mantle-oss"] = {
    npm: "@ai-sdk/openai-compatible",
    name: "Amazon Bedrock Mantle (OSS)",
    options: {
      baseURL: `https://bedrock-mantle.${region}.api.aws/v1`,
      apiKey: "{env:AWS_BEARER_TOKEN_BEDROCK}",
    },
    models: MANTLE_MODELS,
  };
  parsed.provider = providers;
  parsed.model = options.model;
  if (typeof parsed.$schema !== "string") parsed.$schema = "https://opencode.ai/config.json";
  fs.writeFileSync(configPath, `${JSON.stringify(parsed, null, 2)}\n`);
}
