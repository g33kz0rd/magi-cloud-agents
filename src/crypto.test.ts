import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { decryptString, encryptString, safeEqual } from "./crypto.js";

test("AES-256-GCM round trip", () => {
  const key = randomBytes(32);
  const sealed = encryptString("sk-ant-example", key);
  assert.equal(decryptString(sealed.data, sealed.iv, sealed.tag, key), "sk-ant-example");
});

test("tampered ciphertext is rejected", () => {
  const key = randomBytes(32);
  const sealed = encryptString("secret", key);
  sealed.data[0] ^= 0xff;
  assert.throws(() => decryptString(sealed.data, sealed.iv, sealed.tag, key));
});

test("safeEqual rejects different lengths", () => {
  assert.equal(safeEqual("abc", "abc"), true);
  assert.equal(safeEqual("abc", "abd"), false);
  assert.equal(safeEqual("abc", "abcd"), false);
});
