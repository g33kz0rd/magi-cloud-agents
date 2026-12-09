import fs from "node:fs";
import path from "node:path";
import { parseRepo } from "./classify.js";

export const MAX_UPLOAD_BYTES = 32 * 1024 * 1024;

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
