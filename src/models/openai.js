// OpenAI-compatible chat completions (FastFlowLM, llama-server, OpenRouter, ...), normalised to
// { msg: {content, tool_calls, reasoning}, finish, usage: {prompt_tokens, completion_tokens, cost}, ms }.
// node:http(s) rather than fetch: undici drops responses that take >300 s to start, and a slow local model can.
import http from "node:http";
import https from "node:https";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

function postJSON(url, headers, body, timeoutMs, signal) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = (u.protocol === "https:" ? https : http).request(u, {
      method: "POST", headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body), ...headers },
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => { clearTimeout(timer); resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString("utf8") }); });
      res.on("error", (e) => { clearTimeout(timer); reject(e); });
    });
    const timer = setTimeout(() => req.destroy(Object.assign(new Error(`request timed out after ${timeoutMs / 1000} s`), { name: "TimeoutError" })), timeoutMs);
    signal?.addEventListener("abort", () => req.destroy(Object.assign(new Error("interrupted"), { name: "AbortError" })), { once: true });
    req.on("error", (e) => { clearTimeout(timer); reject(e); });
    req.end(body);
  });
}

let dumps = 0;
function dump(payload) {
  mkdirSync(process.env.AITS_DUMP, { recursive: true });
  writeFileSync(join(process.env.AITS_DUMP, `req-${String(++dumps).padStart(3, "0")}.json`), payload);
}

export async function chatOpenAI({ endpoint, key, model, messages, tools, maxTokens = 8192, body = {}, timeoutMs = 900_000, signal, price }) {
  for (let attempt = 0; ; attempt++) {
    const t = performance.now();
    try {
      const payload = JSON.stringify({ model, messages: messages.map(strip), ...(tools?.length ? { tools, tool_choice: "auto" } : {}), max_tokens: maxTokens, ...body });
      if (process.env.AITS_DUMP) dump(payload);   // debugging: every request body, numbered, for diffing prompt prefixes
      const res = await postJSON(endpoint, key ? { Authorization: `Bearer ${key}` } : {}, payload, timeoutMs, signal);
      if (res.status === 429 || res.status >= 500) throw Object.assign(new Error(`HTTP ${res.status}: ${res.text.slice(0, 300)}`), { retry: true, after: +res.headers["retry-after"] || 0 });
      if (res.status >= 400) throw new Error(`HTTP ${res.status}: ${res.text.slice(0, 500)}`);
      const j = JSON.parse(res.text);
      if (!j.choices?.length) throw Object.assign(new Error(`no choices: ${res.text.slice(0, 300)}`), { retry: true });
      const m = j.choices[0].message || {};
      const u = j.usage || {};
      const cost = u.cost ?? (price ? ((u.prompt_tokens || 0) * price.in + (u.completion_tokens || 0) * price.out) / 1e6 : null);
      return { msg: { content: m.content || "", tool_calls: m.tool_calls?.length ? m.tool_calls : undefined,
                      reasoning: m.reasoning_content || m.reasoning || "" },
               finish: j.choices[0].finish_reason, usage: { prompt_tokens: u.prompt_tokens || 0, completion_tokens: u.completion_tokens || 0, cost },
               ms: performance.now() - t };
    } catch (e) {
      if (e.name === "AbortError") throw e;
      // a refused connection to this machine means the local server isn't running: say so now instead of backing off for minutes
      const local = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])[:/]/.test(endpoint);
      const retry = e.retry || e.name === "TimeoutError" || e.code === "ECONNRESET" || (e.code === "ECONNREFUSED" && !local);
      if (!retry || attempt >= 6) throw e;
      const wait = Math.max((e.after || 0) * 1000, Math.min(60_000, 3000 * 2 ** attempt)) * (0.75 + Math.random() * 0.5);
      await new Promise((r) => setTimeout(r, wait));
    }
  }
}

// our own bookkeeping fields (reasoning, _raw, _rs, _images) never go back to an OpenAI-style endpoint
export const strip = ({ reasoning, _raw, _rs, _images, ...m }) => m;
