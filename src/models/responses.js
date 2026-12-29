// The OpenAI Responses API with a ChatGPT plan (Sign in with ChatGPT), streamed (SSE), normalised to the same shape as
// openai.js: { msg: {content, tool_calls, reasoning, _rs}, finish, usage: {prompt_tokens, completion_tokens, cost}, ms }.
// What the plan route asks (developers.openai.com/siwc/token-sharing-open-source/preview-limitations, 2026-12-29):
// POST https://api.openai.com/v1/responses only (never backend-api), store:false + stream:true on every request, the
// whole history in input (no previous_response_id), the system prompt as instructions (system-role items are
// rejected), function tools grouped in a namespace, and none of temperature, max_output_tokens, metadata, user, etc.
// Stateless reasoning: reasoning items come back with encrypted_content; they ride on the assistant message as _rs
// (without their ids) and go back verbatim, so a reasoning model keeps its thread across tool calls.
// node:https rather than fetch, as in openai.js (undici gives up on responses that take >300 s to start).
import https from "node:https";
import { accessToken, USAGE_URL } from "./chatgpt-auth.js";

export const ENDPOINT = "https://api.openai.com/v1/responses";
export const NAMESPACE = "aits";

/** aits's OpenAI-format transcript -> {instructions, input} for the Responses API. */
export function toInput(messages) {
  let instructions;
  const input = [];
  const text = (role, t) => ({ type: "message", role, content: [{ type: role === "assistant" ? "output_text" : "input_text", text: t }] });
  messages.forEach((m, i) => {
    if (m.role === "system") { if (i === 0) instructions = m.content; else input.push(text("developer", m.content || "")); }
    else if (m.role === "user") input.push(text("user", m.content || "(empty)"));
    // `look` images go in the function's output itself (an array of input_text / input_image instead of a string)
    else if (m.role === "tool") input.push({ type: "function_call_output", call_id: m.tool_call_id, output: m._images?.length
      ? [{ type: "input_text", text: m.content || "(no output)" }, ...m._images.map((im) => ({ type: "input_image", image_url: `data:${im.mime};base64,${im.data}`, detail: "high" }))]
      : m.content || "(no output)" });
    else if (m.role === "assistant") {
      for (const r of m._rs || []) input.push(r);
      if (m.content) input.push(text("assistant", m.content));
      for (const tc of m.tool_calls || []) input.push({ type: "function_call", call_id: tc.id, name: tc.function.name, namespace: NAMESPACE, arguments: tc.function.arguments || "{}" });
    }
  });
  return { instructions, input };
}

/** aits's tools (chat-completions format) -> one namespace of Responses function tools. */
export function toTools(tools) {
  if (!tools?.length) return undefined;
  return [{ type: "namespace", name: NAMESPACE, description: "The aits sandbox: run code, edit and write files, finish the task.",
            tools: tools.map((t) => ({ type: "function", name: t.function.name, description: t.function.description, parameters: t.function.parameters, strict: true })) }];
}

/** An incremental SSE parser: push(chunk) returns the complete events so far (parsed JSON, with .type). */
export function sseParser() {
  let buf = "";
  return {
    push(chunk) {
      buf += chunk;
      const out = [];
      for (let k; (k = buf.search(/\r?\n\r?\n/)) >= 0;) {
        const block = buf.slice(0, k); buf = buf.slice(k + buf.slice(k).match(/^\r?\n\r?\n/)[0].length);
        let name = null; const data = [];
        for (const line of block.split(/\r?\n/)) {
          if (line.startsWith("event:")) name = line.slice(6).trim();
          else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
        }
        if (!data.length || data.join("") === "[DONE]") continue;
        let ev; try { ev = JSON.parse(data.join("\n")); } catch { continue; }
        if (!ev.type && name) ev.type = name;
        out.push(ev);
      }
      return out;
    },
  };
}

