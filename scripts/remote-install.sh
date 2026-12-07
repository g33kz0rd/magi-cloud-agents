#!/bin/bash
# Install host dependencies and the cloud-agent service. Run as gik.
set -euo pipefail

DEPLOY_HOST="${DEPLOY_HOST:-192.168.68.61}"
export PATH="$HOME/.opencode/bin:$HOME/.local/bin:$HOME/.grok/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:$PATH"

if [[ "$(id -un)" != "gik" ]]; then
  echo "run this as gik" >&2
  exit 1
fi

sudo DEBIAN_FRONTEND=noninteractive apt-get update
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y \
  tmux git ripgrep build-essential python3 curl ca-certificates openssl pkg-config

if ! command -v gh >/dev/null 2>&1; then
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y gh || true
fi
if ! command -v gh >/dev/null 2>&1; then
  sudo mkdir -p -m 755 /etc/apt/keyrings
  curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg | sudo tee /etc/apt/keyrings/githubcli-archive-keyring.gpg >/dev/null
  sudo chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" | sudo tee /etc/apt/sources.list.d/github-cli.list >/dev/null
  sudo DEBIAN_FRONTEND=noninteractive apt-get update
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y gh
fi

mkdir -p "$HOME/.local/bin" "$HOME/.opencode/bin"
if [[ ! -x "$HOME/.opencode/bin/opencode" ]]; then
  curl -fsSL https://opencode.ai/v2/install | bash
fi
if [[ ! -x "$HOME/.local/bin/grok" ]]; then
  curl -fsSL https://x.ai/cli/unified/install.sh | bash
fi
if [[ ! -x "$HOME/.local/bin/cursor-agent" ]]; then
  curl -fsS https://cursor.com/install | bash
fi

export PATH="$HOME/.opencode/bin:$HOME/.local/bin:$HOME/.grok/bin:$PATH"
hash -r || true

if [[ ! -x "$HOME/.local/bin/grok" ]]; then
  found="$(find "$HOME/.grok" "$HOME/.local" -type f -name grok -perm -111 2>/dev/null | head -n 1 || true)"
  if [[ -n "${found}" ]]; then
    ln -sfn "$found" "$HOME/.local/bin/grok"
  fi
fi
if [[ -x "$HOME/.local/bin/grok" ]]; then
  ln -sfn "$HOME/.local/bin/grok" "$HOME/.local/bin/cursor-cli"
elif [[ -x "$HOME/.local/bin/cursor-agent" ]]; then
  ln -sfn "$HOME/.local/bin/cursor-agent" "$HOME/.local/bin/cursor-cli"
fi

if ! command -v opencode >/dev/null 2>&1 && [[ ! -x "$HOME/.opencode/bin/opencode" ]]; then
  echo "opencode did not install" >&2
  exit 1
fi
if ! command -v grok >/dev/null 2>&1 && ! command -v cursor-agent >/dev/null 2>&1 \
  && [[ ! -x "$HOME/.local/bin/grok" && ! -x "$HOME/.local/bin/cursor-agent" ]]; then
  echo "cursor/grok CLI did not install" >&2
  exit 1
fi

if gh auth status >/dev/null 2>&1; then
  gh auth setup-git || true
else
  echo "gh is installed but not logged in. On this host run: gh auth login"
fi

sudo loginctl enable-linger gik || true
sudo mkdir -p /var/lib/cloud-agent/repos /var/lib/cloud-agent/sessions
sudo chown -R gik:gik /var/lib/cloud-agent

cd /opt/cloud-agent
npm ci
npm run build
npm prune --omit=dev

if [[ ! -s /etc/cloud-agent.env ]]; then
  KEY="$(openssl rand -hex 32)"
  TOKEN="$(openssl rand -hex 32)"
  LAN_PASS="$(openssl rand -hex 24)"
  sudo tee /etc/cloud-agent.env >/dev/null <<EOF
HOST=0.0.0.0
PORT=4000
PUBLIC_URL=http://${DEPLOY_HOST}:4000
ALLOWED_GOOGLE_EMAIL=im.geekah@gmail.com
LAN_LOGIN_PASSWORD=${LAN_PASS}
GOOGLE_CLIENT_ID=
GOOGLE_CLIENT_SECRET=
MASTER_ENCRYPTION_KEY=${KEY}
DATA_DIR=/var/lib/cloud-agent
REPOS_ROOT=/var/lib/cloud-agent/repos
CLOUD_AGENT_API_TOKEN=${TOKEN}
SESSION_TTL_HOURS=168
EOF
  sudo chown root:gik /etc/cloud-agent.env
  sudo chmod 640 /etc/cloud-agent.env
else
  sudo sed -i "s#^PUBLIC_URL=.*#PUBLIC_URL=http://${DEPLOY_HOST}:4000#" /etc/cloud-agent.env
  if ! sudo grep -q '^LAN_LOGIN_PASSWORD=.' /etc/cloud-agent.env; then
    LAN_PASS="$(openssl rand -hex 24)"
    echo "LAN_LOGIN_PASSWORD=${LAN_PASS}" | sudo tee -a /etc/cloud-agent.env >/dev/null
  fi
fi

NODE="$(readlink -f "$(command -v node)")"
sed "s#__NODE__#${NODE}#" /opt/cloud-agent/deploy/cloud-agent.service | sudo tee /etc/systemd/system/cloud-agent.service >/dev/null
sudo systemctl daemon-reload
sudo systemctl enable cloud-agent
sudo systemctl restart cloud-agent

if systemctl list-unit-files caddy.service >/dev/null 2>&1; then
  sudo systemctl stop caddy 2>/dev/null || true
  sudo systemctl disable caddy 2>/dev/null || true
fi

ok=0
for _ in 1 2 3 4 5 6 7 8 9 10 11 12; do
  if curl -fsS http://127.0.0.1:4000/health; then
    echo
    ok=1
    break
  fi
  sleep 1
done
if [[ "$ok" != "1" ]]; then
  sudo systemctl status cloud-agent --no-pager || true
  sudo journalctl -u cloud-agent -n 80 --no-pager || true
  exit 1
fi

echo "---- tools ----"
"$HOME/.opencode/bin/opencode" --version || opencode --version || true
"$HOME/.local/bin/grok" --version || true
"$HOME/.local/bin/cursor-agent" --version || true
tmux -V || true
gh --version || true
node -v
echo "---- auth follow-up ----"
echo "If grok is not signed in: grok login --device-auth"
echo "If cursor-agent is not signed in: NO_OPEN_BROWSER=1 cursor-agent login"
if [[ -f /var/lib/cloud-agent/setup-token ]]; then
  echo "SETUP_TOKEN=$(tr -d '\n' < /var/lib/cloud-agent/setup-token)"
fi
sudo awk -F= '/^CLOUD_AGENT_API_TOKEN=/{print "API_TOKEN="$2}' /etc/cloud-agent.env
echo "URL=http://${DEPLOY_HOST}:4000"
