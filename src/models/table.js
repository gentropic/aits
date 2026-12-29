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
  haiku: { provider: "anthropic", model: "claude-haiku-5-5", window: 1_000_000, soft: 90_000, vision: true,
           price: { in: 0.10, out: 0.50, read: 0.01, write: 0.125, longIn: 0.50, longOut: 2.50, longAt: 100_000 } },
  sonnet: { provider: "anthropic", model: "claude-sonnet-5-5", window: 1_000_000, soft: 200_000, vision: true, price: { in: 2, out: 10, read: 0.10, write: 2.50 } },
  qwen4: { provider: "openrouter", model: "qwen/qwen4-35b-a3b", endpoint: () => OR, window: 262_144, soft: 100_000, price: { in: 0.024, out: 0.144 } },
};

const ENVS = { anthropic: "ANTHROPIC_API_KEY", openrouter: "OPENROUTER_API_KEY", local: "AITS_LOCAL_KEY", openai: "OPENAI_API_KEY",
               tavily: "TAVILY_API_KEY", brave: "BRAVE_API_KEY" };   // the last two: websearch (core/websearch.js)
export function keyFor(provider) {
  if (process.env[ENVS[provider]]) return process.env[ENVS[provider]];
  const f = join(process.env.AITS_CONFIG || join(homedir(), ".config", "aits"), "keys", `${provider}.key`);
  return existsSync(f) ? readFileSync(f, "utf8").trim() : null;
}

// Images for the model (the sandbox's `look`): who can see, and how big an image each provider takes. Anthropic
// scales anything over 1568 px on the long side or ~1.15 MP; OpenAI's "high" detail fits 2048 px and 2,500 32-px
// patches (~2.56 MP). Only the Anthropic and Responses adapters send images; "vision" in config.json can switch a
// model off (or on, for those two providers).
export const IMAGE_LIMITS = { anthropic: { max: 1568, area: 1_150_000 }, chatgpt: { max: 2048, area: 2_560_000 } };
export const imageLimit = (spec) => (spec?.vision && IMAGE_LIMITS[spec.provider]) || null;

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
// ...and the most each one takes (max_context_window): the line above which a bigger window is a guess
export const CHATGPT_MAX = Object.fromEntries(Object.keys(CHATGPT_WINDOWS).map((k) => [k, k === "gpt-5.5" ? 272_000 : 872_000]));
export const chatgptWindow = (slug, list = cachedModels()) => list.find((m) => m.slug === slug)?.context_window || CHATGPT_WINDOWS[slug] || 272_000;

function chatgptSpec(name) {
  const list = cachedModels();
  const slug = name === "gpt" ? list[0]?.slug : name.slice(8);
  if (!slug) throw new Error(name === "gpt" ? "gpt is the first model your ChatGPT account lists, and no list is saved yet: run `aits login chatgpt` (or use -m chatgpt:<id>)"
                                            : "chatgpt:<id> wants a model id (aits login chatgpt lists them)");
  // soft = half the window: masking keeps calls fast; plan usage isn't priced per token, so no lower cost cap
  const window = chatgptWindow(slug, list), info = list.find((m) => m.slug === slug) || {};
  const max = info.max_context_window || CHATGPT_MAX[slug];
  // reasoning effort: the levels the list offers for this model ({effort, description}) and its default
  const efforts = (info.supported_reasoning_levels || []).filter((l) => l?.effort).map((l) => ({ effort: String(l.effort), description: l.description || "" }));
  return { provider: "chatgpt", model: slug, window, soft: Math.floor(window / 2), price: { in: 0, out: 0 }, plan: true, ...(max ? { max } : {}),
           vision: (info.input_modalities || []).includes("image"),
           ...(efforts.length ? { efforts, effort: info.default_reasoning_level || null, defaultEffort: info.default_reasoning_level || null } : {}) };
}

