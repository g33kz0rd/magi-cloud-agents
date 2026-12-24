import assert from "node:assert/strict";
import test from "node:test";
import { paneAsksQuestion, paneAtPrompt, paneLooksBusy } from "./activity.js";
import { parsePaneStatus } from "./tmux.js";

const idleThinkingFooter = `
     Worked for 13s

  ╭────────────────────────────────╮
  │ ❯ Build anything               │
  ╰────────────── Grok 4.7 ────────╯

  Enter:expand  │  Ctrl+e:expand thinking  │  Ctrl+l:add to chat  │  Ctrl+x:shortcuts   [unified]
`;

const idleTranscript = `
The detector matched the word thinking in this finished answer, so the session stayed working.

  ╭────────────────────────────────╮
  │ ❯                              │
  ╰────────────── Grok 4.7 ────────╯

  Shift+Tab:mode  │  Ctrl+x:shortcuts   [unified]
`;

const working = `
   ⠧ Compare idle and working pane footers… 0.0s    24s [stop]

  ╭────────────────────────────────╮
  │ ❯                              │
  ╰────────────── Grok 4.7 ────────╯

  Shift+Tab:mode  │  Ctrl+c:cancel  │  Ctrl+b:send to bg  │  Ctrl+x:shortcuts   [unified]
`;

const typingAtPrompt = `
Worked for 3m52s

  ╭────────────────────────────────╮
  │ ❯ we need to find a better way │
  ╰────────────── Grok 4.7 ────────╯

  Enter:send  │  Alt+Enter:newline  │  Shift+Tab:mode  │  Ctrl+x:shortcuts   [unified]
`;

test("an idle footer that expands a finished thinking block is not work", () => {
  assert.equal(paneLooksBusy(idleThinkingFooter), false);
  assert.equal(paneAtPrompt(idleThinkingFooter), true);
});

const workedForAboveBlanks = `
Worked for 3m44s

${"\n".repeat(12)}
  ╭────────────────────────────────╮
  │ ❯                              │
  ╰────────────── Grok 4.7 ────────╯

  Shift+Tab:mode  │  Ctrl+x:shortcuts   [unified]
`;

test("typing the next message at a finished prompt is not work", () => {
  assert.equal(paneLooksBusy(typingAtPrompt), false);
  assert.equal(paneAtPrompt(typingAtPrompt), true);
});

test("a finished status stays idle when blank rows separate it from the box", () => {
  assert.equal(paneLooksBusy(workedForAboveBlanks), false);
  assert.equal(paneAtPrompt(workedForAboveBlanks), true);
});

test("the word thinking in scrollback does not keep a session working", () => {
  assert.equal(paneLooksBusy(idleTranscript), false);
});

test("a spinner and cancel footer mean the agent is working", () => {
  assert.equal(paneLooksBusy(working), true);
  assert.equal(paneAtPrompt(working), false);
});

test("a spinner stays work when blank rows separate it from the box", () => {
  const spaced = working.replace("╭", `${"\n".repeat(12)}╭`);
  assert.equal(paneLooksBusy(spaced), true);
  assert.equal(paneAtPrompt(spaced), false);
});

test("an interrupt footer means the agent is working", () => {
  assert.equal(paneLooksBusy("esc to interrupt\n"), true);
});

const questionCard = `
Ask: Waiting for answers

  How should the next cycle start?
  1  After the current cycle
  2  Publish the list now
  z  Type your answer here

  ↑↓:move  │  Enter:select  │  Shift+X:dismiss
`;

test("a live question card means the session needs an answer", () => {
  assert.equal(paneAsksQuestion(questionCard), true);
  assert.equal(paneAsksQuestion("Ask: Waiting for answers\n"), true);
  assert.equal(paneAsksQuestion(idleThinkingFooter), false);
  assert.equal(paneAsksQuestion(working), false);
});

test("an answered question left in scrollback is not a live ask", () => {
  const stale = `${questionCard}\n${"later output\n".repeat(60)}${idleThinkingFooter}`;
  assert.equal(paneAsksQuestion(stale), false);
});

test("a live pane keeps its pid when the exit status is empty", () => {
  assert.deepEqual(parsePaneStatus("0||3819585\n"), { dead: false, exitCode: null, pid: 3819585 });
});

test("a dead pane keeps a zero exit code and its pid", () => {
  assert.deepEqual(parsePaneStatus("1|0|3819585"), { dead: true, exitCode: 0, pid: 3819585 });
});
