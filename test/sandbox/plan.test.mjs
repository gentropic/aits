// A ChatGPT plan worker through the Runner's gate: unattended runs (plain, --bg, MCP, the ladder) are refused before any
// model call unless config.json opts in; interactive ones go through; a plan stop from the model ends the run as "plan".
// The model call is a fake (worker.chat swapped after the session opens): nothing here talks to OpenAI.
import { needJSPI, SANDBOX_TIMEOUT } from "../helpers.mjs";
await needJSPI();
import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const { prepare } = await import("../../src/sandbox/unkernel.js");
const { Runner } = await import("../../src/core/runner.js");
const { writeCreds } = await import("../../src/models/chatgpt-auth.js");
const { writeConfig } = await import("../../src/core/ledger.js");

const T = { timeout: SANDBOX_TIMEOUT };
const anchor = mkdtempSync(join(tmpdir(), "aits-plan-"));
before(async () => { await prepare({ log: (m) => console.error("prepare:", m) }); }, { timeout: 600_000 });
beforeEach(() => {
  writeCreds({ client_id: "oaiapp_t", ext_agent_host_id: "urn:uuid:h", refresh_token: "RT", access_token: "AT", expires_at: Date.now() + 3600_000, plan_enabled: true });
  writeConfig({ chatgptBackground: false });
});

async function run(o, reply = async () => ({ msg: { content: "hi there" }, finish: "stop", usage: { prompt_tokens: 10, completion_tokens: 3, cost: 0 }, ms: 1 })) {
  const events = [];
  const r = await Runner.create({ model: "chatgpt:gpt-test", coach: null, ephemeral: true, bare: true, anchor, ...o }, { on: (ev) => events.push(ev) });
  let calls = 0;
  r.session.worker.chat = async (...a) => { calls++; return reply(...a); };
  try { const res = await r.send("say hi"); return { res, calls, events }; } finally { await r.close(); }
}

test("plain (-p) runs are refused before any model call", T, async () => {
  const { res, calls, events } = await run({ interactive: false });
  assert.equal(calls, 0);
  assert.equal(res.reason, "plan");
  assert.match(res.summary, /chatgptBackground/);
  assert.ok(events.some((e) => e.type === "error" && /interactive sessions/.test(e.message)));
});

test("background (and MCP) runs are refused too", T, async () => {
  const { res, calls } = await run({ interactive: false, bg: true });
  assert.equal(calls, 0);
  assert.equal(res.reason, "plan");
});

test("with \"chatgptBackground\": true an unattended run goes through, and costs no dollars", T, async () => {
  writeConfig({ chatgptBackground: true });
  const { res, calls } = await run({ interactive: false });
  assert.equal(calls, 1);
  assert.equal(res.reason, "text");
  assert.equal(res.cost, 0);
});

test("an interactive session uses the plan without any opt-in", T, async () => {
  const { res, calls } = await run({});
  assert.equal(calls, 1);
  assert.equal(res, null, "interactive: idle, waiting for the person");
});

test("a usage-limit stop from the model ends the run as \"plan\" with the link", T, async () => {
  const { res } = await run({}, async () => { throw Object.assign(new Error("ChatGPT usage limit reached. Manage usage: https://chatgpt.com/settings/usage"), { name: "PlanError", stop: "plan" }); });
  assert.equal(res.reason, "plan");
  assert.match(res.summary, /chatgpt\.com\/settings\/usage/);
});