// ---------------------------------------------------------------- context size: --ctx, /ctx, config.json "models"
/** "400k", "1m", "1.5M", "131072" -> tokens (null if it isn't one). */
export function parseCtx(s) {
  const m = String(s ?? "").trim().toLowerCase().match(/^(\d+(?:\.\d+)?)\s*([km]?)$/);
  if (!m) return null;
  const n = Math.round(+m[1] * (m[2] === "m" ? 1_000_000 : m[2] === "k" ? 1000 : 1));
  return n >= 1000 ? n : null;
}
/** A spec with soft set to n (and the window raised to n if it was smaller). Marks it as overridden. */
export const withCtx = (spec, soft) => ({ ...spec, soft, window: Math.max(spec.window, soft), ctxSet: true });
/** config.json {"models": {"<name>": {"window": n, "soft": n}}}: persistent per-model overrides. */
function configured(name, spec) {
  const o = readConfig().models?.[name];
  if (!o || typeof o !== "object") return spec;
  let out = spec;
  if (+o.window > 0 || +o.soft > 0) {
    const window = +o.window > 0 ? +o.window : spec.window, soft = +o.soft > 0 ? +o.soft : Math.min(spec.soft, window);
    out = { ...out, window: Math.max(window, soft), soft, ctxSet: true };
  }
  if (typeof o.vision === "boolean") out = { ...out, vision: o.vision };
  // "effort": used if the model offers that level (the session says so when it doesn't)
  if (typeof o.effort === "string" && out.efforts?.some((e) => e.effort === o.effort)) out = { ...out, effort: o.effort };
  return out;
}
/** Warnings (never refusals) for a context size: past the model's known maximum, past a price step, lfm3's -c. */
export function ctxWarnings(name, spec) {
  const w = [];
  const max = spec.max ?? (spec.provider === "anthropic" ? 1_000_000 : null);
  if (max && spec.window > max) w.push(`${name}'s known maximum is ${max.toLocaleString("en")} tokens; a bigger window is a guess the API may refuse`);
  if (spec.provider === "local" && /^lfm3/.test(spec.model || "")) w.push(`the window must match FastFlowLM's -c (flm serve ${spec.model} -c ${spec.window})`);
  const p = spec.price;
  if (p?.longAt && spec.soft > p.longAt) w.push(`${name} costs ${p.longIn / p.in}x per request once the prompt passes ${Math.round(p.longAt / 1000)}K tokens; this soft cap lets it get there`);
  return w;
}

/** Resolve a model name to { name, spec, chat(messages, tools, {signal, maxTokens}) }. */
export function resolveModel(name) {
  let spec = MODELS[name];
  if (!spec && isPlanName(name)) spec = chatgptSpec(name);
  if (spec) spec = configured(name, spec);
  if (!spec && name.startsWith("openrouter:")) spec = { provider: "openrouter", model: name.slice(11), endpoint: () => OR, window: 128_000, soft: 64_000 };
  if (!spec && name.startsWith("openai:")) { const [url, id] = name.slice(7).split("#"); spec = { provider: "openai", model: id, endpoint: () => url, window: 128_000, soft: 64_000 }; }
  if (!spec) throw new Error(`unknown model "${name}" (known: ${Object.keys(MODELS).join(", ")}, gpt, or chatgpt:<id>, openrouter:<id>, openai:<url>#<id>)`);
  if (spec.provider === "chatgpt") {   // max_tokens can't be sent on this route; the token comes from the sign-in, per call
    if (!signedIn()) throw new Error("not signed in to ChatGPT (or plan usage wasn't allowed): run `aits login chatgpt`");
    // a method: the session swaps in a copy of spec (--ctx, /effort), and the call reads the effort from this one
    return { name, spec, chat(messages, tools, o = {}) {
      return chatResponses({ model: spec.model, messages, tools, signal: o.signal, effort: (this?.spec || spec).effort || null, ...(o.timeoutMs ? { timeoutMs: o.timeoutMs } : {}) });
    } };
  }
  const key = keyFor(spec.provider);
  if (spec.provider !== "local" && !key) throw new Error(`no API key for ${spec.provider}: set ${ENVS[spec.provider]} or write ~/.config/aits/keys/${spec.provider}.key`);
  // reasoning effort for Claude would hang off spec.effort here too (Anthropic's own effort setting); not built yet
  const chat = spec.provider === "anthropic"
    ? (messages, tools, o = {}) => chatAnthropic({ key, model: spec.model, messages, tools, price: spec.price, ...(spec.maxTokens ? { maxTokens: spec.maxTokens } : {}), ...o })
    : (messages, tools, o = {}) => chatOpenAI({ endpoint: spec.endpoint(), key, model: spec.model, messages, tools, body: spec.body, price: spec.price, ...(spec.maxTokens ? { maxTokens: spec.maxTokens } : {}), ...o });
  return { name, spec, chat };
}
