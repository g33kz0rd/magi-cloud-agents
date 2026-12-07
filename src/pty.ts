import type { FastifyRequest } from "fastify";
import type { IPty } from "node-pty";
import pty from "node-pty";
import type { WebSocket } from "ws";
import { HttpError } from "./errors.js";
import { requireSession } from "./sessions.js";

interface ClientMessage {
  type?: string;
  data?: string;
  cols?: number;
  rows?: number;
}

export function attachPty(socket: WebSocket, request: FastifyRequest): void {
  const { id } = request.params as { id: string };
  let term: IPty | null = null;
  const send = (text: string) => {
    if (socket.readyState === socket.OPEN) socket.send(text);
  };

  try {
    const session = requireSession(id);
    if (session.queued) {
      send("\r\n[cloud-agent] Waiting for the other session to stop working.\r\n");
      socket.close();
      return;
    }
    term = pty.spawn("tmux", ["attach-session", "-t", session.tmux_name], {
      name: "xterm-256color",
      cols: 120,
      rows: 32,
      cwd: process.env.HOME || "/",
      env: { ...process.env, TERM: "xterm-256color" } as Record<string, string>,
    });
  } catch (err) {
    const message = err instanceof HttpError ? err.message : err instanceof Error ? err.message : "cannot attach";
    send(`\r\n[cloud-agent] ${message}\r\n`);
    socket.close();
    return;
  }

  const attached = term;
  attached.onData((data) => send(data));
  attached.onExit(() => {
    send("\r\n[cloud-agent] terminal detached\r\n");
    socket.close();
  });

  socket.on("message", (raw) => {
    let message: ClientMessage;
    try {
      message = JSON.parse(rawToString(raw)) as ClientMessage;
    } catch {
      return;
    }
    if (message.type === "resize" && message.cols && message.rows) {
      attached.resize(Math.max(2, message.cols), Math.max(2, message.rows));
      return;
    }
    if (message.type !== "input" || typeof message.data !== "string") return;
    try {
      const current = requireSession(id);
      if (current.state === "archived") return;
    } catch {
      return;
    }
    attached.write(message.data);
  });

  socket.on("close", () => {
    attached.kill();
  });
}

function rawToString(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (Buffer.isBuffer(raw)) return raw.toString("utf8");
  if (Array.isArray(raw)) return Buffer.concat(raw).toString("utf8");
  return Buffer.from(raw as ArrayBuffer).toString("utf8");
}
