import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { paneAsksQuestion, paneAtPrompt, paneLooksBusy } from "./activity.js";
import { configureOpenCode, ensureAgentConfigs } from "./agent-config.js";
import type { AgentCli } from "./agents.js";
import { cursorLocalEnv, newAgentSessionId, openCodeModel, resolvedCommand } from "./agents.js";
import { validBranch } from "./classify.js";
import { config } from "./context.js";
import { db } from "./db.js";
import { HttpError } from "./errors.js";
import { cleanRelative, clearAgentGitIdentity, defaultBranchName, ensureGitIdentity, gitIdentityEnv, ignorePlanDir, nestedGitDir } from "./git.js";
import { run } from "./proc.js";
import { assertModelAllowed, defaultAgent, defaultModel, providerEnv, resolveCatalogModel } from "./providers.js";
import { findRepo, type RepoRow } from "./repos.js";
import { pendingPromptReady, sessionLost } from "./tmux-host.js";
import { capturePane, isPaneStopped, paneState, sendKeys, shellQuote, signalPane, tmuxHas, tmuxHostUp, tmuxKill, tmuxNew, tmuxPersist } from "./tmux.js";
import { cleanSessionTitle, titleForNewSession } from "./session-title.js";
import { dropDirectory, moveStagedUploads, promptWithFiles, stageDirectory, uploadStore } from "./uploads.js";

export interface SessionRow {
  id: string;
  repo_id: string;
  workdir: string;
  branch: string;
  agent_cli: AgentCli;
  model: string;
  state: "working" | "waiting" | "finished" | "suspended" | "error" | "archived";
  title: string;
  title_locked: number;
  agent_session_id: string;
  tmux_name: string;
  last_agent_message: string;
  error_message: string | null;
  queued: number;
  created_at: string;
  updated_at: string;
}

export interface StartInput {
  repo: string;
  workdir?: string | null;
  branch?: string | null;
  agent_cli?: AgentCli | null;
  model?: string | null;
  plan_md?: string | null;
  mockup_html?: string | null;
  prompt?: string | null;
  upload_token?: string | null;
  title?: string | null;
}

let poller: NodeJS.Timeout | null = null;
let autoArchive: NodeJS.Timeout | null = null;
let gate: Promise<void> = Promise.resolve();
let promoteAgain = false;
let promoting = false;

/** Idle sessions stay listed for an hour, then auto-archive. */
export const AUTO_ARCHIVE_IDLE_MS = 60 * 60 * 1000;
const AUTO_ARCHIVE_EVERY_MS = 60_000;

