import assert from "node:assert/strict";
import test from "node:test";
import { commandModel, newAgentSessionId, OPENCODE_SESSION_ID, openCodeModel } from "./agents.js";
import { resolveCatalogModel } from "./providers.js";

test("opencode session ids start with ses_ and are 64 hex characters", () => {
  const id = newAgentSessionId("opencode");
  assert.match(id, OPENCODE_SESSION_ID);
  assert.equal(newAgentSessionId("cursor-cli").includes("-"), true);
});

test("mantle catalog ids are the OpenCode provider ids", () => {
  assert.deepEqual(openCodeModel("bedrock-mantle-oss/moonshot.kimi-k3"), {
    id: "bedrock-mantle-oss/moonshot.kimi-k3",
  });
  assert.equal(openCodeModel("anthropic/claude-sonnet-4-6"), null);
  assert.equal(commandModel("opencode", "bedrock-mantle-oss/deepseek.v3.2"), "bedrock-mantle-oss/deepseek.v3.2");
  assert.equal(commandModel("opencode", "anthropic/claude-opus-4-6"), "anthropic/claude-opus-4-6");
  assert.equal(commandModel("cursor-cli", "bedrock-mantle-oss/moonshot.kimi-k3"), "");
  assert.equal(commandModel("cursor-cli", "grok-4.7"), "grok-4.7");
  assert.equal(commandModel("cursor-cli", "composer-2.5"), "composer-2.5");
});

test("cursor cli starts on a grok or composer model", () => {
  assert.equal(resolveCatalogModel("anthropic/claude-sonnet-4-6", "cursor-cli", ""), "grok-4.7");
  assert.equal(resolveCatalogModel("", "cursor-cli", "composer-2.5"), "composer-2.5");
  assert.equal(resolveCatalogModel("grok-4.6", "cursor-cli", "composer-2.5"), "grok-4.6");
  assert.equal(resolveCatalogModel("grok-4.7", "opencode", ""), "bedrock-mantle-oss/moonshot.kimi-k3");
  assert.equal(resolveCatalogModel("anthropic/claude-opus-4-6", "opencode", "bedrock-mantle-oss/deepseek.v3.2"), "anthropic/claude-opus-4-6");
});
