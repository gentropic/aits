// How a turn ends, the same for every provider: a plain-text reply, or a `done` with no tool step in an interactive
// turn (GPT answers chat that way), is a reply: the text, then idle. done after work still finishes; headless runs
// finish either way; a --check run still needs its check; a cut-off reply is never an answer.
import { needJSPI, SANDBOX_TIMEOUT } from "../helpers.mjs";
await needJSPI();
import { test, before } from "node:test";
import assert from "node:assert/strict";
const { prepare } = await import("../../src/sandbox/unkernel.js");
const { Session } = await import("../../src/core/session.js");

const T = { timeout: SANDBOX_TIMEOUT };
before(async () => { await prepare({ log: (m) => console.error("prepare:", m) }); }, { timeout: 600_000 });

const call = (name, args, i) => ({ id: `call_${i}`, type: "function", function: { name, arguments: JSON.stringify(args) } });
function scripted(replies) {
  let i = 0;
  return { name: "scripted", spec: { soft: 30000, window: 131072 }, calls: () => i,
    async chat() {
      const c = replies[i++];
      if (c.text !== undefined) return { msg: { content: c.text }, usage: { prompt_tokens: 10, completion_tokens: 5 }, finish: c.finish || "stop", ms: 1 };
      return { msg: { content: "", tool_calls: [call(c.name, c.args, i)] }, usage: { prompt_tokens: 10, completion_tokens: 5 }, finish: "tool_calls", ms: 1 };
    } };
}
async function turn(opts, replies, text = "hi") {
  const s = await Session.create({ model: "lfm3", approve: "refuse", files: {}, ...opts });
  const events = []; s.on((e) => events.push(e));
  s.worker = scripted(replies);
  try { const res = await s.send(text); return { res, events, s, calls: s.worker.calls() }; } finally { await s.close(); }
}
const types = (evs) => evs.map((e) => e.type);

test("interactive: done with no step is a reply (text, then idle; no done)", T, async () => {
  const { res, events } = await turn({ interactive: true }, [{ name: "done", args: { summary: "Hello! All good." } }]);
  assert.equal(res, null);
  assert.deepEqual(events.filter((e) => e.type === "text").map((e) => e.text), ["Hello! All good."]);
  assert.ok(!types(events).includes("done")); assert.ok(types(events).includes("idle"));
});

test("interactive: a plain-text reply ends the turn the same way", T, async () => {
  const { res, events } = await turn({ interactive: true }, [{ text: "Hello from text." }]);
  assert.equal(res, null);
  assert.ok(!types(events).includes("done")); assert.equal(events.filter((e) => e.type === "text").length, 1);
});

test("interactive: done after real work still finishes the task", T, async () => {
  const { res } = await turn({ interactive: true }, [{ name: "run", args: { lang: "sh", code: "echo hi" } }, { name: "done", args: { summary: "did it" } }]);
  assert.equal(res.reason, "done"); assert.equal(res.summary, "did it"); assert.equal(res.steps, 1);
});

test("headless: done with no step and a plain reply both finish (done / text)", T, async () => {
  assert.equal((await turn({ interactive: false }, [{ name: "done", args: { summary: "x" } }])).res.reason, "done");
  assert.equal((await turn({ interactive: false }, [{ text: "the answer" }])).res.reason, "text");
});

test("a --check run still runs its check, even for a no-step done in an interactive session", T, async () => {
  const { res, events } = await turn({ interactive: true, check: "false", maxChecks: 1 }, [{ name: "done", args: { summary: "x" } }]);
  assert.ok(types(events).includes("check"));
  assert.equal(res.reason, "check_failed");
});

test("a reply cut off at the length limit is not an answer: the loop goes on", T, async () => {
  const { res, calls } = await turn({ interactive: true }, [{ text: "I will now plan at great length", finish: "length" }, { text: "short answer" }]);
  assert.equal(calls, 2); assert.equal(res, null);
  const h = await turn({ interactive: false }, [{ text: "rambling", finish: "length" }, { text: "final" }]);
  assert.equal(h.res.reason, "text"); assert.equal(h.res.summary, "final");
});
