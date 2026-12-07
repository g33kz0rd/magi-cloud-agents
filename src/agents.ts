import fs from "node:fs";
import path from "node:path";
import { run } from "./proc.js";

export type AgentCli = "opencode" | "cursor-cli";

const helpCache = new Map<string, string>();

export function resolveBinary(cli: AgentCli): string {
  const home = process.env.HOME || "/home/gik";
  const candidates =
    cli === "opencode"
      ? [path.join(home, ".opencode", "bin", "opencode"), "opencode"]
      : [
          path.join(home, ".local", "bin", "cursor-cli"),
          path.join(home, ".local", "bin", "grok"),
          path.join(home, ".local", "bin", "cursor-agent"),
          "grok",
          "cursor-agent",
        ];
  for (const candidate of candidates) {
    if (candidate.includes(path.sep) || candidate.startsWith("/")) {
      if (fs.existsSync(candidate)) return candidate;
      continue;
    }
  }
  return candidates[0] || cli;
}

export async function binaryExists(file: string): Promise<boolean> {
  if (file.includes(path.sep) || file.startsWith("/")) return fs.existsSync(file);
  const found = await run("bash", ["-lc", `command -v ${shellWord(file)}`], { timeoutMs: 5_000 });
  return found.code === 0 && Boolean(found.stdout.trim());
}

export async function resolvedCommand(
  cli: AgentCli,
  model: string,
  resume?: { id: string; reattach: boolean },
): Promise<{ bin: string; args: string[] }> {
  const bin = await existingBinary(cli);
  const help = await helpFor(bin);
  const args: string[] = [];
  if (cli === "opencode" && /(^|\s)--standalone(\s|$)/.test(help)) args.push("--standalone");
  const auto = ["--dangerously-skip-permissions", "--yolo", "--auto-approve"].find((flag) => help.includes(flag));
  if (auto) args.push(auto);
  if (model && /(^|\s)--model(\s|=|$)/m.test(help)) args.push("--model", model);
  if (resume?.id) {
    if (cli === "opencode" && /(^|\s)--session(\s|,|$)/m.test(help)) {
      args.push("--session", resume.id);
      if (resume.reattach && /(^|\s)--continue(\s|,|$)/m.test(help)) args.push("--continue");
    } else if (resume.reattach && /(^|\s)--resume(\s|,|$)/m.test(help)) {
      args.push("--resume", resume.id);
    } else if (/(^|\s)--session-id(\s|,|$)/m.test(help)) {
      args.push("--session-id", resume.id);
    }
  }
  return { bin, args };
}

async function existingBinary(cli: AgentCli): Promise<string> {
  const home = process.env.HOME || "/home/gik";
  const candidates =
    cli === "opencode"
      ? [path.join(home, ".opencode", "bin", "opencode")]
      : [
          path.join(home, ".local", "bin", "cursor-cli"),
          path.join(home, ".local", "bin", "grok"),
          path.join(home, ".local", "bin", "cursor-agent"),
        ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  const names = cli === "opencode" ? ["opencode"] : ["grok", "cursor-agent", "cursor-cli"];
  for (const name of names) {
    const found = await run("bash", ["-lc", `command -v ${shellWord(name)}`], { timeoutMs: 5_000 });
    const line = found.stdout.trim().split("\n")[0];
    if (found.code === 0 && line) return line;
  }
  throw new Error(cli === "opencode" ? "opencode is not installed" : "cursor/grok CLI is not installed");
}

async function helpFor(bin: string): Promise<string> {
  const cached = helpCache.get(bin);
  if (cached !== undefined) return cached;
  const result = await run(bin, ["--help"], { timeoutMs: 8_000 });
  const text = `${result.stdout}\n${result.stderr}`;
  helpCache.set(bin, text);
  return text;
}

export async function versionOf(file: string): Promise<string | null> {
  if (!(await binaryExists(file))) return null;
  const bin = file.includes(path.sep) || file.startsWith("/") ? file : file;
  const result = await run(bin, ["--version"], { timeoutMs: 8_000 });
  const line = `${result.stdout}\n${result.stderr}`.split("\n").map((item) => item.trim()).find(Boolean);
  return line || null;
}

function shellWord(value: string): string {
  if (!/^[A-Za-z0-9._/-]+$/.test(value)) throw new Error("unsafe command name");
  return value;
}
