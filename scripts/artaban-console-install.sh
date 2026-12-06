#!/bin/bash
# Run on artaban-4 as gik (local console or any existing SSH session).
set -euo pipefail

LAN_HOST="${LAN_HOST:-192.168.68.62}"
LAN_PORT="${LAN_PORT:-9840}"
DEPLOY_HOST="${DEPLOY_HOST:-192.168.68.61}"

curl -fsSL "http://${LAN_HOST}:${LAN_PORT}/cloud-agent.tgz" -o /tmp/cloud-agent.tgz
rm -rf /tmp/cloud-agent-src
mkdir -p /tmp/cloud-agent-src
tar -xzf /tmp/cloud-agent.tgz -C /tmp/cloud-agent-src
sudo mkdir -p /opt/cloud-agent
sudo chown gik:gik /opt/cloud-agent
find /opt/cloud-agent -mindepth 1 -maxdepth 1 -exec rm -rf {} +
cp -a /tmp/cloud-agent-src/. /opt/cloud-agent/
sed -i 's/\r$//' /opt/cloud-agent/scripts/remote-install.sh /opt/cloud-agent/deploy/cloud-agent.service
DEPLOY_HOST="${DEPLOY_HOST}" bash /opt/cloud-agent/scripts/remote-install.sh