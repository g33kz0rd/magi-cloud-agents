/**
 * A browser switching sessions only drops its viewer. The tmux client stays while the
 * agent process is still alive, so that hangup cannot cancel the turn.
 */
export function terminalStaysOpen(state: string, paneAlive: boolean): boolean {
  if (state === "working") return true;
  return (state === "waiting" || state === "suspended") && paneAlive;
}
