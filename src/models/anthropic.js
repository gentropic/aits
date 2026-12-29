// Anthropic Messages API, normalised to the same shape as openai.js. The core keeps OpenAI-format messages; this
// converts them, with prompt caching (system breakpoint + top-level automatic caching), thinking blocks passed back
// unmodified (kept on the assistant message as _raw), and cost from usage x price (Haiku 5.5's price steps up 5x
// above a 100K-token prompt). Adapted from the unharness lab's anthropic.mjs.
import Anthropic from "@anthropic-ai/sdk";

let client;
const getClient = (apiKey) => (client ??= new Anthropic({ apiKey, maxRetries: 6 }));

const toolsOf = (tools) => (tools || []).map((t) => ({ name: t.function.name, description: t.function.description, input_schema: t.function.parameters }));
export function convert(messages) {   // exported for the tests
  const sys = messages[0]?.role === "system" ? messages[0].content : undefined;
  const out = [];
  const pushUser = (blocks) => { const last = out.at(-1); if (last?.role === "user") last.content.push(...blocks); else out.push({ role: "user", content: blocks }); };
  for (const m of messages.slice(sys === undefined ? 0 : 1)) {
    if (m.role === "user") pushUser([{ type: "text", text: m.content || "(empty)" }]);
    else if (m.role === "tool") pushUser([{ type: "tool_result", tool_use_id: m.tool_call_id, content: m._images?.length   // `look` images: in the result
      ? [{ type: "text", text: m.content || "(no output)" }, ...m._images.map((im) => ({ type: "image", source: { type: "base64", media_type: im.mime, data: im.data } }))]
      : m.content || "(no output)" }]);
    else if (m.role === "assistant") {
      if (m._raw) out.push({ role: "assistant", content: m._raw });
      else out.push({ role: "assistant", content: [...(m.content ? [{ type: "text", text: m.content }] : []),
        ...(m.tool_calls || []).map((tc) => ({ type: "tool_use", id: tc.id, name: tc.function.name, input: JSON.parse(tc.function.arguments || "{}") }))] });
    }
  }
  return { system: sys, messages: out };
}

export function costOf(price, u) {
  if (!price) return null;
  const ctx = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
  const long = price.longIn && ctx > (price.longAt || 100_000);
  const inP = long ? price.longIn : price.in, outP = long ? price.longOut : price.out, scale = long ? price.longIn / price.in : 1;
  return ((u.input_tokens || 0) * inP + (u.cache_read_input_tokens || 0) * price.read * scale
    + (u.cache_creation_input_tokens || 0) * price.write * scale + (u.output_tokens || 0) * outP) / 1e6;
}

export async function chatAnthropic({ key, model, messages, tools, maxTokens = 16000, timeoutMs = 600_000, signal, price }) {
  const { system, messages: msgs } = convert(messages);
  const t = performance.now();
  const stream = getClient(key).messages.stream({
    model, max_tokens: maxTokens, messages: msgs, ...(tools?.length ? { tools: toolsOf(tools) } : {}),
    ...(system ? { system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }] } : {}),
    cache_control: { type: "ephemeral" },
  }, { timeout: timeoutMs, signal });
  const r = await stream.finalMessage();
  const text = r.content.filter((b) => b.type === "text").map((b) => b.text).join("");
  const thinking = r.content.filter((b) => b.type === "thinking").map((b) => b.thinking || "").join("\n");
  const tool_calls = r.content.filter((b) => b.type === "tool_use").map((b) => ({ id: b.id, type: "function", function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) } }));
  const u = r.usage || {};
  return {
    msg: { content: text, tool_calls: tool_calls.length ? tool_calls : undefined, reasoning: thinking, _raw: r.content },
    finish: { end_turn: "stop", tool_use: "tool_calls", max_tokens: "length", refusal: "refusal" }[r.stop_reason] || r.stop_reason,
    usage: { prompt_tokens: (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0),
             completion_tokens: u.output_tokens || 0, cost: costOf(price, u) },
    ms: performance.now() - t,
  };
}
