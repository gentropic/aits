// websearch's host side (src/core/websearch.js): Tavily and Brave against fake local HTTP servers, the ChatGPT backend
// against a synthetic Responses stream with the documented web_search shapes, the backend order, the per-session cap,
// the unattended-run rule, and the command's arguments and output. Keys here are fakes in the test config folder.
import "../helpers.mjs";
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import * as W from "../../src/core/websearch.js";
import { configDir, writeConfig } from "../../src/core/ledger.js";
import { transport } from "../../src/models/responses.js";
import { writeCreds, credPath, modelsPath } from "../../src/models/chatgpt-auth.js";

let server, base, seen = [], replies = {};
before(async () => {
  server = http.createServer((req, res) => {
    let body = ""; req.on("data", (c) => (body += c)); req.on("end", () => {
      const u = new URL(req.url, "http://x");
      seen.push({ method: req.method, path: u.pathname, query: Object.fromEntries(u.searchParams), headers: req.headers, body: body ? JSON.parse(body) : null });
      const r = replies[u.pathname] || { status: 404, json: { error: "nope" } };
      res.writeHead(r.status, { "Content-Type": "application/json" }).end(JSON.stringify(r.json));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
  W.http.tavilyUrl = `${base}/tavily`; W.http.braveUrl = `${base}/brave`;
});
after(() => server.close());
const keys = (o) => { mkdirSync(join(configDir(), "keys"), { recursive: true }); for (const [k, v] of Object.entries(o)) writeFileSync(join(configDir(), "keys", `${k}.key`), v); };
beforeEach(() => {
  seen = []; replies = {};
  for (const k of ["tavily", "brave"]) rmSync(join(configDir(), "keys", `${k}.key`), { force: true });
  rmSync(credPath(), { force: true });
  writeConfig({ websearch: {}, chatgptBackground: false });
  delete process.env.TAVILY_API_KEY; delete process.env.BRAVE_API_KEY;
});
const TAVILY = { status: 200, json: { results: [{ title: "Tavily one", url: "https://a.example/1", content: "first   snippet", score: 0.9 }, { title: "Two", url: "https://a.example/2", content: "second" }] } };
const BRAVE = { status: 200, json: { web: { results: [{ title: "Brave <b>one</b>", url: "https://b.example/1", description: "a <strong>bold</strong> claim" }] } } };

test("tavily: POST with a bearer key, max_results, mapped results", async () => {
  keys({ tavily: "tvly-fake" }); replies["/tavily"] = TAVILY;
  const r = await W.search("rust async", 5, { worker: "lfm3" });
  assert.equal(r.backend, "tavily");
  assert.deepEqual(r.results[0], { title: "Tavily one", url: "https://a.example/1", snippet: "first snippet", source: "tavily" });
  const q = seen[0];
  assert.equal(q.method, "POST"); assert.equal(q.headers.authorization, "Bearer tvly-fake");
  assert.deepEqual(q.body, { query: "rust async", max_results: 5, search_depth: "basic" });
});

test("brave: GET with X-Subscription-Token and count; tags stripped from snippets", async () => {
  keys({ brave: "BSA-fake" }); replies["/brave"] = BRAVE;
  const r = await W.search("q x", 3, { worker: "haiku" });
  assert.equal(r.backend, "brave");
  assert.equal(r.results[0].snippet, "a bold claim");
  assert.equal(seen[0].headers["x-subscription-token"], "BSA-fake");
  assert.deepEqual(seen[0].query, { q: "q x", count: "3" });
});

test("order: ChatGPT workers try chatgpt first; others tavily then brave; config's backend alone", () => {
  assert.deepEqual(W.order("chatgpt:gpt-a", {}), ["chatgpt", "tavily", "brave"]);
  assert.deepEqual(W.order("gpt", {}), ["chatgpt", "tavily", "brave"]);
  assert.deepEqual(W.order("haiku", {}), ["tavily", "brave"]);
  assert.deepEqual(W.order("haiku", { backend: "chatgpt" }), ["chatgpt"]);
});

test("a failing backend falls through to the next (no explicit backend); an explicit one doesn't", async () => {
  keys({ tavily: "tvly-fake", brave: "BSA-fake" });
  replies["/tavily"] = { status: 401, json: { detail: { error: "Unauthorized: missing or invalid API key." } } };
  replies["/brave"] = BRAVE;
  const r = await W.search("q", 8, { worker: "lfm3" });
  assert.equal(r.backend, "brave"); assert.match(r.tried[0], /tavily: HTTP 401: Unauthorized/);
  writeConfig({ websearch: { backend: "tavily" } });
  await assert.rejects(W.search("q", 8, { worker: "lfm3" }), /no search backend worked: tavily: HTTP 401/);
});

test("nothing set up: one clear message naming the ways to set one up; keys never appear in errors", async () => {
  await assert.rejects(W.search("q", 8, { worker: "lfm3" }), (e) => /tavily: not set up; brave: not set up/.test(e.message) && /tavily\.key or brave\.key/.test(e.message));
  keys({ brave: "BSA-secret-123" }); replies["/brave"] = { status: 429, json: { message: "rate limited" } };
  await assert.rejects(W.search("q", 8, { worker: "lfm3" }), (e) => /HTTP 429: rate limited/.test(e.message) && !e.message.includes("BSA-secret-123"));
});

test("the per-session cap", async () => {
  keys({ tavily: "tvly-fake" }); replies["/tavily"] = TAVILY;
  await assert.rejects(W.search("q", 8, { worker: "lfm3", count: 30 }), /per-session search cap \(30\)/);
  writeConfig({ websearch: { maxPerSession: 2 } });
  await assert.rejects(W.search("q", 8, { worker: "lfm3", count: 2 }), /cap \(2\).*maxPerSession/);
  assert.equal((await W.search("q", 8, { worker: "lfm3", count: 1 })).backend, "tavily");
});

// ---------------------------------------------------------------- the ChatGPT backend
function signedInWithList() {
  writeCreds({ client_id: "oaiapp_t", refresh_token: "RT", access_token: "AT", expires_at: Date.now() + 3600_000, plan_enabled: true });
  writeFileSync(modelsPath(), JSON.stringify({ models: [{ slug: "gpt-a" }], raw: [{ slug: "gpt-a", supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }] }] }));
}
const sse = (evs) => evs.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");
const TEXT = "1. Tokio tutorial — the async runtime's guide ([tokio.rs](https://tokio.rs/tokio/tutorial))\n2. Async book — the language's own book ([rust-lang.github.io](https://rust-lang.github.io/async-book/))";
const OUTPUT = [
  { type: "web_search_call", id: "ws_1", status: "completed", action: { type: "search", queries: ["rust async"], sources: [{ type: "url", url: "https://tokio.rs/tokio/tutorial" }, { type: "url", url: "https://without.citation/page" }] } },
  { type: "message", role: "assistant", content: [{ type: "output_text", text: TEXT, annotations: [
    { type: "url_citation", start_index: TEXT.indexOf("([tokio"), end_index: TEXT.indexOf("tutorial))") + 10, url: "https://tokio.rs/tokio/tutorial", title: "Tutorial | Tokio" },
    { type: "url_citation", start_index: TEXT.indexOf("([rust"), end_index: TEXT.length, url: "https://rust-lang.github.io/async-book/", title: "Asynchronous Programming in Rust" }] }] },
];

test("chatgpt: one side request with the hosted web_search tool; results from citations, then the other sources", async () => {
  signedInWithList();
  const bodies = [], real = transport.post;
  transport.post = async (url, headers, body, { onData }) => { bodies.push({ url, headers, body: JSON.parse(body) }); onData(sse([{ type: "response.completed", response: { output: OUTPUT, usage: {} } }])); return { status: 200, headers: {}, text: "" }; };
  try {
    const r = await W.search("rust async", 5, { worker: "chatgpt:gpt-a" });
    assert.equal(r.backend, "chatgpt");
    assert.deepEqual(r.results.map((x) => x.url), ["https://tokio.rs/tokio/tutorial", "https://rust-lang.github.io/async-book/", "https://without.citation/page"]);
    assert.equal(r.results[0].title, "Tutorial | Tokio");
    assert.match(r.results[0].snippet, /^Tokio tutorial — the async runtime's guide/);
    assert.equal(r.results[2].title, "without.citation");
    const b = bodies[0];
    assert.equal(b.url, "https://api.openai.com/v1/responses");
    assert.deepEqual(b.body.tools, [{ type: "web_search" }]);
    assert.deepEqual(b.body.include, ["web_search_call.action.sources"]);
    assert.equal(b.body.store, false); assert.equal(b.body.stream, true); assert.equal(b.body.model, "gpt-a");
    assert.deepEqual(b.body.reasoning, { effort: "low" }, "the lowest listed effort: a search wants speed");
    for (const k of ["temperature", "max_output_tokens", "previous_response_id", "metadata", "user"]) assert.ok(!(k in b.body));
  } finally { transport.post = real; }
});

test("chatgpt in an unattended run: refused unless chatgptBackground; skipped to tavily when automatic", async () => {
  signedInWithList(); keys({ tavily: "tvly-fake" }); replies["/tavily"] = TAVILY;
  const real = transport.post;
  transport.post = async () => { throw new Error("must not be called"); };
  try {
    const r = await W.search("q", 8, { worker: "chatgpt:gpt-a", unattended: true });
    assert.equal(r.backend, "tavily"); assert.match(r.tried[0], /interactive sessions/);
    writeConfig({ websearch: { backend: "chatgpt" } });
    await assert.rejects(W.search("q", 8, { worker: "haiku", unattended: true }), /chatgptBackground/);
  } finally { transport.post = real; }
});

test("arguments and output format", () => {
  assert.deepEqual(W.parseArgs(["-n", "3", "--json", "rust", "async"]), { q: "rust async", n: 3, json: true, first: false });
  assert.deepEqual(W.parseArgs(["--first", "x"]), { q: "x", n: 8, json: false, first: true });
  assert.equal(W.parseArgs(["-n", "50", "x"]).n, 20);
  assert.deepEqual(W.parseArgs([]), { help: true });
  assert.match(W.HELP, /usage: websearch/);
  assert.equal(W.format([{ title: "T", url: "https://u", snippet: "s" }]), "1. T\n   https://u\n   s\n");
});

test("untag drops only ChatGPT's utm_source=openai", async () => {
  const { untag } = await import("../../src/core/websearch.js");
  assert.equal(untag("https://fastflowlm.com/?utm_source=openai"), "https://fastflowlm.com/");
  assert.equal(untag("https://x.org/a?b=1&utm_source=openai"), "https://x.org/a?b=1");
  assert.equal(untag("https://x.org/a?utm_source=news"), "https://x.org/a?utm_source=news");
  assert.equal(untag("not a url"), "not a url");
});
