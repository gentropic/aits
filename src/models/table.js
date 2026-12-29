// Models aits knows by short name: provider, endpoint, prices (USD per 1M tokens) and the context budget
// (window = hard limit; soft = where cost or speed turns bad, which masking tries to stay under; maxTokens = the reply cap:
// lfm3 can ramble thousands of tokens of planning as plain text, ~5 min at 32 tok/s on the NPU, so it gets 2048).
// Keys: env var, else ~/.config/aits/keys/<provider>.key. Any other model: "openrouter:<id>" or "openai:<url>#<id>".
// A ChatGPT plan (Sign in with ChatGPT, `aits login chatgpt`): "chatgpt:<id>" for a model the account lists, "gpt" for
// the first one it lists (the list is saved at sign-in; no model id is assumed here). Plan usage isn't dollars: price 0,
// so the ledger and the daily cap leave it alone; what it uses counts against the ChatGPT plan's own limits.
import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { chatOpenAI } from "./openai.js";
import { chatAnthropic } from "./anthropic.js";
import { chatResponses } from "./responses.js";
import { cachedModels, signedIn } from "./chatgpt-auth.js";
import { readConfig } from "../core/ledger.js";

const OR = "https://openrouter.ai/api/v1/chat/completions";
export const MODELS = {
  // FastFlowLM on the laptop NPU: start it with `flm serve lfm3:1.7b -c 131072` (port from `flm port`, or AITS_FLM_URL)
  lfm3: { provider: "local", model: "lfm3:1.7b", endpoint: () => process.env.AITS_FLM_URL || "http://127.0.0.1:52625/v1/chat/completions",
          window: 131_072, soft: 30_000, maxTokens: 2048, body: { reasoning_effort: "none", think: false }, price: { in: 0, out: 0 } },
  "lfm3-or": { provider: "openrouter", model: "liquid/lfm-3-1.7b:free", endpoint: () => OR, window: 131_072, soft: 30_000, maxTokens: 2048, price: { in: 0, out: 0 } },
  haiku: { provider: "anthropic", model: "claude-haiku-5-5", window: 1_000_000, soft: 90_000,
           price: { in: 0.10, out: 0.50, read: 0.01, write: 0.125, longIn: 0.50, longOut: 2.50, longAt: 100_000 } },
  sonnet: { provider: "anthropic", model: "claude-sonnet-5-5", window: 1_000_000, soft: 200_000, price: { in: 2, out: 10, read: 0.10, write: 2.50 } },
  qwen4: { provider: "openrouter", model: "qwen/qwen4-35b-a3b", endpoint: () => OR, window: 262_144, soft: 100_000, price: { in: 0.024, out: 0.144 } },
};

const ENVS = { anthropic: "ANTHROPIC_API_KEY", openrouter: "OPENROUTER_API_KEY", local: "AITS_LOCAL_KEY", openai: "OPENAI_API_KEY" };
export function keyFor(provider) {
  if (process.env[ENVS[provider]]) return process.env[ENVS[provider]];
  const f = join(process.env.AITS_CONFIG || join(homedir(), ".config", "aits"), "keys", `${provider}.key`);
  return existsSync(f) ? readFileSync(f, "utf8").trim() : null;
}

export const isPlanName = (name) => name === "gpt" || /^chatgpt:/.test(name || "");
export const providerOf = (name) => MODELS[name]?.provider || (isPlanName(name) ? "chatgpt" : String(name || "").split(":")[0]);
/** The default coach: Haiku (if there's a key) for workers that aren't strong models already (Claude, ChatGPT). */
export const defaultCoach = (model) => !["anthropic", "chatgpt"].includes(providerOf(model)) && keyFor("anthropic") ? "haiku" : null;

// Plan usage is for a person at the TUI. Runs nobody watches (--bg, MCP, -p, the ladder) don't spend it unless
// config.json says "chatgptBackground": true.
export const PLAN_UNATTENDED = "ChatGPT plan usage is for interactive sessions (the TUI); background, MCP and plain (-p) runs don't spend it. " +
  "To allow them, set \"chatgptBackground\": true in ~/.config/aits/config.json";
