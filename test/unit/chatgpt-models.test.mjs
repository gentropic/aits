// ChatGPT plan models in the table: gpt / chatgpt:<id> resolve only when signed in, gpt is the first model the account
// listed at sign-in, plan usage is never "paid" (no ledger, no cap), and no Haiku coach by default. Unattended runs
// (--bg, -p, MCP) refuse plan models unless config.json opts in (the Runner's gate itself: test/sandbox/plan.test.mjs).
import "../helpers.mjs";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, rmSync, mkdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { resolveModel, defaultCoach, providerOf, isPlanName, planRefusal } from "../../src/models/table.js";
import { isPaid, configDir, writeConfig } from "../../src/core/ledger.js";
import { credPath, modelsPath, writeCreds } from "../../src/models/chatgpt-auth.js";
import { callTool } from "../../src/daemon/mcp.js";
const AITS = fileURLToPath(new URL("../../bin/aits.js", import.meta.url));

const signIn = () => writeCreds({ client_id: "oaiapp_t", ext_agent_host_id: "urn:uuid:h", refresh_token: "RT", access_token: "AT", expires_at: Date.now() + 3600_000, plan_enabled: true });
const list = (models) => { mkdirSync(configDir(), { recursive: true }); writeFileSync(modelsPath(), JSON.stringify({ models })); };
beforeEach(() => { rmSync(credPath(), { force: true }); rmSync(modelsPath(), { force: true }); });

test("names: gpt and chatgpt:<id> are plan models", () => {
  assert.ok(isPlanName("gpt") && isPlanName("chatgpt:gpt-x"));
  assert.ok(!isPlanName("haiku") && !isPlanName("openai:http://x#gpt"));
  assert.equal(providerOf("chatgpt:gpt-x"), "chatgpt"); assert.equal(providerOf("haiku"), "anthropic"); assert.equal(providerOf("openrouter:x/y"), "openrouter");
});

test("not signed in: a clear message, no call", () => {
  assert.throws(() => resolveModel("chatgpt:gpt-x"), /aits login chatgpt/);
  assert.throws(() => resolveModel("gpt"), /no list is saved yet/);
});

test("signed in: gpt is the account's first listed model; plan usage isn't paid", () => {
  signIn();
  list([{ slug: "gpt-first", display_name: "First", context_window: 400_000 }, { slug: "gpt-second", display_name: "Second" }]);
  const g = resolveModel("gpt");
  assert.equal(g.spec.provider, "chatgpt"); assert.equal(g.spec.model, "gpt-first");
  assert.equal(g.spec.window, 400_000, "the list's own context_window wins"); assert.equal(g.spec.soft, 200_000, "soft = half the window");
  assert.equal(typeof g.chat, "function");
  assert.equal(isPaid(g.spec), false, "not counted by the ledger or the daily cap");
  const c = resolveModel("chatgpt:gpt-second");
  assert.equal(c.spec.model, "gpt-second"); assert.equal(c.spec.window, 272_000, "not in the list or Codex's table: Codex's fallback");
  const a = resolveModel("chatgpt:anything-else");
  assert.equal(a.spec.model, "anything-else", "an explicit id is passed through");
  assert.equal(resolveModel("chatgpt:gpt-6.2-sol").spec.window, 500_000, "Codex's bundled metadata");
  assert.equal(resolveModel("chatgpt:gpt-6.2-sol").spec.soft, 250_000);
  assert.equal(resolveModel("chatgpt:gpt-5.5").spec.window, 272_000);
});

