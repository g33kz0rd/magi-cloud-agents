import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { classifyGit, validBranch, type RepoSyncStatus } from "./classify.js";
import { run } from "./proc.js";

/** GitHub account g33kz0rd. Commits and merges record this person. */
export const GIT_IDENTITY_NAME = "Marco Paolantonio Pavan";
export const GIT_IDENTITY_EMAIL = "g33kz0rd@gmail.com";

const AGENT_IDENTITY_EMAILS = new Set([
  "agent@opencode.dev",
  "opencode@example.com",
  "cursoragent@cursor.com",
  "opencode-agent[bot]@users.noreply.github.com",
]);

const AGENT_IDENTITY_NAMES = new Set([
  "opencode agent",
  "openagent",
  "opencode-agent[bot]",
  "cursor agent",
]);

export function gitIdentityEnv(): Record<string, string> {
  return {
    GIT_AUTHOR_NAME: GIT_IDENTITY_NAME,
    GIT_AUTHOR_EMAIL: GIT_IDENTITY_EMAIL,
    GIT_COMMITTER_NAME: GIT_IDENTITY_NAME,
    GIT_COMMITTER_EMAIL: GIT_IDENTITY_EMAIL,
  };
}

/** Write the global author so a checkout with no identity still commits as this person. */
export async function ensureGitIdentity(home = process.env.HOME || "/home/gik"): Promise<void> {
  const env = { HOME: home };
  const name = await run("git", ["config", "--global", "user.name", GIT_IDENTITY_NAME], { timeoutMs: 10_000, env });
  if (name.code !== 0) throw new Error((name.stderr || name.stdout || "git config user.name failed").trim());
  const email = await run("git", ["config", "--global", "user.email", GIT_IDENTITY_EMAIL], { timeoutMs: 10_000, env });
  if (email.code !== 0) throw new Error((email.stderr || email.stdout || "git config user.email failed").trim());
}

/** Drop a local OpenCode or Cursor author so it cannot override the global identity. */
export async function clearAgentGitIdentity(dir: string): Promise<void> {
  const email = await run("git", ["config", "--local", "--get", "user.email"], { cwd: dir, timeoutMs: 10_000 });
  const name = await run("git", ["config", "--local", "--get", "user.name"], { cwd: dir, timeoutMs: 10_000 });
  const emailValue = email.code === 0 ? email.stdout.trim().toLowerCase() : "";
  const nameValue = name.code === 0 ? name.stdout.trim().toLowerCase() : "";
  if (!AGENT_IDENTITY_EMAILS.has(emailValue) && !AGENT_IDENTITY_NAMES.has(nameValue)) return;
  if (emailValue) await run("git", ["config", "--local", "--unset-all", "user.email"], { cwd: dir, timeoutMs: 10_000 });
  if (nameValue) await run("git", ["config", "--local", "--unset-all", "user.name"], { cwd: dir, timeoutMs: 10_000 });
}

export interface GitStatus {
  status: RepoSyncStatus;
  branch: string | null;
  uncommitted_files: number;
  unpushed_commits: number;
  error_message?: string;
}

export async function inspectGit(dir: string): Promise<GitStatus> {
  if (!fs.existsSync(dir) || !fs.existsSync(path.join(dir, ".git"))) {
    return {
      status: "error",
      branch: null,
      uncommitted_files: 0,
      unpushed_commits: 0,
      error_message: fs.existsSync(dir) ? "Directory is not a git repository" : "Repository directory is missing",
    };
  }

  const branch = await run("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: dir, timeoutMs: 15_000 });
  if (branch.code !== 0) {
    return {
      status: "error",
      branch: null,
      uncommitted_files: 0,
      unpushed_commits: 0,
      error_message: branch.stderr.trim() || "git rev-parse failed",
    };
  }

  const porcelain = await run("git", ["status", "--porcelain"], { cwd: dir, timeoutMs: 20_000 });
  if (porcelain.code !== 0) {
    return {
      status: "error",
      branch: branch.stdout.trim() || null,
      uncommitted_files: 0,
      unpushed_commits: 0,
      error_message: porcelain.stderr.trim() || "git status failed",
    };
  }

  const uncommitted = porcelain.stdout.split("\n").filter((line) => line.trim()).length;
  const upstream = await run("git", ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], {
    cwd: dir,
    timeoutMs: 15_000,
  });
  const hasUpstream = upstream.code === 0 && Boolean(upstream.stdout.trim());
  let ahead = 0;
  if (hasUpstream) {
    const count = await run("git", ["rev-list", "--count", "@{u}..HEAD"], { cwd: dir, timeoutMs: 20_000 });
    ahead = count.code === 0 ? Number(count.stdout.trim() || "0") : 0;
  } else {
    const remoteHead = await run("git", ["rev-parse", "--verify", "origin/HEAD"], { cwd: dir, timeoutMs: 15_000 });
    if (remoteHead.code === 0) {
      const count = await run("git", ["rev-list", "--count", "origin/HEAD..HEAD"], { cwd: dir, timeoutMs: 20_000 });
      ahead = count.code === 0 ? Number(count.stdout.trim() || "0") : 0;
    }
  }

  const symbolic = await run("git", ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], {
    cwd: dir,
    timeoutMs: 15_000,
  });
  const defaultBranch = symbolic.stdout.trim().replace(/^origin\//, "");
  const current = branch.stdout.trim();
  const status = classifyGit({
    ok: true,
    dirty: uncommitted > 0,
    ahead: Number.isFinite(ahead) ? ahead : 0,
    hasUpstream,
    onDefaultBranch: Boolean(defaultBranch) && current === defaultBranch,
  });

  return {
    status,
    branch: current || null,
    uncommitted_files: uncommitted,
    unpushed_commits: Number.isFinite(ahead) ? ahead : 0,
  };
}

