// ChatGPT plan models in the table: gpt / chatgpt:<id> resolve only when signed in, gpt is the first model the account
// listed at sign-in, plan usage is never "paid" (no ledger, no cap), and no Haiku coach by default.
import "../helpers.mjs";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, rmSync, mkdirSync } from "node:fs";
import { resolveModel, defaultCoach, providerOf, isPlanName } from "../../src/models/table.js";
import { isPaid } from "../../src/core/ledger.js";
import { credPath, modelsPath, writeCreds } from "../../src/models/chatgpt-auth.js";
import { configDir } from "../../src/core/ledger.js";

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
  assert.equal(g.spec.window, 400_000); assert.equal(g.spec.soft, 100_000);
  assert.equal(typeof g.chat, "function");
  assert.equal(isPaid(g.spec), false, "not counted by the ledger or the daily cap");
  const c = resolveModel("chatgpt:gpt-second");
  assert.equal(c.spec.model, "gpt-second"); assert.equal(c.spec.window, 200_000);
  assert.equal(resolveModel("chatgpt:anything-else").spec.model, "anything-else", "an explicit id is passed through");
});

test("plan usage not granted at sign-in: refused like signed out", () => {
  writeCreds({ client_id: "oaiapp_t", refresh_token: "RT", plan_enabled: false });
  assert.throws(() => resolveModel("chatgpt:gpt-x"), /plan usage wasn't allowed/);
});

test("no Haiku coach for a ChatGPT worker", () => {
  assert.equal(defaultCoach("gpt"), null);
  assert.equal(defaultCoach("chatgpt:gpt-x"), null);
});