/** Errors that end the run (plan usage: nothing to retry, the person decides); stop names the reason. */
export class PlanError extends Error { constructor(msg) { super(msg); this.name = "PlanError"; this.stop = "plan"; } }
const RETRY_CODES = new Set(["subscription_sharing_usage_unavailable", "subscription_sharing_user_unavailable"]);
function planMessage(code, param, detail) {
  switch (code) {
    case "subscription_sharing_usage_limit_exceeded": return `ChatGPT usage limit reached (your plan's, or one set for aits). Manage usage: ${USAGE_URL}`;
    case "subscription_sharing_usage_unavailable": return `ChatGPT couldn't check your plan's usage right now; try again later. Manage usage: ${USAGE_URL}`;
    case "subscription_sharing_user_unavailable": return "ChatGPT account information is unavailable right now; try again later";
    case "subscription_sharing_user_not_eligible": return `ChatGPT plan usage isn't available for this account or workspace${detail ? ` (${detail})` : ""}`;
    case "subscription_sharing_unsupported_capability": return `the ChatGPT plan route doesn't support part of this request${param ? ` (${param})` : ""}${detail ? `: ${detail}` : ""}`;
    case "subscription_sharing_route_not_supported": return "the ChatGPT plan route doesn't support this endpoint";
    case "subscription_sharing_invalid_user": return "ChatGPT couldn't validate this sign-in: run `aits login chatgpt`";
    case "chatpass_v2_scope_not_authorized": case "chatpass_v2_invalid_authorization_context": return `this sign-in doesn't permit that (${code}): run \`aits login chatgpt\``;
    default: return null;
  }
}

/** Fold the stream's events into the normalised result (pure: the tests feed it recorded streams). */
export function collect(events) {
  const done = new Map();   // output_index -> item
  let deltaText = "", deltaReason = "", terminal = null;
  for (const ev of events) {
    if (ev.type === "response.output_text.delta") deltaText += ev.delta || "";
    else if (ev.type === "response.reasoning_summary_text.delta") deltaReason += ev.delta || "";
    else if (ev.type === "response.output_item.done" && ev.item) done.set(ev.output_index ?? done.size, ev.item);
    else if (/^response\.(completed|incomplete|failed)$/.test(ev.type) || ev.type === "error") terminal = ev;
  }
  if (!terminal) throw Object.assign(new Error("the stream ended before response.completed"), { retry: true });
  if (terminal.type === "error" || terminal.type === "response.failed") {
    const err = terminal.type === "error" ? terminal : terminal.response?.error || {};
    const code = err.code || null, msg = planMessage(code, err.param, err.message);
    const e = msg && !RETRY_CODES.has(code) ? new PlanError(msg) : new Error(msg || `the response failed: ${code || "unknown_error"}${err.message ? ` (${err.message})` : ""}`);
    return { error: Object.assign(e, { code, param: err.param, retry: RETRY_CODES.has(code) || (!code && terminal.type === "error") }) };
  }
  const resp = terminal.response || {};
  const items = resp.output?.length ? resp.output : [...done.entries()].sort((a, b) => a[0] - b[0]).map(([, it]) => it);
  let content = "", reasoning = "";
  const tool_calls = [], rs = [];
  for (const it of items) {
    if (it.type === "message") for (const p of it.content || []) content += p.type === "output_text" ? p.text || "" : p.type === "refusal" ? `[refused] ${p.refusal || ""}` : "";
    else if (it.type === "function_call") tool_calls.push({ id: it.call_id, type: "function", function: { name: String(it.name || "").replace(new RegExp(`^${NAMESPACE}\\.`), ""), arguments: it.arguments || "{}" } });
    else if (it.type === "reasoning") {
      reasoning += (reasoning ? "\n" : "") + (it.summary || []).map((s) => s.text || "").join("\n");
      if (it.encrypted_content) rs.push({ type: "reasoning", summary: it.summary || [], encrypted_content: it.encrypted_content });
    }
  }
  if (!content && deltaText && !items.some((it) => it.type === "message")) content = deltaText;
  if (!reasoning) reasoning = deltaReason;
  const u = resp.usage || {};
  const why = resp.incomplete_details?.reason;
  const finish = terminal.type === "response.incomplete" ? (why === "max_output_tokens" ? "length" : why || "incomplete") : tool_calls.length ? "tool_calls" : "stop";
  return { msg: { content, tool_calls: tool_calls.length ? tool_calls : undefined, reasoning, ...(rs.length ? { _rs: rs } : {}) },
           finish, usage: { prompt_tokens: u.input_tokens || 0, completion_tokens: u.output_tokens || 0, cost: 0 } };
}