export async function prepareBranch(dir: string, branch: string): Promise<void> {
  await run("git", ["fetch", "origin", "--prune"], { cwd: dir, timeoutMs: 60_000 });
  const local = await run("git", ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], {
    cwd: dir,
    timeoutMs: 15_000,
  });
  if (local.code === 0) {
    const checkout = await run("git", ["checkout", branch], { cwd: dir, timeoutMs: 20_000 });
    if (checkout.code !== 0) throw new Error(checkout.stderr.trim() || `Could not checkout ${branch}`);
    return;
  }
  const remote = await run("git", ["show-ref", "--verify", "--quiet", `refs/remotes/origin/${branch}`], {
    cwd: dir,
    timeoutMs: 15_000,
  });
  const args =
    remote.code === 0 ? ["checkout", "-B", branch, `origin/${branch}`] : ["checkout", "-B", branch];
  const checkout = await run("git", args, { cwd: dir, timeoutMs: 20_000 });
  if (checkout.code !== 0) throw new Error(checkout.stderr.trim() || `Could not create ${branch}`);
}

function gitMetaDir(dir: string): string {
  const git = path.join(dir, ".git");
  if (!fs.existsSync(git)) return git;
  let stat: fs.Stats;
  try {
    stat = fs.statSync(git);
  } catch {
    return git;
  }
  if (stat.isDirectory()) return git;
  let text = "";
  try {
    text = fs.readFileSync(git, "utf8");
  } catch {
    return git;
  }
  const match = text.match(/^gitdir:\s*(.+)\s*$/m);
  if (!match?.[1]) return git;
  const target = match[1];
  return path.isAbsolute(target) ? target : path.resolve(dir, target);
}

export function ignorePlanDir(dir: string): void {
  const exclude = path.join(gitMetaDir(dir), "info", "exclude");
  fs.mkdirSync(path.dirname(exclude), { recursive: true });
  const current = fs.existsSync(exclude) ? fs.readFileSync(exclude, "utf8") : "";
  if (!current.split("\n").some((line) => line.trim() === ".opencode/")) {
    fs.appendFileSync(exclude, `${current.endsWith("\n") || current.length === 0 ? "" : "\n"}.opencode/\n`);
  }
}

const NESTED_SKIP = new Set([
  ".git",
  "node_modules",
  "vendor",
  "dist",
  "build",
  "target",
  "coverage",
  ".next",
  ".nuxt",
  ".output",
  ".venv",
  "venv",
  "__pycache__",
  ".tox",
  ".gradle",
  "Pods",
  "bower_components",
  ".cache",
  ".turbo",
  ".parcel-cache",
]);

export function cleanRelative(workdir: string): string {
  const trimmed = workdir.trim().replace(/\\/g, "/").replace(/^\.\/+/, "").replace(/\/+$/, "");
  if (!trimmed) return "";
  if (trimmed.startsWith("/") || trimmed.includes("\0")) throw new Error("Invalid sub-repository path");
  const parts = trimmed.split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) throw new Error("Invalid sub-repository path");
  return parts.join("/");
}

export function nestedGitDir(root: string, workdir: string): string {
  const base = path.resolve(root);
  const rel = cleanRelative(workdir);
  if (!fs.existsSync(path.join(base, ".git"))) {
    throw new Error(fs.existsSync(base) ? "Directory is not a git repository" : "Repository directory is missing");
  }
  if (!rel) return base;
  const abs = path.resolve(base, rel);
  const relative = path.relative(base, abs);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("Invalid sub-repository path");
  let realBase = base;
  let realAbs = abs;
  try {
    realBase = fs.realpathSync(base);
    realAbs = fs.realpathSync(abs);
  } catch {
    throw new Error("Sub-repository not found");
  }
  const realRelative = path.relative(realBase, realAbs);
  if (!realRelative || realRelative.startsWith("..") || path.isAbsolute(realRelative)) {
    throw new Error("Invalid sub-repository path");
  }
  if (!fs.existsSync(path.join(realAbs, ".git"))) throw new Error("Sub-repository not found");
  return realAbs;
}

const remoteCache = new Map<string, { at: number; remote: string }>();

