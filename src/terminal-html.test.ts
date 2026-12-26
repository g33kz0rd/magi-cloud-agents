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
  promptTokens: (text: string) => Array<{ kind: string; text?: string; href?: string; name?: string }>;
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
  assert.equal(page.blocks.some((block) => block.kind === "input"), false);
  assert.equal(page.text.includes("hello"), false);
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
  assert.equal(page.blocks.some((block) => block.kind === "input"), false);
  assert.equal(page.text.includes("Ask anything"), false);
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
  ], { cursorRow: -1, rows: 64 });
  const rendered = html.renderPage(page);
  assert.equal(rendered.includes("<b>"), false);
  assert.match(rendered, /&lt;b&gt;&amp;/);
  assert.equal(rendered.includes("<form class=\"html-field\">"), false);
  assert.equal(rendered.includes("<textarea"), false);
  assert.equal(rendered.includes("<input"), false);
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

test("a cursor screen keeps the transcript and drops the clock and the status bar", () => {
  const page = html.pageFromLines([
    { runs: [{ text: "is chosen and when the size is          9:29 PM" }] },
    { runs: [{ text: "recalculated. Shift+Enter keeps a line break." }] },
    { runs: [{ text: "> you forgot the input so i can prompt" }] },
    { runs: [{ text: "used to happen when i clicked the session" }] },
    { runs: [{ text: "" }] },
    { runs: [{ text: "◆ Thought for 1m23s The prompt box is missing when the screen redraws." }] },
    { runs: [{ text: "◆ Explored 4 files, 3 searches >" }] },
    { runs: [{ text: "HTML is not hardened     ▼ Stashed › Grok 4.7 (high) · always-approve Shift+Tab:mode Ctrl+x:shortcuts" }] },
    { runs: [{ text: "[sess_8cf30:cursor-cli* \"Cursor HTML page togg\" 22:39 15-Dec" }] },
  ], { cursorRow: -1, rows: 64 });
  assert.equal(page.text.includes("9:29"), false);
  assert.equal(page.text.includes("Shift+Tab"), false);
  assert.equal(page.text.includes("sess_"), false);
  assert.equal(page.text.includes("Stashed"), false);
  assert.match(page.text, /is chosen and when the size is recalculated\./);
  assert.match(page.text, /Shift\+Enter keeps a line break/);
  const user = page.blocks.find((block) => block.kind === "user");
  assert.equal(user?.inlines?.map((inline) => inline.text).join(""), "you forgot the input so i can prompt used to happen when i clicked the session");
  const note = page.blocks.find((block) => block.kind === "note");
  assert.equal(note?.inlines?.[0]?.text, "Thought for 1m23s");
  assert.match(page.text, /prompt box is missing/);
  const rendered = html.renderPage(page);
  assert.match(rendered, /class="html-user"/);
  assert.match(rendered, /class="html-note"/);
  assert.equal(rendered.includes("Shift+Tab"), false);
  assert.equal(page.text.includes("Explored"), false);
});

test("worked, explored, and the model line stay off the page, and the channel chip sits on the right", () => {
  const page = html.pageFromLines([
    { runs: [{ text: "Worked for 2m14s" }] },
    { runs: [{ text: "Grok 4.7 (high) · always-approve", inverse: true }] },
    { runs: [{ text: "◆ Explored *.md, 5 files, 8 searches" }] },
    { runs: [{ text: "The answer stays." }] },
    { runs: [{ text: "  [unified]" }] },
  ], { cursorRow: -1, rows: 64 });
  assert.equal(page.text.includes("Worked for"), false);
  assert.equal(page.text.includes("Grok 4.7"), false);
  assert.equal(page.text.includes("Explored"), false);
  assert.match(page.text, /The answer stays/);
  const rendered = html.renderPage(page);
  assert.match(rendered, /class="html-button html-channel"/);
  assert.match(rendered, />unified</);
  assert.equal(rendered.includes("always-approve"), false);
  assert.equal(rendered.includes("Worked for"), false);
});

