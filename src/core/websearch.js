// websearch: the sandbox's web search, fulfilled on the host like fetch (src/core/session.js wires it as a host
// command; /opt/aits/lib/websearch.py is the Python side). Results: [{title, url, snippet, source}].
//
// Backends (config.json "websearch": {"backend": "chatgpt"|"tavily"|"brave", "maxPerSession": 30}):
//   chatgpt  a side request on the ChatGPT plan: Responses with the hosted web_search tool (counts against the plan;
//            unattended runs only with "chatgptBackground": true, as for the worker)
//   tavily   POST https://api.tavily.com/search, key ~/.config/aits/keys/tavily.key (or TAVILY_API_KEY)
//   brave    GET https://api.search.brave.com/res/v1/web/search, key ~/.config/aits/keys/brave.key (or BRAVE_API_KEY)
//   (Anthropic's server-side web search would be one more entry in BACKENDS; not built)
// With no "backend": a ChatGPT-plan worker tries chatgpt, then tavily, then brave; any other worker tavily, then brave.
// Keys are read only at call time and never printed. Searches aren't gated by fetch's per-site approval (fetching a
// result page still is), but there is a per-session cap: the Brave and Tavily keys may be shared with other programs.
import { keyFor, isPlanName, planRefusal } from "../models/table.js";
import { readConfig } from "./ledger.js";
import { signedIn, cachedModels } from "../models/chatgpt-auth.js";
import { webSearchResponses } from "../models/responses.js";

export const DEFAULT_CAP = 30;
const clip = (s, n = 300) => { const t = String(s || "").replace(/\s+/g, " ").trim(); return t.length > n ? t.slice(0, n - 1) + "…" : t; };
const settings = () => ({ maxPerSession: DEFAULT_CAP, ...(readConfig().websearch || {}) });

/** HTTP for the key backends (swapped by tests: endpoints too, so they can point at a local fake server). */
export const http = {
  tavilyUrl: "https://api.tavily.com/search",
  braveUrl: "https://api.search.brave.com/res/v1/web/search",
  fetch: (...a) => fetch(...a),
};
async function json(res, who) {
  const text = await res.text();
  if (!res.ok) {
    let why = ""; try { const j = JSON.parse(text); why = j.detail?.error || j.error?.detail || j.error?.message || j.message || (typeof j.error === "string" ? j.error : "") || (typeof j.detail === "string" ? j.detail : ""); } catch { }
    throw new Error(`${who}: HTTP ${res.status}${why ? `: ${clip(why, 160)}` : ""}`);
  }
  try { return JSON.parse(text); } catch { throw new Error(`${who}: the reply wasn't JSON`); }
}

/** ChatGPT's search appends utm_source=openai to every URL it cites: drop it, keep everything else. */
export function untag(url) {
  try { const u = new URL(url); if (u.searchParams.get("utm_source") !== "openai") return url; u.searchParams.delete("utm_source"); return u.toString(); }
  catch { return url; }
}

