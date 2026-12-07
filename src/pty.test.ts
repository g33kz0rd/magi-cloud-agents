import assert from "node:assert/strict";
import test from "node:test";
import { terminalStaysOpen } from "./terminal-hold.js";

test("a working session keeps its terminal after the viewer leaves", () => {
  assert.equal(terminalStaysOpen("working", true), true);
  assert.equal(terminalStaysOpen("working", false), true);
});

test("a live waiting or suspended agent keeps its terminal", () => {
  assert.equal(terminalStaysOpen("waiting", true), true);
  assert.equal(terminalStaysOpen("suspended", true), true);
  assert.equal(terminalStaysOpen("waiting", false), false);
  assert.equal(terminalStaysOpen("suspended", false), false);
});

test("a finished, failed, or archived session can drop its viewer terminal", () => {
  for (const state of ["finished", "error", "archived"]) {
    assert.equal(terminalStaysOpen(state, true), false);
    assert.equal(terminalStaysOpen(state, false), false);
  }
});
