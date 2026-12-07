import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const host = process.argv[2] || "192.168.68.61";
const user = process.argv[3] || "gik";

if (!/^[\w.-]+$/.test(host) || !/^[\w.-]+$/.test(user)) {
  console.error("usage: node scripts/deploy.mjs [host] [user]");
  process.exit(1);
}

const key = path.join(process.env.HOME || process.env.USERPROFILE || os.homedir(), ".ssh", "id_ed25519");
const sshBase = ["-i", key, "-o", "IdentitiesOnly=yes", "-o", "ConnectTimeout=12"];
const target = `${user}@${host}`;
const tarball = path.join(root, ".deploy.tgz");
const tarBin = process.platform === "win32" && fs.existsSync("C:\\Windows\\System32\\tar.exe")
  ? "C:\\Windows\\System32\\tar.exe"
  : "tar";

function run(cmd, args, input) {
  const bin = process.platform === "win32" && cmd === "npm" ? "npm.cmd" : cmd;
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      cwd: root,
      stdio: input ? ["pipe", "inherit", "inherit"] : "inherit",
      shell: process.platform === "win32" && cmd === "npm",
    });
    child.on("error", (err) => reject(new Error(`${bin} ${args.join(" ")}: ${err.message}`)));
    child.on("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${cmd} exited ${code}`));
    });
    if (input) child.stdin.end(input);
  });
}

const remote = `set -euo pipefail
rm -rf /tmp/cloud-agent-src
mkdir -p /tmp/cloud-agent-src
tar -xzf /tmp/cloud-agent.tgz -C /tmp/cloud-agent-src
sudo mkdir -p /opt/cloud-agent
sudo chown ${user}:${user} /opt/cloud-agent
find /opt/cloud-agent -mindepth 1 -maxdepth 1 -exec rm -rf {} +
cp -a /tmp/cloud-agent-src/. /opt/cloud-agent/
sed -i 's/\\r$//' /opt/cloud-agent/scripts/remote-install.sh /opt/cloud-agent/deploy/cloud-agent.service
DEPLOY_HOST=${host} bash /opt/cloud-agent/scripts/remote-install.sh
`;

console.log(`deploy cloud-agent → ${target}`);

try {
  await run(tarBin, [
    "-czf",
    tarball,
    "--exclude",
    "node_modules",
    "--exclude",
    "dist",
    "--exclude",
    ".git",
    "--exclude",
    "data",
    "--exclude",
    ".env",
    "--exclude",
    ".deploy.tgz",
    "-C",
    root,
    ".",
  ]);
  await run("ssh", [...sshBase, target, "rm -f /tmp/cloud-agent.tgz"]);
  await run("scp", [...sshBase, tarball, `${target}:/tmp/cloud-agent.tgz`]);
  await run("ssh", [...sshBase, target, "bash", "-s"], remote.replace(/\r/g, ""));
  console.log(`cloud-agent is up at http://${host}:4000`);
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
} finally {
  fs.rmSync(tarball, { force: true });
}