export const BACKENDS = {
  tavily: {
    available: () => !!keyFor("tavily"),
    async search(q, n) {
      const key = keyFor("tavily");
      if (!key) throw new Error("tavily: no key (~/.config/aits/keys/tavily.key or TAVILY_API_KEY)");
      const res = await http.fetch(http.tavilyUrl, { method: "POST", signal: AbortSignal.timeout(30_000),
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` }, body: JSON.stringify({ query: q, max_results: Math.min(n, 20), search_depth: "basic" }) });
      const j = await json(res, "tavily");
      return (j.results || []).map((r) => ({ title: clip(r.title, 200), url: r.url, snippet: clip(r.content), source: "tavily" }));
    },
  },
  brave: {
    available: () => !!keyFor("brave"),
    async search(q, n) {
      const key = keyFor("brave");
      if (!key) throw new Error("brave: no key (~/.config/aits/keys/brave.key or BRAVE_API_KEY)");
      const u = new URL(http.braveUrl); u.searchParams.set("q", q); u.searchParams.set("count", String(Math.min(n, 20)));
      const res = await http.fetch(u, { signal: AbortSignal.timeout(30_000), headers: { Accept: "application/json", "X-Subscription-Token": key } });
      const j = await json(res, "brave");
      return (j.web?.results || []).map((r) => ({ title: clip(r.title, 200), url: r.url, snippet: clip(String(r.description || "").replace(/<[^>]+>/g, "")), source: "brave" }));
    },
  },
  chatgpt: {
    available: () => signedIn(),
    async search(q, n, ctx) {
      if (!signedIn()) throw new Error("chatgpt: not signed in (aits login chatgpt)");
      if (ctx.unattended) { const why = planRefusal("chatgpt:websearch"); if (why) throw new Error(`chatgpt: ${why.replace(/^chatgpt:websearch: /, "")}`); }
      const model = isPlanName(ctx.worker) ? (ctx.worker === "gpt" ? cachedModels()[0]?.slug : ctx.worker.slice(8)) : cachedModels()[0]?.slug;
      if (!model) throw new Error("chatgpt: no model list saved (aits login chatgpt)");
      // the lowest effort the model lists, if any: a search wants speed, not depth
      const levels = cachedModels().find((m) => m.slug === model)?.supported_reasoning_levels?.map((l) => l.effort) || [];
      return (await webSearchResponses({ query: q, n, model, effort: levels.includes("low") ? "low" : null })).map((r) => ({ ...r, url: untag(r.url), title: clip(r.title, 200), snippet: clip(r.snippet), source: "chatgpt" }));
    },
  },
};

/** The backends to try, in order: config's "backend" alone, else by the worker (see the top of the file). */
export function order(worker, cfg = settings()) {
  if (cfg.backend) return [cfg.backend];
  return isPlanName(worker) ? ["chatgpt", "tavily", "brave"] : ["tavily", "brave"];
}

/** Search with the first backend that is set up (and, without an explicit backend, the next one if it fails).
 *  ctx: {worker (model name), unattended, count (searches so far this session)}. Returns {results, backend, tried}. */
export async function search(q, n = 8, ctx = {}) {
  const cfg = settings();
  const cap = +cfg.maxPerSession > 0 ? +cfg.maxPerSession : DEFAULT_CAP;
  if ((ctx.count || 0) >= cap) throw new Error(`the per-session search cap (${cap}) is reached; the person can raise it ("websearch": {"maxPerSession": N} in ~/.config/aits/config.json)`);
  const names = order(ctx.worker, cfg), errors = [];
  for (const name of names) {
    const b = BACKENDS[name];
    if (!b) { errors.push(`${name}: no such backend (chatgpt, tavily, brave)`); continue; }
    if (!cfg.backend && !b.available()) { errors.push(`${name}: not set up`); continue; }
    try { return { results: (await b.search(q, n, ctx)).filter((r) => r.url).slice(0, n), backend: name, tried: errors }; }
    catch (e) { errors.push(clip(e.message, 240)); if (cfg.backend) break; }
  }
  throw new Error(`no search backend worked: ${errors.join("; ") || "none set up"}. Set one up: a key in ~/.config/aits/keys/tavily.key or brave.key, or aits login chatgpt`);
}

/** The results as text: numbered, title, url, snippet. */
export const format = (results) => results.map((r, i) => `${i + 1}. ${r.title || r.url}\n   ${r.url}${r.snippet ? `\n   ${r.snippet}` : ""}`).join("\n") + (results.length ? "\n" : "");

export const HELP = `websearch: search the web from the sandbox (results only; fetch or curl a page to read it).
usage: websearch [-n N] [--json] [--first] QUERY...
  -n N      how many results (default 8, at most 20)
  --json    a JSON array of {title, url, snippet, source}
  --first   just the first result's URL
Python: import websearch; websearch.search("query", n=5) -> [dict]; websearch.first("query") -> url
`;

/** Parse the command's arguments: {q, n, json, first} or {help: true}. */
export function parseArgs(args) {
  const o = { n: 8, json: false, first: false, words: [] };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-n" || a === "--count") o.n = +args[++i];
    else if (/^-n\d+$/.test(a)) o.n = +a.slice(2);
    else if (a === "--json") o.json = true;
    else if (a === "--first") o.first = true;
    else if (a === "-h" || a === "--help") return { help: true };
    else o.words.push(a);
  }
  const q = o.words.join(" ").trim();
  if (!q) return { help: true };
  if (!(o.n >= 1)) o.n = 8;
  return { q, n: Math.min(20, Math.floor(o.n)), json: o.json, first: o.first };
}
