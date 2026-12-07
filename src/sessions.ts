import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ensureAgentConfigs } from "./agent-config.js";
import type { AgentCli } from "./agents.js";
import { resolvedCommand } from "./agents.js";
import { validBranch } from "./classify.js";
import { config } from "./context.js";
import { db } from "./db.js";
import { HttpError } from "./errors.js";
import { ignorePlanDir } from "./git.js";
import { run } from "./proc.js";
import { assertModelAllowed, providerEnv } from "./providers.js";
import { findRepo, type RepoRow } from "./repos.js";
import { capturePane, isPaneStopped, paneState, sendKeys, shellQuote, signalPane, tmuxHas, tmuxKill, tmuxNew } from "./tmux.js";

export interface SessionRow {
  id: string;
  repo_id: string;
  branch: string;
  agent_cli: AgentCli;
  model: string;
  state: "working" | "finished" | "suspended" | "error" | "archived";
  tmux_name: string;
  last_agent_message: string;
  error_message: string | null;
  created_at: string;
  updated_at: string;
}

export interface StartInput {
  repo: string;
  branch?: string | null;
  agent_cli?: AgentCli | null;
  model?: string | null;
  plan_md?: string | null;
  mockup_html?: string | null;
  prompt?: string | null;
}

let poller: NodeJS.Timeout | null = null;

export async function executePlan(input: StartInput): Promise<{
  session_id: string;
  branch: string;
  agent_cli: AgentCli;
  suspended: string[];
}> {
  if (!input.plan_md?.trim()) throw new HttpError(400, "plan_md is required");
  return startSession(input, { mode: "plan" });
}

export async function createSession(input: StartInput): Promise<{
  session_id: string;
  branch: string;
  agent_cli: AgentCli;
  suspended: string[];
}> {
  const prompt = input.prompt?.trim() || "";
  if (!prompt) throw new HttpError(400, "prompt is required");
  return startSession(input, { mode: "prompt", prompt });
}

async function startSession(
  input: StartInput,
  kind: { mode: "plan" } | { mode: "prompt"; prompt: string },
): Promise<{
  session_id: string;
  branch: string;
  agent_cli: AgentCli;
  suspended: string[];
}> {
  const repo = findRepo(input.repo);
  if (repo.clone_status !== "ready") {
    throw new HttpError(409, `Repository is not ready (${repo.clone_status})`);
  }
  const cli: AgentCli = input.agent_cli === "cursor-cli" ? "cursor-cli" : "opencode";
  const model = assertModelAllowed(input.model);
  const id = `sess_${randomBytes(4).toString("hex")}`;
  const branch = await defaultBranch(repo.local_path);
  if (!validBranch(branch)) throw new HttpError(400, "Invalid branch name");
  if (kind.mode === "prompt") {
    const running = db()
      .prepare("SELECT branch FROM agent_sessions WHERE repo_id = ? AND state = 'working' LIMIT 1")
      .get(repo.id) as { branch: string } | undefined;
    if (running) {
      throw new HttpError(
        409,
        `A session is already running on ${repo.slug} (${running.branch}). Suspend it before opening another.`,
      );
    }
  }
  const suspended = kind.mode === "plan" ? await suspendOthers(repo.id) : [];
  const now = new Date().toISOString();
  db()
    .prepare(
      `INSERT INTO agent_sessions
        (id, repo_id, branch, agent_cli, model, state, tmux_name, last_agent_message, error_message, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'working', ?, '', NULL, ?, ?)`,
    )
    .run(id, repo.id, branch, cli, model, id, now, now);

  try {
    if (kind.mode === "plan") writePlan(repo.local_path, input.plan_md || "", input.mockup_html || "");
    else ignorePlanDir(repo.local_path);
    await launch(repo, id, branch, cli, model, kind.mode === "plan", kind.mode === "prompt" ? kind.prompt : "");
  } catch (err) {
    const message = err instanceof Error ? err.message : "failed to start session";
    setState(id, "error", message);
    throw new HttpError(500, message);
  }
  return { session_id: id, branch, agent_cli: cli, suspended };
}

function writePlan(repoDir: string, plan: string, mockup: string): void {
  ignorePlanDir(repoDir);
  const dir = path.join(repoDir, ".opencode");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "PLAN.md"), plan.endsWith("\n") ? plan : `${plan}\n`);
  if (mockup.trim()) {
    fs.writeFileSync(path.join(dir, "MOCKUP.html"), mockup);
  }
}

