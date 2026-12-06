#!/bin/bash
# Cloud agent deploys to Artaban only.
# https://magi.marcopaolantonio.com/ is that host's cloud-agent behind nginx.
# Run this from a machine on the mesh. It fast-forwards /opt/cloud-agent to origin/master and restarts the service.
set -euo pipefail

DEPLOY_HOST="${DEPLOY_HOST:-192.168.68.61}"
DEPLOY_USER="${DEPLOY_USER:-gik}"
ROOT="/opt/cloud-agent"

if ! ssh -o BatchMode=yes -o ConnectTimeout=8 -o StrictHostKeyChecking=accept-new \
  "${DEPLOY_USER}@${DEPLOY_HOST}" 'echo ok' >/dev/null 2>&1; then
  echo "cannot reach ${DEPLOY_USER}@${DEPLOY_HOST}: TCP port 22 timed out" >&2
  exit 1
fi

echo "deploying origin/master to ${DEPLOY_USER}@${DEPLOY_HOST}:${ROOT}"

ssh -o BatchMode=yes -o ConnectTimeout=8 -o StrictHostKeyChecking=accept-new \
  "${DEPLOY_USER}@${DEPLOY_HOST}" "bash -s" -- "$ROOT" << 'EOF'
set -euo pipefail
ROOT="$1"
if [[ "$(id -un)" != "gik" ]]; then
  echo "run this as gik" >&2
  exit 1
fi
if [[ ! -d "$ROOT/.git" ]]; then
  echo "missing git checkout at $ROOT" >&2
  exit 1
fi
cd "$ROOT"
git fetch origin master
git checkout master
git pull --ff-only origin master
node scripts/install-ui.mjs
if [[ -f package.json ]]; then
  npm ci
  npm run build
  npm prune --omit=dev
fi
sudo systemctl restart cloud-agent
curl -fsS http://127.0.0.1:4000/health
echo
curl -fsS http://127.0.0.1:4000/version
echo
git rev-parse --short HEAD
EOF
