import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const selfPath = fileURLToPath(import.meta.url);

const root = process.cwd();
const version = fs.readFileSync(path.join(root, "VERSION"), "utf8").trim();
const uiPath = path.join(root, "web", "index.html");
const ui = fs.readFileSync(uiPath, "utf8");
const marker = 'id="prod-link"';

function walk(dir, out) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".git" || entry.name === "web" || entry.name === "src" || entry.name === "dist") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.(html|js|mjs|cjs|ts)$/.test(entry.name)) out.push(full);
  }
}

function serviceRoots() {
  const roots = new Set([root]);
  try {
    const show = execFileSync("systemctl", ["show", "cloud-agent", "-p", "WorkingDirectory", "-p", "FragmentPath", "--no-pager"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    for (const line of show.split("\n")) {
      const value = line.split("=").slice(1).join("=").trim();
      if (!value) continue;
      if (line.startsWith("WorkingDirectory=")) roots.add(value);
      if (line.startsWith("FragmentPath=") && fs.existsSync(value)) {
        const unit = fs.readFileSync(value, "utf8");
        const exec = unit.match(/^ExecStart=\S+\s+(\S+)/m);
        if (exec) roots.add(path.dirname(exec[1]));
      }
    }
  } catch {
    // The unit is not installed in this environment.
  }
  return [...roots];
}

function replaceUi(file) {
  const source = fs.readFileSync(file, "utf8");
  if (!source.includes(marker)) return false;
  if (file.endsWith(".html")) {
    fs.writeFileSync(file, ui);
    return true;
  }
  const start = source.indexOf("<!DOCTYPE html>");
  const end = source.lastIndexOf("</html>");
  if (start === -1 || end === -1 || end < start) return false;
  fs.writeFileSync(file, source.slice(0, start) + ui + source.slice(end + "</html>".length));
  return true;
}

function addVersionRoute(source) {
  if (source.includes('"/version"') || source.includes("'/version'")) return source;
  const match = source.match(/(?:app|fastify|server)\.get\(\s*["']\/health["']/);
  if (!match) return source;
  const name = match[0].split(".")[0];
  const route = `${name}.get("/version", async () => ({ ok: true, service: "cloud-agent", version: ${JSON.stringify(version)} }));\n`;
  return source.replace(match[0], route + match[0]);
}

function addHealthVersion(source) {
  if (!source.includes('service: "cloud-agent"') && !source.includes("service: 'cloud-agent'")) return source;
  if (/service:\s*["']cloud-agent["']\s*,\s*version:/.test(source)) return source;
  return source.replace(
    /service:\s*(["'])cloud-agent\1/g,
    `service: "cloud-agent", version: ${JSON.stringify(version)}`
  );
}

const changed = [];
let uiUpdated = 0;
for (const dir of serviceRoots()) {
  const files = [];
  walk(dir, files);
  for (const file of files) {
    if (file === uiPath || path.resolve(file) === selfPath) continue;
    const before = fs.readFileSync(file, "utf8");
    let next = before;
    if (next.includes(marker)) {
      if (!replaceUi(file)) continue;
      uiUpdated += 1;
      next = fs.readFileSync(file, "utf8");
    }
    const withHealth = addHealthVersion(addVersionRoute(next));
    if (withHealth !== before) {
      fs.writeFileSync(file, withHealth);
      changed.push(file);
    }
  }
}

if (!uiUpdated) {
  const page = path.join(root, "public", "index.html");
  if (fs.existsSync(page) && fs.readFileSync(page, "utf8").includes('id="login-version"')) {
    console.log("ui already current");
  } else {
    console.error("no running cloud-agent page with production/dev repo info was found");
    process.exit(1);
  }
}
console.log(changed.join("\n"));
