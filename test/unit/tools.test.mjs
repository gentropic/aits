// execTool (src/core/tools.js) against a fake box: edit/write/run semantics without a sandbox.
import "../helpers.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execTool, TOOLS } from "../../src/core/tools.js";

function fakeBox(files = {}, runResult = null) {
  const fs = new Map(Object.entries(files));
  const calls = [];
  return {
    fs, calls,
    async read(p) { if (!fs.has(p)) throw new Error(`cannot read ${p}: no such file`); return fs.get(p); },
    async write(p, s) { fs.set(p, String(s)); },
    async run(code, lang, opts) {
      calls.push({ code, lang, opts });
      return runResult ?? { exitCode: 0, output: "ok", full: "ok", spill: "/work/.out/1", ms: 5, timedOut: false };
    },
  };
}

test("TOOLS: run, edit, write, done; every parameter required", () => {
  assert.deepEqual(TOOLS.map((t) => t.function.name), ["run", "edit", "write", "done"]);
  for (const t of TOOLS) {
    const p = t.function.parameters;
    assert.deepEqual([...p.required].sort(), Object.keys(p.properties).sort(), t.function.name);
    assert.equal(p.additionalProperties, false);
  }
});

test("edit replaces a unique string and shows numbered context", async () => {
  const box = fakeBox({ "a.py": "one\ntwo\nthree\nfour\n" });
  const r = await execTool(box, "edit", { path: "a.py", old: "two", new: "TWO\n2" });
  assert.equal(r.exit, 0);
  assert.equal(box.fs.get("a.py"), "one\nTWO\n2\nthree\nfour\n");
  assert.match(r.text, /^edited a\.py:/);
  assert.match(r.text, /\s2 {2}TWO/);
  assert.match(r.text, /\s3 {2}2/);
});

test("edit: old not found leaves the file alone", async () => {
  const box = fakeBox({ "a.txt": "abc" });
  const r = await execTool(box, "edit", { path: "a.txt", old: "zzz", new: "y" });
  assert.equal(r.exit, 1);
  assert.match(r.text, /old not found in a\.txt/);
  assert.equal(box.fs.get("a.txt"), "abc");
});

test("edit: ambiguous old reports every line it appears on", async () => {
  const box = fakeBox({ "a.txt": "x = 1\ny = 2\nx = 1\n\nx = 1\n" });
  const r = await execTool(box, "edit", { path: "a.txt", old: "x = 1", new: "x = 9" });
  assert.equal(r.exit, 1);
  assert.match(r.text, /appears 3 times in a\.txt \(lines 1, 3, 5\)/);
  assert.equal(box.fs.get("a.txt"), "x = 1\ny = 2\nx = 1\n\nx = 1\n");
});

test("edit: overlapping occurrences count as ambiguous", async () => {
  const box = fakeBox({ "a.txt": "aaa" });
  const r = await execTool(box, "edit", { path: "a.txt", old: "aa", new: "b" });
  assert.equal(r.exit, 1);
  assert.match(r.text, /appears 2 times/);
});

test("edit: empty old is refused", async () => {
  const box = fakeBox({ "a.txt": "abc" });
  const r = await execTool(box, "edit", { path: "a.txt", old: "", new: "y" });
  assert.equal(r.exit, 2);
  assert.match(r.text, /old is empty/);
});

test("edit: new may be empty (a deletion), and $-patterns are taken literally", async () => {
  const box = fakeBox({ "a.txt": "keep DROP keep" });
  assert.equal((await execTool(box, "edit", { path: "a.txt", old: " DROP", new: "" })).exit, 0);
  assert.equal(box.fs.get("a.txt"), "keep keep");
  assert.equal((await execTool(box, "edit", { path: "a.txt", old: "keep keep", new: "$& $1 $$" })).exit, 0);
  assert.equal(box.fs.get("a.txt"), "$& $1 $$");
});

test("edit: a missing file is an error from read (thrown)", async () => {
  const box = fakeBox({});
  await assert.rejects(execTool(box, "edit", { path: "nope.txt", old: "a", new: "b" }), /no such file/);
});

test("write creates or overwrites and reports the size", async () => {
  const box = fakeBox({ "a.txt": "old" });
  const r = await execTool(box, "write", { path: "a.txt", content: "héllo" });
  assert.equal(r.exit, 0);
  assert.equal(box.fs.get("a.txt"), "héllo");
  assert.equal(r.text, "wrote a.txt (5 chars)");
});

test("run passes lang through and formats exit and timeout", async () => {
  const box = fakeBox({}, { exitCode: 124, output: "partial", full: "partial", spill: "/work/.out/3", ms: 2000, timedOut: true });
  const r = await execTool(box, "run", { lang: "py", code: "print(1)" });
  assert.equal(box.calls[0].code, "print(1)");
  assert.equal(box.calls[0].lang, "py");
  assert.equal(r.exit, 124);
  assert.equal(r.text, "[timed out]\npartial\n[exit 124]");
  assert.equal(r.spill, "/work/.out/3");

  await execTool(box, "run", { lang: "bogus", code: "ls" });
  assert.equal(box.calls[1].lang, "sh", "anything but py is sh");
});

test("run: empty code is refused without touching the box; empty output says so", async () => {
  const box = fakeBox({}, { exitCode: 0, output: "", full: "", spill: "/work/.out/1", ms: 1, timedOut: false });
  const r = await execTool(box, "run", { lang: "sh", code: "   " });
  assert.equal(r.exit, 2);
  assert.equal(box.calls.length, 0);
  const r2 = await execTool(box, "run", { lang: "sh", code: "true" });
  assert.equal(r2.text, "(no output)\n[exit 0]");
});

test("unknown tool names are an error, not a throw", async () => {
  const r = await execTool(fakeBox(), "rm_rf", {});
  assert.equal(r.exit, 2);
  assert.match(r.text, /unknown tool rm_rf/);
});
