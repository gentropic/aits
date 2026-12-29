// Context size (src/models/table.js): --ctx / /ctx values, per-model overrides in config.json, and the warnings
// (never refusals) past a model's known maximum, for lfm3's -c, and past Haiku's 100K price step.
import "../helpers.mjs";
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { parseCtx, withCtx, ctxWarnings, resolveModel, MODELS } from "../../src/models/table.js";
import { writeConfig } from "../../src/core/ledger.js";
import { writeCreds, credPath } from "../../src/models/chatgpt-auth.js";
import { rmSync } from "node:fs";

afterEach(() => { writeConfig({ models: {} }); rmSync(credPath(), { force: true }); });

test("parseCtx: 400k, 1m, 1.5M, plain numbers; nonsense and tiny values are null", () => {
  assert.equal(parseCtx("400k"), 400_000); assert.equal(parseCtx("1m"), 1_000_000); assert.equal(parseCtx("1.5M"), 1_500_000);
  assert.equal(parseCtx("131072"), 131_072); assert.equal(parseCtx(" 64K "), 64_000);
  for (const bad of ["", "abc", "12", "-5k", "1e6", "4 0k", undefined]) assert.equal(parseCtx(bad), null, String(bad));
});

test("withCtx sets the soft cap and raises the window only when needed", () => {
  const s = { window: 131_072, soft: 30_000 };
  assert.deepEqual(withCtx(s, 60_000), { window: 131_072, soft: 60_000, ctxSet: true });
  assert.deepEqual(withCtx(s, 200_000), { window: 200_000, soft: 200_000, ctxSet: true });
});

test("config.json \"models\" overrides window and soft per model name", () => {
  writeConfig({ models: { lfm3: { window: 65_536, soft: 20_000 }, "lfm3-or": { soft: 500_000 } } });
  const l = resolveModel("lfm3").spec;
  assert.equal(l.window, 65_536); assert.equal(l.soft, 20_000); assert.ok(l.ctxSet);
  assert.equal(MODELS.lfm3.window, 131_072, "the table itself is untouched");
  writeCreds({ client_id: "oaiapp_t", refresh_token: "RT", plan_enabled: true });
  writeConfig({ models: { "chatgpt:gpt-6.2-sol": { window: 872_000, soft: 400_000 } } });
  const g = resolveModel("chatgpt:gpt-6.2-sol").spec;
  assert.equal(g.window, 872_000); assert.equal(g.soft, 400_000);
  assert.deepEqual(ctxWarnings("chatgpt:gpt-6.2-sol", g), [], "872K is within Codex's max_context_window");
  assert.match(ctxWarnings("chatgpt:gpt-6.2-sol", withCtx(g, 1_000_000))[0], /known maximum is 872,000/);
  writeConfig({ models: { "chatgpt:x": { soft: 300_000 } } });
  assert.equal(resolveModel("chatgpt:x").spec.window, 300_000, "a soft above the window raises it");
});

test("warnings: lfm3's -c, Haiku past 100K, Claude past 1M; none for a modest Haiku cap", () => {
  assert.match(ctxWarnings("lfm3", withCtx(MODELS.lfm3, 200_000)).join("\n"), /FastFlowLM's -c \(flm serve lfm3:1\.7b -c 200000\)/);
  const h = MODELS.haiku;
  assert.deepEqual(ctxWarnings("haiku", withCtx(h, 60_000)), []);
  assert.match(ctxWarnings("haiku", withCtx(h, 150_000))[0], /5x per request once the prompt passes 100K/);
  assert.match(ctxWarnings("sonnet", { ...MODELS.sonnet, window: 2_000_000, soft: 2_000_000 })[0], /known maximum is 1,000,000/);
});
