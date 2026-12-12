import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { chooseUploadRoot, discardStage, dropDirectory, listUploadFiles, moveStagedUploads, newUploadToken, prepareUploadFile, promptWithFiles, resolveUploadRoot, safeRelative, saveStagedUpload, stageDirectory } from "./uploads.js";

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

test("staged uploads move into the session drop directory and join the prompt", () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "stage-"));
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "stage-dest-"));
  try {
    const token = newUploadToken();
    assert.equal(stageDirectory(temp, token), path.join(temp, "cloud-agent-uploads", token));
    assert.equal(stageDirectory(temp, "../upl_aaaaaaaaaaaaaaaa"), null);
    assert.equal(stageDirectory(temp, "upl_short"), null);

    const first = saveStagedUpload(temp, token, "notes/a.txt", Buffer.from("one"));
    const second = saveStagedUpload(temp, token, "notes/a.txt", Buffer.from("two"));
    assert.equal(first.name, "notes/a.txt");
    assert.equal(second.name, "notes/a-1.txt");
    assert.deepEqual(listUploadFiles(stageDirectory(temp, token)!), ["notes/a-1.txt", "notes/a.txt"]);

    const stage = stageDirectory(temp, token)!;
    fs.mkdirSync(path.join(dest, "notes"));
    fs.writeFileSync(path.join(dest, "notes", "a.txt"), "already");
    fs.symlinkSync(path.join(dest, "missing"), path.join(stage, "escape"));
    const moved = moveStagedUploads(stage, dest);
    assert.equal(fs.existsSync(stage), false);
    const realDest = fs.realpathSync(dest);
    assert.deepEqual(
      moved.map((file) => path.relative(realDest, file)).sort(),
      ["notes/a-1.txt", "notes/a-2.txt"],
    );
    assert.equal(fs.readFileSync(path.join(dest, "notes", "a.txt"), "utf8"), "already");
    assert.equal(fs.readFileSync(path.join(dest, "notes", "a-1.txt"), "utf8"), "two");
    assert.equal(fs.readFileSync(path.join(dest, "notes", "a-2.txt"), "utf8"), "one");
    assert.equal(fs.existsSync(path.join(dest, "escape")), false);

    assert.equal(promptWithFiles("do the thing", moved), `do the thing\n\nAttached files:\n${moved.join("\n")}`);
    assert.equal(promptWithFiles("do the thing", []), "do the thing");
    assert.throws(() => saveStagedUpload(temp, "nope", "a.txt", Buffer.from("x")), /Invalid upload/);
    discardStage(temp, token);
    assert.equal(fs.existsSync(stageDirectory(temp, token)!), false);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
    fs.rmSync(dest, { recursive: true, force: true });
  }
});
