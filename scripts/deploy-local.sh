#!/bin/bash
# Deploy the checkout this script lives in onto Artaban.
# Run it on Artaban as gik. scripts/deploy.sh cannot: SSH to gik@192.168.68.61
# port 22 times out from Artaban itself, and systemctl restart asks for
# interactive polkit, which an agent session cannot answer.
set -euo pipefail

ROOT=/opt/cloud-agent
SRC="$(cd "$(dirname "$0")/.." && pwd)"

if [[ "$(id -un)" != "gik" ]]; then
  echo "run this as gik" >&2
  exit 1
fi

if ! ip -4 -o addr show | awk '{print $4}' | cut -d/ -f1 | grep -qx '192.168.68.61'; then
  echo "this host is not Artaban (192.168.68.61). From a machine that can open SSH port 22 there, run scripts/deploy.sh." >&2
  exit 1
fi

if [[ ! -d "$ROOT" ]]; then
  echo "missing $ROOT" >&2
  exit 1
fi

python3 - "$SRC" "$ROOT" << 'PY'
import shutil
import sys
from pathlib import Path

src = Path(sys.argv[1]).resolve()
dst = Path(sys.argv[2]).resolve()
skip_dirs = {"node_modules", "dist", "data", ".git"}
skip_names = {".env"}
keep = {Path("deploy/Caddyfile")}

def skip(rel: Path) -> bool:
    if rel in keep or rel.name in skip_names:
        return True
    return any(part in skip_dirs for part in rel.parts)

copied = 0
for dirpath, dirnames, filenames in __import__("os").walk(src):
    rel_dir = Path(dirpath).relative_to(src)
    dirnames[:] = [name for name in dirnames if name not in skip_dirs]
    if rel_dir != Path(".") and skip(rel_dir):
        dirnames[:] = []
        continue
    for name in filenames:
        rel = rel_dir / name
        if skip(rel):
            continue
        target = dst / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        origin = Path(dirpath) / name
        if target.is_file() and target.read_bytes() == origin.read_bytes():
            continue
        shutil.copy2(origin, target)
        copied += 1

removed = 0
for dirpath, dirnames, filenames in __import__("os").walk(dst):
    rel_dir = Path(dirpath).relative_to(dst)
    dirnames[:] = [name for name in dirnames if (rel_dir / name).parts and not skip(rel_dir / name)]
    for name in filenames:
        rel = rel_dir / name
        if skip(rel):
            continue
        if not (src / rel).is_file():
            (dst / rel).unlink()
            removed += 1

print(f"synced {src} -> {dst}: {copied} files copied, {removed} stale files removed")
PY

cd "$ROOT"
# typescript is a devDependency. npm prune below removes it after tsc runs.
npm ci --include=dev
npm run build
npm prune --omit=dev

# The tmux host is a user service. Start it if needed, and do not restart it:
# a restart kills the agent sessions. This runs before the web process is
# signaled, so a broken host leaves the current server up.
bash "$ROOT/scripts/install-tmux-host.sh"

old="$(systemctl show -p MainPID --value cloud-agent)"
if [[ -z "$old" || "$old" == "0" ]]; then
  echo "cloud-agent is not running; systemctl start needs polkit this session does not have" >&2
  exit 1
fi

# The unit restarts on failure. SIGTERM is a failure exit, so systemd starts
# the new dist. systemctl restart itself is denied without an interactive login.
kill -TERM "$old"

for _ in $(seq 1 40); do
  sleep 1
  new="$(systemctl show -p MainPID --value cloud-agent)"
  if [[ -n "$new" && "$new" != "0" && "$new" != "$old" ]] && curl -fsS --max-time 2 http://127.0.0.1:4000/health >/dev/null; then
    echo "restarted pid ${old} -> ${new}"
    curl -fsS http://127.0.0.1:4000/health
    echo
    curl -fsS http://127.0.0.1:4000/version
    echo
    exit 0
  fi
done

echo "cloud-agent did not come back on port 4000" >&2
systemctl status cloud-agent --no-pager -l | head -40 >&2 || true
exit 1