/** Origin URL of a checkout, or empty when origin is missing. */
export function originRemoteUrl(dir: string): string {
  const now = Date.now();
  const hit = remoteCache.get(dir);
  if (hit && now - hit.at < 10_000) return hit.remote;
  let remote = "";
  try {
    remote = execFileSync("git", ["remote", "get-url", "origin"], {
      cwd: dir,
      encoding: "utf8",
      timeout: 5_000,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch {
    remote = "";
  }
  remoteCache.set(dir, { at: now, remote });
  return remote;
}

function submodulePaths(root: string): string[] {
  const file = path.join(root, ".gitmodules");
  if (!fs.existsSync(file)) return [];
  let text = "";
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const paths: string[] = [];
  for (const line of text.split("\n")) {
    const match = line.match(/^\s*path\s*=\s*(.+?)\s*$/);
    const rel = cleanSubmodulePath(match?.[1] || "");
    if (!rel) continue;
    if (fs.existsSync(path.join(root, rel, ".git"))) paths.push(rel);
  }
  return paths;
}

function cleanSubmodulePath(value: string): string {
  try {
    return cleanRelative(value);
  } catch {
    return "";
  }
}

export function listNestedGitRepos(root: string, options?: { maxDepth?: number; maxVisits?: number }): string[] {
  const maxDepth = options?.maxDepth ?? 5;
  const maxVisits = options?.maxVisits ?? 4000;
  const base = path.resolve(root);
  if (!fs.existsSync(base)) return [];
  const found = new Set<string>(submodulePaths(base));
  let visits = 0;
  const walk = (dir: string, depth: number): void => {
    if (depth > maxDepth || visits >= maxVisits) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (visits >= maxVisits) return;
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith(".") || NESTED_SKIP.has(entry.name)) continue;
      visits += 1;
      const full = path.join(dir, entry.name);
      if (fs.existsSync(path.join(full, ".git"))) {
        const rel = path.relative(base, full).split(path.sep).join("/");
        if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) found.add(rel);
      }
      walk(full, depth + 1);
    }
  };
  walk(base, 1);
  return [...found].sort();
}

export async function defaultBranchName(dir: string): Promise<string> {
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

async function branchExists(dir: string, ref: string): Promise<boolean> {
  const result = await run("git", ["show-ref", "--verify", "--quiet", ref], { cwd: dir, timeoutMs: 15_000 });
  return result.code === 0;
}

/** Branch a sync should update: origin's main or master, preferring whichever origin/HEAD names. */
export async function syncBranchName(dir: string): Promise<string> {
  const symbolic = await run("git", ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], {
    cwd: dir,
    timeoutMs: 15_000,
  });
  const fromOrigin = symbolic.stdout.trim().replace(/^origin\//, "");
  if (symbolic.code === 0 && (fromOrigin === "main" || fromOrigin === "master")) return fromOrigin;
  for (const name of ["main", "master"]) {
    if (await branchExists(dir, `refs/remotes/origin/${name}`)) return name;
    if (await branchExists(dir, `refs/heads/${name}`)) return name;
  }
  if (symbolic.code === 0 && validBranch(fromOrigin)) return fromOrigin;
  return "master";
}

function gitError(result: { stdout: string; stderr: string }, fallback: string): string {
  return (result.stderr || result.stdout || fallback).trim().slice(0, 2000);
}

export async function syncDefaultBranch(dir: string): Promise<{ stashed: boolean; branch: string; summary: string }> {
  if (!fs.existsSync(dir) || !fs.existsSync(path.join(dir, ".git"))) {
    throw new Error(fs.existsSync(dir) ? "Directory is not a git repository" : "Repository directory is missing");
  }
  const fetch = await run("git", ["fetch", "origin", "--prune"], { cwd: dir, timeoutMs: 120_000 });
  if (fetch.code !== 0) throw new Error(gitError(fetch, "git fetch failed"));
  const branch = await syncBranchName(dir);
  const stash = await run("git", ["stash", "push", "-u", "-m", "cloud-agent: sync before pull"], {
    cwd: dir,
    timeoutMs: 120_000,
  });
  if (stash.code !== 0) throw new Error(gitError(stash, "git stash failed"));
  const stashed = !/no local changes to save/i.test(`${stash.stdout}\n${stash.stderr}`);
  const fail = (message: string): never => {
    const text = message.trim() || "Sync failed";
    throw new Error(stashed ? `Local changes were stashed. ${text}` : text);
  };
  const local = await branchExists(dir, `refs/heads/${branch}`);
  const checkoutArgs = local ? ["checkout", branch] : ["checkout", "-B", branch, `origin/${branch}`];
  const checkout = await run("git", checkoutArgs, { cwd: dir, timeoutMs: 30_000 });
  if (checkout.code !== 0) fail(gitError(checkout, `Could not checkout ${branch}`));
  const pull = await run("git", ["pull", "--ff-only", "origin", branch], { cwd: dir, timeoutMs: 120_000 });
  if (pull.code !== 0) fail(gitError(pull, "git pull failed"));
  const summary = [pull.stdout, pull.stderr]
    .map((part) => part.trim())
    .filter(Boolean)
    .join("\n")
    .slice(0, 500);
  return { stashed, branch, summary: summary || `Updated ${branch}` };
}