/** POST and stream: onData(chunk) for a 200; for anything else the body comes back whole. */
function streamPost(url, headers, body, { signal, timeoutMs, onData }) {
  return new Promise((resolve, reject) => {
    const req = https.request(new URL(url), { method: "POST", headers: { "Content-Type": "application/json", Accept: "text/event-stream", "Content-Length": Buffer.byteLength(body), ...headers } }, (res) => {
      const chunks = [];
      res.setEncoding("utf8");
      res.on("data", (c) => { if (res.statusCode === 200) onData(c); else chunks.push(c); });
      res.on("end", () => { clearTimeout(timer); resolve({ status: res.statusCode, headers: res.headers, text: chunks.join("") }); });
      res.on("error", (e) => { clearTimeout(timer); reject(e); });
    });
    const timer = setTimeout(() => req.destroy(Object.assign(new Error(`request timed out after ${timeoutMs / 1000} s`), { name: "TimeoutError" })), timeoutMs);
    signal?.addEventListener("abort", () => req.destroy(Object.assign(new Error("interrupted"), { name: "AbortError" })), { once: true });
    req.on("error", (e) => { clearTimeout(timer); reject(e); });
    req.end(body);
  });
}

/** The HTTP layer, swappable by tests (no network there). */
export const transport = { post: streamPost };

/** A failed admission (non-200 before the stream): an Error with status, code and the request id; .stop or .retry. */
function admissionError(res) {
  let j = null; try { j = JSON.parse(res.text); } catch { }
  const err = j?.error && typeof j.error === "object" ? j.error : null, code = err?.code || null;
  const rid = res.headers?.["x-request-id"] ? ` [request ${res.headers["x-request-id"]}]` : "";
  const detail = err?.message || (typeof j?.detail === "string" ? j.detail : "") || res.text.slice(0, 200);
  const known = planMessage(code, err?.param, err?.message);
  const base = known || {
    401: `ChatGPT didn't accept the sign-in (HTTP 401${detail ? `: ${detail}` : ""}): run \`aits login chatgpt\``,
    403: `ChatGPT refused this request (HTTP 403${detail ? `: ${detail}` : ""})`,
  }[res.status] || `HTTP ${res.status}${code ? ` ${code}` : ""}${detail ? `: ${detail}` : ""}`;
  const retry = RETRY_CODES.has(code) || (!known && (res.status === 503 || res.status >= 500 || (res.status === 429 && !code)));
  const e = retry ? new Error(base + rid) : new PlanError(base + rid);
  return Object.assign(e, { status: res.status, code, param: err?.param, retry, after: +res.headers?.["retry-after"] || 0, reauth: res.status === 401 });
}

