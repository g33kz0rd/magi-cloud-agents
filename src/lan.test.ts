import assert from "node:assert/strict";
import test from "node:test";
import { isPrivateAddress, lanRequestAllowed, passwordLoginPermitted } from "./lan.js";

test("private and loopback addresses", () => {
  assert.equal(isPrivateAddress("127.0.0.1"), true);
  assert.equal(isPrivateAddress("localhost:9746"), true);
  assert.equal(isPrivateAddress("10.1.2.3"), true);
  assert.equal(isPrivateAddress("192.168.68.61:4000"), true);
  assert.equal(isPrivateAddress("172.16.0.5"), true);
  assert.equal(isPrivateAddress("172.31.255.1"), true);
  assert.equal(isPrivateAddress("::ffff:192.168.1.5"), true);
  assert.equal(isPrivateAddress("[::1]:4000"), true);
  assert.equal(isPrivateAddress("172.32.0.1"), false);
  assert.equal(isPrivateAddress("8.8.8.8"), false);
  assert.equal(isPrivateAddress("magi.marcopaolantonio.com"), false);
});

test("password login is refused on the public host while Google is configured", () => {
  assert.equal(passwordLoginPermitted({ passwordSet: true, googleConfigured: true, localNetwork: true }), true);
  assert.equal(passwordLoginPermitted({ passwordSet: true, googleConfigured: true, localNetwork: false }), false);
  assert.equal(passwordLoginPermitted({ passwordSet: true, googleConfigured: false, localNetwork: false }), true);
  assert.equal(passwordLoginPermitted({ passwordSet: false, googleConfigured: false, localNetwork: true }), false);
});

test("password login stays on the local network", () => {
  assert.equal(lanRequestAllowed("192.168.68.61:4000", "192.168.68.62", []), true);
  assert.equal(lanRequestAllowed("localhost", "127.0.0.1", []), true);
  assert.equal(lanRequestAllowed("magi.marcopaolantonio.com", "127.0.0.1", ["203.0.113.8"]), false);
  assert.equal(lanRequestAllowed("192.168.68.61", "127.0.0.1", ["203.0.113.8"]), false);
  assert.equal(lanRequestAllowed("192.168.68.61", "203.0.113.8", []), false);
  assert.equal(lanRequestAllowed("192.168.68.61", "192.168.68.62", ["10.0.0.4", "198.51.100.9"]), false);
});
