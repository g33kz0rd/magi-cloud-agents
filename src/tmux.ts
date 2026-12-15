import path from "node:path";
import { config } from "./context.js";
import { run, type ProcResult } from "./proc.js";

export const TMUX_HOST_UNIT = "cloud-agent-tmux.service";

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function tmuxSocket(): string {
  return path.join(config().dataDir, "tmux.sock");
}

function userBusEnv(): NodeJS.ProcessEnv {
  const uid = typeof process.getuid === "function" ? process.getuid() : 1000;
  const runtime = process.env.XDG_RUNTIME_DIR || `/run/user/${uid}`;
  return {
    XDG_RUNTIME_DIR: runtime,
    DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS || `unix:path=${runtime}/bus`,
  };
}

/** True only when the user tmux host is active. A missing host must not start a server in this process. */
export async function tmuxHostUp(): Promise<boolean> {
  const result = await run("systemctl", ["--user", "is-active", TMUX_HOST_UNIT], {
    timeoutMs: 5_000,
    env: userBusEnv(),
  });
  return result.code === 0 && result.stdout.trim() === "active";
}

async function tmux(args: string[], timeoutMs = 5_000): Promise<ProcResult> {
  if (!(await tmuxHostUp())) {
    throw new Error("cloud-agent tmux host is not running");
  }
  return run("tmux", ["-S", tmuxSocket(), ...args], { timeoutMs });
}

export async function tmuxHas(name: string): Promise<boolean> {
  const result = await tmux(["has-session", "-t", name]);
  return result.code === 0;
}

export async function tmuxKill(name: string): Promise<void> {
  await tmux(["kill-session", "-t", name]);
}

export async function tmuxNew(name: string, cwd: string, script: string): Promise<void> {
  const result = await tmux(["new-session", "-d", "-s", name, "-c", cwd, "--", "bash", script], 10_000);
  if (result.code !== 0) {
    throw new Error(result.stderr.trim() || result.stdout.trim() || "tmux new-session failed");
  }
  await tmuxPersist(name);
}

/** Keep the pane after the agent exits, and let the session reach the browser clipboard. */
export async function tmuxPersist(name: string): Promise<void> {
  await tmux(["set-option", "-t", name, "remain-on-exit", "on"]);
  await tmux(["set-option", "-t", name, "destroy-unattached", "off"]);
  await tmux(["set-option", "-t", name, "set-clipboard", "on"]);
}

export async function capturePaneAnsi(name: string): Promise<string> {
  const result = await tmux(["capture-pane", "-e", "-p", "-t", name]);
  if (result.code !== 0) return "";
  return result.stdout;
}

async function clientName(session: string, pid: number): Promise<string> {
  const listed = await tmux(["list-clients", "-t", session, "-F", "#{client_pid}\t#{client_name}"]);
  if (listed.code !== 0) return "";
  const line = listed.stdout.split("\n").find((item) => item.startsWith(`${pid}\t`));
  return line?.split("\t")[1]?.trim() || "";
}

export async function refreshClient(session: string, pid: number): Promise<void> {
  const name = await clientName(session, pid);
  if (!name) return;
  await tmux(["refresh-client", "-t", name]);
}

export async function detachClientPid(session: string, pid: number): Promise<void> {
  const name = await clientName(session, pid);
  if (name) {
    const result = await tmux(["detach-client", "-t", name]);
    if (result.code === 0) return;
  }
  if (pid <= 0) return;
  try {
    process.kill(pid, "SIGHUP");
  } catch {
    // The client already exited.
  }
}

export async function sendKeys(name: string, text: string): Promise<void> {
  const literal = await tmux(["send-keys", "-t", name, "-l", "--", text]);
  if (literal.code !== 0) throw new Error(literal.stderr.trim() || "tmux send-keys failed");
  const enter = await tmux(["send-keys", "-t", name, "Enter"]);
  if (enter.code !== 0) throw new Error(enter.stderr.trim() || "tmux send-keys Enter failed");
}

export async function capturePane(name: string): Promise<string> {
  const result = await tmux(["capture-pane", "-p", "-t", name, "-S", "-160"]);
  if (result.code !== 0) return "";
  const lines = result.stdout.replace(/\s+$/u, "").split("\n").slice(-120);
  return lines.join("\n").slice(-16_000);
}

/** A live pane prints an empty exit status, so the fields cannot be space-separated. */
export function parsePaneStatus(raw: string): { dead: boolean; exitCode: number | null; pid: number | null } {
  const line = raw.trim().split("\n")[0] ?? "";
  const [dead, status, pid] = line.split("|");
  const code = (status ?? "").trim();
  const pidNum = Number((pid ?? "").trim());
  return {
    dead: (dead ?? "").trim() === "1",
    exitCode: code === "" ? null : Number(code),
    pid: Number.isFinite(pidNum) && pidNum > 0 ? pidNum : null,
  };
}

export async function paneState(name: string): Promise<{ dead: boolean; exitCode: number | null; pid: number | null }> {
  const result = await tmux(["list-panes", "-t", name, "-F", "#{pane_dead}|#{pane_dead_status}|#{pane_pid}"]);
  if (result.code !== 0) return { dead: false, exitCode: null, pid: null };
  return parsePaneStatus(result.stdout);
}

export async function signalPane(name: string, signal: "STOP" | "CONT"): Promise<void> {
  const pane = await paneState(name);
  if (!pane.pid) return;
  const ps = await run("ps", ["-o", "pgid=", "-p", String(pane.pid)], { timeoutMs: 5_000 });
  const server = await tmux(["display-message", "-p", "-t", name, "#{pid}"]);
  const pgid = Number(ps.stdout.trim());
  const serverPid = Number(server.stdout.trim());
  try {
    if (pgid > 1 && pgid !== serverPid) process.kill(-pgid, signal);
    else process.kill(pane.pid, signal);
  } catch {
    try {
      process.kill(pane.pid, signal);
    } catch {
      // The pane already exited.
    }
  }
}

export async function isPaneStopped(name: string): Promise<boolean> {
  const pane = await paneState(name);
  if (!pane.pid) return false;
  const ps = await run("ps", ["-o", "stat=", "-p", String(pane.pid)], { timeoutMs: 5_000 });
  return ps.stdout.includes("T");
}
