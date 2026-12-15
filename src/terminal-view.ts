/** Fixed PTY size for the cursor page view. Matches the tmux client spawned in pty.ts. */
export const STATIC_TERM_COLS = 200;
export const STATIC_TERM_ROWS = 64;

export function allowsHtmlView(agentCli: string): boolean {
  return agentCli === "cursor-cli";
}

/** One HTML viewer freezes the shared PTY so a fitted xterm cannot resize it. */
export function htmlViewLocksSize(viewers: readonly { html: boolean }[]): boolean {
  return viewers.some((viewer) => viewer.html);
}