async function launch(
  repo: RepoRow,
  id: string,
  branch: string,
  cli: AgentCli,
  model: string,
  withPlan: boolean,
  userPrompt = "",
): Promise<void> {
  const command = await resolvedCommand(cli, model);
  const dir = path.join(config().dataDir, "sessions", id);
  fs.mkdirSync(dir, { recursive: true });
  const envFile = path.join(dir, "env");
  const script = path.join(dir, "launch.sh");
  const env = {
    ...providerEnv(),
    PROD_SERVER_URL: repo.prod_url,
    ...(repo.dev_url ? { DEV_SERVER_URL: repo.dev_url } : {}),
    CLOUD_AGENT_MODEL: model,
    CLOUD_AGENT_CLI: cli,
    CLOUD_AGENT_SESSION: id,
  };
  const envBody = Object.entries(env)
    .filter(([, value]) => value !== "")
    .map(([key, value]) => {
      if (!/^[A-Z0-9_]+$/.test(key) || /[\r\n\0]/.test(value)) {
        throw new HttpError(400, "Refusing to inject an unsafe environment value");
      }
      return `${key}=${shellQuote(value)}`;
    })
    .join("\n");
  fs.writeFileSync(envFile, `${envBody}\n`, { mode: 0o600 });
  const argLine = command.args.map(shellQuote).join(" ");
  const body = `#!/bin/bash
set -euo pipefail
REPO_DIR=${shellQuote(repo.local_path)}
SESSION_ENV=${shellQuote(envFile)}
GIT_BRANCH=${shellQuote(branch)}
AGENT_BIN=${shellQuote(command.bin)}
export PATH="$HOME/.opencode/bin:$HOME/.local/bin:$HOME/.grok/bin:/usr/local/bin:/usr/bin:/bin:$PATH"
cd "$REPO_DIR"
set -a
. "$SESSION_ENV"
set +a
git fetch origin --prune || true
if git show-ref --verify --quiet "refs/remotes/origin/$GIT_BRANCH"; then
  git checkout -B "$GIT_BRANCH" "origin/$GIT_BRANCH"
elif git show-ref --verify --quiet "refs/heads/$GIT_BRANCH"; then
  git checkout "$GIT_BRANCH"
else
  git checkout -B "$GIT_BRANCH"
fi
exec "$AGENT_BIN" ${argLine}
`;
  fs.writeFileSync(script, body, { mode: 0o700 });
  ensureAgentConfigs();
  await tmuxNew(id, repo.local_path, script);
  const prompt = withPlan ? planPrompt(repo) : userPrompt.trim();
  if (!prompt) return;
  fs.writeFileSync(path.join(dir, "prompt.txt"), prompt, { mode: 0o600 });
  const timer = setTimeout(() => {
    void sendKeys(id, prompt).catch((err) => {
      console.error(`prompt delivery failed for ${id}:`, err instanceof Error ? err.message : err);
    });
  }, 2500);
  timer.unref?.();
}

async function defaultBranch(dir: string): Promise<string> {
  const symbolic = await run("git", ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], {
    cwd: dir,
    timeoutMs: 15_000,
  });
  const fromOrigin = symbolic.stdout.trim().replace(/^origin\//, "");
  if (symbolic.code === 0 && validBranch(fromOrigin)) return fromOrigin;
  for (const name of ["main", "master"]) {
    const remote = await run("git", ["show-ref", "--verify", "--quiet", `refs/remotes/origin/${name}`], {
      cwd: dir,
      timeoutMs: 15_000,
    });
    if (remote.code === 0) return name;
    const local = await run("git", ["show-ref", "--verify", "--quiet", `refs/heads/${name}`], {
      cwd: dir,
      timeoutMs: 15_000,
    });
    if (local.code === 0) return name;
  }
  return "master";
}

function planPrompt(repo: RepoRow): string {
  const targets = [
    repo.prod_url ? `Production: ${repo.prod_url}.` : "",
    repo.dev_url ? `Development: ${repo.dev_url}. Verify against the development server.` : "",
  ]
    .filter(Boolean)
    .join(" ");
  return `Implement the plan in .opencode/PLAN.md. If .opencode/MOCKUP.html exists, use it as a visual reference. Do not commit the .opencode directory. Stay on the default branch, commit there, and push to origin. Do not open a pull request. ${targets} Do not start a local server.`.replace(
    / +/g,
    " ",
  );
}

async function suspendOthers(repoId: string, exceptId?: string): Promise<string[]> {
  const rows = db()
    .prepare("SELECT * FROM agent_sessions WHERE repo_id = ? AND state = 'working'")
    .all(repoId) as SessionRow[];
  const suspended: string[] = [];
  for (const row of rows) {
    if (row.id === exceptId) continue;
    await freeze(row);
    suspended.push(row.branch);
  }
  return suspended;
}

async function freeze(row: SessionRow): Promise<void> {
  if (await tmuxHas(row.tmux_name)) {
    const text = await capturePane(row.tmux_name);
    if (text) {
      db().prepare("UPDATE agent_sessions SET last_agent_message = ? WHERE id = ?").run(text, row.id);
    }
    await signalPane(row.tmux_name, "STOP");
  }
  setState(row.id, "suspended", row.error_message || "");
}

export async function archiveSession(id: string): Promise<ReturnType<typeof publicSession>> {
  const row = requireSession(id);
  if (row.state === "archived") return publicSession(row);
  if (await tmuxHas(row.tmux_name)) {
    const text = await capturePane(row.tmux_name);
    if (text) db().prepare("UPDATE agent_sessions SET last_agent_message = ? WHERE id = ?").run(text, row.id);
    await tmuxKill(row.tmux_name);
  }
  setState(row.id, "archived", "");
  return publicSession(requireSession(id));
}

