/**
 * Decisions that must not touch a live tmux server. The host shares a user
 * systemd unit, outside the web process, so a down host is not a dead session.
 */

export function sessionLost(hostUp: boolean, hasSession: boolean, state: string): boolean {
  if (!hostUp || hasSession) return false;
  return state === "working" || state === "waiting";
}

/** A prompt typed into the pane after launch. Eligible only while that pane can still take it. */
export function pendingPromptReady(hostUp: boolean, hasPending: boolean, paneAlive: boolean): boolean {
  return hostUp && hasPending && paneAlive;
}
