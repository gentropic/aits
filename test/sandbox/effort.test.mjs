// Reasoning effort through a real Runner and Session (a ChatGPT-plan worker from a fake sign-in and model list; the
// model call is swapped out): the list's default, --effort and /effort, a level the next model lacks, a level the
// route refuses, and models where effort doesn't apply.
import { needJSPI, SANDBOX_TIMEOUT } from "../helpers.mjs";
await needJSPI();
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const { prepare } = await import("../../src/sandbox/unkernel.js");
const { Runner } = await import("../../src/core/runner.js");
const { writeCreds, modelsPath } = await import("../../src/models/chatgpt-auth.js");
const { configDir } = await import("../../src/core/ledger.js");

const T = { timeout: SANDBOX_TIMEOUT };
const anchor = mkdtempSync(join(tmpdir(), "aits-effort-"));
const lv = (...e) => e.map((effort) => ({ effort, description: `${effort} thinking` }));
before(async () => {
  await prepare({ log: (m) => console.error("prepare:", m) });
  writeCreds({ client_id: "oaiapp_t", ext_agent_host_id: "urn:uuid:h", refresh_token: "RT", access_token: "AT", expires_at: Date.now() + 3600_000, plan_enabled: true });
  mkdirSync(configDir(), { recursive: true });
  writeFileSync(modelsPath(), JSON.stringify({ models: [{ slug: "gpt-a" }, { slug: "gpt-b" }], raw: [
    { slug: "gpt-a", default_reasoning_level: "medium", supported_reasoning_levels: lv("low", "medium", "high", "ultra") },
    { slug: "gpt-b", default_reasoning_level: "low", supported_reasoning_levels: lv("low", "medium", "high") }] }));
}, { timeout: 600_000 });

async function open(o = {}) {
  const events = [];
  const r = await Runner.create({ model: "chatgpt:gpt-a", coach: null, ephemeral: true, bare: true, anchor, ...o }, { on: (ev) => events.push(ev) });
  return { r, events, notes: () => events.filter((e) => e.note).map((e) => e.note) };
}

test("the list's default, then /effort, kept across /model when offered, reset when not", T, async () => {
  const { r, events, notes } = await open();
  try {
    assert.equal(r.effortInfo().effort, "medium");
    assert.equal(events.find((e) => e.type === "ready").effort, "medium");
    assert.throws(() => r.setEffort("extreme"), /offers: low, medium, high, ultra/);
    assert.equal(r.setEffort("high").effort, "high");
    r.setModel("chatgpt:gpt-b");
    assert.equal(r.effortInfo().effort, "high", "gpt-b offers high: kept");
    r.setModel("chatgpt:gpt-a"); r.setEffort("ultra");
    r.setModel("chatgpt:gpt-b");
    assert.equal(r.effortInfo().effort, "low", "gpt-b has no ultra: its default");
    assert.ok(notes().some((n) => /doesn't offer "ultra"/.test(n)));
    const st = events.filter((e) => e.type === "status" && e.efforts).at(-1);
    assert.deepEqual(st.efforts, ["low", "medium", "high"]);
  } finally { await r.close(); }
});

test("--effort for the session; a refused level is dropped for the rest of it", T, async () => {
  const { r, notes } = await open({ effort: "ultra" });
  try {
    assert.equal(r.effortInfo().effort, "ultra");
    let seen = [];
    r.session.worker.chat = async function () { seen.push(this.spec.effort); return { msg: { content: "ok" }, finish: "stop", usage: { prompt_tokens: 1, completion_tokens: 1, cost: 0 }, ms: 1, effortRefused: "ultra" }; };
    await r.send("hi");
    assert.deepEqual(seen, ["ultra"]);
    assert.equal(r.effortInfo().effort, null);
    assert.ok(notes().some((n) => /refused "ultra"/.test(n)));
  } finally { await r.close(); }
});

test("models without levels: /effort doesn't apply, --effort is dropped with a note", T, async () => {
  const { r, notes } = await open({ model: "lfm3", effort: "high" });
  try {
    assert.deepEqual(r.effortInfo().levels, []);
    assert.throws(() => r.setEffort("high"), /doesn't apply to lfm3/);
    assert.ok(notes().some((n) => /doesn't apply to lfm3/.test(n)));
  } finally { await r.close(); }
});

test("the session's own effort and ctx are saved with it and come back on resume", T, async () => {
  const { SessionStore } = await import("../../src/core/store.js");
  const r = await Runner.create({ model: "chatgpt:gpt-a", coach: null, bare: true, anchor, ctx: 120_000 }, {});
  const id = r.id;
  try {
    r.setEffort("high");
    assert.deepEqual([r.meta.ctx, r.meta.effort], [120_000, "high"]);
    r.setCtx(90_000);
    assert.equal(r.meta.ctx, 90_000);
  } finally { await r.close(); }
  const meta = SessionStore.open(id).meta;   // (list() shows only sessions with a turn)
  assert.deepEqual([meta.ctx, meta.effort], [90_000, "high"]);
  const back = await Runner.resume(meta, {}, {});
  try {
    assert.equal(back.effortInfo().effort, "high");
    assert.equal(back.ctxInfo().soft, 90_000);
  } finally { await back.close(); }
  const over = await Runner.resume(meta, { effort: "low" }, {});   // an explicit --effort on resume wins
  try { assert.equal(over.effortInfo().effort, "low"); } finally { await over.close(); }
});