/** Why an unattended run may not use these models (null: it may). */
export function planRefusal(...names) {
  const n = names.find(isPlanName);
  return n && !readConfig().chatgptBackground ? `${n}: ${PLAN_UNATTENDED}` : null;
}

// Context windows when the account's model list doesn't say: Codex's bundled metadata (openai/codex,
// codex-rs/models-manager/models.json, read 2026-12-29; its default context_window, not max_context_window), and
// Codex's own fallback for an unknown slug, 272K.
export const CHATGPT_WINDOWS = {
  "gpt-6.3-astra": 272_000, "gpt-6.2-sol": 500_000, "gpt-6.2-astra": 272_000, "gpt-6.1-sol": 500_000, "gpt-6.1-terra": 500_000,
  "gpt-6-astra": 272_000, "gpt-6-sol": 272_000, "gpt-6-luna": 272_000,
  "gpt-5.6-sol": 272_000, "gpt-5.6-terra": 272_000, "gpt-5.6-luna": 272_000, "gpt-5.5": 272_000,
};
export const chatgptWindow = (slug, list = cachedModels()) => list.find((m) => m.slug === slug)?.context_window || CHATGPT_WINDOWS[slug] || 272_000;

function chatgptSpec(name) {
  const list = cachedModels();
  const slug = name === "gpt" ? list[0]?.slug : name.slice(8);
  if (!slug) throw new Error(name === "gpt" ? "gpt is the first model your ChatGPT account lists, and no list is saved yet: run `aits login chatgpt` (or use -m chatgpt:<id>)"
                                            : "chatgpt:<id> wants a model id (aits login chatgpt lists them)");
  // soft = half the window: masking keeps calls fast; plan usage isn't priced per token, so no lower cost cap
  const window = chatgptWindow(slug, list);
  return { provider: "chatgpt", model: slug, window, soft: Math.floor(window / 2), price: { in: 0, out: 0 }, plan: true };
}

/** Resolve a model name to { name, spec, chat(messages, tools, {signal, maxTokens}) }. */
export function resolveModel(name) {
  let spec = MODELS[name];
  if (!spec && isPlanName(name)) spec = chatgptSpec(name);
  if (!spec && name.startsWith("openrouter:")) spec = { provider: "openrouter", model: name.slice(11), endpoint: () => OR, window: 128_000, soft: 64_000 };
  if (!spec && name.startsWith("openai:")) { const [url, id] = name.slice(7).split("#"); spec = { provider: "openai", model: id, endpoint: () => url, window: 128_000, soft: 64_000 }; }
  if (!spec) throw new Error(`unknown model "${name}" (known: ${Object.keys(MODELS).join(", ")}, gpt, or chatgpt:<id>, openrouter:<id>, openai:<url>#<id>)`);
  if (spec.provider === "chatgpt") {   // max_tokens can't be sent on this route; the token comes from the sign-in, per call
    if (!signedIn()) throw new Error("not signed in to ChatGPT (or plan usage wasn't allowed): run `aits login chatgpt`");
    return { name, spec, chat: (messages, tools, o = {}) => chatResponses({ model: spec.model, messages, tools, signal: o.signal, ...(o.timeoutMs ? { timeoutMs: o.timeoutMs } : {}) }) };
  }
  const key = keyFor(spec.provider);
  if (spec.provider !== "local" && !key) throw new Error(`no API key for ${spec.provider}: set ${ENVS[spec.provider]} or write ~/.config/aits/keys/${spec.provider}.key`);
  const chat = spec.provider === "anthropic"
    ? (messages, tools, o = {}) => chatAnthropic({ key, model: spec.model, messages, tools, price: spec.price, ...(spec.maxTokens ? { maxTokens: spec.maxTokens } : {}), ...o })
    : (messages, tools, o = {}) => chatOpenAI({ endpoint: spec.endpoint(), key, model: spec.model, messages, tools, body: spec.body, price: spec.price, ...(spec.maxTokens ? { maxTokens: spec.maxTokens } : {}), ...o });
  return { name, spec, chat };
}
