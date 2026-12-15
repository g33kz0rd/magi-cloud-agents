import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { STATIC_TERM_COLS, STATIC_TERM_ROWS, allowsHtmlView, htmlViewLocksSize } from "./terminal-view.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sandbox = vm.createContext({});
vm.runInContext(fs.readFileSync(path.join(root, "public", "terminal-html.js"), "utf8"), sandbox);
const html = (sandbox as { TerminalHtml: {
  STATIC_COLS: number;
  STATIC_ROWS: number;
  cssColor: (kind: string, value: number) => string;
  safeHref: (value: string) => string;
  commandBytes: (cmd: string) => string;
  fieldKeys: (previous: string, next: string, submit: boolean) => string;
  pageFromLines: (lines: unknown, options?: unknown) => {
    text: string;
    blocks: Array<{ kind: string; inlines?: Array<{ text: string; href?: string }>; items?: Array<{ label: string; cmd: string }>; value?: string; placeholder?: string; multiline?: boolean }>;
    links: Array<{ href: string; text: string }>;
  };
  renderPage: (page: unknown) => string;
} }).TerminalHtml;

test("the page view uses the same fixed size the pty is spawned at", () => {
  assert.equal(STATIC_TERM_COLS, 200);
  assert.equal(STATIC_TERM_ROWS, 64);
  assert.equal(html.STATIC_COLS, STATIC_TERM_COLS);
  assert.equal(html.STATIC_ROWS, STATIC_TERM_ROWS);
});

test("only a cursor session may lock the pty size", () => {
  assert.equal(allowsHtmlView("cursor-cli"), true);
  assert.equal(allowsHtmlView("opencode"), false);
  assert.equal(allowsHtmlView(""), false);
});

test("any html viewer freezes resize for the shared pty", () => {
  assert.equal(htmlViewLocksSize([]), false);
  assert.equal(htmlViewLocksSize([{ html: false }]), false);
  assert.equal(htmlViewLocksSize([{ html: false }, { html: true }]), true);
});

test("palette and rgb colors match the xterm defaults", () => {
  assert.equal(html.cssColor("palette", 0), "#2e3436");
  assert.equal(html.cssColor("palette", 1), "#cc0000");
  assert.equal(html.cssColor("palette", 196), "rgb(255,0,0)");
  assert.equal(html.cssColor("palette", 232), "rgb(8,8,8)");
  assert.equal(html.cssColor("palette", 255), "rgb(238,238,238)");
  assert.equal(html.cssColor("rgb", 0x33aaff), "rgb(51,170,255)");
  assert.equal(html.cssColor("default", 1), "");
});

test("parsed pages keep links, buttons, and the cursor field", () => {
  const page = html.pageFromLines([
    { runs: [{ text: "Status", bold: true }] },
    { runs: [{ text: "See https://example.com/docs.", href: "" }] },
    { runs: [{ text: "Read ", }, { text: "the guide", href: "https://example.com/guide" }] },
    { runs: [{ text: "❯ hello" }] },
    { runs: [{ text: " [Send]  [Cancel] " }] },
    { runs: [{ text: "  " }, { text: "Accept", inverse: true }, { text: "  " }] },
  ], { cursorRow: 3, cursorCol: 2, cols: 200, rows: 64 });
  assert.equal(page.blocks[0]?.kind, "title");
  assert.equal(page.links.some((link) => link.href === "https://example.com/docs"), true);
  assert.equal(page.links.some((link) => link.href === "https://example.com/guide" && link.text === "the guide"), true);
  const input = page.blocks.find((block) => block.kind === "input");
  assert.equal(input?.value, "hello");
  const send = page.blocks.flatMap((block) => block.items || []).find((item) => item.label === "Send");
  const cancel = page.blocks.flatMap((block) => block.items || []).find((item) => item.label === "Cancel");
  const accept = page.blocks.flatMap((block) => block.items || []).find((item) => item.label === "Accept");
  assert.equal(send?.cmd, "enter");
  assert.equal(cancel?.cmd, "esc");
  assert.equal(accept?.cmd, "enter");
  assert.equal(page.text.includes("❯"), false);
});

