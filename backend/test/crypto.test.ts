import assert from "node:assert/strict";
import { test } from "node:test";
import { Cipher, generateKeyBase64, hashPassword, signSession, verifyPassword, verifySession } from "../src/db/crypto.ts";

test("encrypts and decrypts, with a fresh nonce each time", () => {
  const c = new Cipher(generateKeyBase64());
  const a = c.encrypt("hello world", "messages.content");
  const b = c.encrypt("hello world", "messages.content");
  assert.notEqual(a, b);
  assert.ok(a.startsWith("enc1:"));
  assert.ok(!a.includes("hello"));
  assert.equal(c.decrypt(a, "messages.content"), "hello world");
});

test("a ciphertext cannot be moved to another column", () => {
  const c = new Cipher(generateKeyBase64());
  const token = c.encrypt("secret", "facts.value");
  assert.throws(() => c.decrypt(token, "facts.subject"));
});

test("tampering and wrong keys are detected", () => {
  const c = new Cipher(generateKeyBase64());
  const token = c.encrypt("secret", "x.y");
  const flipped = token.slice(0, -2) + (token.endsWith("A") ? "B" : "A") + token.slice(-1);
  assert.throws(() => c.decrypt(flipped, "x.y"));
  assert.throws(() => new Cipher(generateKeyBase64()).decrypt(token, "x.y"));
  assert.throws(() => c.decrypt("plain text", "x.y"));
});

test("rejects keys of the wrong size", () => {
  assert.throws(() => new Cipher("c2hvcnQ="));
});

test("password hashing", () => {
  const h = hashPassword("a long enough password");
  assert.ok(h.startsWith("scrypt$"));
  assert.equal(verifyPassword("a long enough password", h), true);
  assert.equal(verifyPassword("wrong", h), false);
  assert.equal(verifyPassword("x", "garbage"), false);
});

test("session tokens expire and cannot be forged", () => {
  const t = signSession("secret", 60, 1_000_000);
  assert.equal(verifySession("secret", t, 1_000_000 + 30_000), true);
  assert.equal(verifySession("secret", t, 1_000_000 + 61_000), false);
  assert.equal(verifySession("other", t, 1_000_000), false);
  assert.equal(verifySession("secret", "a.b", 1_000_000), false);
});
