import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { paneAsksQuestion } from "./activity.js";
import { githubHttpsUrl, parseRepo, validHttpUrl, validRepoName } from "./classify.js";
import { config } from "./context.js";
import { db } from "./db.js";
import { HttpError } from "./errors.js";
import { cleanRelative, inspectGit, listNestedGitRepos, nestedGitDir, originRemoteUrl, syncDefaultBranch, type GitStatus } from "./git.js";
import { run } from "./proc.js";

export interface RepoRow {
  id: string;
  slug: string;
  owner: string;
  name: string;
  local_path: string;
  prod_url: string;
  dev_url: string | null;
  clone_status: string;
  clone_error: string | null;
  created_at: string;
  updated_at: string;
}

interface SessionSummary {
  session_id: string;
  branch: string;
  agent_cli: string;
  model: string;
  state: string;
  title: string;
  queued: number;
  workdir: string;
  updated_at: string;
  last_agent_message: string;
}

function publicSummary(session: SessionSummary) {
  const { last_agent_message, ...rest } = session;
  return { ...rest, asking: paneAsksQuestion(last_agent_message || "") };
}

const nestedCache = new Map<string, { at: number; paths: string[] }>();

function discoveredNested(localPath: string): string[] {
  const now = Date.now();
  const hit = nestedCache.get(localPath);
  if (hit && now - hit.at < 10_000) return hit.paths;
  let paths: string[] = [];
  try {
    if (fs.existsSync(localPath)) paths = listNestedGitRepos(localPath);
  } catch {
    paths = [];
  }
  nestedCache.set(localPath, { at: now, paths });
  return paths;
}

function workdirDir(root: string, workdir: string): { relative: string; dir: string } {
  try {
    const relative = cleanRelative(workdir);
    return { relative, dir: nestedGitDir(root, relative) };
  } catch (err) {
    const message = err instanceof Error ? err.message : "Invalid sub-repository path";
    throw new HttpError(message === "Sub-repository not found" ? 404 : 400, message);
  }
}

let pumping = false;

export function queueClone(input: { repo: string; prod_url?: string | null; dev_url?: string | null }): {
  job_id: string;
  repo_id: string;
  status: "OK";
  accepted: true;
} {
  const parsed = parseRepo(input.repo);
  if (!parsed) throw new HttpError(400, "Repository must be owner/name or a github.com URL");
  const prod = input.prod_url ? validHttpUrl(input.prod_url) : "";
  const dev = input.dev_url ? validHttpUrl(input.dev_url) : null;
  const now = new Date().toISOString();
  const localPath = path.join(config().reposRoot, parsed.owner, parsed.name);
  let row = db().prepare("SELECT * FROM repos WHERE slug = ?").get(parsed.slug) as RepoRow | undefined;
  if (!row) {
    const id = `repo_${randomBytes(4).toString("hex")}`;
    db()
      .prepare(
        `INSERT INTO repos (id, slug, owner, name, local_path, prod_url, dev_url, clone_status, clone_error, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, ?)`,
      )
      .run(id, parsed.slug, parsed.owner, parsed.name, localPath, prod, dev, now, now);
    row = db().prepare("SELECT * FROM repos WHERE id = ?").get(id) as RepoRow;
  } else if (input.prod_url || input.dev_url) {
    const nextProd = input.prod_url ? prod : row.prod_url;
    const nextDev = input.dev_url ? dev : row.dev_url;
    db()
      .prepare("UPDATE repos SET prod_url = ?, dev_url = ?, updated_at = ? WHERE id = ?")
      .run(nextProd, nextDev, now, row.id);
    row = { ...row, prod_url: nextProd, dev_url: nextDev };
  }

  if (row.clone_status === "ready" && fs.existsSync(path.join(row.local_path, ".git"))) {
    return { job_id: "existing", repo_id: row.id, status: "OK", accepted: true };
  }
  const inflight = db()
    .prepare("SELECT id FROM jobs WHERE repo_id = ? AND status IN ('queued', 'running') LIMIT 1")
    .get(row.id) as { id: string } | undefined;
  if (inflight) return { job_id: inflight.id, repo_id: row.id, status: "OK", accepted: true };

  const jobId = `job_${randomBytes(4).toString("hex")}`;
  db()
    .prepare(
      "INSERT INTO jobs (id, type, repo_id, status, error, created_at, updated_at) VALUES (?, 'clone', ?, 'queued', NULL, ?, ?)",
    )
    .run(jobId, row.id, now, now);
  db().prepare("UPDATE repos SET clone_status = 'pending', clone_error = NULL, updated_at = ? WHERE id = ?").run(now, row.id);
  pumpJobs();
  return { job_id: jobId, repo_id: row.id, status: "OK", accepted: true };
}

