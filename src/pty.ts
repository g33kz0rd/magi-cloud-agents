import type { FastifyRequest } from "fastify";
import type { IPty } from "node-pty";
import pty from "node-pty";
import type { WebSocket } from "ws";
import { HttpError } from "./errors.js";
import { requireSession } from "./sessions.js";
import { terminalStaysOpen } from "./terminal-hold.js";
import { STATIC_TERM_COLS, STATIC_TERM_ROWS, allowsHtmlView, htmlViewLocksSize } from "./terminal-view.js";
import { capturePaneAnsi, detachClientPid, paneState, refreshClient, tmuxHas, tmuxHostUp, tmuxPersist, tmuxSocket } from "./tmux.js";

interface ClientMessage {
  type?: string;
  data?: string;
  cols?: number;
  rows?: number;
  mode?: string;
}

interface Viewer {
  socket: WebSocket;
  /** Output held until the reconnect snapshot is on screen. Null means stream live. */
  buffer: string[] | null;
  /** Cursor HTML view. While any viewer is in this mode the PTY size stays fixed. */
  html: boolean;
}

interface LivePty {
  id: string;
  tmuxName: string;
  term: IPty;
  viewers: Set<Viewer>;
  exited: boolean;
  releasing: boolean;
}

const pool = new Map<string, LivePty>();
let sweeper: NodeJS.Timeout | null = null;

export function attachPty(socket: WebSocket, request: FastifyRequest): void {
  const { id } = request.params as { id: string };
  const send = (text: string) => {
    if (socket.readyState === socket.OPEN) socket.send(text);
  };

  let session;
  try {
    session = requireSession(id);
  } catch (err) {
    const message = err instanceof HttpError ? err.message : "cannot attach";
    send(`\r\n[cloud-agent] ${message}\r\n`);
    socket.close();
    return;
  }

  const previous = pool.get(id);
  if (session.queued && (!previous || previous.exited)) {
    send("\r\n[cloud-agent] Waiting for the other session to stop working.\r\n");
    socket.close();
    return;
  }

  const live = previous && !previous.exited ? previous : null;
  if (live) {
    watch(live, socket, true);
    return;
  }
  if (previous?.exited) pool.delete(id);
  void openLive(id, session.tmux_name, socket, send);
}

async function openLive(id: string, tmuxName: string, socket: WebSocket, send: (text: string) => void): Promise<void> {
  try {
    if (!(await tmuxHostUp())) throw new Error("cloud-agent tmux host is not running");
    const current = pool.get(id);
    if (current && !current.exited) {
      watch(current, socket, true);
      return;
    }
    watch(openPty(id, tmuxName), socket, false);
  } catch (err) {
    const message = err instanceof Error ? err.message : "cannot attach";
    send(`\r\n[cloud-agent] ${message}\r\n`);
    socket.close();
  }
}

export function startPtySweeper(): void {
  if (sweeper) return;
  sweeper = setInterval(() => {
    void sweepIdlePtys();
  }, 4000);
  sweeper.unref();
}

function openPty(id: string, tmuxName: string): LivePty {
  const term = pty.spawn("tmux", ["-S", tmuxSocket(), "attach-session", "-t", tmuxName], {
    name: "xterm-256color",
    cols: STATIC_TERM_COLS,
    rows: STATIC_TERM_ROWS,
    cwd: process.env.HOME || "/",
    env: { ...process.env, TERM: "xterm-256color" } as Record<string, string>,
  });
  const entry: LivePty = { id, tmuxName, term, viewers: new Set(), exited: false, releasing: false };
  term.onData((data) => {
    for (const viewer of entry.viewers) {
      if (viewer.buffer) {
        viewer.buffer.push(data);
        continue;
      }
      sendTo(viewer.socket, data);
    }
  });
  term.onExit(() => {
    entry.exited = true;
    if (pool.get(id) === entry) pool.delete(id);
    for (const viewer of entry.viewers) {
      sendTo(viewer.socket, "\r\n[cloud-agent] terminal detached\r\n");
      try {
        viewer.socket.close();
      } catch {
        /* already closed */
      }
    }
    entry.viewers.clear();
  });
  pool.set(id, entry);
  void tmuxPersist(tmuxName);
  return entry;
}

