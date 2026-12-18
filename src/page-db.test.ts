import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { latestSessionPage, listSessionPages, openPageDb, saveSessionPage } from "./page-db.js";

function page(text: string, href = ""): { cols: number; rows: number; blocks: unknown[] } {
  return {
    cols: 200,
    rows: 64,
    blocks: [
      { kind: "paragraph", inlines: [{ text, ...(href ? { href } : {}) }] },
      { kind: "actions", items: [{ label: "Send", cmd: "enter", col: 2, row: 3 }] },
      { kind: "input", label: "Message", value: text, placeholder: "", col: 1, row: 4, multiline: false },
    ],
  };
}

test("parsed pages are stored, deduped, sanitized, and capped per session", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "magi-pages-"));
  openPageDb(path.join(dir, "pages.json"));

  const first = saveSessionPage("sess_a", page("Hello"));
  const again = saveSessionPage("sess_a", page("Hello"));
  assert.equal(first.saved, true);
  assert.equal(again.saved, false);
  assert.equal(again.id, first.id);
  const stored = latestSessionPage("sess_a");
  assert.equal(stored?.cols, 200);
  assert.equal(stored?.rows, 64);
  assert.equal(stored?.blocks.some((block) => block.kind === "input" && block.value === "Hello"), true);

  const linked = saveSessionPage("sess_b", {
    cols: 200,
    rows: 64,
    blocks: [
      { kind: "paragraph", inlines: [{ text: "docs", href: "javascript:alert(1)" }, { text: "guide", href: "https://example.com/guide" }] },
    ],
  });
  assert.equal(linked.saved, true);
  const safe = latestSessionPage("sess_b");
  assert.equal(safe?.links.length, 1);
  assert.equal(safe?.links[0]?.href, "https://example.com/guide");
  assert.equal(JSON.stringify(safe).includes("javascript:"), false);

  const shaped = saveSessionPage("sess_shape", {
    cols: 200,
    rows: 64,
    blocks: [
      { kind: "user", inlines: [{ text: "resize the terminal" }] },
      { kind: "note", inlines: [{ text: "Thought for 1s" }] },
      { kind: "subhead", inlines: [{ text: "What is already in place:" }] },
      { kind: "list", ordered: false, items: [[{ text: "Playwright is on the path" }], [{ text: "docs", href: "https://example.com/docs" }]] },
    ],
  });
  assert.equal(shaped.saved, true);
  const shape = latestSessionPage("sess_shape");
  assert.equal(shape?.blocks.some((block) => block.kind === "user" && block.inlines.some((inline) => inline.text === "resize the terminal")), true);
  assert.equal(shape?.blocks.some((block) => block.kind === "note"), true);
  assert.equal(shape?.blocks.some((block) => block.kind === "subhead"), true);
  assert.equal(shape?.blocks.some((block) => block.kind === "list" && block.items.length === 2), true);
  assert.equal(shape?.links.some((link) => link.href === "https://example.com/docs"), true);

  for (let i = 0; i < 45; i += 1) saveSessionPage("sess_cap", page(`note ${i}`));
  const pages = listSessionPages("sess_cap");
  assert.equal(pages.length, 40);
  assert.equal(latestSessionPage("sess_cap")?.text.includes("note 44"), true);
  assert.equal(pages.some((item) => item.text.includes("note 0")), false);
  assert.equal(listSessionPages("sess_a").length, 1);
  assert.equal(fs.existsSync(path.join(dir, "pages.json")), true);
});