export function pumpJobs(): void {
  if (pumping) return;
  pumping = true;
  setImmediate(() => {
    void (async () => {
      try {
        const job = db()
          .prepare("SELECT id, repo_id FROM jobs WHERE status = 'queued' ORDER BY created_at LIMIT 1")
          .get() as { id: string; repo_id: string } | undefined;
        if (!job) return;
        const now = new Date().toISOString();
        db().prepare("UPDATE jobs SET status = 'running', updated_at = ? WHERE id = ?").run(now, job.id);
        try {
          await cloneRepo(job.repo_id);
          db().prepare("UPDATE jobs SET status = 'done', updated_at = ? WHERE id = ?").run(new Date().toISOString(), job.id);
        } catch (err) {
          const message = err instanceof Error ? err.message : "clone failed";
          db()
            .prepare("UPDATE jobs SET status = 'error', error = ?, updated_at = ? WHERE id = ?")
            .run(message, new Date().toISOString(), job.id);
          db()
            .prepare("UPDATE repos SET clone_status = 'error', clone_error = ?, updated_at = ? WHERE id = ?")
            .run(message, new Date().toISOString(), job.repo_id);
        }
      } finally {
        pumping = false;
        const more = db().prepare("SELECT 1 AS ok FROM jobs WHERE status = 'queued' LIMIT 1").get();
        if (more) pumpJobs();
      }
    })();
  });
}

async function cloneRepo(repoId: string): Promise<void> {
  const row = db().prepare("SELECT * FROM repos WHERE id = ?").get(repoId) as RepoRow | undefined;
  if (!row) throw new Error("Repository disappeared before clone");
  const now = new Date().toISOString();
  db().prepare("UPDATE repos SET clone_status = 'cloning', updated_at = ? WHERE id = ?").run(now, row.id);
  fs.mkdirSync(path.dirname(row.local_path), { recursive: true });
  if (fs.existsSync(path.join(row.local_path, ".git"))) {
    db().prepare("UPDATE repos SET clone_status = 'ready', clone_error = NULL, updated_at = ? WHERE id = ?").run(
      new Date().toISOString(),
      row.id,
    );
    return;
  }
  if (fs.existsSync(row.local_path)) fs.rmSync(row.local_path, { recursive: true, force: true });
  const result = await run("gh", ["repo", "clone", row.slug, row.local_path], { timeoutMs: 180_000 });
  if (result.code !== 0) {
    throw new Error((result.stderr || result.stdout || "gh repo clone failed").trim().slice(0, 2000));
  }
  db().prepare("UPDATE repos SET clone_status = 'ready', clone_error = NULL, updated_at = ? WHERE id = ?").run(
    new Date().toISOString(),
    row.id,
  );
}

async function githubLogin(): Promise<string> {
  const result = await run("gh", ["api", "user", "--jq", ".login"], { timeoutMs: 20_000 });
  const login = result.stdout.trim();
  if (result.code !== 0 || !/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(login)) {
    const message = (result.stderr || result.stdout || "Could not read the GitHub account").trim().slice(0, 500);
    throw new HttpError(502, message);
  }
  return login;
}

let githubOwnerCache: { at: number; login: string } | null = null;

/** Signed-in GitHub login, cached so the repo list poll does not call gh every few seconds. */
export async function githubOwnerName(): Promise<string> {
  const now = Date.now();
  if (githubOwnerCache && now - githubOwnerCache.at < 10 * 60_000) return githubOwnerCache.login;
  try {
    const login = await githubLogin();
    githubOwnerCache = { at: now, login };
    return login;
  } catch {
    return githubOwnerCache?.login || "";
  }
}

