const RESERVED = new Set(["api", "auth", "health", "version", "mcp", ".well-known"]);

function segment(value: string): boolean {
  return /^[A-Za-z0-9_.-]+$/.test(value) && value !== "." && value !== ".." && !value.includes("..");
}

/** Browser routes: /owner/name and /owner/name/sess_id. Keep in sync with parseRoute in web/index.html. */
export function parseAppPath(input: string): { slug: string; sessionId: string } | null {
  const pathname = (input.split("?")[0] || "/").replace(/\/+$/, "") || "/";
  const parts = pathname.split("/").filter(Boolean);
  if (parts.length !== 2 && parts.length !== 3) return null;
  let owner = "";
  let name = "";
  let sessionId = "";
  try {
    owner = decodeURIComponent(parts[0] || "");
    name = decodeURIComponent(parts[1] || "");
    if (parts.length === 3) sessionId = decodeURIComponent(parts[2] || "");
  } catch {
    return null;
  }
  if (RESERVED.has(owner.toLowerCase())) return null;
  if (!segment(owner) || !segment(name)) return null;
  if (parts.length === 3 && !/^sess_[A-Za-z0-9]+$/.test(sessionId)) return null;
  return { slug: `${owner}/${name}`, sessionId };
}
