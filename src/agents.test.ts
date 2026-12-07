import assert from "node:assert/strict";
import test from "node:test";
import { commandModel, newAgentSessionId, OPENCODE_SESSION_ID, openCodeModel } from "./agents.js";

test("opencode session ids start with ses_ and are 64 hex characters", () => {
  const id = newAgentSessionId("opencode");
  assert.match(id, OPENCODE_SESSION_ID);
  assert.equal(newAgentSessionId("cursor-cli").includes("-"), true);
});

test("ergo catalog ids map to the Bedrock inference profile", () => {
  assert.deepEqual(openCodeModel("amazon-ergo/ergo-pro"), {
    id: "bedrock-runtime/global.amazon.ergo-1.0",
    effort: "medium",
  });
  assert.equal(openCodeModel("amazon-ergo/ergo-lite")?.effort, "low");
  assert.equal(openCodeModel("anthropic/claude-sonnet-4-6"), null);
  assert.equal(commandModel("opencode", "amazon-ergo/ergo-pro"), "bedrock-runtime/global.amazon.ergo-1.0");
  assert.equal(commandModel("cursor-cli", "amazon-ergo/ergo-pro"), "");
  assert.equal(commandModel("opencode", "anthropic/claude-sonnet-4-6"), "anthropic/claude-sonnet-4-6");
});