/** Create a repository on the signed-in GitHub account, clone it, and mark it ready. */
export async function createGithubRepo(input: { name: string; isPrivate: boolean }): Promise<ReturnType<typeof publicRepo>> {
  const name = input.name.trim();
  if (!validRepoName(name)) {
    throw new HttpError(
      400,
      "Repository name must start with a letter or number and use only letters, numbers, dots, hyphens, or underscores",
    );
  }
  const owner = await githubLogin();
  const parsed = parseRepo(`${owner}/${name}`);
  if (!parsed) throw new HttpError(400, "Repository name is not valid");
  const localPath = path.join(config().reposRoot, parsed.owner, parsed.name);
  let row = db().prepare("SELECT * FROM repos WHERE slug = ?").get(parsed.slug) as RepoRow | undefined;
  if (row?.clone_status === "ready" && fs.existsSync(path.join(row.local_path, ".git"))) {
    throw new HttpError(409, `${parsed.slug} is already on this host`);
  }
  const created = await run(
    "gh",
    ["repo", "create", parsed.slug, input.isPrivate ? "--private" : "--public", "--add-readme"],
    { timeoutMs: 60_000, env: { GH_PROMPT_DISABLED: "1" } },
  );
  if (created.code !== 0) {
    const message = (created.stderr || created.stdout || "Could not create the GitHub repository").trim().slice(0, 500);
    const retryClone = Boolean(row) && /already exists/i.test(message);
    if (!retryClone) throw new HttpError(502, message);
  }
  const now = new Date().toISOString();
  if (!row) {
    const id = `repo_${randomBytes(4).toString("hex")}`;
    db()
      .prepare(
        `INSERT INTO repos (id, slug, owner, name, local_path, prod_url, dev_url, clone_status, clone_error, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, '', NULL, 'pending', NULL, ?, ?)`,
      )
      .run(id, parsed.slug, parsed.owner, parsed.name, localPath, now, now);
    row = db().prepare("SELECT * FROM repos WHERE id = ?").get(id) as RepoRow;
  } else {
    db().prepare("UPDATE repos SET clone_status = 'pending', clone_error = NULL, updated_at = ? WHERE id = ?").run(now, row.id);
  }
  try {
    await cloneRepo(row.id);
  } catch (err) {
    const message = err instanceof Error ? err.message : "clone failed";
    db()
      .prepare("UPDATE repos SET clone_status = 'error', clone_error = ?, updated_at = ? WHERE id = ?")
      .run(message, new Date().toISOString(), row.id);
    throw new HttpError(502, message);
  }
  return publicRepo(findRepo(row.id));
}

export function findRepo(key: string): RepoRow {
  const row = (db().prepare("SELECT * FROM repos WHERE id = ? OR slug = ?").get(key, key) ||
    null) as RepoRow | null;
  if (!row) throw new HttpError(404, `Repository not found: ${key}`);
  return row;
}

export function updateRepoTargets(key: string, prodUrl: string, devUrl: string | null): RepoRow {
  const row = findRepo(key);
  const prod = validHttpUrl(prodUrl);
  const dev = devUrl ? validHttpUrl(devUrl) : null;
  db()
    .prepare("UPDATE repos SET prod_url = ?, dev_url = ?, updated_at = ? WHERE id = ?")
    .run(prod, dev, new Date().toISOString(), row.id);
  return findRepo(row.id);
}

export function listRepos(): { repos: Array<ReturnType<typeof publicRepo>> } {
  const rows = db().prepare("SELECT * FROM repos ORDER BY slug").all() as RepoRow[];
  return { repos: rows.map(publicRepo) };
}

export function repoInfo(key: string): ReturnType<typeof publicRepo> {
  return publicRepo(findRepo(key));
}

export async function repoStatus(
  key: string,
  workdir = "",
): Promise<{ repo: string; path: string; remote_url: string; github_url: string } & GitStatus> {
  const row = findRepo(key);
  const place = workdir.trim() ? workdirDir(row.local_path, workdir) : { relative: "", dir: row.local_path };
  if (row.clone_status === "error") {
    return {
      repo: row.slug,
      path: place.relative,
      remote_url: "",
      github_url: "",
      status: "error",
      branch: null,
      uncommitted_files: 0,
      unpushed_commits: 0,
      error_message: row.clone_error || "Clone failed",
    };
  }
  if (row.clone_status !== "ready") {
    return {
      repo: row.slug,
      path: place.relative,
      remote_url: "",
      github_url: "",
      status: "error",
      branch: null,
      uncommitted_files: 0,
      unpushed_commits: 0,
      error_message: `Clone status is ${row.clone_status}`,
    };
  }
  const git = await inspectGit(place.dir);
  const remote_url = originRemoteUrl(place.dir);
  return { repo: row.slug, path: place.relative, remote_url, github_url: githubHttpsUrl(remote_url) || "", ...git };
}

