// The model-free loop breaker: the same command giving the same output again gets an [aits] note in its tool result.
// A scripted worker stands in for the model (no model calls); the commands run in the real sandbox.
import { needJSPI, SANDBOX_TIMEOUT } from "../helpers.mjs";
await needJSPI();
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
const { prepare } = await import("../../src/sandbox/unkernel.js");
const { Session } = await import("../../src/core/session.js");

let s;
before(async () => {
  await prepare({ log: (m) => console.error("prepare:", m) });
  s = await Session.create({ model: "lfm3", approve: "refuse", files: {} });
}, { timeout: 600_000 });
after(async () => { await s?.close(); });

function scripted(calls) {
  let i = 0;
  return {
    name: "scripted", spec: { soft: 30000, window: 131072 },
    async chat() {
      const c = calls[i++];
      if (c.ramble) return { msg: { content: c.ramble }, usage: { prompt_tokens: 100, completion_tokens: 2048 }, finish: "length", ms: 1 };
      const tc = { id: `call_${i}`, type: "function", function: { name: c.name || "run", arguments: JSON.stringify(c.args) } };
      return { msg: { content: "", tool_calls: [tc] }, usage: { prompt_tokens: 100, completion_tokens: 10 }, finish: "tool_calls", ms: 1 };
    },
  };
}

test("same command + same output: no note the first time, a short note the second, a stronger one after", { timeout: SANDBOX_TIMEOUT }, async () => {
  const same = { lang: "sh", code: "echo loop" };
  s.worker = scripted([{ args: same }, { args: same }, { args: { lang: "sh", code: "echo other" } }, { args: same },
                       { args: { lang: "sh", code: "echo  loop" } }, { name: "done", args: { summary: "ok" } }]);
  const r = await s.send("loop test");
  assert.equal(r.reason, "done");
  const outs = s.transcript.filter((m) => m.role === "tool").map((m) => m.content);
  assert.doesNotMatch(outs[0], /\[aits\]/);
  assert.match(outs[1], /Same command, same output as before/);
  assert.doesNotMatch(outs[2], /\[aits\]/);          // a different command
  assert.match(outs[3], /^\[aits\] Not run: you already ran exactly this 2 times/);   // 3rd identical: not run
  assert.match(outs[4], /Not run: you already ran exactly this 3 times/);                // whitespace differences count as the same command
  const nudges = s.transcript.filter((m) => m.role === "user" && /stuck repeating one command/.test(m.content));
  assert.equal(nudges.length, 2);
});

test("a silent command (no output) is never blocked: appends can be legit", { timeout: SANDBOX_TIMEOUT }, async () => {
  const cmd = { lang: "sh", code: "echo y >> /tmp/silent" };
  s.worker = scripted([{ args: cmd }, { args: cmd }, { args: cmd }, { args: { lang: "sh", code: "wc -l < /tmp/silent" } }, { name: "done", args: { summary: "ok" } }]);
  await s.send("silent test");
  const outs = s.transcript.filter((m) => m.role === "tool").slice(-5, -1).map((m) => m.content);
  assert.doesNotMatch(outs[2], /Not run/);
  assert.match(outs[3], /^3\b/);
});

test("a silent pipeline (no output, writes nothing) is a loop and gets blocked", { timeout: SANDBOX_TIMEOUT }, async () => {
  const cmd = { lang: "sh", code: "printf 'a\\nb\\n' | grep -o 'zzz = ' 2>/dev/null | sort" };
  s.worker = scripted([{ args: cmd }, { args: cmd }, { args: cmd }, { name: "done", args: { summary: "ok" } }]);
  await s.send("silent pipeline");
  const outs = s.transcript.filter((m) => m.role === "tool").slice(-4, -1).map((m) => m.content);
  assert.match(outs[2], /Not run/);
});

test("the same command with a different output is not a loop (something changed)", { timeout: SANDBOX_TIMEOUT }, async () => {
  const cmd = { lang: "sh", code: "echo x >> /tmp/grow; wc -l < /tmp/grow" };
  s.worker = scripted([{ args: cmd }, { args: cmd }, { args: cmd }, { name: "done", args: { summary: "ok" } }]);
  await s.send("grow test");
  const outs = s.transcript.filter((m) => m.role === "tool").slice(-4, -1).map((m) => m.content);
  for (const o of outs) assert.doesNotMatch(o, /\[aits\]/);
});

test("interactive: the 3rd identical run pauses and hands back to the person (no nudge, no more calls)", { timeout: SANDBOX_TIMEOUT }, async () => {
  const cmd = { lang: "sh", code: "echo stuck-here" };
  const evs = []; const off = s.on((ev) => evs.push(ev));
  const nudge = () => s.transcript.filter((m) => m.role === "user" && /stuck repeating/.test(m.content)).length, before = nudge();
  s.opts.interactive = true;
  try {
    s.worker = scripted([{ args: cmd }, { args: cmd }, { args: cmd }, { args: { lang: "sh", code: "echo never" } }]);
    const r = await s.send("interactive loop");
    assert.equal(r, null);                                   // idle: waiting for the person
    const stuck = evs.find((e) => e.type === "stuck");
    assert.ok(stuck, "a stuck event");
    assert.equal(stuck.command, "echo stuck-here"); assert.equal(stuck.times, 2);
    assert.ok(!s.transcript.some((m) => m.role === "tool" && /never/.test(m.content)));
    assert.equal(nudge(), before);                          // no model nudge: the person decides
  } finally { s.opts.interactive = false; if (typeof off === "function") off(); }
});

test("a reply cut off at the length limit keeps only its end in the transcript", { timeout: SANDBOX_TIMEOUT }, async () => {
  const ramble = "I think " + "the import system works like this, ".repeat(200) + "so I will rename the file.";
  s.worker = scripted([{ ramble }, { name: "done", args: { summary: "ok" } }]);
  await s.send("ramble test");
  const a = s.transcript.filter((m) => m.role === "assistant").at(-2).content;
  assert.ok(a.length < 600, `kept ${a.length} chars`);
  assert.match(a, /^\[aits: \d+ characters of this reply were dropped/);
  assert.match(a, /so I will rename the file\.$/);
  const short = "a short plan";
  s.worker = scripted([{ ramble: short }, { name: "done", args: { summary: "ok" } }]);
  await s.send("short ramble");
  assert.equal(s.transcript.filter((m) => m.role === "assistant").at(-2).content, short);
});
