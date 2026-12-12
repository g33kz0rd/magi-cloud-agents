import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseRepo } from "./classify.js";

export const MAX_UPLOAD_BYTES = 32 * 1024 * 1024;
export const MAX_UPLOAD_FILES = 200;

const UPLOAD_TOKEN = /^upl_[0-9a-f]{16}$/;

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
 * Temp folder for files dropped on a session:
 * `<temp>/github.com/<owner>/<name>/<session>/drag-n-drop`.
 */
export function dropDirectory(tempRoot: string, slug: string, sessionId: string): string | null {
  if (!/^sess_[0-9a-f]{8,64}$/.test(sessionId)) return null;
  const parsed = parseRepo(slug);
  if (!parsed || parsed.owner === ".." || parsed.name === "..") return null;
  return path.join(path.resolve(tempRoot), "github.com", parsed.owner, parsed.name, sessionId, "drag-n-drop");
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

/** Temp folder `<temp>/cloud-agent-uploads/<token>` for files attached before start. */
export function stageDirectory(tempRoot: string, token: string): string | null {
  if (!UPLOAD_TOKEN.test(token)) return null;
  return path.join(path.resolve(tempRoot), "cloud-agent-uploads", token);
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
