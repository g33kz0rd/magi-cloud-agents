import assert from "node:assert/strict";
import test from "node:test";
import { pendingPromptReady, sessionLost } from "./tmux-host.js";

test("a down tmux host does not mark a working session ended", () => {
  assert.equal(sessionLost(false, false, "working"), false);
  assert.equal(sessionLost(false, false, "waiting"), false);
  assert.equal(sessionLost(false, true, "working"), false);
});

test("a missing tmux name ends a working or waiting session only while the host is up", () => {
  assert.equal(sessionLost(true, false, "working"), true);
  assert.equal(sessionLost(true, false, "waiting"), true);
  assert.equal(sessionLost(true, true, "working"), false);
  assert.equal(sessionLost(true, false, "suspended"), false);
  assert.equal(sessionLost(true, false, "finished"), false);
  assert.equal(sessionLost(true, false, "error"), false);
  assert.equal(sessionLost(true, false, "archived"), false);
});

test("a pending prompt is eligible to send once the host and pane are alive", () => {
  assert.equal(pendingPromptReady(true, true, true), true);
  assert.equal(pendingPromptReady(false, true, true), false);
  assert.equal(pendingPromptReady(true, false, true), false);
  assert.equal(pendingPromptReady(true, true, false), false);
});
