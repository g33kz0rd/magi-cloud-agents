import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseRepo } from "./classify.js";

export const MAX_UPLOAD_BYTES = 32 * 1024 * 1024;
export const MAX_UPLOAD_FILES = 200;

const UPLOAD_TOKEN = /^upl_[0-9a-f]{16}$/;
const SESSION_ID = /^sess_[0-9a-f]{8,64}$/;

export interface SavedUpload {
  session_id: string;
  path: string;
  size: number;
  saved_at: string;
}

/** Persistent upload store under the app data directory. */
export function uploadStore(dataDir: string): string {
  return path.join(path.resolve(dataDir), "uploads");
}

/** A relative upload path made only of safe segments, or null. */
export function safeRelative(name: string): string | null {
  const trimmed = name.trim().replaceAll("\\", "/");
  if (!trimmed || trimmed.length > 240 || trimmed.startsWith("/")) return null;
  const parts = trimmed.split("/").filter((part) => part.length > 0 && part !== ".");
  if (!parts.length || parts.length > 16) return null;
  for (const part of parts) {
    if (part === ".." || part === ".git") return null;
    if (/[\u0000-\u001f\u007f]/.test(part)) return null;
  }
  return parts.join("/");
}

/**
 * Folder for files dropped on a session:
 * `<store>/github.com/<owner>/<name>/<session>/drag-n-drop`.
 */
export function dropDirectory(storeRoot: string, slug: string, sessionId: string): string | null {
  if (!SESSION_ID.test(sessionId)) return null;
  const repo = repoUploadsDir(storeRoot, slug);
  if (!repo) return null;
  return path.join(repo, sessionId, "drag-n-drop");
}

/** Folder that holds every saved drop for one repository. */
export function repoUploadsDir(storeRoot: string, slug: string): string | null {
  const parsed = parseRepo(slug);
  if (!parsed || parsed.owner === ".." || parsed.name === "..") return null;
  return path.join(path.resolve(storeRoot), "github.com", parsed.owner, parsed.name);
}

/** Use the pane directory when it is inside the session directory. */
export function chooseUploadRoot(sessionDir: string, paneDir: string): string {
  const root = path.resolve(sessionDir);
  if (!paneDir.trim()) return root;
  const pane = path.resolve(paneDir);
  const relative = path.relative(root, pane);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return root;
  return pane;
}

/** Pane directory when that directory really sits inside the session directory. */
export function resolveUploadRoot(sessionDir: string, paneDir: string): string {
  const session = path.resolve(sessionDir);
  let realSession: string;
  try {
    realSession = fs.realpathSync(session);
  } catch {
    return session;
  }
  const chosen = chooseUploadRoot(session, paneDir);
  try {
    const realChosen = fs.realpathSync(chosen);
    if (!staysInside(realSession, realChosen) || !fs.statSync(realChosen).isDirectory()) return realSession;
    return realChosen;
  } catch {
    return realSession;
  }
}

function staysInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

export function sparePath(file: string, exists: (candidate: string) => boolean): string {
  if (!exists(file)) return file;
  const dir = path.dirname(file);
  const ext = path.extname(file);
  const base = path.basename(file, ext);
  for (let n = 1; n < 1000; n += 1) {
    const candidate = path.join(dir, `${base}-${n}${ext}`);
    if (!exists(candidate)) return candidate;
  }
  return path.join(dir, `${base}-${Date.now()}${ext}`);
}

/**
 * Directory path where the file can be written, still inside the real session directory.
 * Returns null when the name escapes the session directory or a parent is not a directory.
 */