export async function syncRepo(key: string, workdir = ""): Promise<{
  repo: string;
  path: string;
  branch: string;
  stashed: boolean;
  summary: string;
}> {
  const row = findRepo(key);
  if (row.clone_status !== "ready") throw new HttpError(409, `Repository is not ready (${row.clone_status})`);
  const place = workdir.trim() ? workdirDir(row.local_path, workdir) : { relative: "", dir: row.local_path };
  const busy = db()
    .prepare(
      `SELECT id FROM agent_sessions
       WHERE repo_id = ? AND workdir = ? AND (state = 'working' OR (state = 'waiting' AND queued != 1))
       LIMIT 1`,
    )
    .get(row.id, place.relative) as { id: string } | undefined;
  if (busy) {
    throw new HttpError(409, "An agent is using this repository. Suspend or archive it before syncing.");
  }
  try {
    const result = await syncDefaultBranch(place.dir);
    return { repo: row.slug, path: place.relative, ...result };
  } catch (err) {
    const message = err instanceof Error ? err.message : "Sync failed";
    throw new HttpError(500, message);
  }
}

function sessionBucket(sessions: SessionSummary[], workdir: string) {
  const mine = sessions.filter((session) => (session.workdir || "") === workdir);
  const active = mine.find((session) => session.state === "working") || null;
  return {
    sessions: mine.filter((session) => session.state !== "archived").map(publicSummary),
    archived_sessions: mine.filter((session) => session.state === "archived").map(publicSummary),
    active_session_id: active?.session_id || null,
    locked: Boolean(active),
  };
}

export function publicRepo(row: RepoRow) {
  const sessions = db()
    .prepare(
      `SELECT id AS session_id, branch, agent_cli, model, state, title, queued, workdir, updated_at, last_agent_message
       FROM agent_sessions WHERE repo_id = ? ORDER BY created_at DESC`,
    )
    .all(row.id) as SessionSummary[];
  const root = sessionBucket(sessions, "");
  const paths = new Set(row.clone_status === "ready" ? discoveredNested(row.local_path) : []);
  for (const session of sessions) {
    if (session.workdir) paths.add(session.workdir);
  }
  const children = [...paths].sort().map((rel) => {
    let remote_url = "";
    try {
      remote_url = originRemoteUrl(nestedGitDir(row.local_path, rel));
    } catch {
      remote_url = "";
    }
    return {
      path: rel,
      name: rel.split("/").pop() || rel,
      remote_url,
      github_url: githubHttpsUrl(remote_url) || "",
      ...sessionBucket(sessions, rel),
    };
  });
  return {
    id: row.id,
    slug: row.slug,
    name: row.slug,
    local_path: row.local_path,
    clone_status: row.clone_status,
    clone_error: row.clone_error,
    active_session_id: root.active_session_id,
    locked: root.locked,
    sessions: root.sessions,
    archived_sessions: root.archived_sessions,
    children,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export async function githubRepos(): Promise<{
  repos: Array<{ name: string; description: string; language: string }>;
  error?: string;
}> {
  const result = await run(
    "gh",
    ["repo", "list", "--limit", "100", "--json", "nameWithOwner,description,primaryLanguage"],
    { timeoutMs: 25_000 },
  );
  if (result.code !== 0) {
    return { repos: [], error: (result.stderr || result.stdout || "gh repo list failed").trim().slice(0, 500) };
  }
  let parsed: Array<{ nameWithOwner?: string; description?: string; primaryLanguage?: { name?: string } | null }> = [];
  try {
    parsed = JSON.parse(result.stdout) as typeof parsed;
  } catch {
    return { repos: [], error: "gh repo list returned invalid JSON" };
  }
  const known = new Set(
    (db().prepare("SELECT slug FROM repos").all() as Array<{ slug: string }>).map((row) => row.slug),
  );
  return {
    repos: parsed
      .filter((repo) => repo.nameWithOwner && !known.has(repo.nameWithOwner))
      .map((repo) => ({
        name: repo.nameWithOwner || "",
        description: repo.description || "",
        language: repo.primaryLanguage?.name || "",
      })),
  };
}
