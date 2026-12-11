import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { parsePlanUsage, planUsage } from "./usage.js";

const SAMPLE = `{
  "status": "ok",
  "plan": "Premium",
  "period": "weekly",
  "usedPercent": 51.20260021668472,
  "resetsAt": "2026-12-12T20:56:31Z",
  "payAsYouGo": {
    "mode": "unlimited",
    "usedCents": 0
  },
  "partialFailure": null
}`;

test("grok usage json becomes a plan summary", () => {
  const usage = parsePlanUsage(SAMPLE, "", 0, "2026-12-11T20:00:00.000Z");
  assert.equal(usage.available, true);
  assert.equal(usage.status, "ok");
  assert.equal(usage.plan, "Premium");
  assert.equal(usage.period, "weekly");
  assert.equal(usage.used_percent, 51.20260021668472);
  assert.equal(usage.resets_at, "2026-12-12T20:56:31.000Z");
  assert.equal(usage.payg_mode, "unlimited");
  assert.equal(usage.payg_used_cents, 0);
  assert.equal(usage.detail, null);
  assert.equal(usage.checked_at, "2026-12-11T20:00:00.000Z");
});

test("usage above the included amount stays visible", () => {
  const usage = parsePlanUsage('{"status":"ok","plan":"Premium","usedPercent":140.2}', "", 0);
  assert.equal(usage.used_percent, 140.2);
  assert.equal(usage.resets_at, null);
});

test("a log line before the json still parses", () => {
  const usage = parsePlanUsage(`leader ready\n${SAMPLE}\n`, "note", 0);
  assert.equal(usage.plan, "Premium");
  assert.equal(usage.payg_mode, "unlimited");
});

test("a failed usage command stays unavailable and drops tokens", () => {
  const usage = parsePlanUsage("", "failed sk-abcdefghijklmnopqrstuvwxyz123456", 1);
  assert.equal(usage.available, false);
  assert.equal(usage.status, "unavailable");
  assert.equal(usage.plan, null);
  assert.match(usage.detail || "", /\[redacted\]/);
  assert.equal((usage.detail || "").includes("abcdefghijklmnopqrstuvwxyz"), false);
});

test("partial failure is kept when the meter is still usable", () => {
  const usage = parsePlanUsage(
    '{"status":"ok","usedPercent":"12","partialFailure":"reset time unknown"}',
    "",
    0,
  );
  assert.equal(usage.available, true);
  assert.equal(usage.used_percent, 12);
  assert.equal(usage.detail, "reset time unknown");
});

test("both ui pages include the plan usage control", () => {
  const web = fs.readFileSync("web/index.html", "utf8");
  const pub = fs.readFileSync("public/index.html", "utf8");
  assert.equal(web, pub);
  assert.match(web, /id="plan-usage"/);
  assert.match(web, /id="plan-usage-pop"/);
});

test("installed grok usage reports a plan", { timeout: 20_000 }, async () => {
  const bin = `${process.env.HOME || ""}/.local/bin/grok`;
  if (!fs.existsSync(bin)) return;
  const usage = await planUsage({ fresh: true });
  assert.equal(usage.available, true);
  assert.equal(usage.status, "ok");
  assert.equal(typeof usage.plan, "string");
  assert.ok(usage.plan);
  assert.equal(typeof usage.used_percent, "number");
  assert.ok((usage.used_percent ?? -1) >= 0);
});
