import { run } from "./proc.js";

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export async function tmuxHas(name: string): Promise<boolean> {
  const result = await run("tmux", ["has-session", "-t", name], { timeoutMs: 5_000 });
  return result.code === 0;
}

export async function tmuxKill(name: string): Promise<void> {
  await run("tmux", ["kill-session", "-t", name], { timeoutMs: 5_000 });
}

export async function tmuxNew(name: string, cwd: string, script: string): Promise<void> {
  const result = await run(
    "tmux",
    ["new-session", "-d", "-s", name, "-c", cwd, "--", "bash", script],
    { timeoutMs: 10_000 },
  );
  if (result.code !== 0) {
    throw new Error(result.stderr.trim() || result.stdout.trim() || "tmux new-session failed");
  }
  await tmuxPersist(name);
}

/** Keep the pane after the agent exits, and keep the session after the last client leaves. */
export async function tmuxPersist(name: string): Promise<void> {
  await run("tmux", ["set-option", "-t", name, "remain-on-exit", "on"], { timeoutMs: 5_000 });
  await run("tmux", ["set-option", "-t", name, "destroy-unattached", "off"], { timeoutMs: 5_000 });
}

export async function capturePaneAnsi(name: string): Promise<string> {
  const result = await run("tmux", ["capture-pane", "-e", "-p", "-t", name], { timeoutMs: 5_000 });
  if (result.code !== 0) return "";
  return result.stdout;
}

async function clientName(session: string, pid: number): Promise<string> {
  const listed = await run("tmux", ["list-clients", "-t", session, "-F", "#{client_pid}\t#{client_name}"], {
    timeoutMs: 5_000,
  });
  if (listed.code !== 0) return "";
  const line = listed.stdout.split("\n").find((item) => item.startsWith(`${pid}\t`));
  return line?.split("\t")[1]?.trim() || "";
}

export async function refreshClient(session: string, pid: number): Promise<void> {
  const name = await clientName(session, pid);
  if (!name) return;
  await run("tmux", ["refresh-client", "-t", name], { timeoutMs: 5_000 });
}

export async function detachClientPid(session: string, pid: number): Promise<void> {
  const name = await clientName(session, pid);
  if (name) {
    const result = await run("tmux", ["detach-client", "-t", name], { timeoutMs: 5_000 });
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
  const literal = await run("tmux", ["send-keys", "-t", name, "-l", "--", text], { timeoutMs: 5_000 });
  if (literal.code !== 0) throw new Error(literal.stderr.trim() || "tmux send-keys failed");
  const enter = await run("tmux", ["send-keys", "-t", name, "Enter"], { timeoutMs: 5_000 });
  if (enter.code !== 0) throw new Error(enter.stderr.trim() || "tmux send-keys Enter failed");
}

export async function capturePane(name: string): Promise<string> {
  const result = await run("tmux", ["capture-pane", "-p", "-t", name, "-S", "-160"], { timeoutMs: 5_000 });
  if (result.code !== 0) return "";
  const lines = result.stdout.replace(/\s+$/u, "").split("\n").slice(-120);
  return lines.join("\n").slice(-16_000);
}

export async function paneState(name: string): Promise<{ dead: boolean; exitCode: number | null; pid: number | null }> {
  const result = await run("tmux", ["list-panes", "-t", name, "-F", "#{pane_dead} #{pane_dead_status} #{pane_pid}"], {
    timeoutMs: 5_000,
  });
  if (result.code !== 0) return { dead: false, exitCode: null, pid: null };
  const [dead, status, pid] = result.stdout.trim().split(/\s+/);
  return {
    dead: dead === "1",
    exitCode: status && status !== "" ? Number(status) : null,
    pid: pid ? Number(pid) : null,
  };
}

export async function signalPane(name: string, signal: "STOP" | "CONT"): Promise<void> {
  const pane = await paneState(name);
  if (!pane.pid) return;
  const ps = await run("ps", ["-o", "pgid=", "-p", String(pane.pid)], { timeoutMs: 5_000 });
  const server = await run("tmux", ["display-message", "-p", "-t", name, "#{pid}"], { timeoutMs: 5_000 });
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
