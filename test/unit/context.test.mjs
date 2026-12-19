// The context policy (src/core/context.js): masking is sticky and only moves forward; the ledger rides on a message.
import "../helpers.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { view, nextMaskBefore, ledgerText } from "../../src/core/context.js";
const nextMaskBeforeReal = nextMaskBefore;

const transcript = () => [
  { role: "system", content: "sys" },
  { role: "user", content: "task" },
  { role: "assistant", content: "", tool_calls: [{ id: "1" }] },
  { role: "tool", content: "out1\nline2", _step: 1, _exit: 0, _spill: "/work/.out/1", tool_call_id: "1" },
  { role: "assistant", content: "", tool_calls: [{ id: "2" }] },
  { role: "tool", content: "clipped", _full: "a\nb\nc\nd", _step: 2, _exit: 3, tool_call_id: "2" },
  { role: "assistant", content: "", tool_calls: [{ id: "3" }] },
  { role: "tool", content: "out3", _step: 3, _exit: 0, _spill: "/work/.out/3", tool_call_id: "3" },
];

test("view without masking strips the private fields only", () => {
  const t = transcript();
  const v = view(t);
  assert.equal(v.length, t.length);
  assert.equal(v[3].content, "out1\nline2");
  assert.equal(v[3].tool_call_id, "1");
  for (const m of v) for (const k of Object.keys(m)) assert.ok(!k.startsWith("_"), `private field ${k} leaked`);
});

test("view masks tool outputs before maskBefore, counting lines of the full text", () => {
  const v = view(transcript(), { maskBefore: 6 });
  assert.equal(v[3].content, "[output of step 1 masked: 2 lines, exit 0; full text in /work/.out/1]");
  assert.equal(v[5].content, "[output of step 2 masked: 4 lines, exit 3]");
  assert.equal(v[7].content, "out3", "at or after maskBefore stays whole");
  assert.equal(v[1].content, "task", "non-tool messages are never masked");
});

test("view appends a ledger to the message carrying it, and doesn't mutate the transcript", () => {
  const t = transcript();
  t[1]._ledger = "[aits] task: x";
  const v = view(t);
  assert.equal(v[1].content, "task\n\n---\n[aits] task: x");
  assert.equal(t[1].content, "task");
});

test("nextMaskBefore: moves only when masking frees at least minFree of the budget (cache rebuilds are expensive)", () => {
  const tool = (step, n) => ({ role: "tool", content: "x".repeat(n), _step: step });
  const t = [{ role: "system", content: "s" }, { role: "user", content: "u" }, { role: "assistant", content: "" }, tool(1, 200),
             { role: "assistant", content: "" }, tool(2, 200), { role: "assistant", content: "" }, tool(3, 200), { role: "assistant", content: "" }, tool(4, 200)];
  assert.equal(nextMaskBefore(t, { soft: 1000, lastPrompt: 800 }), 0, "two small outputs free ~50 tokens: not worth a rebuild");
  t[3] = tool(1, 4000); t[5] = tool(2, 4000);
  assert.equal(nextMaskBefore(t, { soft: 1000, lastPrompt: 800 }), 7, "two big outputs free ~2000 tokens: mask");
});

test("nextMaskBefore: nothing under 70% pressure, keeps 2 above it, 1 above 100%, never moves back", () => {
  const t = transcript();   // tool messages at 3, 5, 7
  const nextMaskBefore = (tr, o) => nextMaskBeforeReal(tr, { minFree: 0, ...o });   // the positions only; minFree has its own test
  assert.equal(nextMaskBefore(t, { soft: 1000, lastPrompt: 700 }), 0);
  assert.equal(nextMaskBefore(t, { soft: 1000, lastPrompt: 700, current: 4 }), 4);
  assert.equal(nextMaskBefore(t, { soft: 1000, lastPrompt: 800 }), 5, "keep the last 2 tool outputs");
  assert.equal(nextMaskBefore(t, { soft: 1000, lastPrompt: 1200 }), 7, "over budget: keep only the last one");
  assert.equal(nextMaskBefore(t, { soft: 1000, lastPrompt: 800, current: 7 }), 7, "sticky");
  assert.equal(nextMaskBefore(t, { soft: 0, lastPrompt: 1e9 }), 0, "no soft budget: no masking");
  assert.equal(nextMaskBefore(t.slice(0, 4), { soft: 1000, lastPrompt: 900 }), 0, "too few tool outputs to mask");
});

test("ledgerText: task (cut at 300), files, last check", () => {
  assert.equal(ledgerText({ task: "do it", files: new Set(), checks: [] }), "[aits] task: do it");
  const long = "y".repeat(400);
  assert.equal(ledgerText({ task: long, files: new Set(), checks: [] }), `[aits] task: ${"y".repeat(300)}...`);
  const files = new Set(Array.from({ length: 15 }, (_, i) => `f${i}`));
  const s = ledgerText({ task: "t", files, checks: [{ ok: false }, { ok: true }] });
  assert.match(s, /files changed: f3, f4, .*f14 \|/);
  assert.doesNotMatch(s, /f2,/);
  assert.match(s, /check: PASSED \(2 runs\)$/);
  assert.match(ledgerText({ task: "t", files: new Set(), checks: [{ ok: false }] }), /check: FAILED \(1 run\)$/);
});