test("a dim composer is a placeholder and unsafe urls are not links", () => {
  const page = html.pageFromLines([
    { runs: [{ text: "Ask anything", dim: true }] },
    { runs: [{ text: "click", href: "javascript:alert(1)" }] },
  ], { cursorRow: 0, cursorCol: 0, rows: 64 });
  const input = page.blocks.find((block) => block.kind === "input");
  assert.equal(input?.value, "");
  assert.equal(input?.placeholder, "Ask anything");
  assert.equal(page.links.length, 0);
  assert.equal(html.safeHref("javascript:alert(1)"), "");
  assert.equal(html.safeHref("data:text/html,hi"), "");
  assert.equal(html.safeHref("https://example.com"), "https://example.com");
});

test("wrapped lines join and a long transcript line stays text", () => {
  const page = html.pageFromLines([
    { wrapped: false, runs: [{ text: "Hello " }] },
    { wrapped: true, runs: [{ text: "world" }] },
    { runs: [{ text: "This is a long assistant sentence that should stay a paragraph on the page." }] },
  ], { cursorRow: 2, cursorCol: 1, rows: 64 });
  assert.equal(page.blocks.some((block) => block.kind === "input"), false);
  assert.match(page.text, /Hello world/);
  assert.match(page.text, /assistant sentence/);
});

test("the page renders fields and buttons and escapes text", () => {
  const page = html.pageFromLines([
    { runs: [{ text: "<b>&" }] },
    { runs: [{ text: " [Send] " }] },
  ], { cursorRow: 0, cursorCol: 0, rows: 64 });
  const rendered = html.renderPage(page);
  assert.equal(rendered.includes("<b>"), false);
  assert.match(rendered, /&lt;b&gt;&amp;/);
  assert.match(rendered, /<form class="html-field">/);
  assert.match(rendered, /data-cmd="enter"/);
  assert.match(rendered, /<button type="button"/);
  assert.equal(rendered.includes("javascript:"), false);
  const linked = html.renderPage(html.pageFromLines([
    { runs: [{ text: "https://example.com/a.", href: "" }] },
  ], { cursorRow: -1, rows: 64 }));
  assert.match(linked, /href="https:\/\/example\.com\/a"/);
  assert.match(linked, /target="_blank"/);
  assert.match(linked, /rel="noopener noreferrer"/);
  assert.match(linked, /<\/a>\./);
});

test("button labels and field edits become terminal keys", () => {
  assert.equal(html.commandBytes("enter"), "\r");
  assert.equal(html.commandBytes("esc"), "\x1b");
  assert.equal(html.commandBytes("key:y"), "y");
  assert.equal(html.commandBytes("ctrl:c"), "\x03");
  assert.equal(html.commandBytes("click"), "");
  assert.equal(html.commandBytes("javascript:alert(1)"), "");
  assert.equal(html.fieldKeys("hello", "hello", true), "\r");
  assert.equal(html.fieldKeys("hello", "hey", true), `${"\x1b[C".repeat(5)}${"\x7f".repeat(5)}hey\r`);
  assert.equal(html.fieldKeys("", "hi", false), "hi");
});

test("the page serves the html view toggle from both copies", () => {
  const web = fs.readFileSync(path.join(root, "web", "index.html"), "utf8");
  const pub = fs.readFileSync(path.join(root, "public", "index.html"), "utf8");
  assert.equal(web, pub);
  assert.match(web, /id="html-view-btn"/);
  assert.match(web, /src="\/terminal-html\.js"/);
  assert.match(web, /id="html-screen"/);
  assert.match(web, /id="html-prompt"/);
  assert.match(web, /id="html-composer"/);
  assert.match(web, /html-field/);
  assert.match(web, /fitTerminalSoon/);
  assert.match(web, /200×64/);
});
