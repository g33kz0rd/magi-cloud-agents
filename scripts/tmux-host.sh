#!/bin/bash
# Keep the cloud-agent tmux server in this process's cgroup.
# systemd does not provide a terminal, so a foreground tmux attach exits with
# "not a terminal". The server is started detached and this process stays up
# to supervise it. Stopping the unit kills the server and the agent sessions.
set -euo pipefail

SOCK=/var/lib/cloud-agent/tmux.sock
CONF=/opt/cloud-agent/deploy/tmux-host.conf

rm -f "$SOCK"
tmux -S "$SOCK" -f "$CONF" new-session -d -s _cloud-agent "exec sleep infinity"

while true; do
  pid="$(tmux -S "$SOCK" display-message -p -t _cloud-agent '#{pid}' 2>/dev/null || true)"
  if [[ -z "$pid" ]] || ! kill -0 "$pid" 2>/dev/null; then
    exit 1
  fi
  sleep 5
done
