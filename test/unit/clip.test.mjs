// clip(): what the model sees of one long output (head + tail, with a pointer to the spilled full text).
import "../helpers.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { clip } from "../../src/sandbox/unkernel.js";

const HEAD = 3000, TAIL = 1000;

test("short text passes through unchanged", () => {
  assert.equal(clip("hello\nworld", "/work/.out/1"), "hello\nworld");
  assert.equal(clip("", "/work/.out/1"), "");
});

test("text up to HEAD+TAIL+200 chars is not clipped", () => {
  const s = "x".repeat(HEAD + TAIL + 200);
  assert.equal(clip(s, "/work/.out/1"), s);
});

test("longer text keeps the head and tail and names the spill file", () => {
  const lines = Array.from({ length: 2000 }, (_, i) => `line ${i}`);
  const s = lines.join("\n");
  const out = clip(s, "/work/.out/7");
  assert.ok(out.length < s.length);
  assert.ok(out.startsWith(s.slice(0, HEAD)), "keeps the first HEAD chars");
  assert.ok(out.endsWith(s.slice(-TAIL)), "keeps the last TAIL chars");
  assert.match(out, /full output in \/work\/\.out\/7/);
  assert.match(out, new RegExp(`\\[${s.length} chars, ${lines.length} lines in all`));
});
