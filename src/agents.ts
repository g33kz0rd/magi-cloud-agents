import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { run } from "./proc.js";

export type AgentCli = "opencode" | "cursor-cli";

/** OpenCode rejects anything else with "Expected a string starting with ses". */
export const OPENCODE_SESSION_ID = /^ses_[0-9a-f]{64}$/;

export function newAgentSessionId(cli: AgentCli): string {
  if (cli === "opencode") return `ses_${randomBytes(32).toString("hex")}`;
  return randomUUID();
}

/** Catalog ids are not the model ids OpenCode sends to Bedrock. */
export function openCodeModel(model: string): { id: string; effort: "low" | "medium" } | null {
  if (model === "amazon-ergo/ergo-lite") return { id: "bedrock-runtime/global.amazon.ergo-1.0", effort: "low" };
  if (model === "amazon-ergo/ergo-pro") return { id: "bedrock-runtime/global.amazon.ergo-1.0", effort: "medium" };
  return null;
}

export function commandModel(cli: AgentCli, model: string): string {
  if (!model) return "";
  if (cli === "opencode") return openCodeModel(model)?.id || model;
  if (model.startsWith("amazon-ergo/")) return "";
  return model;
}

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
  prompt = "",
): Promise<{ bin: string; args: string[]; promptInArgs: boolean }> {
  const bin = await existingBinary(cli);
  const text = prompt.trim();
  const fresh = Boolean(text) && !resume?.reattach;
  const help = await helpFor(bin, cli === "opencode" && fresh ? ["run", "--help"] : ["--help"]);
  const chosen = commandModel(cli, model);
  const args: string[] = [];
  if (cli === "opencode" && fresh) {
    args.push("run");
    if (hasFlag(help, "--standalone")) args.push("--standalone");
    if (hasFlag(help, "--auto")) args.push("--auto");
    if (chosen && hasFlag(help, "--model")) args.push("--model", chosen);
    if (resume?.id && OPENCODE_SESSION_ID.test(resume.id) && hasFlag(help, "--session")) {
      args.push("--session", resume.id);
    }
    args.push(text);
    return { bin, args, promptInArgs: true };
  }
  if (cli === "opencode" && hasFlag(help, "--standalone")) args.push("--standalone");
  if (cli === "cursor-cli") args.push("--trust");
  if (hasFlag(help, "--always-approve")) args.push("--always-approve");
  else if (hasFlag(help, "--auto")) args.push("--auto");
  else {
    const auto = ["--dangerously-skip-permissions", "--yolo", "--auto-approve"].find((flag) => hasFlag(help, flag));
    if (auto) args.push(auto);
  }
  if (chosen && hasFlag(help, "--model")) args.push("--model", chosen);
  if (resume?.id) {
    if (cli === "opencode" && OPENCODE_SESSION_ID.test(resume.id) && hasFlag(help, "--session")) {
      args.push("--session", resume.id);
      if (resume.reattach && hasFlag(help, "--continue")) args.push("--continue");
    } else if (resume.reattach && hasFlag(help, "--resume")) {
      args.push("--resume", resume.id);
    } else if (cli !== "opencode" && hasFlag(help, "--session-id")) {
      args.push("--session-id", resume.id);
    }
  }
  if (fresh && cli === "cursor-cli") {
    args.push(text);
    return { bin, args, promptInArgs: true };
  }
  return { bin, args, promptInArgs: false };
}

function hasFlag(help: string, flag: string): boolean {
  const body = flag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|\\s)${body}(\\s|,|=|$)`, "m").test(help);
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

async function helpFor(bin: string, args: string[]): Promise<string> {
  const key = `${bin}\n${args.join("\n")}`;
  const cached = helpCache.get(key);
  if (cached !== undefined) return cached;
  const result = await run(bin, args, { timeoutMs: 8_000 });
  const text = `${result.stdout}\n${result.stderr}`;
  helpCache.set(key, text);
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
