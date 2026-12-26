import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  GIT_IDENTITY_EMAIL,
  GIT_IDENTITY_NAME,
  cleanRelative,
  clearAgentGitIdentity,
  ensureGitIdentity,
  gitIdentityEnv,
  ignorePlanDir,
  listNestedGitRepos,
  nestedGitDir,
  originRemoteUrl,
  syncDefaultBranch,
} from "./git.js";

const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
};

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, env: gitEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function commitFile(dir: string, name: string, body: string, message: string): void {
  fs.writeFileSync(path.join(dir, name), body);
  git(dir, ["add", name]);
  git(dir, ["commit", "-m", message]);
}

test("cleanRelative keeps a nested path and rejects traversal", () => {
  assert.equal(cleanRelative(""), "");
  assert.equal(cleanRelative("libs/core"), "libs/core");
  assert.equal(cleanRelative("./libs/core/"), "libs/core");
  assert.throws(() => cleanRelative("../x"));
  assert.throws(() => cleanRelative("/etc"));
  assert.throws(() => cleanRelative("libs/../../etc"));
  assert.throws(() => cleanRelative("libs//core"));
});

test("listNestedGitRepos finds nested git directories and skips dependencies", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nested-"));
  try {
    fs.mkdirSync(path.join(root, ".git"));
    fs.mkdirSync(path.join(root, "libs", "core", ".git"), { recursive: true });
    fs.mkdirSync(path.join(root, "libs", "core", "extra"), { recursive: true });
    fs.writeFileSync(path.join(root, "libs", "core", "extra", ".git"), "gitdir: /tmp/example\n");
    fs.mkdirSync(path.join(root, "services"), { recursive: true });
    fs.writeFileSync(path.join(root, "services", ".git"), "gitdir: /tmp/example\n");
    fs.mkdirSync(path.join(root, "node_modules", "pkg", ".git"), { recursive: true });
    fs.mkdirSync(path.join(root, ".hidden", "repo", ".git"), { recursive: true });
    fs.writeFileSync(path.join(root, ".gitmodules"), '[submodule "deep"]\n\tpath = vendor/deep/mod\n');
    fs.mkdirSync(path.join(root, "vendor", "deep", "mod"), { recursive: true });
    fs.writeFileSync(path.join(root, "vendor", "deep", "mod", ".git"), "gitdir: /tmp/example\n");
    assert.deepEqual(listNestedGitRepos(root), ["libs/core", "libs/core/extra", "services", "vendor/deep/mod"]);
    assert.equal(nestedGitDir(root, "libs/core/extra"), path.join(root, "libs", "core", "extra"));
    assert.throws(() => nestedGitDir(root, "../outside"));
    assert.throws(() => nestedGitDir(root, "missing"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("originRemoteUrl reads the nested checkout remote", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "origin-url-"));
  try {
    const nested = path.join(root, "projects", "app");
    fs.mkdirSync(nested, { recursive: true });
    git(root, ["init", "-b", "main"]);
    git(nested, ["init", "-b", "main"]);
    git(nested, ["remote", "add", "origin", "https://github.com/acme/nested-app.git"]);
    assert.equal(originRemoteUrl(nested), "https://github.com/acme/nested-app.git");
    assert.equal(originRemoteUrl(root), "");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("ignorePlanDir follows a submodule gitfile", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gitfile-"));
  try {
    const meta = path.join(root, "meta");
    const work = path.join(root, "work");
    fs.mkdirSync(meta);
    fs.mkdirSync(work);
    fs.writeFileSync(path.join(work, ".git"), "gitdir: ../meta\n");
    ignorePlanDir(work);
    const exclude = fs.readFileSync(path.join(meta, "info", "exclude"), "utf8");
    assert.match(exclude, /\.opencode\//);
    assert.equal(fs.existsSync(path.join(work, ".git", "info")), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("syncDefaultBranch stashes local edits and fast-forwards main", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sync-main-"));
  try {
    const origin = path.join(root, "origin");
    const clone = path.join(root, "clone");
    fs.mkdirSync(origin);
    git(origin, ["init", "-b", "main"]);
    commitFile(origin, "README", "one\n", "one");
    git(root, ["clone", origin, "clone"]);
    fs.writeFileSync(path.join(clone, "README"), "dirty\n");
    fs.writeFileSync(path.join(clone, "notes.txt"), "local\n");
    git(clone, ["checkout", "-b", "feature"]);
    commitFile(origin, "README", "two\n", "two");
    const result = await syncDefaultBranch(clone);
    assert.equal(result.stashed, true);
    assert.equal(result.branch, "main");
    assert.equal(git(clone, ["rev-parse", "--abbrev-ref", "HEAD"]).trim(), "main");
    assert.equal(fs.readFileSync(path.join(clone, "README"), "utf8"), "two\n");
    assert.equal(fs.existsSync(path.join(clone, "notes.txt")), false);
    assert.match(git(clone, ["stash", "list"]), /cloud-agent: sync before pull/);
    const again = await syncDefaultBranch(clone);
    assert.equal(again.stashed, false);
    assert.equal(again.branch, "main");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("syncDefaultBranch pulls master when that is the default branch", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sync-master-"));
  try {
    const origin = path.join(root, "origin");
    const clone = path.join(root, "clone");
    fs.mkdirSync(origin);
    git(origin, ["init", "-b", "master"]);
    commitFile(origin, "README", "one\n", "one");
    git(root, ["clone", origin, "clone"]);
    commitFile(origin, "README", "two\n", "two");
    const result = await syncDefaultBranch(clone);
    assert.equal(result.branch, "master");
    assert.equal(fs.readFileSync(path.join(clone, "README"), "utf8"), "two\n");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("syncDefaultBranch prefers main when origin HEAD is another branch", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sync-develop-"));
  try {
    const origin = path.join(root, "origin");
    const clone = path.join(root, "clone");
    fs.mkdirSync(origin);
    git(origin, ["init", "-b", "develop"]);
    commitFile(origin, "README", "develop\n", "develop");
    git(origin, ["branch", "main"]);
    git(root, ["clone", origin, "clone"]);
    git(origin, ["checkout", "main"]);
    commitFile(origin, "README", "main\n", "main");
    const result = await syncDefaultBranch(clone);
    assert.equal(result.branch, "main");
    assert.equal(git(clone, ["rev-parse", "--abbrev-ref", "HEAD"]).trim(), "main");
    assert.equal(fs.readFileSync(path.join(clone, "README"), "utf8"), "main\n");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("git identity is Marco Paolantonio Pavan for author and committer", () => {
  const env = gitIdentityEnv();
  assert.equal(env.GIT_AUTHOR_NAME, GIT_IDENTITY_NAME);
  assert.equal(env.GIT_AUTHOR_EMAIL, GIT_IDENTITY_EMAIL);
  assert.equal(env.GIT_COMMITTER_NAME, GIT_IDENTITY_NAME);
  assert.equal(env.GIT_COMMITTER_EMAIL, GIT_IDENTITY_EMAIL);
  assert.equal(GIT_IDENTITY_NAME, "Marco Paolantonio Pavan");
  assert.equal(GIT_IDENTITY_EMAIL, "g33kz0rd@gmail.com");
});

test("ensureGitIdentity writes the global author and leaves another local author in place", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "git-id-"));
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "git-id-repo-"));
  try {
    await ensureGitIdentity(home);
    const read = (key: string) =>
      execFileSync("git", ["config", "--global", "--get", key], {
        env: { ...process.env, HOME: home },
        encoding: "utf8",
      }).trim();
    assert.equal(read("user.name"), GIT_IDENTITY_NAME);
    assert.equal(read("user.email"), GIT_IDENTITY_EMAIL);
    git(repo, ["init"]);
    git(repo, ["config", "user.name", "Charli Paolan N22"]);
    git(repo, ["config", "user.email", "charlipaolan@gmail.com"]);
    await clearAgentGitIdentity(repo);
    assert.equal(git(repo, ["config", "--local", "--get", "user.name"]).trim(), "Charli Paolan N22");
    git(repo, ["config", "user.name", "OpenCode Agent"]);
    git(repo, ["config", "user.email", "agent@opencode.dev"]);
    await clearAgentGitIdentity(repo);
    assert.throws(() => git(repo, ["config", "--local", "--get", "user.name"]));
    assert.throws(() => git(repo, ["config", "--local", "--get", "user.email"]));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