function watch(entry: LivePty, socket: WebSocket, reuse: boolean): void {
  const viewer: Viewer = { socket, buffer: reuse ? [] : null, html: false };
  entry.viewers.add(viewer);
  if (reuse) void paint(entry, viewer);

  socket.on("error", () => {
    /* close follows */
  });
  socket.on("message", (raw) => {
    let message: ClientMessage;
    try {
      message = JSON.parse(rawToString(raw)) as ClientMessage;
    } catch {
      return;
    }
    if (entry.exited) return;
    if (message.type === "view") {
      if (message.mode === "xterm") viewer.html = false;
      else if (message.mode === "html") lockHtmlView(entry, viewer);
      return;
    }
    if (message.type === "resize" && message.cols && message.rows) {
      if (htmlViewLocksSize([...entry.viewers])) return;
      try {
        entry.term.resize(Math.max(2, message.cols), Math.max(2, message.rows));
      } catch {
        /* client already exited */
      }
      return;
    }
    if (message.type !== "input" || typeof message.data !== "string") return;
    try {
      const current = requireSession(entry.id);
      if (current.state === "archived") return;
    } catch {
      return;
    }
    try {
      entry.term.write(message.data);
    } catch {
      /* client already exited */
    }
  });
  socket.on("close", () => {
    entry.viewers.delete(viewer);
    if (entry.exited || entry.viewers.size > 0) return;
    void releaseIfIdle(entry);
  });
}

function lockHtmlView(entry: LivePty, viewer: Viewer): void {
  let cli = "";
  try {
    cli = requireSession(entry.id).agent_cli;
  } catch {
    return;
  }
  if (!allowsHtmlView(cli)) return;
  viewer.html = true;
  if (entry.term.cols === STATIC_TERM_COLS && entry.term.rows === STATIC_TERM_ROWS) return;
  try {
    entry.term.resize(STATIC_TERM_COLS, STATIC_TERM_ROWS);
  } catch {
    /* client already exited */
  }
}

async function paint(entry: LivePty, viewer: Viewer): Promise<void> {
  const snap = await capturePaneAnsi(entry.tmuxName);
  if (!entry.viewers.has(viewer) || viewer.socket.readyState !== viewer.socket.OPEN) {
    viewer.buffer = null;
    return;
  }
  if (snap) sendTo(viewer.socket, `\x1b[0m\x1b[H\x1b[J${snap}`);
  const pending = viewer.buffer ? viewer.buffer.splice(0) : [];
  viewer.buffer = null;
  for (const chunk of pending) sendTo(viewer.socket, chunk);
  if (!entry.exited) await refreshClient(entry.tmuxName, entry.term.pid);
}

async function releaseIfIdle(entry: LivePty): Promise<void> {
  if (entry.releasing || entry.exited || entry.viewers.size > 0) return;
  entry.releasing = true;
  try {
    await delay(1200);
    if (!canRelease(entry)) return;
    if (await shouldHold(entry.id)) return;
    if (!(await sessionSettled(entry.id))) {
      await delay(8000);
      if (!canRelease(entry)) return;
      if (await shouldHold(entry.id)) return;
    }
    await detachClientPid(entry.tmuxName, entry.term.pid);
  } finally {
    entry.releasing = false;
  }
}

async function sweepIdlePtys(): Promise<void> {
  for (const entry of pool.values()) {
    if (entry.viewers.size > 0 || entry.exited || entry.releasing) continue;
    entry.releasing = true;
    try {
      if (!canRelease(entry)) continue;
      if (await shouldHold(entry.id)) continue;
      await detachClientPid(entry.tmuxName, entry.term.pid);
    } finally {
      entry.releasing = false;
    }
  }
}

async function sessionSettled(id: string): Promise<boolean> {
  try {
    const state = requireSession(id).state;
    return state === "finished" || state === "error" || state === "archived";
  } catch {
    return true;
  }
}

async function shouldHold(id: string): Promise<boolean> {
  let state = "";
  let tmuxName = "";
  try {
    const row = requireSession(id);
    state = row.state;
    tmuxName = row.tmux_name;
  } catch {
    return false;
  }
  if (state === "working") return true;
  if (state !== "waiting" && state !== "suspended") return false;
  if (!(await tmuxHostUp())) return true;
  if (!(await tmuxHas(tmuxName))) return false;
  const pane = await paneState(tmuxName);
  return terminalStaysOpen(state, !pane.dead && pane.pid !== null);
}

function canRelease(entry: LivePty): boolean {
  return !entry.exited && entry.viewers.size === 0 && pool.get(entry.id) === entry;
}

function sendTo(socket: WebSocket, text: string): void {
  if (socket.readyState !== socket.OPEN) return;
  try {
    socket.send(text);
  } catch {
    /* closing */
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function rawToString(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (Buffer.isBuffer(raw)) return raw.toString("utf8");
  if (Array.isArray(raw)) return Buffer.concat(raw).toString("utf8");
  return Buffer.from(raw as ArrayBuffer).toString("utf8");
}
