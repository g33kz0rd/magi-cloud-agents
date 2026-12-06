import assert from "node:assert/strict";
import test from "node:test";
import { classifyGit, parseRepo, validBranch } from "./classify.js";

test("parseRepo accepts slugs and GitHub URLs", () => {
  assert.deepEqual(parseRepo("acme/backend-api"), {
    owner: "acme",
    name: "backend-api",
    slug: "acme/backend-api",
  });
  assert.equal(parseRepo("https://github.com/acme/backend-api.git")?.slug, "acme/backend-api");
  assert.equal(parseRepo("git@github.com:acme/backend-api.git")?.slug, "acme/backend-api");
  assert.equal(parseRepo("https://gitlab.com/acme/backend-api"), null);
  assert.equal(parseRepo("../etc/passwd"), null);
  assert.equal(parseRepo("acme/../../x"), null);
});

test("validBranch rejects option injection and traversal", () => {
  assert.equal(validBranch("feat/stripe-webhooks"), true);
  assert.equal(validBranch("plan/sess_abcd1234"), true);
  assert.equal(validBranch("--upload-pack=evil"), false);
  assert.equal(validBranch("foo/../../bar"), false);
  assert.equal(validBranch(""), false);
});

test("classifyGit maps the four repository states", () => {
  assert.equal(
    classifyGit({ ok: false, dirty: false, ahead: 0, hasUpstream: false, onDefaultBranch: true }),
    "error",
  );
  assert.equal(
    classifyGit({ ok: true, dirty: false, ahead: 0, hasUpstream: true, onDefaultBranch: true }),
    "cloned_success",
  );
  assert.equal(
    classifyGit({ ok: true, dirty: true, ahead: 0, hasUpstream: true, onDefaultBranch: true }),
    "changes_not_pushed",
  );
  assert.equal(
    classifyGit({ ok: true, dirty: false, ahead: 2, hasUpstream: true, onDefaultBranch: false }),
    "changes_not_pushed",
  );
  assert.equal(
    classifyGit({ ok: true, dirty: false, ahead: 0, hasUpstream: true, onDefaultBranch: false }),
    "everything_pushed",
  );
});
