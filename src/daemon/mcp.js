// `aits mcp`: an MCP server on stdio (JSON-RPC, newline-delimited), so Claude seats can hand aits a sandboxed task.
// Each task runs as a background session in aitsd (started if needed), under the daily paid cap (a capped run stops).
// The result comes back with the session id and, for a folder, the pending diff. Applying is never done here: the
// person resumes the session (`aits --resume <id>`) and runs /apply.
import { createInterface } from "node:readline";
import { resolve } from "node:path";
import { ensureDaemon } from "./client.js";
import { SessionStore } from "../core/store.js";
import { MODELS, defaultCoach, planRefusal } from "../models/table.js";

const TOOLS = [
  { name: "aits_run",
    description: "Run a task in an aits sandbox: a Linux machine with no network, a small model (default lfm3 on the laptop NPU, coached by Claude Haiku) working through shell/python. Good for cheap, contained work: digging through logs or data, trying a fix and running tests, scripted conversions. With `folder`, that folder is /work, read-only underneath: changes stay in the sandbox and come back as a diff; the person applies them later with `aits --resume <id>` then /apply. Returns the model's summary, the outcome, cost, the session id and the diff.",
    inputSchema: { type: "object", required: ["task"], properties: {
      task: { type: "string", description: "What to do, self-contained (the sandbox model sees nothing else)." },
      folder: { type: "string", description: "Absolute path of a folder to work on (read-only underneath). Omit for a scratch /work." },
      model: { type: "string", description: `Worker model: ${Object.keys(MODELS).join(", ")}, openrouter:<id>. Default lfm3. (ChatGPT plan models are refused here unless the person opted in.)` },
      coach: { type: "string", description: "Coach model, or \"none\". Default haiku (if a key is set) for non-Claude workers." },
      check: { type: "string", description: "A shell command run in /work when the model says it's done; it isn't done until this exits 0." },
      max_steps: { type: "number", description: "Stop after this many tool steps (default 40)." },
      wait: { type: "boolean", description: "Wait for the result (default true). false: return the session id at once; poll with aits_status." },
    } } },
  { name: "aits_status",
    description: "The state or final result of an aits session started with aits_run (by session id).",
    inputSchema: { type: "object", required: ["session"], properties: { session: { type: "string" } } } },
  { name: "aits_sessions",
    description: "Recent aits sessions (id, title, folder, turns, age).",
    inputSchema: { type: "object", properties: {} } },
];

function report(id, w) {
  const r = w.result || {};
  const lines = [`session ${id}: ${r.reason || (w.gone ? "finished" : "?")}${r.steps !== undefined ? ` · ${r.steps} steps` : ""}${r.cost !== undefined ? ` · $${r.cost.toFixed(4)}` : ""}`];
  if (r.summary) lines.push("", r.summary);
  if (w.diff?.length) {
    lines.push("", `changes in the sandbox, NOT applied (${w.pending}). The person applies them with: aits --resume ${id}, then /apply`);
    let budget = 12000;
    for (const c of w.diff) {
      const t = `${c.conflict ? `[conflict: ${c.conflict}] ` : ""}${c.text}`;
      if (budget - t.length < 0) { lines.push(`... (${w.diff.length} changes in all; the rest cut)`); break; }
      lines.push(t); budget -= t.length;
    }
  } else if (r.reason === "cap") lines.push("", "Stopped at the daily paid-model cap; it resumes when the person allows it.");
  return lines.join("\n");
}

export async function callTool(name, a) {
  if (name === "aits_sessions") {
    const list = SessionStore.list().slice(0, 12).map((m) => `${m.id}  ${m.title}  (${m.folder || "scratch"}, ${m.turns} turns, ${m.updated.slice(0, 16)})`);
    return list.join("\n") || "no sessions yet";
  }
  if (name !== "aits_run" && name !== "aits_status") throw new Error(`no tool ${name}`);
  if (name === "aits_run" && !a.task) throw new Error("task is required");
  const model = a.model || process.env.AITS_MODEL || "lfm3";
  const coach = a.coach === "none" ? null : a.coach || defaultCoach(model);
  const refused = name === "aits_run" && planRefusal(model, coach);   // before the daemon is even started
  if (refused) throw new Error(refused);
  const { conn } = await ensureDaemon();
  try {
    if (name === "aits_status") return report(a.session, await conn.request("wait", { sid: a.session }));
    const folder = a.folder ? resolve(a.folder) : null;
    const info = await conn.request("bg", { task: a.task, notify: false, params: { model, coach, check: a.check, folder, anchor: folder || process.cwd(),
                                                                                    maxSteps: a.max_steps || 40, files: {} } });
    if (a.wait === false) return `started session ${info.id} in the background; aits_status {"session": "${info.id}"} for the result`;
    return report(info.id, await conn.request("wait", { sid: info.id }));
  } finally { conn.end(); }
}

export async function serveMCP() {
  const out = (m) => process.stdout.write(JSON.stringify(m) + "\n");
  const rl = createInterface({ input: process.stdin });
  rl.on("line", async (line) => {
    let m; try { m = JSON.parse(line); } catch { return; }
    const reply = (result) => out({ jsonrpc: "2.0", id: m.id, result });
    const fail = (code, message) => out({ jsonrpc: "2.0", id: m.id, error: { code, message } });
    try {
      switch (m.method) {
        case "initialize": return reply({ protocolVersion: m.params?.protocolVersion || "2025-06-18", capabilities: { tools: {} },
                                          serverInfo: { name: "aits", version: "0.1" } });
        case "notifications/initialized": case "notifications/cancelled": return;
        case "ping": return reply({});
        case "tools/list": return reply({ tools: TOOLS });
        case "tools/call":
          try { return reply({ content: [{ type: "text", text: await callTool(m.params.name, m.params.arguments || {}) }] }); }
          catch (e) { return reply({ content: [{ type: "text", text: `aits: ${e.message}` }], isError: true }); }
        default: if (m.id !== undefined) return fail(-32601, `no method ${m.method}`);
      }
    } catch (e) { if (m.id !== undefined) fail(-32603, String(e.message || e)); }
  });
  rl.on("close", () => process.exit(0));
}