export function prepareUploadFile(root: string, relativeName: string, exists: (candidate: string) => boolean): string | null {
  const relative = safeRelative(relativeName);
  if (!relative) return null;
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(root);
  } catch {
    return null;
  }
  const parts = relative.split("/");
  let current = realRoot;
  try {
    for (let i = 0; i < parts.length - 1; i += 1) {
      current = path.join(current, parts[i]);
      if (fs.existsSync(current)) {
        const listed = fs.lstatSync(current);
        if (!listed.isDirectory() && !listed.isSymbolicLink()) return null;
      } else {
        fs.mkdirSync(current, { mode: 0o755 });
      }
      const real = fs.realpathSync(current);
      if (!staysInside(realRoot, real) || !fs.statSync(real).isDirectory()) return null;
      current = real;
    }
  } catch {
    return null;
  }
  const leaf = path.join(current, parts[parts.length - 1]);
  const finalPath = sparePath(leaf, exists);
  if (path.dirname(finalPath) !== current) return null;
  return finalPath;
}

/** Token for files chosen on the new-session form, before a session id exists. */
export function newUploadToken(): string {
  return `upl_${randomBytes(8).toString("hex")}`;
}

/** Folder `<store>/cloud-agent-uploads/<token>` for files attached before start. */
export function stageDirectory(storeRoot: string, token: string): string | null {
  if (!UPLOAD_TOKEN.test(token)) return null;
  return path.join(path.resolve(storeRoot), "cloud-agent-uploads", token);
}

/** Relative paths of regular files under a staging or drop directory. Symlinks are skipped. */
export function listUploadFiles(dir: string): string[] {
  let root: string;
  try {
    root = fs.realpathSync(dir);
  } catch {
    return [];
  }
  const found: string[] = [];
  const walk = (current: string): void => {
    let names: string[];
    try {
      names = fs.readdirSync(current);
    } catch {
      return;
    }
    for (const name of names) {
      const full = path.join(current, name);
      let listed: fs.Stats;
      try {
        listed = fs.lstatSync(full);
      } catch {
        continue;
      }
      if (listed.isSymbolicLink()) continue;
      if (listed.isDirectory()) {
        walk(full);
        continue;
      }
      if (!listed.isFile()) continue;
      const relative = path.relative(root, full).split(path.sep).join("/");
      if (safeRelative(relative) !== relative) continue;
      found.push(relative);
    }
  };
  walk(root);
  found.sort();
  return found;
}

/** Write one file into a staging directory. The caller supplies a token from newUploadToken. */
export function saveStagedUpload(tempRoot: string, token: string, relativeName: string, bytes: Buffer): { token: string; name: string } {
  if (bytes.length > MAX_UPLOAD_BYTES) throw new Error("File is larger than 32 MB");
  const root = stageDirectory(tempRoot, token);
  if (!root) throw new Error("Invalid upload");
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const dest = prepareUploadFile(root, relativeName, (candidate) => fs.existsSync(candidate));
  if (!dest) throw new Error("Invalid file name");
  fs.writeFileSync(dest, bytes, { mode: 0o644 });
  if (listUploadFiles(root).length > MAX_UPLOAD_FILES) {
    fs.rmSync(dest, { force: true });
    throw new Error("Attach at most 200 files");
  }
  const saved = path.relative(fs.realpathSync(root), dest).split(path.sep).join("/");
  return { token, name: saved };
}

export function discardStage(tempRoot: string, token: string): void {
  const dir = stageDirectory(tempRoot, token);
  if (!dir) throw new Error("Invalid upload");
  fs.rmSync(dir, { recursive: true, force: true });
}

function relocate(src: string, dest: string): void {
  try {
    fs.renameSync(src, dest);
  } catch (err) {
    const code = err && typeof err === "object" && "code" in err ? String((err as { code?: string }).code) : "";
    if (code !== "EXDEV") throw err;
    fs.copyFileSync(src, dest);
    fs.rmSync(src, { force: true });
  }
}

/** Move staged files into the session drop directory and remove the staging folder. */
export function moveStagedUploads(stageDir: string, destRoot: string): string[] {
  const stage = fs.realpathSync(stageDir);
  const saved: string[] = [];
  for (const relative of listUploadFiles(stage)) {
    const src = path.join(stage, ...relative.split("/"));
    const dest = prepareUploadFile(destRoot, relative, (candidate) => fs.existsSync(candidate));
    if (!dest) throw new Error("Invalid file name");
    relocate(src, dest);
    saved.push(dest);
  }
  fs.rmSync(stage, { recursive: true, force: true });
  return saved;
}

