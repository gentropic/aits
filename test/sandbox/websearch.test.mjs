// websearch through the sandbox: the shell command and `import websearch` reach the host (a fake Tavily server here),
// with no approval asked even where nobody could answer, an event per search, help when bare, and errors as a
// message + exit 1.
import { needJSPI, SANDBOX_TIMEOUT } from "../helpers.mjs";
await needJSPI();
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const { prepare } = await import("../../src/sandbox/unkernel.js");
const { Runner } = await import("../../src/core/runner.js");
const W = await import("../../src/core/websearch.js");
const { configDir, writeConfig } = await import("../../src/core/ledger.js");
const { Session } = await import("../../src/core/session.js");

const T = { timeout: SANDBOX_TIMEOUT };
let server, r, events = [];
before(async () => {
  await prepare({ log: (m) => console.error("prepare:", m) });
  server = http.createServer((req, res) => {
    let body = ""; req.on("data", (c) => (body += c)); req.on("end", () => {
      const n = JSON.parse(body).max_results;
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ results: Array.from({ length: n }, (_, i) => ({ title: `Result ${i + 1}`, url: `https://r.example/${i + 1}`, content: `snippet ${i + 1}` })) }));
    });
  });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  W.http.tavilyUrl = `http://127.0.0.1:${server.address().port}/search`;
  mkdirSync(join(configDir(), "keys"), { recursive: true });
  writeFileSync(join(configDir(), "keys", "tavily.key"), "tvly-fake");
  // interactive: false = nobody to approve anything: searches work because they're allowed for good here
  writeConfig({ allow: { websearch: ["*"] } });
  r = await Runner.create({ model: "lfm3", coach: null, ephemeral: true, bare: true, interactive: false, anchor: mkdtempSync(join(tmpdir(), "aits-ws-")) }, { on: (ev) => events.push(ev) });
}, { timeout: 600_000 });
after(async () => { await r?.close(); server?.close(); });
const sh = (code) => r.session.box.run(code, "sh", { timeoutS: 60 });

test("the shell command: numbered results; --first; --json; an event per search", T, async () => {
  let x = await sh("websearch -n 2 rust async");
  assert.equal(x.exitCode, 0, x.full);
  assert.match(x.full, /1\. Result 1\n   https:\/\/r\.example\/1\n   snippet 1\n2\. Result 2/);
  x = await sh("websearch --first rust");
  assert.equal(x.full.trim().split("\n")[0], "https://r.example/1");
  x = await sh("websearch --json -n 1 rust | jq -r '.[0].source'");
  assert.equal(x.full.trim().split("\n")[0], "tavily");
  const ev = events.filter((e) => e.type === "search");
  assert.equal(ev.length, 3);
  assert.deepEqual({ ...ev[0], t: 0 }, { type: "search", query: "rust async", backend: "tavily", count: 2, step: 0, t: 0 });
});

test("Python: import websearch", T, async () => {
  const x = await r.session.box.run("import websearch\nprint([d['url'] for d in websearch.search('q', n=2)])", "py", { timeoutS: 60 });
  assert.match(x.full, /\['https:\/\/r\.example\/1', 'https:\/\/r\.example\/2'\]/);
});

test("bare: help; no limit however many searches", T, async () => {
  let x = await sh("websearch");
  assert.match(x.full, /usage: websearch/);
  for (let i = 0; i < 3; i++) { x = await sh("websearch one more"); assert.equal(x.exitCode, 0, x.full); }
});

test("unattended and not allowed for good: refused, with how to allow it; nothing sent", T, async () => {
  writeConfig({ allow: {} });
  const s = await Session.create({ model: "lfm3", approve: "refuse", files: {} });
  try {
    const x = await s.box.run("websearch secret plans", "sh");
    assert.equal(x.exitCode, 1); assert.match(x.full, /needs the person's approval.*"allow": \{"websearch": \["\*"\]\}/s);
  } finally { await s.close(); writeConfig({ allow: { websearch: ["*"] } }); }
});

test("interactive: the box names the query and the backend; y = this one; a = the session, and a resume keeps it", T, async () => {
  writeConfig({ allow: {} });
  const s = await Session.create({ model: "lfm3", interactive: true, files: {} });
  const asks = [];
  s.on((e) => { if (e.type === "approval.request") { asks.push(e); s.approve(e.id, asks.length === 1 ? true : "always"); } });
  try {
    await s.box.run("websearch first query", "sh");
    assert.equal(asks[0].describe, 'websearch "first query" (via tavily)'); assert.equal(asks[0].always, true);
    await s.box.run("websearch second", "sh");   // y was for one search: asked again, answered "always"
    await s.box.run("websearch third", "sh");    // the session's "a": no box
    assert.equal(asks.length, 2);
    const cp = s.checkpoint();
    const t = await Session.create({ model: "lfm3", interactive: true, files: {}, restore: cp });
    let asked = 0; t.on((e) => { if (e.type === "approval.request") { asked++; t.approve(e.id, false); } });
    try { const x = await t.box.run("websearch after resume", "sh"); assert.equal(x.exitCode, 0); assert.equal(asked, 0); }
    finally { await t.close(); }
  } finally { await s.close(); writeConfig({ allow: { websearch: ["*"] } }); }
});