export async function chatResponses({ model, messages, tools, signal, effort = null, timeoutMs = 900_000, token = accessToken, post = transport.post, endpoint = ENDPOINT, sleep }) {
  const nap = sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const { instructions, input } = toInput(messages);
  const body = { model, ...(instructions ? { instructions } : {}), input, ...(tools?.length ? { tools: toTools(tools) } : {}),
                 reasoning: { summary: "auto", ...(effort ? { effort } : {}) }, include: ["reasoning.encrypted_content"], store: false, stream: true };
  // include: with store:false the server keeps nothing, so reasoning comes back only if asked for (encrypted), and only
  // then can it go back next call (_rs). Without it a reasoning model starts its thinking over at every tool call.
  let reauthed = false, force = false, effortRefused = null;
  for (let attempt = 0; ; attempt++) {
    const t = performance.now();
    try {
      const bearer = await token({ force });
      force = false;
      const parse = sseParser(), events = [];
      const res = await post(endpoint, { Authorization: `Bearer ${bearer}` }, JSON.stringify(body), { signal, timeoutMs, onData: (c) => events.push(...parse.push(c)) });
      if (res.status !== 200) throw admissionError(res);
      const r = collect(events);
      if (r.error) throw r.error;
      return { ...r, ms: performance.now() - t, ...(effortRefused ? { effortRefused } : {}) };
    } catch (e) {
      if (e.name === "AbortError") throw e;
      if (e.reauth && !reauthed) { reauthed = force = true; continue; }   // one forced token refresh, then a second try
      // an effort level the route turned down (any error naming reasoning.effort): this call goes without it, and the
      // caller hears about it (effortRefused) so it stops asking
      if (/^reasoning\.effort/.test(e.param || "") && body.reasoning?.effort) { effortRefused = body.reasoning.effort; delete body.reasoning.effort; continue; }
      // a request field this route turned down: drop it if it's one of ours that can go (reasoning summaries), once
      if (e.code === "subscription_sharing_unsupported_capability" && /^reasoning/.test(e.param || "") && body.reasoning) { delete body.reasoning; continue; }
      if (e.code === "subscription_sharing_unsupported_capability" && /^include/.test(e.param || "") && body.include) { delete body.include; continue; }
      if (e.stop) throw e;
      const retry = e.retry || e.name === "TimeoutError" || e.code === "ECONNRESET";
      if (!retry || attempt >= 3) throw e.retry && RETRY_CODES.has(e.code) ? new PlanError(e.message) : e;
      await nap(Math.max((e.after || 0) * 1000, Math.min(60_000, 5000 * 2 ** attempt)) * (0.75 + Math.random() * 0.5));
    }
  }
}

/** A web search on the ChatGPT plan: one side request with the hosted web_search tool; the results are the cited pages
 *  (url_citation annotations, the text line around each as its snippet), then any other sources the search used.
 *  Returns [{title, url, snippet}]. Counts against the plan like any request. */
export async function webSearchResponses({ query, n = 8, model, effort = null, signal, token = accessToken, post = transport.post, endpoint = ENDPOINT }) {
  const body = { model, store: false, stream: true, tools: [{ type: "web_search" }], include: ["web_search_call.action.sources"],
                 ...(effort ? { reasoning: { effort } } : {}),
                 instructions: `Search the web for the query and reply with up to ${n} of the most relevant pages, one per line: the page's title, ` +
                   "then one sentence on what it says about the query. Cite each page. No preamble.",
                 input: [{ type: "message", role: "user", content: [{ type: "input_text", text: query }] }] };
  const parse = sseParser(), events = [];
  const res = await post(endpoint, { Authorization: `Bearer ${await token({})}` }, JSON.stringify(body), { signal, timeoutMs: 180_000, onData: (c) => events.push(...parse.push(c)) });
  if (res.status !== 200) throw admissionError(res);
  const r = collect(events);
  if (r.error) throw r.error;
  const terminal = events.findLast((e) => e.type === "response.completed" || e.type === "response.incomplete");
  const items = terminal?.response?.output?.length ? terminal.response.output : events.filter((e) => e.type === "response.output_item.done").map((e) => e.item);
  const out = [], seen = new Set();
  const add = (url, title, snippet) => { if (!url || seen.has(url)) return; seen.add(url); out.push({ title: title || new URL(url).hostname, url, snippet: snippet || "" }); };
  for (const it of items) {
    if (it.type !== "message") continue;
    for (const p of it.content || []) {
      const text = p.text || "";
      for (const a of p.annotations || []) {
        const c = a.url_citation || a;
        if ((a.type || "") !== "url_citation" || !c.url) continue;
        const at = a.start_index ?? c.start_index ?? 0;
        const from = text.lastIndexOf("\n", Math.max(0, at - 1)) + 1, to = text.indexOf("\n", at);
        const line = text.slice(from, to < 0 ? undefined : to).replace(/\(\[[^\]]*\]\([^)]*\)\)|\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/^\s*(\d+[.)]|[-*•])\s*/, "").trim();
        add(c.url, c.title, line);
      }
    }
  }
  for (const it of items) if (it.type === "web_search_call") for (const s of it.action?.sources || []) add(s.url, s.title, "");
  return out.slice(0, n);
}
