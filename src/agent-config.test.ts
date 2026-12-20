import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AGENT_RULES, DEFAULT_BRANCH_RULE, PULL_BEFORE_WORK_RULE, ensureAgentConfigs } from "./agent-config.js";

test("ensureAgentConfigs writes the pull-before-work rule for every grok and OpenCode session", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agent-config-"));
  try {
    const opencodeDir = path.join(home, ".config", "opencode");
    fs.mkdirSync(opencodeDir, { recursive: true });
    fs.writeFileSync(
      path.join(opencodeDir, "opencode.json"),
      `${JSON.stringify({ instructions: ["/keep/me.md"], model: "keep" }, null, 2)}\n`,
    );

    ensureAgentConfigs(home);

    const grokRules = path.join(home, ".grok", "rules");
    assert.equal(fs.readFileSync(path.join(grokRules, "default-branch.md"), "utf8"), DEFAULT_BRANCH_RULE);
    assert.equal(fs.readFileSync(path.join(grokRules, "pull-before-work.md"), "utf8"), PULL_BEFORE_WORK_RULE);
    assert.match(PULL_BEFORE_WORK_RULE, /git pull --ff-only/);
    assert.match(PULL_BEFORE_WORK_RULE, /Before starting any work/);

    const agentsPath = path.join(opencodeDir, "AGENTS.md");
    assert.equal(fs.readFileSync(agentsPath, "utf8"), AGENT_RULES);
    assert.match(AGENT_RULES, /# Default branch/);
    assert.match(AGENT_RULES, /# Pull before work/);

    const parsed = JSON.parse(fs.readFileSync(path.join(opencodeDir, "opencode.json"), "utf8")) as {
      instructions: string[];
      model: string;
    };
    assert.deepEqual(parsed.instructions, ["/keep/me.md", agentsPath]);
    assert.equal(parsed.model, "keep");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
