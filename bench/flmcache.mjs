// Probe FastFlowLM's prefix cache with controlled requests: which changes keep the cache, which throw it away.
// Reads the "prompt N tokens (M cached)" lines FLM prints, from its log file.
//   flm serve lfm3:1.7b -c 131072 > flm.log 2>&1 &
//   node bench/flmcache.mjs flm.log
import { readFileSync } from "node:fs";
const LOG = process.argv[2];
const URL = process.env.AITS_FLM_URL || "http://127.0.0.1:52625/v1/chat/completions";
const TOOLS = (await import("../src/core/tools.js")).TOOLS;

const lastCached = () => {
  const m = [...readFileSync(LOG, "utf8").matchAll(/prompt (\d+) tokens \((\d+) cached\)/g)].at(-1);
  return m ? { prompt: +m[1], cached: +m[2] } : null;
};
async function ask(label, messages, { tools = TOOLS, extra = {} } = {}) {
  const t = performance.now();
  const r = await fetch(URL, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: "lfm3:1.7b", messages, tools, tool_choice: "auto", max_tokens: 8, reasoning_effort: "none", think: false, ...extra }) });
  const j = await r.json();
  await new Promise((s) => setTimeout(s, 300));
  const c = lastCached();
  console.log(`${label.padEnd(58)} prompt ${String(c?.prompt).padStart(5)}  cached ${String(c?.cached).padStart(5)}  ${((performance.now() - t) / 1000).toFixed(1)} s`);
  return j.choices?.[0]?.message;
}

const sys = { role: "system", content: "You work in a Linux sandbox through tools. " + "Be careful and verify. ".repeat(40) };
const user = { role: "user", content: "test_depth.py fails; fix depth.py. " + "Some context line. ".repeat(60) };
const call = { id: "call_1", type: "function", function: { name: "run", arguments: JSON.stringify({ lang: "sh", code: "cat depth.py" }) } };
const asst = { role: "assistant", content: "", tool_calls: [call] };
const tool = { role: "tool", tool_call_id: "call_1", content: "import math\n" + "x = 1\n".repeat(80) };
const asst2 = { role: "assistant", content: "Looking at it.", tool_calls: [{ ...call, id: "call_2", function: { name: "run", arguments: JSON.stringify({ lang: "sh", code: "cat test_depth.py" }) } }] };
const tool2 = { role: "tool", tool_call_id: "call_2", content: "from depth import vertical_depth\n" + "assert True\n".repeat(80) };
const ledger = (m, n) => ({ ...m, content: `${m.content}\n\n---\n[aits] task: fix depth.py | step ${n}` });

console.log("-- baseline");
await ask("A  sys+user", [sys, user]);
await ask("A' the same again", [sys, user]);
console.log("-- appending turns (what a growing transcript does)");
await ask("B  + assistant tool call + tool result", [sys, user, asst, tool]);
await ask("C  + second call + result", [sys, user, asst, tool, asst2, tool2]);
console.log("-- the ledger riding on the last message (what aits does now)");
await ask("D1 B with ledger on the tool result", [sys, user, asst, ledger(tool, 1)]);
await ask("D2 C with ledger moved to the new last message", [sys, user, asst, tool, asst2, ledger(tool2, 2)]);
console.log("-- assistant content variants");
await ask("E1 C, first assistant has content text", [sys, user, { ...asst, content: "Let me look." }, tool, asst2, tool2]);
await ask("E2 C again (back to empty content)", [sys, user, asst, tool, asst2, tool2]);
console.log("-- without tools in the request");
await ask("F  C without the tools array", [sys, user, asst, tool, asst2, tool2], { tools: undefined });
