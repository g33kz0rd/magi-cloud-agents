import { createHash } from "node:crypto";

export type NotifyStatus = "follow up info required" | "completed" | "error";

export interface NotifySession {
  session_id: string;
  repo: string;
  title: string;
  state: string;
  asking: boolean;
  last_agent_message: string;
  error_message: string | null;
}

export interface NoticeSnapshot {
  asking: number;
  asking_fp: string;
  state: string;
  error_fp: string;
}

export interface NotifyEvent {
  status: NotifyStatus;
  asking: boolean;
  asking_fp: string;
  state: string;
  error_fp: string;
}

export function sessionLabel(title: string, sessionId: string): string {
  return title.trim() || sessionId;
}

export function sessionUrl(publicUrl: string, repo: string, sessionId: string): string {
  return `${publicUrl.replace(/\/$/, "")}/${repo}/${sessionId}`;
}

export function notificationText(input: {
  repo: string;
  title: string;
  sessionId: string;
  status: NotifyStatus;
  url?: string;
  error?: string | null;
}): string {
  const first = `${input.repo} - ${sessionLabel(input.title, input.sessionId)} - ${input.status}`;
  const extra: string[] = [];
  if (input.status === "error" && input.error?.trim()) extra.push(input.error.trim());
  if (input.url) extra.push(input.url);
  return extra.length ? `${first}\n${extra.join("\n")}` : first;
}

export function normalizeUsername(value: string | undefined | null): string {
  return (value || "").trim().replace(/^@/, "").toLowerCase();
}

export function isAllowedTelegramUser(input: {
  userId: number;
  username?: string | null;
  allowedUsername: string;
  pinnedUserId: string;
}): boolean {
  if (!Number.isFinite(input.userId) || input.userId <= 0) return false;
  if (input.pinnedUserId) return String(input.userId) === input.pinnedUserId;
  return normalizeUsername(input.username) === normalizeUsername(input.allowedUsername);
}

export function askingFingerprint(text: string): string {
  const visible = text.replace(/\r/g, "").split("\n").slice(-48).join("\n").trim();
  return createHash("sha256").update(visible).digest("hex").slice(0, 16);
}

export function errorFingerprint(message: string | null | undefined): string {
  return (message || "error").trim() || "error";
}

export function noticeEvents(session: NotifySession, previous: NoticeSnapshot | null): NotifyEvent[] {
  const asking_fp = session.asking ? askingFingerprint(session.last_agent_message) : "";
  const error_fp = session.state === "error" ? errorFingerprint(session.error_message) : "";
  const events: NotifyEvent[] = [];
  if (session.asking && (!previous || !previous.asking || previous.asking_fp !== asking_fp)) {
    events.push({
      status: "follow up info required",
      asking: true,
      asking_fp,
      state: session.state,
      error_fp,
    });
  }
  if (session.state === "finished" && previous?.state !== "finished") {
    events.push({
      status: "completed",
      asking: session.asking,
      asking_fp,
      state: "finished",
      error_fp,
    });
  }
  if (session.state === "error" && (previous?.state !== "error" || previous.error_fp !== error_fp)) {
    events.push({
      status: "error",
      asking: session.asking,
      asking_fp,
      state: "error",
      error_fp,
    });
  }
  return events;
}

export function snapshotFor(session: NotifySession): NoticeSnapshot {
  return {
    asking: session.asking ? 1 : 0,
    asking_fp: session.asking ? askingFingerprint(session.last_agent_message) : "",
    state: session.state,
    error_fp: session.state === "error" ? errorFingerprint(session.error_message) : "",
  };
}

export type BotIntent = "create" | "status" | "sessions" | "repos" | "help" | "cancel" | "followup" | "unknown";

export interface ParsedMessage {
  intent: BotIntent;
  repo: string;
  session: string;
  prompt: string;
  title: string;
}

const REPO_SLUG = /\b([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\b/;
const SESSION_ID = /\b(sess_[A-Za-z0-9]+)\b/;

export function parseTelegramText(raw: string): ParsedMessage {
  const text = raw.trim();
  const empty: ParsedMessage = { intent: "unknown", repo: "", session: "", prompt: "", title: "" };
  if (!text) return empty;

  const command = text.match(/^\/([A-Za-z0-9_]+)(?:@\w+)?(?:\s+([\s\S]*))?$/);
  if (command) {
    const name = command[1].toLowerCase();
    const rest = (command[2] || "").trim();
    if (name === "start" || name === "help") return { ...empty, intent: "help" };
    if (name === "cancel") return { ...empty, intent: "cancel" };
    if (name === "repos") return { ...empty, intent: "repos" };
    if (name === "sessions") return { ...empty, intent: "sessions" };
    if (name === "status") {
      const session = rest.match(SESSION_ID)?.[1] || rest;
      return { ...empty, intent: "status", session, prompt: rest };
    }
    if (name === "new") return parseCreate(rest);
    return empty;
  }

  const lower = text.toLowerCase();
  if (/^(cancel|never mind|stop)\b/.test(lower)) return { ...empty, intent: "cancel" };
  if (/\b(list )?(the )?repos?\b/.test(lower) && !/\bsession/.test(lower)) {
    return { ...empty, intent: "repos" };
  }
  if (/\b(list )?(the )?sessions?\b/.test(lower) && !/\b(start|create|new)\b/.test(lower) && !/\bstatus\b/.test(lower)) {
    return { ...empty, intent: "sessions" };
  }
  if (/\bstatus\b/.test(lower) || /^what(?:'s| is) (?:the )?state\b/.test(lower)) {
    const session = text.match(SESSION_ID)?.[1] || "";
    const repo = text.match(REPO_SLUG)?.[1] || "";
    return { ...empty, intent: "status", session, repo, prompt: text };
  }
  if (/\b(start|create|new)\b/.test(lower) && /\bsession\b/.test(lower)) return parseCreate(text);
  if (SESSION_ID.test(text) && text.split(/\s+/).length <= 3) {
    return { ...empty, intent: "status", session: text.match(SESSION_ID)?.[1] || "" };
  }
  return { ...empty, intent: "unknown", prompt: text, repo: text.match(REPO_SLUG)?.[1] || "", session: text.match(SESSION_ID)?.[1] || "" };
}

function parseCreate(text: string): ParsedMessage {
  const repo = text.match(REPO_SLUG)?.[1] || "";
  let prompt = text
    .replace(/^\/new(?:@\w+)?\s*/i, "")
    .replace(/\b(please\s+)?(start|create|open|new)\s+(a\s+)?(new\s+)?session\b/gi, " ")
    .replace(/\b(on|in|for)\s+[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\b/gi, " ")
    .replace(REPO_SLUG, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (/^(to|for)\s+/i.test(prompt)) prompt = prompt.replace(/^(to|for)\s+/i, "").trim();
  return { intent: "create", repo, session: "", prompt, title: "" };
}

export function topicName(title: string, sessionId: string): string {
  const name = sessionLabel(title, sessionId).slice(0, 128);
  return name || sessionId;
}
