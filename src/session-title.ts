const NAMED_LIMIT = 120;
const PROMPT_LIMIT = 80;

/** Collapse whitespace and cap a display name. Empty means the caller did not name it. */
export function cleanSessionTitle(value: unknown): string {
  return String(value ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, NAMED_LIMIT);
}

/**
 * A name typed at creation stays put. Otherwise the title is the first line of the prompt,
 * and the agent may replace that later.
 */
export function titleForNewSession(prompt: string, name?: unknown): { title: string; locked: boolean } {
  const named = cleanSessionTitle(name);
  if (named) return { title: named, locked: true };
  const line = String(prompt ?? "")
    .split(/\r?\n/)
    .map((part) => part.trim())
    .find(Boolean) || "New session";
  return { title: line.slice(0, PROMPT_LIMIT), locked: false };
}
