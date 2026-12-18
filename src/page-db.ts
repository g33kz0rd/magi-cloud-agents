import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { HttpError } from "./errors.js";

const PER_SESSION = 40;
const TOTAL = 500;
const MAX_TEXT = 100_000;
const MAX_BLOCKS = 500;
const MAX_INLINES = 200;
const MAX_STRING = 8_000;

export type PageInline = { text: string; bold?: boolean; italic?: boolean; href?: string };
export type PageButton = { label: string; cmd: string; col: number; row: number };
export type PageBlock =
  | { kind: "title" | "paragraph" | "user" | "note" | "subhead"; inlines: PageInline[] }
  | { kind: "list"; ordered: boolean; items: PageInline[][] }
  | { kind: "code"; text: string }
  | { kind: "actions"; items: PageButton[] }
  | { kind: "input"; label: string; value: string; placeholder: string; col: number; row: number; multiline: boolean };

export type PageDoc = {
  id: string;
  sessionId: string;
  at: number;
  cols: number;
  rows: number;
  text: string;
  blocks: PageBlock[];
  links: { href: string; text: string }[];
};

type Store = { docs: PageDoc[] };

let filePath = "";
let docs: PageDoc[] = [];

function cleanString(value: unknown, max: number): string {
  return String(value ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").slice(0, max);
}

function safeHref(value: unknown): string {
  const href = cleanString(value, 2000).trim();
  if (!/^https?:\/\//i.test(href)) return "";
  if (/[\s<>"']/.test(href)) return "";
  return href;
}

function cleanCmd(value: unknown): string {
  const cmd = cleanString(value, 16);
  if (cmd === "enter" || cmd === "esc" || cmd === "click") return cmd;
  if (/^key:[a-zA-Z0-9]$/.test(cmd)) return cmd;
  if (/^ctrl:[a-z]$/.test(cmd)) return cmd;
  return "click";
}

function cellCoord(value: unknown): number {
  const n = Number(value);
  if (!Number.isInteger(n)) return 1;
  return Math.max(1, Math.min(500, n));
}

function cleanInlines(value: unknown): PageInline[] {
  if (!Array.isArray(value)) return [];
  const inlines: PageInline[] = [];
  for (const item of value.slice(0, MAX_INLINES)) {
    if (!item || typeof item !== "object") continue;
    const raw = item as { text?: unknown; bold?: unknown; italic?: unknown; href?: unknown };
    const text = cleanString(raw.text, MAX_STRING);
    if (!text) continue;
    const inline: PageInline = { text };
    if (raw.bold === true) inline.bold = true;
    if (raw.italic === true) inline.italic = true;
    const href = safeHref(raw.href);
    if (href) inline.href = href;
    inlines.push(inline);
  }
  return inlines;
}

function cleanBlock(value: unknown): PageBlock | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as { kind?: unknown; inlines?: unknown; text?: unknown; items?: unknown; label?: unknown; value?: unknown; placeholder?: unknown; col?: unknown; row?: unknown; multiline?: unknown };
  if (raw.kind === "title" || raw.kind === "paragraph" || raw.kind === "user" || raw.kind === "note" || raw.kind === "subhead") {
    const inlines = cleanInlines(raw.inlines);
    if (!inlines.length) return null;
    return { kind: raw.kind, inlines } as PageBlock;
  }
  if (raw.kind === "list") {
    const rawItems = (raw as { items?: unknown; ordered?: unknown }).items;
    if (!Array.isArray(rawItems)) return null;
    const items: PageInline[][] = [];
    for (const item of rawItems.slice(0, 80)) {
      const inlines = cleanInlines(item);
      if (inlines.length) items.push(inlines);
    }
    if (!items.length) return null;
    return { kind: "list", ordered: (raw as { ordered?: unknown }).ordered === true, items };
  }
  if (raw.kind === "code") {
    const text = cleanString(raw.text, MAX_STRING);
    if (!text.trim()) return null;
    return { kind: "code", text };
  }
  if (raw.kind === "actions") {
    if (!Array.isArray(raw.items)) return null;
    const items: PageButton[] = [];
    for (const item of raw.items.slice(0, 40)) {
      if (!item || typeof item !== "object") continue;
      const button = item as { label?: unknown; cmd?: unknown; col?: unknown; row?: unknown };
      const label = cleanString(button.label, 80).trim();
      if (!label) continue;
      items.push({ label, cmd: cleanCmd(button.cmd), col: cellCoord(button.col), row: cellCoord(button.row) });
    }
    if (!items.length) return null;
    return { kind: "actions", items };
  }
  if (raw.kind === "input") {
    return {
      kind: "input",
      label: cleanString(raw.label, 80).trim() || "Message",
      value: cleanString(raw.value, MAX_STRING),
      placeholder: cleanString(raw.placeholder, 200),
      col: cellCoord(raw.col),
      row: cellCoord(raw.row),
      multiline: raw.multiline === true,
    };
  }
  return null;
}

function blockText(block: PageBlock): string {
  if (block.kind === "code") return block.text;
  if (block.kind === "actions") return block.items.map((item) => item.label).join(" ");
  if (block.kind === "input") return block.value || block.placeholder;
  if (block.kind === "list") return block.items.map((item) => item.map((inline) => inline.text).join("")).join("\n");
  return block.inlines.map((inline) => inline.text).join("");
}

function collectLinks(blocks: PageBlock[]): { href: string; text: string }[] {
  const links: { href: string; text: string }[] = [];
  const seen = new Set<string>();
  for (const block of blocks) {
    const groups = block.kind === "list"
      ? block.items
      : (block.kind === "title" || block.kind === "paragraph" || block.kind === "user" || block.kind === "note" || block.kind === "subhead" ? [block.inlines] : []);
    for (const inlines of groups) {
      for (const inline of inlines) {
        if (!inline.href) continue;
        const key = `${inline.href}\n${inline.text}`;
        if (seen.has(key)) continue;
        seen.add(key);
        links.push({ href: inline.href, text: inline.text });
      }
    }
  }
  return links;
}

export function sanitizePage(sessionId: string, input: unknown, cols: number, rows: number): PageDoc | null {
  if (!input || typeof input !== "object") throw new HttpError(400, "Page body is required");
  const raw = input as { blocks?: unknown };
  if (!Array.isArray(raw.blocks)) throw new HttpError(400, "Page blocks are required");
  const blocks: PageBlock[] = [];
  let textLength = 0;
  for (const item of raw.blocks.slice(0, MAX_BLOCKS)) {
    const block = cleanBlock(item);
    if (!block) continue;
    textLength += blockText(block).length;
    if (textLength > MAX_TEXT) break;
    blocks.push(block);
  }
  const text = blocks.map(blockText).join("\n").trim();
  if (!text || !blocks.length) return null;
  return {
    id: randomBytes(12).toString("hex"),
    sessionId,
    at: Date.now(),
    cols: cellCoord(cols),
    rows: cellCoord(rows),
    text,
    blocks,
    links: collectLinks(blocks),
  };
}

function persist(): void {
  if (!filePath) throw new HttpError(500, "Page store is not open");
  const tmp = `${filePath}.tmp`;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify({ docs }));
  fs.renameSync(tmp, filePath);
}

function prune(sessionId: string): void {
  const mine = docs.filter((doc) => doc.sessionId === sessionId);
  if (mine.length > PER_SESSION) {
    const drop = new Set(mine.slice(0, mine.length - PER_SESSION).map((doc) => doc.id));
    docs = docs.filter((doc) => !drop.has(doc.id));
  }
  if (docs.length > TOTAL) docs = docs.slice(docs.length - TOTAL);
}

export function openPageDb(file: string): void {
  filePath = file;
  docs = [];
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Store;
    if (Array.isArray(parsed.docs)) docs = parsed.docs.filter((doc) => doc && typeof doc.id === "string" && typeof doc.sessionId === "string");
  } catch {
    docs = [];
  }
}

export function saveSessionPage(sessionId: string, input: unknown): { ok: true; id: string; saved: boolean } {
  if (!filePath) throw new HttpError(500, "Page store is not open");
  const body = input && typeof input === "object" ? input as { cols?: unknown; rows?: unknown } : {};
  const page = sanitizePage(sessionId, input, Number(body.cols) || 200, Number(body.rows) || 64);
  if (!page) return { ok: true, id: "", saved: false };
  const latest = latestSessionPage(sessionId);
  if (latest && latest.text === page.text) return { ok: true, id: latest.id, saved: false };
  docs.push(page);
  prune(sessionId);
  persist();
  return { ok: true, id: page.id, saved: true };
}

export function latestSessionPage(sessionId: string): PageDoc | null {
  for (let i = docs.length - 1; i >= 0; i -= 1) {
    if (docs[i]?.sessionId === sessionId) return docs[i] ?? null;
  }
  return null;
}

export function listSessionPages(sessionId: string): PageDoc[] {
  return docs.filter((doc) => doc.sessionId === sessionId);
}