function withGate<T>(task: () => Promise<T>): Promise<T> {
  const run = gate.then(task, task);
  gate = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

export async function executePlan(input: StartInput): Promise<{
  session_id: string;
  branch: string;
  agent_cli: AgentCli;
  suspended: string[];
  queued: boolean;
}> {
  if (!input.plan_md?.trim()) throw new HttpError(400, "plan_md is required");
  return startSession(input, { mode: "plan" });
}

export async function createSession(input: StartInput): Promise<{
  session_id: string;
  branch: string;
  agent_cli: AgentCli;
  suspended: string[];
  queued: boolean;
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
  queued: boolean;
}> {
  const repo = findRepo(input.repo);
  if (repo.clone_status !== "ready") {
    throw new HttpError(409, `Repository is not ready (${repo.clone_status})`);
  }
  const cli: AgentCli =
    input.agent_cli === "cursor-cli" || input.agent_cli === "opencode" ? input.agent_cli : defaultAgent();
  const model = assertModelAllowed(resolveCatalogModel(input.model, cli, defaultModel()));
  if (!model) throw new HttpError(400, "Pick a model for this CLI");
  const id = `sess_${randomBytes(4).toString("hex")}`;
  const agentSessionId = newAgentSessionId(cli);
  const named = titleForNewSession(kind.mode === "prompt" ? kind.prompt : input.plan_md || "", input.title);
  const place = repoPlace(repo, input.workdir);
  const branch = await defaultBranchName(place.dir);
  if (!validBranch(branch)) throw new HttpError(400, "Invalid branch name");
  return withGate(async () => {
    let prompt = kind.mode === "prompt" ? kind.prompt : "";
    if (kind.mode === "prompt" && input.upload_token?.trim()) {
      prompt = promptWithFiles(prompt, takeUploads(repo.slug, id, input.upload_token));
    }
    const running =
      kind.mode === "prompt"
        ? (db()
            .prepare(
              "SELECT id FROM agent_sessions WHERE repo_id = ? AND workdir = ? AND (state = 'working' OR queued = 2) LIMIT 1",
            )
            .get(repo.id, place.relative) as { id: string } | undefined)
        : undefined;
    const hold = Boolean(running);
    const suspended = kind.mode === "plan" ? await suspendOthers(repo.id, place.relative) : [];
    const now = new Date().toISOString();
    db()
      .prepare(
        `INSERT INTO agent_sessions
          (id, repo_id, workdir, branch, agent_cli, model, state, tmux_name, title, title_locked, agent_session_id, last_agent_message, error_message, created_at, updated_at, queued)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', NULL, ?, ?, ?)`,
      )
      .run(
        id,
        repo.id,
        place.relative,
        branch,
        cli,
        model,
        hold ? "waiting" : "working",
        id,
        named.title,
        named.locked ? 1 : 0,
        agentSessionId,
        now,
        now,
        hold ? 1 : 0,
      );
    if (hold && kind.mode === "prompt") {
      ignorePlanDir(place.dir);
      const dir = path.join(config().dataDir, "sessions", id);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "prompt.txt"), prompt, { mode: 0o600 });
      return { session_id: id, branch, agent_cli: cli, suspended, queued: true };
    }
    try {
      if (kind.mode === "plan") writePlan(place.dir, input.plan_md || "", input.mockup_html || "");
      else ignorePlanDir(place.dir);
      await launch(repo, id, branch, cli, model, kind.mode === "plan", kind.mode === "prompt" ? prompt : "", {
        id: agentSessionId,
        reattach: false,
      }, place.dir);
    } catch (err) {
      const message = err instanceof Error ? err.message : "failed to start session";
      setState(id, "error", message);
      throw new HttpError(500, message);
    }
    return { session_id: id, branch, agent_cli: cli, suspended, queued: false };
  });
}

function promptPath(id: string): string {
  return path.join(config().dataDir, "sessions", id, "prompt.txt");
}

function claimQueued(row: SessionRow): boolean {
  const result = db()
    .prepare(
      `UPDATE agent_sessions
       SET queued = 2, updated_at = ?
       WHERE id = ?
         AND queued = 1
         AND state = 'waiting'
         AND NOT EXISTS (
           SELECT 1 FROM agent_sessions
           WHERE repo_id = ? AND workdir = ? AND id != ? AND (state = 'working' OR queued = 2)
         )`,
    )
    .run(new Date().toISOString(), row.id, row.repo_id, row.workdir || "", row.id);
  return result.changes === 1;
}

async function promoteOnce(): Promise<void> {
  const rows = db()
    .prepare("SELECT * FROM agent_sessions WHERE queued = 1 AND state = 'waiting' ORDER BY created_at")
    .all() as SessionRow[];
  const seen = new Set<string>();
  for (const row of rows) {
    const lane = `${row.repo_id}\0${row.workdir || ""}`;
    if (seen.has(lane)) continue;
    if (!claimQueued(row)) {
      seen.add(lane);
      continue;
    }
    try {
      const prompt = fs.readFileSync(promptPath(row.id), "utf8");
      const repo = findRepo(row.repo_id);
      const place = placeForRow(repo, row.workdir || "");
      await launch(repo, row.id, row.branch, row.agent_cli, row.model, false, prompt, {
        id: row.agent_session_id,
        reattach: false,
      }, place.dir);
      const started = db()
        .prepare(
          "UPDATE agent_sessions SET queued = 0, state = 'working', error_message = NULL, updated_at = ? WHERE id = ? AND queued = 2 AND state = 'waiting'",
        )
        .run(new Date().toISOString(), row.id);
      if (started.changes === 1) seen.add(lane);
      else if (await tmuxHas(row.tmux_name)) await tmuxKill(row.tmux_name);
    } catch (err) {
      const message = err instanceof Error ? err.message : "failed to start session";
      const current = db().prepare("SELECT queued FROM agent_sessions WHERE id = ?").get(row.id) as
        | { queued: number }
        | undefined;
      if (current?.queued === 2) {
        db().prepare("UPDATE agent_sessions SET queued = 0 WHERE id = ?").run(row.id);
        setState(row.id, "error", message);
      }
      console.error(`queued session ${row.id} failed to start:`, message);
    }
  }
}

