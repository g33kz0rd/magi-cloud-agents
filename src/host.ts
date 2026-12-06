import fs from "node:fs";
import os from "node:os";
import { versionOf } from "./agents.js";
import { config } from "./context.js";
import { run } from "./proc.js";

export async function hostInfo(): Promise<{
  hostname: string;
  mem_total_bytes: number | null;
  mem_available_bytes: number | null;
  disk_total_bytes: number | null;
  disk_used_bytes: number | null;
  disk_path: string;
  gh_authenticated: boolean;
  gh_status: string;
  opencode: string | null;
  cursor_cli: string | null;
  grok: string | null;
  tmux: boolean;
}> {
  const mem = readMem();
  const disk = await readDisk(config().reposRoot);
  const gh = await run("gh", ["auth", "status"], { timeoutMs: 8_000 });
  const ghText = `${gh.stdout}\n${gh.stderr}`.replace(/gh[pousr]_[A-Za-z0-9_]+/g, "[redacted]").trim();
  const home = process.env.HOME || "/home/gik";
  const [opencode, grok, cursorAgent, tmux] = await Promise.all([
    versionOf(`${home}/.opencode/bin/opencode`),
    versionOf(`${home}/.local/bin/grok`),
    versionOf(`${home}/.local/bin/cursor-agent`),
    run("tmux", ["-V"], { timeoutMs: 4_000 }),
  ]);
  return {
    hostname: os.hostname(),
    mem_total_bytes: mem.total,
    mem_available_bytes: mem.available,
    disk_total_bytes: disk.total,
    disk_used_bytes: disk.used,
    disk_path: disk.path,
    gh_authenticated: gh.code === 0,
    gh_status: ghText.split("\n").slice(0, 4).join(" ").slice(0, 300),
    opencode,
    cursor_cli: cursorAgent || grok,
    grok,
    tmux: tmux.code === 0,
  };
}

function readMem(): { total: number | null; available: number | null } {
  if (!fs.existsSync("/proc/meminfo")) return { total: null, available: null };
  const text = fs.readFileSync("/proc/meminfo", "utf8");
  const total = text.match(/MemTotal:\s+(\d+)/);
  const available = text.match(/MemAvailable:\s+(\d+)/);
  return {
    total: total ? Number(total[1]) * 1024 : null,
    available: available ? Number(available[1]) * 1024 : null,
  };
}

async function readDisk(target: string): Promise<{ total: number | null; used: number | null; path: string }> {
  const probe = fs.existsSync(target) ? target : "/";
  const result = await run("df", ["-B1", "-P", probe], { timeoutMs: 5_000 });
  const line = result.stdout.trim().split("\n").at(-1) || "";
  const parts = line.split(/\s+/);
  if (result.code !== 0 || parts.length < 4) return { total: null, used: null, path: probe };
  return { total: Number(parts[1]), used: Number(parts[2]), path: probe };
}
