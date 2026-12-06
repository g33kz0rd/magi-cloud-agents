import fs from "node:fs";
import path from "node:path";
import { classifyGit, type RepoSyncStatus } from "./classify.js";
import { run } from "./proc.js";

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

export function ignorePlanDir(dir: string): void {
  const exclude = path.join(dir, ".git", "info", "exclude");
  fs.mkdirSync(path.dirname(exclude), { recursive: true });
  const current = fs.existsSync(exclude) ? fs.readFileSync(exclude, "utf8") : "";
  if (!current.split("\n").some((line) => line.trim() === ".opencode/")) {
    fs.appendFileSync(exclude, `${current.endsWith("\n") || current.length === 0 ? "" : "\n"}.opencode/\n`);
  }
}