export async function suspendSession(id: string): Promise<ReturnType<typeof publicSession>> {
  const row = requireSession(id);
  if (row.state !== "working") return publicSession(requireSession(id));
  await freeze(row);
  return publicSession(requireSession(id));
}

export async function resumeSession(id: string): Promise<ReturnType<typeof publicSession> & { suspended: string[] }> {
  const row = requireSession(id);
  const repo = findRepo(row.repo_id);
  const suspended = await suspendOthers(repo.id, row.id);
  if (await tmuxHas(row.tmux_name)) {
    const pane = await paneState(row.tmux_name);
    if (!pane.dead) {
      if (await isPaneStopped(row.tmux_name)) await signalPane(row.tmux_name, "CONT");
      setState(row.id, "working", "");
      return { ...publicSession(requireSession(id)), suspended };
    }
    await tmuxKill(row.tmux_name);
  }
  const branch = await defaultBranch(repo.local_path);
  db().prepare("UPDATE agent_sessions SET branch = ? WHERE id = ?").run(branch, row.id);
  await launch(repo, row.id, branch, row.agent_cli, row.model, false);
  setState(row.id, "working", "");
  const text = "Reattached a new process with the original CLI. Previous tmux pane had exited.";
  db().prepare("UPDATE agent_sessions SET last_agent_message = ? WHERE id = ?").run(text, row.id);
  return { ...publicSession(requireSession(id)), suspended };
}

export async function changeModel(id: string, model: string): Promise<ReturnType<typeof publicSession>> {
  const row = requireSession(id);
  const next = assertModelAllowed(model);
  db().prepare("UPDATE agent_sessions SET model = ?, updated_at = ? WHERE id = ?").run(
    next,
    new Date().toISOString(),
    row.id,
  );
  return publicSession(requireSession(id));
}

export async function sessionInfo(id: string): Promise<ReturnType<typeof publicSession>> {
  const row = requireSession(id);
  await refreshOne(row);
  return publicSession(requireSession(id));
}

export function requireSession(id: string): SessionRow {
  const row = db().prepare("SELECT * FROM agent_sessions WHERE id = ?").get(id) as SessionRow | undefined;
  if (!row) throw new HttpError(404, "Session not found");
  return row;
}

export function publicSession(row: SessionRow) {
  const repo = db().prepare("SELECT slug, prod_url, dev_url, local_path FROM repos WHERE id = ?").get(row.repo_id) as
    | { slug: string; prod_url: string; dev_url: string | null; local_path: string }
    | undefined;
  return {
    session_id: row.id,
    repo: repo?.slug || "",
    repo_id: row.repo_id,
    branch: row.branch,
    agent_cli: row.agent_cli,
    model: row.model,
    state: row.state,
    tmux_name: row.tmux_name,
    local_path: repo?.local_path || "",
    last_agent_message: row.last_agent_message,
    error_message: row.error_message,
    updated_at: row.updated_at,
  };
}

function setState(id: string, state: SessionRow["state"], error: string): void {
  db()
    .prepare("UPDATE agent_sessions SET state = ?, error_message = ?, updated_at = ? WHERE id = ?")
    .run(state, error || null, new Date().toISOString(), id);
}

export function startPoller(): void {
  if (poller) return;
  poller = setInterval(() => {
    void refreshRunning().catch((err) => console.error(err));
  }, 4000);
  poller.unref();
}

export async function reconcileSessions(): Promise<void> {
  const rows = db()
    .prepare("SELECT * FROM agent_sessions WHERE state IN ('working', 'suspended')")
    .all() as SessionRow[];
  for (const row of rows) {
    if (!(await tmuxHas(row.tmux_name))) {
      if (row.state === "working") setState(row.id, "error", "tmux session ended");
      continue;
    }
    const stopped = await isPaneStopped(row.tmux_name);
    if (stopped && row.state === "working") setState(row.id, "suspended", "");
    if (!stopped && row.state === "suspended") await signalPane(row.tmux_name, "STOP");
  }
}

async function refreshRunning(): Promise<void> {
  const rows = db()
    .prepare("SELECT * FROM agent_sessions WHERE state IN ('working', 'suspended')")
    .all() as SessionRow[];
  for (const row of rows) await refreshOne(row);
}

async function refreshOne(row: SessionRow): Promise<void> {
  if (!(await tmuxHas(row.tmux_name))) {
    if (row.state === "working") setState(row.id, "error", "tmux session ended");
    return;
  }
  if (row.state === "working") {
    const pane = await paneState(row.tmux_name);
    if (pane.dead) {
      setState(row.id, pane.exitCode === 0 ? "finished" : "error", pane.exitCode === 0 ? "" : `agent exited ${pane.exitCode}`);
    }
  }
  const text = await capturePane(row.tmux_name);
  if (text) {
    db().prepare("UPDATE agent_sessions SET last_agent_message = ?, updated_at = ? WHERE id = ?").run(
      text,
      new Date().toISOString(),
      row.id,
    );
  }
}
