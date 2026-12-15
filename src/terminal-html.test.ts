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
  FG: string;
  BG: string;
  cssColor: (kind: string, value: number) => string;
  renderScreen: (rows: unknown) => string;
  escapeText: (text: string) => string;
} }).TerminalHtml;

test("the html view uses the same fixed size the pty is spawned at", () => {
  assert.equal(STATIC_TERM_COLS, 120);
  assert.equal(STATIC_TERM_ROWS, 32);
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

test("screen html escapes text and drops unsafe colors", () => {
  const rendered = html.renderScreen([
    [{ text: "<b>&", span: 2, fg: "red;background:url(x)", bg: html.BG, bold: true, caret: true }],
    [],
  ]);
  assert.equal(rendered.includes("<b>"), false);
  assert.match(rendered, /&lt;b&gt;&amp;/);
  assert.equal(rendered.includes("url("), false);
  assert.match(rendered, /grid-column:span 2/);
  assert.match(rendered, /is-bold/);
  assert.match(rendered, /is-caret/);
  assert.match(rendered, new RegExp(`background-color:${html.BG.replace("#", "\\#")}`));
  assert.equal(rendered.split('class="html-row"').length - 1, 2);
});

test("the page serves the html view toggle from both copies", () => {
  const web = fs.readFileSync(path.join(root, "web", "index.html"), "utf8");
  const pub = fs.readFileSync(path.join(root, "public", "index.html"), "utf8");
  assert.equal(web, pub);
  assert.match(web, /id="html-view-btn"/);
  assert.match(web, /src="\/terminal-html\.js"/);
  assert.match(web, /id="html-screen"/);
});