/** Append saved file paths so the agent receives them with the opening prompt. */
export function promptWithFiles(prompt: string, paths: string[]): string {
  const files = paths.map((item) => item.trim()).filter(Boolean);
  if (!files.length) return prompt;
  const body = prompt.trim();
  const list = `Attached files:\n${files.join("\n")}`;
  return body ? `${body}\n\n${list}` : list;
}

function fileStamp(file: string): { size: number; saved_at: string } | null {
  try {
    const listed = fs.lstatSync(file);
    if (!listed.isFile() || listed.isSymbolicLink()) return null;
    return { size: listed.size, saved_at: listed.mtime.toISOString() };
  } catch {
    return null;
  }
}

/** Saved drops for a repository, newest first. */
export function listRepoUploads(storeRoot: string, slug: string): SavedUpload[] {
  const repo = repoUploadsDir(storeRoot, slug);
  if (!repo) return [];
  let sessions: string[];
  try {
    sessions = fs.readdirSync(repo);
  } catch {
    return [];
  }
  const found: SavedUpload[] = [];
  for (const sessionId of sessions) {
    if (!SESSION_ID.test(sessionId)) continue;
    const drop = path.join(repo, sessionId, "drag-n-drop");
    for (const relative of listUploadFiles(drop)) {
      const stamp = fileStamp(path.join(drop, ...relative.split("/")));
      if (!stamp) continue;
      found.push({ session_id: sessionId, path: relative, size: stamp.size, saved_at: stamp.saved_at });
    }
  }
  found.sort((a, b) => b.saved_at.localeCompare(a.saved_at) || a.path.localeCompare(b.path) || a.session_id.localeCompare(b.session_id));
  return found;
}

/** Absolute path of one saved drop, or null when it is missing or escapes the store. */
export function resolveRepoUpload(storeRoot: string, slug: string, sessionId: string, relativeName: string): string | null {
  const relative = safeRelative(relativeName);
  if (!relative || relative !== relativeName.trim().replaceAll("\\", "/")) return null;
  const drop = dropDirectory(storeRoot, slug, sessionId);
  if (!drop) return null;
  let realDrop: string;
  try {
    realDrop = fs.realpathSync(drop);
  } catch {
    return null;
  }
  const candidate = path.join(realDrop, ...relative.split("/"));
  try {
    const listed = fs.lstatSync(candidate);
    if (!listed.isFile() || listed.isSymbolicLink()) return null;
    const real = fs.realpathSync(candidate);
    if (!staysInside(realDrop, real)) return null;
    return real;
  } catch {
    return null;
  }
}

function pruneEmpty(dir: string, stopAt: string): void {
  let current = path.resolve(dir);
  const stop = path.resolve(stopAt);
  while (staysInside(stop, current) && current !== stop) {
    try {
      if (fs.readdirSync(current).length) return;
      fs.rmdirSync(current);
    } catch {
      return;
    }
    current = path.dirname(current);
  }
}

