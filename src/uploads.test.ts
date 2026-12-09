import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { chooseUploadRoot, dropDirectory, prepareUploadFile, resolveUploadRoot, safeRelative } from "./uploads.js";

test("safeRelative keeps ordinary files and nested drops", () => {
  assert.equal(safeRelative("notes.txt"), "notes.txt");
  assert.equal(safeRelative("drop/a b.txt"), "drop/a b.txt");
  assert.equal(safeRelative("./folder/./file.txt"), "folder/file.txt");
  assert.equal(safeRelative("a\\b.txt"), "a/b.txt");
});

test("safeRelative rejects paths that leave the session directory", () => {
  assert.equal(safeRelative(""), null);
  assert.equal(safeRelative("../etc/passwd"), null);
  assert.equal(safeRelative("/etc/passwd"), null);
  assert.equal(safeRelative("foo/../../x"), null);
  assert.equal(safeRelative(".git/config"), null);
  assert.equal(safeRelative("src/.git/hooks"), null);
  assert.equal(safeRelative("bad\nname"), null);
});

test("dropDirectory keeps a repo URL and session under the temp folder", () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "drop-root-"));
  try {
    assert.equal(
      dropDirectory(temp, "g33kz0rd/magi-cloud-agents", "sess_abcd1234"),
      path.join(temp, "github.com", "g33kz0rd", "magi-cloud-agents", "sess_abcd1234", "drag-n-drop"),
    );
    assert.equal(
      dropDirectory(temp, "https://github.com/g33kz0rd/magi-cloud-agents", "sess_abcd1234"),
      path.join(temp, "github.com", "g33kz0rd", "magi-cloud-agents", "sess_abcd1234", "drag-n-drop"),
    );
    assert.equal(dropDirectory(temp, "../etc", "sess_abcd1234"), null);
    assert.equal(dropDirectory(temp, "g33kz0rd/magi-cloud-agents", "../sess"), null);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test("chooseUploadRoot stays inside the session directory", () => {
  assert.equal(chooseUploadRoot("/repo", "/repo/src"), "/repo/src");
  assert.equal(chooseUploadRoot("/repo", "/tmp"), "/repo");
  assert.equal(chooseUploadRoot("/repo", "/repo/../tmp"), "/repo");
  assert.equal(chooseUploadRoot("/repo", ""), "/repo");
});

test("prepareUploadFile writes inside the session and skips a symlink escape", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "upload-"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "upload-out-"));
  try {
    const created = prepareUploadFile(root, "notes/a.txt", (candidate) => fs.existsSync(candidate));
    const real = fs.realpathSync(root);
    assert.equal(created, path.join(real, "notes", "a.txt"));
    assert.equal(fs.statSync(path.dirname(created!)).isDirectory(), true);

    fs.writeFileSync(created!, "one");
    const spare = prepareUploadFile(root, "notes/a.txt", (candidate) => fs.existsSync(candidate));
    assert.equal(spare, path.join(real, "notes", "a-1.txt"));

    fs.symlinkSync(outside, path.join(root, "escape"));
    assert.equal(prepareUploadFile(root, "escape/secret.txt", (candidate) => fs.existsSync(candidate)), null);

    assert.equal(resolveUploadRoot(root, path.join(root, "escape")), real);
    fs.mkdirSync(path.join(root, "src"));
    assert.equal(resolveUploadRoot(root, path.join(root, "src")), fs.realpathSync(path.join(root, "src")));
    assert.equal(resolveUploadRoot(root, path.join(root, "missing")), real);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});
