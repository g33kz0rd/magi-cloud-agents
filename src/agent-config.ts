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

export const STRATOCUMULUS_ARTIFACTS_RULE = `# Stratocumulus artifacts

Stratocumulus is the HTML artifact host on this machine. Create and replace artifacts with the localhost API.

## Publish

Write a renderable HTML page. Prefer \`index.html\`. Include the CSS, JavaScript, images, and other assets the page needs. Use relative URLs that match the uploaded paths.

POST multipart form data to \`http://127.0.0.1:4400/api/artifacts\` from this host. Publishing needs no password or session.

- Repeat the \`files\` field for every file.
- Set each multipart filename to the path the page will request, including folders such as \`assets/app.js\`.
- Optional \`hash\` is 8-64 letters, digits, \`_\`, or \`-\`. Omit \`hash\` to receive a 16-character hex hash.
- Reserved hashes: \`login\`, \`logout\`, \`auth\`, \`api\`, \`static\`, \`account\`, \`health\`, \`favicon.ico\`.
- The upload must include an HTML file. Limits are 40 files and 32 MiB.

A new hash returns 201. Replacing a hash returns 200, sets \`replaced\` to true, and stores the previous files under \`backupId\`. The JSON body includes \`hash\`, \`url\`, \`created\`, \`replaced\`, \`backupId\`, and \`files\`.

Call the API directly on localhost. Proxied requests, including the public URL and the LAN URL, are rejected.

\`\`\`bash
curl -sS -F hash=myhash01 \\
  -F files=@index.html \\
  -F 'files=@assets/app.js;filename=assets/app.js' \\
  http://127.0.0.1:4400/api/artifacts
\`\`\`

## View

Give the user both URLs after a successful publish:

- \`https://stratocumulus.marcopaolantonio.com/{hash}/\`
- \`http://192.168.68.61:4400/{hash}/\`

Viewing requires sign-in. History for a replaced hash is \`/{hash}/{backupId}/\`.

Publishing does not change any git repository.
`;

export const AGENT_RULES = `${DEFAULT_BRANCH_RULE}\n${PULL_BEFORE_WORK_RULE}\n${STRATOCUMULUS_ARTIFACTS_RULE}`;

const SIDEBAR_CLOSED = "sidebar_default_open = false";

/** Keep other Grok settings, and start wide terminals with the session sidebar closed. */
export function withSidebarDefaultClosed(toml: string): string {
  const newline = toml.includes("\r\n") ? "\r\n" : "\n";
  const lines = toml.split(/\r?\n/);
  const hadTrailingNewline = toml.endsWith("\n");
  if (hadTrailingNewline && lines.at(-1) === "") lines.pop();

  let uiStart = -1;
  let uiEnd = lines.length;
  for (let i = 0; i < lines.length; i++) {
    const header = tableHeader(lines[i] || "");
    if (header === "ui") {
      uiStart = i;
      uiEnd = lines.length;
      for (let j = i + 1; j < lines.length; j++) {
        if (tableHeader(lines[j] || "")) {
          uiEnd = j;
          break;
        }
      }
      break;
    }
  }

  if (uiStart >= 0) {
    for (let i = uiStart + 1; i < uiEnd; i++) {
      const key = sidebarKey(lines[i] || "");
      if (!key) continue;
      if (key.value === "false") return toml.endsWith("\n") || toml === "" ? toml : `${toml}${newline}`;
      lines[i] = `${key.indent}${SIDEBAR_CLOSED}${key.comment}`;
      return `${lines.join(newline)}${newline}`;
    }
    lines.splice(uiStart + 1, 0, SIDEBAR_CLOSED);
    return `${lines.join(newline)}${newline}`;
  }

  const prefix = lines.length === 0 || (lines.length === 1 && lines[0] === "") ? "" : `${lines.join(newline)}${newline}${newline}`;
  return `${prefix}[ui]${newline}${SIDEBAR_CLOSED}${newline}`;
}

function tableHeader(line: string): string | null {
  const match = line.match(/^\s*\[([^\]]+)\]\s*(?:#.*)?$/);
  return match ? match[1].trim() : null;
}

function sidebarKey(line: string): { indent: string; value: string; comment: string } | null {
  const match = line.match(/^(\s*)sidebar_default_open\s*=\s*(\S+)(.*)$/);
  if (!match) return null;
  const rest = match[3] || "";
  const commentAt = rest.indexOf("#");
  return {
    indent: match[1] || "",
    value: match[2] || "",
    comment: commentAt >= 0 ? ` ${rest.slice(commentAt)}` : "",
  };
}

function ensureGrokSidebarClosed(home: string): void {
  const grokHome = path.join(home, ".grok");
  fs.mkdirSync(grokHome, { recursive: true });
  const configPath = path.join(grokHome, "config.toml");
  const existing = fs.existsSync(configPath) ? fs.readFileSync(configPath, "utf8") : "";
  const next = withSidebarDefaultClosed(existing);
  if (next !== existing) fs.writeFileSync(configPath, next);
}

export function ensureAgentConfigs(home = process.env.HOME || "/home/gik"): void {
  const grokRules = path.join(home, ".grok", "rules");
  fs.mkdirSync(grokRules, { recursive: true });
  fs.writeFileSync(path.join(grokRules, "default-branch.md"), DEFAULT_BRANCH_RULE);
  fs.writeFileSync(path.join(grokRules, "pull-before-work.md"), PULL_BEFORE_WORK_RULE);
  fs.writeFileSync(path.join(grokRules, "stratocumulus-artifacts.md"), STRATOCUMULUS_ARTIFACTS_RULE);
  ensureGrokSidebarClosed(home);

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
