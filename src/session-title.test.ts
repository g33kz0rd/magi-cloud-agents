import assert from "node:assert/strict";
import test from "node:test";
import { cleanSessionTitle, titleForNewSession } from "./session-title.js";

test("a typed name is kept and locked", () => {
  assert.deepEqual(titleForNewSession("do the thing", "  Ship the sidebar  "), {
    title: "Ship the sidebar",
    locked: true,
  });
});

test("a blank name falls back to the first prompt line", () => {
  assert.deepEqual(titleForNewSession("\n\nFix the search\nmore", "   "), {
    title: "Fix the search",
    locked: false,
  });
  assert.deepEqual(titleForNewSession("   "), {
    title: "New session",
    locked: false,
  });
});

test("names collapse whitespace and stop at 120 characters", () => {
  assert.equal(cleanSessionTitle("  a \n b \t c  "), "a b c");
  assert.equal(cleanSessionTitle(`x${"y".repeat(200)}`).length, 120);
  assert.equal(cleanSessionTitle(""), "");
});

test("a prompt line used as a title stops at 80 characters", () => {
  const title = titleForNewSession("z".repeat(200));
  assert.equal(title.title.length, 80);
  assert.equal(title.locked, false);
});
