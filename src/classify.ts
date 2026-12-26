export type RepoSyncStatus = "error" | "cloned_success" | "changes_not_pushed" | "everything_pushed";

export interface GitInspection {
  ok: boolean;
  dirty: boolean;
  ahead: number;
  hasUpstream: boolean;
  onDefaultBranch: boolean;
}

/**
 * Four explicit repository states from the control-plane plan.
 * A clean default branch that matches its upstream is a fresh clone.
 * A clean non-default branch with nothing left to push has been published.
 */
export function classifyGit(input: GitInspection): RepoSyncStatus {
  if (!input.ok) return "error";
  if (input.dirty || input.ahead > 0) return "changes_not_pushed";
  if (!input.hasUpstream || input.onDefaultBranch) return "cloned_success";
  return "everything_pushed";
}

/** GitHub repository name: letters, numbers, `.`, `-`, `_`, no `.git` suffix. */
export function validRepoName(name: string): boolean {
  const value = name.trim();
  if (value.length < 1 || value.length > 100) return false;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value)) return false;
  if (value.endsWith(".") || value.toLowerCase().endsWith(".git")) return false;
  return true;
}

export function parseRepo(input: string): { owner: string; name: string; slug: string } | null {
  let value = input.trim();
  if (!value) return null;
  value = value.replace(/\.git$/i, "");
  const https = value.match(/^https?:\/\/github\.com\/([^/\s]+)\/([^/\s?#]+)$/i);
  const ssh = value.match(/^git@github\.com:([^/\s]+)\/([^/\s]+)$/i);
  const slug = https ? `${https[1]}/${https[2]}` : ssh ? `${ssh[1]}/${ssh[2]}` : value;
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(slug)) return null;
  const [owner, name] = slug.split("/");
  if (!owner || !name || name === "." || name === "..") return null;
  return { owner, name, slug: `${owner}/${name}` };
}

/** HTTPS GitHub URL for a slug or a git remote, including ssh:// remotes. */
export function githubHttpsUrl(remote: string): string | null {
  let value = remote.trim().replace(/\/+$/, "");
  if (!value) return null;
  const sshUrl = value.match(/^ssh:\/\/(?:git@)?github\.com\/(.+)$/i);
  if (sshUrl?.[1]) value = sshUrl[1];
  const parsed = parseRepo(value);
  return parsed ? `https://github.com/${parsed.slug}` : null;
}

export function validBranch(branch: string): boolean {
  if (!branch || branch.length > 120) return false;
  if (branch.startsWith("-") || branch.startsWith("/") || branch.endsWith("/") || branch.endsWith(".")) {
    return false;
  }
  if (branch.includes("..") || branch.includes("//") || branch.includes("@{") || branch.includes("\\")) {
    return false;
  }
  return /^[A-Za-z0-9._/-]+$/.test(branch);
}

export function validHttpUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error("Enter an http or https URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("URL must start with http:// or https://");
  }
  return url.toString();
}