test("plan usage not granted at sign-in: refused like signed out", () => {
  writeCreds({ client_id: "oaiapp_t", refresh_token: "RT", plan_enabled: false });
  assert.throws(() => resolveModel("chatgpt:gpt-x"), /plan usage wasn't allowed/);
});

test("no Haiku coach for a ChatGPT worker", () => {
  assert.equal(defaultCoach("gpt"), null);
  assert.equal(defaultCoach("chatgpt:gpt-x"), null);
});

// ---------------------------------------------------------------- unattended runs stay off the plan by default

test("planRefusal: plan models refused unless config opts in; others never", () => {
  writeConfig({ chatgptBackground: false });
  assert.match(planRefusal("gpt"), /interactive sessions.*"chatgptBackground": true/s);
  assert.match(planRefusal("lfm3", "chatgpt:gpt-x"), /^chatgpt:gpt-x:/, "a plan coach counts too");
  assert.equal(planRefusal("haiku", "lfm3"), null);
  writeConfig({ chatgptBackground: true });
  assert.equal(planRefusal("gpt"), null);
  writeConfig({ chatgptBackground: false });
});

test("MCP aits_run with a plan model is refused before the daemon starts", async () => {
  await assert.rejects(callTool("aits_run", { task: "x", model: "chatgpt:gpt-x" }), /chatgptBackground/);
});

test("the CLI: --bg and -p refuse a plan model with a clear message", () => {
  for (const args of [["--bg", "-m", "chatgpt:gpt-x", "a task"], ["-p", "-m", "gpt", "a task"]]) {
    const r = spawnSync(process.execPath, [AITS, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: process.env, timeout: 60_000 });
    assert.equal(r.status, 2, `${args.join(" ")}: ${r.stderr}`);
    assert.match(r.stderr, /ChatGPT plan usage is for interactive sessions/);
  }
});

// ---------------------------------------------------------------- reasoning effort from the account's list
import { transport } from "../../src/models/responses.js";
const LEVELS = [{ effort: "low", description: "Fast" }, { effort: "medium", description: "Balanced" }, { effort: "high", description: "Deep" }];
const listWithRaw = () => { mkdirSync(configDir(), { recursive: true }); writeFileSync(modelsPath(), JSON.stringify({
  models: [{ slug: "gpt-a", display_name: "A" }, { slug: "gpt-b", display_name: "B" }],
  raw: [{ slug: "gpt-a", visibility: "list", default_reasoning_level: "medium", supported_reasoning_levels: LEVELS, context_window: 300_000, max_context_window: 900_000 },
        { slug: "gpt-b", visibility: "list" }] })); };

test("effort levels and the default come from the raw list entry (and its windows)", () => {
  signIn(); listWithRaw();
  const a = resolveModel("chatgpt:gpt-a").spec;
  assert.deepEqual(a.efforts, LEVELS); assert.equal(a.effort, "medium"); assert.equal(a.defaultEffort, "medium");
  assert.equal(a.window, 300_000); assert.equal(a.max, 900_000);
  const b = resolveModel("chatgpt:gpt-b").spec;
  assert.equal(b.efforts, undefined, "no levels listed: effort doesn't apply"); assert.equal(b.effort, undefined);
});

test("config.json \"effort\" per model, only if the model offers that level", () => {
  signIn(); listWithRaw();
  writeConfig({ models: { "chatgpt:gpt-a": { effort: "high" }, "chatgpt:gpt-b": { effort: "high" } } });
  assert.equal(resolveModel("chatgpt:gpt-a").spec.effort, "high");
  assert.equal(resolveModel("chatgpt:gpt-a").spec.ctxSet, undefined, "an effort-only entry doesn't touch the context size");
  assert.equal(resolveModel("chatgpt:gpt-b").spec.effort, undefined);
  writeConfig({ models: { "chatgpt:gpt-a": { effort: "ultra" } } });
  assert.equal(resolveModel("chatgpt:gpt-a").spec.effort, "medium", "an unknown level: the default");
  writeConfig({ models: {} });
});

test("the model's chat sends the effort of the spec it's called on (the session swaps in copies)", async () => {
  signIn(); listWithRaw();
  const bodies = [];
  const real = transport.post;
  transport.post = async (url, headers, body, { onData }) => {
    bodies.push(JSON.parse(body));
    onData(`data: ${JSON.stringify({ type: "response.completed", response: { output: [{ type: "message", content: [{ type: "output_text", text: "hi" }] }], usage: {} } })}\n\n`);
    return { status: 200, headers: {}, text: "" };
  };
  try {
    const w = resolveModel("chatgpt:gpt-a");
    await w.chat([{ role: "user", content: "x" }], []);
    const copy = { ...w, spec: { ...w.spec, effort: "high" } };
    await copy.chat([{ role: "user", content: "x" }], []);
    assert.equal(bodies[0].reasoning.effort, "medium"); assert.equal(bodies[1].reasoning.effort, "high");
  } finally { transport.post = real; }
});
