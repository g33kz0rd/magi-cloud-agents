import assert from "node:assert/strict";
import test from "node:test";
import { parseAppPath } from "./page-path.js";

test("parseAppPath reads a repo and a session", () => {
  assert.deepEqual(parseAppPath("/acme/backend-api"), { slug: "acme/backend-api", sessionId: "" });
  assert.deepEqual(parseAppPath("/acme/backend-api/"), { slug: "acme/backend-api", sessionId: "" });
  assert.deepEqual(parseAppPath("/acme/backend-api/sess_ab12cd34"), {
    slug: "acme/backend-api",
    sessionId: "sess_ab12cd34",
  });
  assert.deepEqual(parseAppPath("/acme/backend-api/sess_ab12cd34?x=1"), {
    slug: "acme/backend-api",
    sessionId: "sess_ab12cd34",
  });
});

test("parseAppPath rejects api, auth, and unsafe paths", () => {
  assert.equal(parseAppPath("/"), null);
  assert.equal(parseAppPath("/health"), null);
  assert.equal(parseAppPath("/api/repos"), null);
  assert.equal(parseAppPath("/api/sessions/sess_ab12cd34"), null);
  assert.equal(parseAppPath("/auth/google"), null);
  assert.equal(parseAppPath("/auth/google/callback"), null);
  assert.equal(parseAppPath("/acme/backend-api/readme"), null);
  assert.equal(parseAppPath("/../etc"), null);
  assert.equal(parseAppPath("/acme/../../x"), null);
  assert.equal(parseAppPath("/acme/foo..bar"), null);
});