/** Delete saved drops. Pass `all` to remove every file for the repository. */
export function deleteRepoUploads(
  storeRoot: string,
  slug: string,
  selection: { all: true } | { files: Array<{ session_id: string; path: string }> },
): number {
  const repo = repoUploadsDir(storeRoot, slug);
  if (!repo) return 0;
  const targets =
    "all" in selection
      ? listRepoUploads(storeRoot, slug).map((file) => ({ session_id: file.session_id, path: file.path }))
      : selection.files;
  let removed = 0;
  const seen = new Set<string>();
  for (const item of targets) {
    const sessionId = typeof item?.session_id === "string" ? item.session_id : "";
    const relative = typeof item?.path === "string" ? item.path : "";
    const key = `${sessionId}\0${relative}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const file = resolveRepoUpload(storeRoot, slug, sessionId, relative);
    if (!file) continue;
    try {
      fs.rmSync(file, { force: true });
      removed += 1;
      pruneEmpty(path.dirname(file), repo);
    } catch {
      continue;
    }
  }
  return removed;
}

function moveTree(src: string, dest: string): void {
  let listed: fs.Stats;
  try {
    listed = fs.lstatSync(src);
  } catch {
    return;
  }
  if (listed.isSymbolicLink()) return;
  if (listed.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true, mode: 0o755 });
    let names: string[] = [];
    try {
      names = fs.readdirSync(src);
    } catch {
      return;
    }
    for (const name of names) moveTree(path.join(src, name), path.join(dest, name));
    try {
      if (!fs.readdirSync(src).length) fs.rmdirSync(src);
    } catch {
      /* leftover files stay in the old folder */
    }
    return;
  }
  if (!listed.isFile()) return;
  if (fs.existsSync(dest)) return;
  fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o755 });
  relocate(src, dest);
}

function leftoverFiles(dir: string): boolean {
  let listed: fs.Stats;
  try {
    listed = fs.lstatSync(dir);
  } catch {
    return false;
  }
  if (listed.isSymbolicLink() || !listed.isDirectory()) return false;
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return false;
  }
  for (const name of names) {
    const full = path.join(dir, name);
    try {
      const item = fs.lstatSync(full);
      if (item.isSymbolicLink()) continue;
      if (item.isFile()) return true;
      if (item.isDirectory() && leftoverFiles(full)) return true;
    } catch {
      continue;
    }
  }
  return false;
}

function linkLegacy(legacy: string, persistent: string): void {
  try {
    if (!fs.existsSync(persistent)) return;
    if (fs.existsSync(legacy)) {
      const listed = fs.lstatSync(legacy);
      if (listed.isSymbolicLink()) return;
      if (!listed.isDirectory() || leftoverFiles(legacy)) return;
      fs.rmSync(legacy, { recursive: true, force: true });
    }
    fs.mkdirSync(path.dirname(legacy), { recursive: true });
    fs.symlinkSync(persistent, legacy);
  } catch {
    /* old absolute paths keep working only while the symlink exists */
  }
}

/**
 * Move drops that were stored under the temp folder into the persistent store,
 * then leave a symlink so earlier session paths still resolve.
 */
export function migrateLegacyUploads(legacyTemp: string, storeRoot: string): void {
  const store = path.resolve(storeRoot);
  fs.mkdirSync(store, { recursive: true, mode: 0o755 });
  const legacyGithub = path.join(path.resolve(legacyTemp), "github.com");
  const persistentGithub = path.join(store, "github.com");
  if (fs.existsSync(legacyGithub)) {
    try {
      if (!fs.lstatSync(legacyGithub).isSymbolicLink()) moveTree(legacyGithub, persistentGithub);
    } catch {
      /* keep going so new drops still land in the store */
    }
  }
  const legacyStage = path.join(path.resolve(legacyTemp), "cloud-agent-uploads");
  const persistentStage = path.join(store, "cloud-agent-uploads");
  if (fs.existsSync(legacyStage)) {
    try {
      if (!fs.lstatSync(legacyStage).isSymbolicLink()) moveTree(legacyStage, persistentStage);
    } catch {
      /* staged files that fail to move stay where they were */
    }
  }
  fs.mkdirSync(persistentGithub, { recursive: true, mode: 0o755 });
  linkLegacy(legacyGithub, persistentGithub);
}

const INLINE_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".pdf": "application/pdf",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/plain; charset=utf-8",
  ".csv": "text/plain; charset=utf-8",
  ".json": "text/plain; charset=utf-8",
  ".log": "text/plain; charset=utf-8",
};

/** Content type and whether the browser should try to display the file. */
export function uploadOpenType(name: string): { type: string; inline: boolean } {
  const ext = path.extname(name).toLowerCase();
  const type = INLINE_TYPES[ext];
  if (type) return { type, inline: true };
  return { type: "application/octet-stream", inline: false };
}