export async function promoteQueued(): Promise<void> {
  if (promoting) {
    promoteAgain = true;
    return;
  }
  promoting = true;
  try {
    do {
      promoteAgain = false;
      await withGate(() => promoteOnce());
    } while (promoteAgain);
  } finally {
    promoting = false;
  }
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
  resume: { id: string; reattach: boolean } | undefined,
  repoDir: string,
): Promise<void> {
  const prompt = withPlan ? planPrompt(repo) : userPrompt.trim();
  const dir = path.join(config().dataDir, "sessions", id);
  fs.mkdirSync(dir, { recursive: true });
  const envFile = path.join(dir, "env");
  const script = path.join(dir, "launch.sh");
  await ensureGitIdentity();
  await clearAgentGitIdentity(repoDir);
  const injected = providerEnv();
  const env = {
    ...injected,
    ...gitIdentityEnv(),
    ...(cli === "cursor-cli" ? cursorLocalEnv() : {}),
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
  const mapped = cli === "opencode" ? openCodeModel(model) : null;
  if (mapped) {
    configureOpenCode({ region: injected.AWS_REGION || "us-east-2", model: mapped.id });
  }
  ensureAgentConfigs();
  const command = await resolvedCommand(cli, model, resume, resume?.reattach ? "" : prompt);
  const argLine = command.args.map(shellQuote).join(" ");
  const body = `#!/bin/bash
set -euo pipefail
REPO_DIR=${shellQuote(repoDir)}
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
  await tmuxNew(id, repoDir, script);
  if (resume?.reattach || command.promptInArgs || !prompt) return;
  fs.writeFileSync(path.join(dir, "prompt.txt"), prompt, { mode: 0o600 });
  fs.writeFileSync(pendingPath(id), prompt, { mode: 0o600 });
  const timer = setTimeout(() => {
    void deliverPendingPrompt(id).catch((err) => {
      console.error(`prompt delivery failed for ${id}:`, err instanceof Error ? err.message : err);
    });
  }, 2500);
  timer.unref?.();
}

function pendingPath(id: string): string {
  return path.join(config().dataDir, "sessions", id, "prompt.pending");
}

function sendingPath(id: string): string {
  return path.join(config().dataDir, "sessions", id, "prompt.sending");
}

function claimPending(id: string): string | null {
  try {
    fs.renameSync(pendingPath(id), sendingPath(id));
  } catch {
    return null;
  }
  try {
    return fs.readFileSync(sendingPath(id), "utf8");
  } catch {
    return null;
  }
}

function restorePending(id: string): void {
  try {
    fs.renameSync(sendingPath(id), pendingPath(id));
  } catch {
    // Another delivery already restored or removed the file.
  }
}

/** Send a prompt that was still waiting when this process last exited. The rename makes the send happen once. */
async function deliverPendingPrompt(id: string): Promise<void> {
  if (!fs.existsSync(pendingPath(id))) return;
  const row = db().prepare("SELECT * FROM agent_sessions WHERE id = ?").get(id) as SessionRow | undefined;
  if (!row) return;
  const hostUp = await tmuxHostUp();
  let alive = false;
  if (hostUp && (await tmuxHas(row.tmux_name))) {
    const pane = await paneState(row.tmux_name);
    alive = !pane.dead && pane.pid !== null;
  }
  if (!pendingPromptReady(hostUp, true, alive)) return;
  const text = claimPending(id);
  if (text === null) return;
  try {
    await sendKeys(row.tmux_name, text);
    fs.rmSync(sendingPath(id), { force: true });
  } catch (err) {
    restorePending(id);
    throw err;
  }
}

function repoPlace(repo: RepoRow, workdir: string | null | undefined): { relative: string; dir: string } {
  try {
    const relative = cleanRelative(workdir || "");
    return { relative, dir: nestedGitDir(repo.local_path, relative) };
  } catch (err) {
    const message = err instanceof Error ? err.message : "Invalid sub-repository path";
    throw new HttpError(message === "Sub-repository not found" ? 404 : 400, message);
  }
}

function placeForRow(repo: RepoRow, workdir: string): { relative: string; dir: string } {
  if (!workdir) return { relative: "", dir: repo.local_path };
  return { relative: workdir, dir: path.join(repo.local_path, workdir) };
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

async function suspendOthers(repoId: string, workdir: string, exceptId?: string): Promise<string[]> {
  const rows = db()
    .prepare("SELECT * FROM agent_sessions WHERE repo_id = ? AND workdir = ? AND state = 'working'")
    .all(repoId, workdir) as SessionRow[];
  const suspended: string[] = [];
  for (const row of rows) {
    if (row.id === exceptId) continue;
    await freeze(row);
    suspended.push(row.title || row.branch);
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
  const hadTmux = await tmuxHas(row.tmux_name);
  if (hadTmux) {
    const text = await capturePane(row.tmux_name);
    if (text) db().prepare("UPDATE agent_sessions SET last_agent_message = ? WHERE id = ?").run(text, row.id);
  }
  // Mark archived before killing tmux so a poller pass cannot treat the missing pane as a crash.
  setState(row.id, "archived", "");
  db().prepare("UPDATE agent_sessions SET queued = 0 WHERE id = ?").run(row.id);
  if (hadTmux) await tmuxKill(row.tmux_name);
  await promoteQueued();
  return publicSession(requireSession(id));
}

/** Waiting, finished, suspended, and failed sessions. Working sessions stay live. */
export function isInactiveSessionState(state: string): boolean {
  return state === "waiting" || state === "finished" || state === "suspended" || state === "error";
}

export async function archiveInactiveSessions(repoKey: string): Promise<{ archived: number; session_ids: string[] }> {
  const key = String(repoKey || "").trim();
  if (!key) throw new HttpError(400, "repo is required");
  const repo = findRepo(key);
  const rows = db()
    .prepare(
      "SELECT * FROM agent_sessions WHERE repo_id = ? AND state IN ('waiting', 'finished', 'suspended', 'error') ORDER BY updated_at",
    )
    .all(repo.id) as SessionRow[];
  const session_ids: string[] = [];
  for (const row of rows) {
    await archiveSession(row.id);
    session_ids.push(row.id);
  }
  return { archived: session_ids.length, session_ids };
}

/**
 * Working, waiting for the user, asking, and queued sessions stay live.
 * Finished, suspended, and failed sessions can age out after an hour idle.
 */
export function isAutoArchiveProtected(row: Pick<SessionRow, "state" | "queued" | "last_agent_message">): boolean {
  if (row.queued) return true;
  if (row.state === "working" || row.state === "waiting" || row.state === "archived") return true;
  if (paneAsksQuestion(row.last_agent_message || "")) return true;
  return false;
}

export function isStaleForAutoArchive(
  row: Pick<SessionRow, "state" | "queued" | "last_agent_message" | "updated_at">,
  now = Date.now(),
  idleMs = AUTO_ARCHIVE_IDLE_MS,
): boolean {
  if (isAutoArchiveProtected(row)) return false;
  if (row.state !== "finished" && row.state !== "suspended" && row.state !== "error") {
    return false;
  }
  const updated = Date.parse(row.updated_at);
  if (!Number.isFinite(updated)) return false;
  return now - updated >= idleMs;
}

export async function archiveStaleSessions(
  now = Date.now(),
  idleMs = AUTO_ARCHIVE_IDLE_MS,
): Promise<{ archived: number; session_ids: string[] }> {
  const cutoff = new Date(now - idleMs).toISOString();
  const rows = db()
    .prepare(
      `SELECT * FROM agent_sessions
       WHERE state IN ('finished', 'suspended', 'error')
         AND queued = 0
         AND updated_at <= ?
       ORDER BY updated_at`,
    )
    .all(cutoff) as SessionRow[];
  const session_ids: string[] = [];
  for (const row of rows) {
    const current = currentSession(row.id);
    if (!current || !isStaleForAutoArchive(current, now, idleMs)) continue;
    try {
      await archiveSession(current.id);
      session_ids.push(current.id);
    } catch (err) {
      console.error(`auto-archive failed for ${current.id}:`, err instanceof Error ? err.message : err);
    }
  }
  return { archived: session_ids.length, session_ids };
}

export function startAutoArchive(): void {
  if (autoArchive) return;
  const tick = () => {
    void archiveStaleSessions().catch((err) => console.error(err));
  };
  tick();
  autoArchive = setInterval(tick, AUTO_ARCHIVE_EVERY_MS);
  autoArchive.unref();
}

/** Put an archived session back in the live list without starting its CLI. */
export function unarchiveSession(id: string): ReturnType<typeof publicSession> {
  const row = requireSession(id);
  if (row.state !== "archived") return publicSession(row);
  // Archive already killed tmux. Suspended stays listed, and a missing pane is not treated as a crash.
  setState(row.id, "suspended", "");
  return publicSession(requireSession(id));
}

export async function suspendSession(id: string): Promise<ReturnType<typeof publicSession>> {
  const row = requireSession(id);
  if (row.state !== "working" && row.state !== "waiting") return publicSession(requireSession(id));
  await freeze(row);
  db().prepare("UPDATE agent_sessions SET queued = 0 WHERE id = ?").run(row.id);
  await promoteQueued();
  return publicSession(requireSession(id));
}

export async function attachSession(id: string): Promise<ReturnType<typeof publicSession>> {
  const row = requireSession(id);
  const repo = findRepo(row.repo_id);
  if (row.queued && !(await tmuxHas(row.tmux_name))) return publicSession(row);
  if (await tmuxHas(row.tmux_name)) {
    const pane = await paneState(row.tmux_name);
    if (!pane.dead) {
      if (await isPaneStopped(row.tmux_name)) await signalPane(row.tmux_name, "CONT");
      if (row.state === "suspended" || row.state === "archived" || row.state === "error") setState(row.id, "waiting", "");
      return publicSession(requireSession(id));
    }
    await tmuxKill(row.tmux_name);
  }
  const place = placeForRow(repo, row.workdir || "");
  const other = db()
    .prepare("SELECT id FROM agent_sessions WHERE repo_id = ? AND workdir = ? AND state = 'working' AND id != ?")
    .get(repo.id, place.relative, row.id);
  if (other) throw new HttpError(409, "An agent is still working on this repo.");
  const branch = validBranch(row.branch) ? row.branch : await defaultBranchName(place.dir);
  const stored = row.agent_session_id;
  const agentId = stored || newAgentSessionId(row.agent_cli);
  if (!stored) db().prepare("UPDATE agent_sessions SET agent_session_id = ? WHERE id = ?").run(agentId, row.id);
  if (branch !== row.branch) db().prepare("UPDATE agent_sessions SET branch = ? WHERE id = ?").run(branch, row.id);
  await launch(repo, row.id, branch, row.agent_cli, row.model, false, "", { id: agentId, reattach: Boolean(stored) }, place.dir);
  setState(row.id, "waiting", "");
  return publicSession(requireSession(id));
}

export async function resumeSession(id: string): Promise<ReturnType<typeof publicSession> & { suspended: string[] }> {
  const row = requireSession(id);
  const repo = findRepo(row.repo_id);
  db().prepare("UPDATE agent_sessions SET queued = 0 WHERE id = ?").run(row.id);
  const suspended = await suspendOthers(repo.id, row.workdir || "", row.id);
  const session = await attachSession(id);
  return { ...session, suspended };
}

export function renameSession(id: string, title: string): ReturnType<typeof publicSession> {
  const row = requireSession(id);
  const clean = cleanSessionTitle(title);
  if (!clean) throw new HttpError(400, "Session name is required");
  if (clean !== row.title || !row.title_locked) {
    db().prepare("UPDATE agent_sessions SET title = ?, title_locked = 1, updated_at = ? WHERE id = ?").run(
      clean,
      new Date().toISOString(),
      id,
    );
  }
  return publicSession(requireSession(id));
}

export async function changeModel(id: string, model: string): Promise<ReturnType<typeof publicSession>> {
  const row = requireSession(id);
  const requested = model.trim();
  const resolved = resolveCatalogModel(requested, row.agent_cli, "");
  if (!requested || resolved !== requested) throw new HttpError(400, "That model is not available for this CLI");
  const next = assertModelAllowed(resolved);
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

/** Type a follow-up into a live session pane. */
export async function answerSession(id: string, text: string): Promise<ReturnType<typeof publicSession>> {
  const prompt = text.trim();
  if (!prompt) throw new HttpError(400, "answer is required");
  const row = requireSession(id);
  if (row.state === "archived") throw new HttpError(409, "That session is archived");
  if (row.state === "finished" || row.state === "error") throw new HttpError(409, "That session is not running");
  if (row.state === "suspended") throw new HttpError(409, "That session is suspended");
  if (row.queued) throw new HttpError(409, "That session is still queued");
  if (!(await tmuxHostUp()) || !(await tmuxHas(row.tmux_name))) {
    throw new HttpError(409, "That session has no live pane");
  }
  await sendKeys(row.tmux_name, prompt);
  return publicSession(requireSession(id));
}

export function requireSession(id: string): SessionRow {
  const row = db().prepare("SELECT * FROM agent_sessions WHERE id = ?").get(id) as SessionRow | undefined;
  if (!row) throw new HttpError(404, "Session not found");
  return row;
}

function savedUploads(): string {
  return uploadStore(config().dataDir);
}

/** Move files staged on the new-session form into this session's drop directory. */
function takeUploads(slug: string, id: string, token: string): string[] {
  const stage = stageDirectory(savedUploads(), token.trim());
  if (!stage) throw new HttpError(400, "Invalid upload");
  const claimed = `${stage}.claimed`;
  try {
    fs.renameSync(stage, claimed);
  } catch {
    throw new HttpError(400, "Those attached files are no longer available");
  }
  const drop = dropDirectory(savedUploads(), slug, id);
  if (!drop) {
    fs.rmSync(claimed, { recursive: true, force: true });
    throw new HttpError(409, "That session has no repository");
  }
  try {
    fs.mkdirSync(drop, { recursive: true, mode: 0o755 });
    const paths = moveStagedUploads(claimed, drop);
    if (!paths.length) throw new HttpError(400, "Attach at least one file");
    return paths;
  } catch (err) {
    fs.rmSync(claimed, { recursive: true, force: true });
    fs.rmSync(path.dirname(drop), { recursive: true, force: true });
    if (err instanceof HttpError) throw err;
    const message = err instanceof Error ? err.message : "Could not attach those files";
    throw new HttpError(400, message);
  }
}

/** Persistent folder that receives files dropped onto this session. */
export function sessionDropDir(id: string): string {
  const row = requireSession(id);
  if (row.state === "archived") throw new HttpError(409, "That session is archived");
  const dir = dropDirectory(savedUploads(), publicSession(row).repo, row.id);
  if (!dir) throw new HttpError(409, "That session has no repository");
  fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
  return dir;
}

export function publicSession(row: SessionRow) {
  const repo = db().prepare("SELECT slug, prod_url, dev_url, local_path FROM repos WHERE id = ?").get(row.repo_id) as
    | { slug: string; prod_url: string; dev_url: string | null; local_path: string }
    | undefined;
  const workdir = row.workdir || "";
  return {
    session_id: row.id,
    repo: repo?.slug || "",
    repo_id: row.repo_id,
    workdir,
    branch: row.branch,
    agent_cli: row.agent_cli,
    model: row.model,
    state: row.state,
    title: row.title || "",
    tmux_name: row.tmux_name,
    local_path: repo ? (workdir ? path.join(repo.local_path, workdir) : repo.local_path) : "",
    last_agent_message: row.last_agent_message,
    asking: paneAsksQuestion(row.last_agent_message),
    error_message: row.error_message,
    queued: Boolean(row.queued),
    updated_at: row.updated_at,
  };
}

function setState(id: string, state: SessionRow["state"], error: string): void {
  db()
    .prepare("UPDATE agent_sessions SET state = ?, error_message = ?, updated_at = ? WHERE id = ?")
    .run(state, error || null, new Date().toISOString(), id);
}

function currentSession(id: string): SessionRow | undefined {
  return db().prepare("SELECT * FROM agent_sessions WHERE id = ?").get(id) as SessionRow | undefined;
}

function isLivePollState(state: string): boolean {
  return state === "working" || state === "waiting" || state === "suspended";
}

/** Poller writes must not revive a session that archive already moved. */
function setLiveState(id: string, state: SessionRow["state"], error: string): void {
  db()
    .prepare(
      "UPDATE agent_sessions SET state = ?, error_message = ?, updated_at = ? WHERE id = ? AND state IN ('working', 'waiting', 'suspended')",
    )
    .run(state, error || null, new Date().toISOString(), id);
}

/** A missing pane ends a working or waiting session, unless archive already changed it. */
export function markMissingTmux(id: string): void {
  const row = currentSession(id);
  if (!row || !sessionLost(true, false, row.state)) return;
  db()
    .prepare(
      "UPDATE agent_sessions SET state = 'error', error_message = ?, updated_at = ? WHERE id = ? AND state IN ('working', 'waiting')",
    )
    .run("tmux session ended", new Date().toISOString(), id);
}

export function startPoller(): void {
  if (poller) return;
  poller = setInterval(() => {
    void refreshRunning().catch((err) => console.error(err));
  }, 4000);
  poller.unref();
}

export async function reconcileSessions(): Promise<void> {
  if (!(await tmuxHostUp())) return;
  const rows = db()
    .prepare("SELECT * FROM agent_sessions WHERE state IN ('working', 'waiting', 'suspended')")
    .all() as SessionRow[];
  for (const snapshot of rows) {
    let row = currentSession(snapshot.id);
    if (!row || !isLivePollState(row.state)) continue;
    if (row.queued) {
      if (await tmuxHas(row.tmux_name)) {
        row = currentSession(row.id);
        if (!row || row.state === "archived") continue;
        db().prepare("UPDATE agent_sessions SET queued = 0 WHERE id = ? AND state != 'archived'").run(row.id);
        await tmuxPersist(row.tmux_name);
      } else if (row.queued !== 1 || row.state === "working") {
        db()
          .prepare(
            "UPDATE agent_sessions SET queued = 1, state = 'waiting', error_message = NULL, updated_at = ? WHERE id = ? AND state IN ('working', 'waiting', 'suspended')",
          )
          .run(new Date().toISOString(), row.id);
      }
      continue;
    }
    const hasSession = await tmuxHas(row.tmux_name);
    row = currentSession(row.id);
    if (!row || !isLivePollState(row.state)) continue;
    if (!hasSession) {
      markMissingTmux(row.id);
      continue;
    }
    await tmuxPersist(row.tmux_name);
    await deliverPendingPrompt(row.id);
    const stopped = await isPaneStopped(row.tmux_name);
    row = currentSession(row.id);
    if (!row || !isLivePollState(row.state)) continue;
    if (stopped && (row.state === "working" || row.state === "waiting")) setLiveState(row.id, "suspended", "");
    if (!stopped && row.state === "suspended") await signalPane(row.tmux_name, "STOP");
  }
  await promoteQueued();
}

async function refreshRunning(): Promise<void> {
  if (!(await tmuxHostUp())) return;
  const rows = db()
    .prepare("SELECT * FROM agent_sessions WHERE state IN ('working', 'waiting', 'suspended')")
    .all() as SessionRow[];
  for (const row of rows) await refreshOne(row);
  await promoteQueued();
}

async function refreshOne(snapshot: SessionRow): Promise<void> {
  let row = currentSession(snapshot.id);
  if (!row || row.queued || !isLivePollState(row.state)) return;
  if (!(await tmuxHostUp())) return;
  const hasSession = await tmuxHas(row.tmux_name);
  row = currentSession(row.id);
  if (!row || row.queued || !isLivePollState(row.state)) return;
  if (!hasSession) {
    markMissingTmux(row.id);
    return;
  }
  await deliverPendingPrompt(row.id);
  row = currentSession(row.id);
  if (!row || row.queued || !isLivePollState(row.state)) return;
  if (row.state === "suspended") {
    await refreshTitle(row);
    return;
  }
  const pane = await paneState(row.tmux_name);
  row = currentSession(row.id);
  if (!row || row.queued || !isLivePollState(row.state)) return;
  if (pane.dead) {
    setLiveState(row.id, pane.exitCode === 0 ? "finished" : "error", pane.exitCode === 0 ? "" : `agent exited ${pane.exitCode}`);
    return;
  }
  if (await isPaneStopped(row.tmux_name)) {
    setLiveState(row.id, "suspended", "");
    return;
  }
  const text = await capturePane(row.tmux_name);
  row = currentSession(row.id);
  if (!row || row.queued || !isLivePollState(row.state)) return;
  if (text) {
    db().prepare("UPDATE agent_sessions SET last_agent_message = ? WHERE id = ? AND state IN ('working', 'waiting', 'suspended')").run(
      text,
      row.id,
    );
  }
  const busy = agentBusy(row.tmux_name, pane.pid, text);
  if (busy === true && row.state !== "working") setLiveState(row.id, "working", "");
  else if (busy === false && row.state === "working") setLiveState(row.id, "waiting", "");
  await refreshTitle(row);
}

const activity = new Map<string, { body: string; cpu: number; quiet: number }>();
const titleTicks = new Map<string, number>();

function agentBusy(tmuxName: string, pid: number | null, text: string): boolean | null {
  const body = text.replace(/\r/g, "").replace(/\d{1,2}:\d{2}(:\d{2})?/g, "").trim();
  const stats = treeCpu(pid || 0);
  // A finished composer stays finished while the next line is typed. CPU from
  // the idle Grok host, and the changing draft, are not a running turn.
  if (paneAtPrompt(text)) {
    const prev = activity.get(tmuxName);
    const quiet = (prev?.quiet ?? 0) + 1;
    activity.set(tmuxName, { body, cpu: stats.cpu, quiet });
    return quiet < 2 ? null : false;
  }
  const hinted = paneLooksBusy(text);
  const prev = activity.get(tmuxName);
  if (!prev) {
    activity.set(tmuxName, { body, cpu: stats.cpu, quiet: 0 });
    return hinted ? true : null;
  }
  const changed = prev.body !== body;
  const cpuUp = stats.cpu - prev.cpu > 10;
  // The grok host stays a child of an idle cursor-cli, so a child count is not work.
  if (hinted || changed || cpuUp) {
    activity.set(tmuxName, { body, cpu: stats.cpu, quiet: 0 });
    return true;
  }
  const quiet = prev.quiet + 1;
  activity.set(tmuxName, { body, cpu: stats.cpu, quiet });
  return quiet < 2 ? null : false;
}

function treeCpu(root: number): { cpu: number } {
  if (!root || !fs.existsSync("/proc")) return { cpu: 0 };
  const kids = new Map<number, number[]>();
  let entries: string[] = [];
  try {
    entries = fs.readdirSync("/proc");
  } catch {
    return { cpu: procTicks(root) };
  }
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const mark = stat.lastIndexOf(")");
      const ppid = Number(stat.slice(mark + 2).trim().split(/\s+/)[1]);
      const list = kids.get(ppid);
      if (list) list.push(pid);
      else kids.set(ppid, [pid]);
    } catch {
      /* process exited while scanning */
    }
  }
  let cpu = 0;
  const seen = new Set<number>();
  const stack = [root];
  while (stack.length) {
    const pid = stack.pop();
    if (pid === undefined || seen.has(pid)) continue;
    seen.add(pid);
    cpu += procTicks(pid);
    for (const child of kids.get(pid) || []) stack.push(child);
  }
  return { cpu };
}

function procTicks(pid: number): number {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/);
    return (Number(fields[11]) || 0) + (Number(fields[12]) || 0);
  } catch {
    return 0;
  }
}

async function refreshTitle(row: SessionRow): Promise<void> {
  if (row.title_locked || !row.agent_session_id) return;
  const tick = (titleTicks.get(row.id) || 0) + 1;
  titleTicks.set(row.id, tick);
  if (tick % 3 !== 1) return;
  try {
    const repo = findRepo(row.repo_id);
    const place = placeForRow(repo, row.workdir || "");
    const next = row.agent_cli === "opencode"
      ? await openCodeTitle(place.dir, row.agent_session_id)
      : grokTitle(row.agent_session_id);
    const clean = (next || "").trim().slice(0, 120);
    if (!clean || clean === row.title) return;
    db().prepare("UPDATE agent_sessions SET title = ?, updated_at = ? WHERE id = ?").run(
      clean,
      new Date().toISOString(),
      row.id,
    );
  } catch (err) {
    console.error(`title refresh failed for ${row.id}:`, err instanceof Error ? err.message : err);
  }
}

async function openCodeTitle(dir: string, id: string): Promise<string | null> {
  const home = process.env.HOME || "/home/gik";
  const bundled = path.join(home, ".opencode", "bin", "opencode");
  const bin = fs.existsSync(bundled) ? bundled : "opencode";
  const result = await run(bin, ["session", "list", "--format", "json"], { cwd: dir, timeoutMs: 8_000 });
  if (result.code !== 0 || !result.stdout.trim()) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    return null;
  }
  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as { sessions?: unknown[] }).sessions)
      ? (parsed as { sessions: unknown[] }).sessions
      : [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const sid = String(rec.id || rec.sessionID || rec.session_id || "");
    if (sid !== id) continue;
    const title = rec.title || rec.name || rec.summary;
    return typeof title === "string" ? title : null;
  }
  return null;
}

function grokTitle(sessionId: string): string | null {
  const root = path.join(process.env.HOME || "/home/gik", ".grok", "sessions");
  if (!fs.existsSync(root)) return null;
  let groups: string[] = [];
  try {
    groups = fs.readdirSync(root);
  } catch {
    return null;
  }
  for (const group of groups) {
    const file = path.join(root, group, sessionId, "summary.json");
    if (!fs.existsSync(file)) continue;
    try {
      const data = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
      const title = data.title || data.summary || data.name || data.generatedTitle || data.generated_title;
      return typeof title === "string" ? title : null;
    } catch {
      return null;
    }
  }
  return null;
}
