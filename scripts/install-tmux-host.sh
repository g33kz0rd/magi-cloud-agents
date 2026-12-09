#!/bin/bash
# Install the user tmux host and start it if it is not already running.
# Never restart it. A restart kills the agent sessions on that server.
set -euo pipefail

if [[ "$(id -un)" != "gik" ]]; then
  echo "run this as gik" >&2
  exit 1
fi

uid="$(id -u)"
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/${uid}}"
export DBUS_SESSION_BUS_ADDRESS="${DBUS_SESSION_BUS_ADDRESS:-unix:path=${XDG_RUNTIME_DIR}/bus}"

unit_src="/opt/cloud-agent/deploy/cloud-agent-tmux.service"
if [[ ! -f "$unit_src" ]]; then
  echo "missing $unit_src" >&2
  exit 1
fi
if [[ ! -f /opt/cloud-agent/deploy/tmux-host.conf ]]; then
  echo "missing /opt/cloud-agent/deploy/tmux-host.conf" >&2
  exit 1
fi
if [[ ! -x /opt/cloud-agent/scripts/tmux-host.sh ]]; then
  echo "missing /opt/cloud-agent/scripts/tmux-host.sh" >&2
  exit 1
fi

dest="${HOME}/.config/systemd/user/cloud-agent-tmux.service"
mkdir -p "$(dirname "$dest")"
if [[ ! -f "$dest" ]] || ! cmp -s "$unit_src" "$dest"; then
  cp "$unit_src" "$dest"
fi

systemctl --user daemon-reload
systemctl --user enable cloud-agent-tmux.service
# start is a no-op when the unit is already active. restart would kill agents.
systemctl --user start cloud-agent-tmux.service