test("a live thinking line sits on the right", () => {
  const page = html.pageFromLines([
    { runs: [{ text: "an X icon to remove it." }] },
    { runs: [{ text: "* Thinking... 3.4s 15s ↓123k" }] },
    { runs: [{ text: " [stop] " }] },
  ], { cursorRow: -1, rows: 64 });
  const rendered = html.renderPage(page);
  assert.match(rendered, /class="html-note html-aside"/);
  assert.match(rendered, /Thinking\.\.\. 3\.4s 15s/);
  assert.match(rendered, />stop</);
  assert.equal(rendered.includes("html-aside\">stop"), false);
});

test("a queued prompt has steer, edit, and remove icons", () => {
  const page = html.pageFromLines([
    { runs: [{ text: "> earlier question" }] },
    { runs: [{ text: "" }] },
    { runs: [{ text: "the answer" }] },
    { runs: [{ text: "The queued prompts stay visible in the answer." }] },
    { runs: [{ text: " · 2 queued, Enter to send now" }] },
    { runs: [{ text: "> fix the border" }, { text: "  [edit] " }, { text: "[Send now]" }] },
    { runs: [{ text: "> align the thinking" }, { text: "  [edit] " }, { text: "[Send now]" }] },
  ], { cursorRow: -1, rows: 64 });
  const rendered = html.renderPage(page);
  assert.equal((rendered.match(/class="html-queue"/g) || []).length, 2);
  assert.match(rendered, /html-queue-text">fix the border</);
  assert.match(rendered, /html-queue-text">align the thinking</);
  assert.match(rendered, /data-queue="steer"[^>]*data-queue-index="0"[^>]*data-queue-count="2"[^>]*data-queue-cell="1"/);
  assert.match(rendered, /data-queue="edit"/);
  assert.match(rendered, /data-queue="remove"[^>]*data-queue-cell="0"/);
  assert.match(rendered, /aria-label="Steer"/);
  assert.match(rendered, /aria-label="Edit"/);
  assert.match(rendered, /aria-label="Remove"/);
  assert.equal(rendered.includes("Send now"), false);
  assert.equal(rendered.includes("2 queued"), false);
  assert.match(rendered, /html-user">earlier question</);
  assert.match(rendered, /The queued prompts stay visible/);
  const plain = html.pageFromLines([
    { runs: [{ text: "1 queued" }] },
    { runs: [{ text: "fix the border" }] },
    { runs: [{ text: "align the thinking" }] },
  ], { cursorRow: -1, rows: 64 });
  const plainHtml = html.renderPage(plain);
  assert.equal((plainHtml.match(/class="html-queue"/g) || []).length, 2);
  assert.match(plainHtml, /data-queue="steer"[^>]*data-queue-cell="0"/);
  assert.match(plainHtml, /data-queue-index="1"[^>]*data-queue-count="2"/);
});

test("activity chips, lists, paths, and the session header stay readable", () => {
  const page = html.pageFromLines([
    { runs: [{ text: "master /v/l/c/r/g33kz0rd/magi-cloud-agents                                          53k / 256k" }] },
    { runs: [{ text: "  [Dashboard]" }] },
    { runs: [{ text: "> improve readability" }] },
    { runs: [{ text: "" }] },
    { runs: [{ text: "◆ Thought for 8.8s" }] },
    { runs: [{ text: "You want the page easier to scan." }] },
    { runs: [{ text: "◈ Explored 4 directories, 13 files, 9 searches" }] },
    { runs: [{ text: "◈ Edited 2 files, explored 13 files, 5 searches, ran 5 commands +119 -3" }] },
    { runs: [{ text: "What is already in place:" }] },
    { runs: [{ text: "• Playwright is on the path in ~/.cache/ms-playwright." }] },
    { runs: [{ text: "• Headless Chromium launches with no display." }] },
    { runs: [{ text: "The server is playwright in ~/.grok/config.toml." }] },
    { runs: [{ text: "  [unified]" }] },
  ], { cursorRow: -1, rows: 64 });
  assert.equal(page.text.includes("magi-cloud-agents"), false);
  assert.equal(page.text.includes("Explored 4 directories"), false);
  assert.equal(page.blocks.some((block) => block.kind === "note" && (block.inlines || []).some((inline) => inline.text.includes("Edited 2 files"))), true);
  assert.equal(page.blocks.some((block) => block.kind === "subhead"), true);
  assert.equal(page.blocks.some((block) => block.kind === "list"), true);
  const rendered = html.renderPage(page);
  assert.match(rendered, /class="html-note"/);
  assert.match(rendered, /class="html-subhead"/);
  assert.match(rendered, /<ul class="html-list">/);
  assert.match(rendered, /<code class="html-inline">~\/\.cache\/ms-playwright<\/code>/);
  assert.match(rendered, /<code class="html-inline">~\/\.grok\/config\.toml<\/code>/);
  assert.match(rendered, /class="html-add">\+119</);
  assert.match(rendered, /class="html-del">-3</);
  assert.equal(rendered.includes("Explored 4 directories"), false);
  assert.match(rendered, />Dashboard</);
  assert.match(rendered, />unified</);
});

test("a user turn opens a section with a divider after the first", () => {
  const page = html.pageFromLines([
    { runs: [{ text: "> first question" }] },
    { runs: [{ text: "" }] },
    { runs: [{ text: "first answer" }] },
    { runs: [{ text: "" }] },
    { runs: [{ text: "> second question" }] },
    { runs: [{ text: "" }] },
    { runs: [{ text: "second answer" }] },
  ], { cursorRow: -1, rows: 64 });
  const rendered = html.renderPage(page);
  assert.equal((rendered.match(/<section class="html-section">/g) || []).length, 2);
  assert.match(rendered, /html-section"><p class="html-user">first question<\/p><p>first answer<\/p><\/section>/);
  assert.match(rendered, /html-section"><p class="html-user">second question<\/p><p>second answer<\/p><\/section>/);
});

test("a pasted archive url or path becomes the filename", () => {
  const archive = html.promptTokens("https://github.com/g33kz0rd/magi-cloud-agents/archive/refs/heads/master.zip");
  assert.equal(archive.length, 1);
  assert.equal(archive[0]?.kind, "file");
  assert.equal(archive[0]?.name, "master.zip");
  assert.match(archive[0]?.href || "", /master\.zip$/);
  const dropped = html.promptTokens("see /tmp/github.com/g33kz0rd/magi-cloud-agents/sess_baf62a4e/drag-n-drop/image.png");
  assert.equal(dropped[0]?.kind, "text");
  assert.equal(dropped[1]?.kind, "file");
  assert.equal(dropped[1]?.name, "image.png");
  assert.match(dropped[1]?.href || "", /image\.png$/);
});

test("the page serves the html view toggle from both copies", () => {
  const web = fs.readFileSync(path.join(root, "web", "index.html"), "utf8");
  const pub = fs.readFileSync(path.join(root, "public", "index.html"), "utf8");
  assert.equal(web, pub);
  assert.match(web, /id="html-view-btn"/);
  assert.match(web, /src="\/terminal-html\.js"/);
  assert.match(web, /id="html-screen"/);
  assert.match(web, /id="html-prompt"/);
  assert.match(web, /aria-labelledby="html-prompt-label"/);
  assert.doesNotMatch(web, /<label>\s*<span[^>]*>Prompt<\/span>/);
  assert.match(web, /html-chip/);
  assert.match(web, /contenteditable="true"/);
  assert.match(web, /html-channel/);
  assert.match(web, /ca-prompt:/);
  assert.match(web, /insertPromptText/);
  assert.match(web, /id="html-composer"/);
  assert.match(web, /html-field/);
  assert.match(web, /fitTerminalSoon/);
  assert.match(web, /resizeSendTimer/);
  assert.match(web, /html-user/);
  assert.match(web, /html-section \+ \.html-section/);
  assert.match(web, /html-subhead/);
  assert.match(web, /html-list/);
  assert.match(web, /html-inline/);
  assert.match(web, /html-queue/);
  assert.match(web, /function runQueue/);
  assert.match(web, /200×64/);
  assert.match(web, /id="repo-info-page"/);
  assert.match(web, /id="repo-info-close"/);
  assert.match(web, /id="repo-new-session"/);
  assert.match(web, /id="repo-status"/);
  assert.match(web, /function paintRepoStatus/);
  assert.match(web, /function repoStatusText/);
  assert.match(web, /data-start-repo/);
  assert.doesNotMatch(web, /data-sync-repo/);
  assert.doesNotMatch(web, /data-files=/);
  assert.match(web, /function openRepoPageSession/);
  assert.match(web, /function nestedRepoUrl/);
  assert.match(web, /paintRepoGithub\(path \? String\(node\.github_url \|\| ""\)\.trim\(\) : parentGithubHref\(repo\.slug\)\)/);
  assert.match(web, /function repoTitle/);
  assert.match(web, /function repoPageTitle/);
  assert.match(web, /function repoFullLabel/);
  assert.match(web, /github_owner/);
  assert.match(web, /fact\("Owner", identity\.owner\)/);
  assert.match(web, /fact\("Subfolder", path\)/);
  assert.match(web, /fact\("Parent", repo\.slug\)/);
  assert.match(web, /fact\("GitHub", nestedRepoUrl\(node\)\)/);
  assert.match(web, /repoBadge\.textContent = repoTitle\(badgeRepo, current\.repo\.workdir \|\| ""\)/);
  assert.match(web, /id="session-pane"/);
  const repoBody = web.match(/id="repo-info-body"[\s\S]*?id="repo-info-sessions"/)?.[0] || "";
  assert.match(repoBody, /class="w-full space-y-6"/);
  assert.match(repoBody, /id="repo-info-tabs"/);
  assert.match(repoBody, /id="repo-tab-sessions"/);
  assert.match(repoBody, /id="repo-files"/);
  assert.match(repoBody, /id="repo-archives"/);
  assert.match(repoBody, /role="tablist"/);
  assert.doesNotMatch(repoBody, /max-w-5xl/);
  assert.doesNotMatch(web, /id="repo-info-modal"/);
  assert.doesNotMatch(web, /id="files-modal"/);
  assert.doesNotMatch(web, /id="archive-modal"/);
  assert.match(web, /id="repo-panel-files"/);
  assert.match(web, /id="repo-panel-archives"/);
  assert.match(web, /id="ui-zoom-slider"/);
  assert.match(web, /id="ui-zoom-slider-repo"/);
  assert.match(web, /min="75" max="200" step="1" value="100"/);
  assert.match(web, /ca-ui-zoom/);
  assert.match(web, /--ui-zoom/);
  assert.match(web, /function pinUiZoomControl/);
  assert.match(web, /function releaseUiZoomControl/);
  assert.match(web, /paintUiZoomHold/);
  assert.match(web, /is-dragging/);
  assert.match(web, /ui-zoom-spacer/);
  assert.match(web, /id="collapse-repos-btn"/);
  assert.match(web, /id="sidebar-foot-toggle"/);
  assert.match(web, /id="sidebar-foot-stats"/);
  assert.match(web, /function toggleAllRepos/);
  assert.match(web, /function toggleSidebarFoot/);
  assert.match(web, /ca-sidebar-foot/);
  assert.match(web, /function playAskSound/);
  assert.match(web, /function noteAskingSessions/);
  assert.match(web, /function alertSessionQuestion/);
  assert.match(web, /needs your answer to continue/);
  assert.match(web, /asked a question and needs your answer to continue/);
  assert.match(web, /session\.asking/);
  assert.match(web, /Notification\.requestPermission/);
});
