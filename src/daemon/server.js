// aitsd: the daemon. Holds live sessions (Runners), keeps a sandbox warm, manages FastFlowLM, runs background
// sessions and says when they finish (a Windows toast through dust-sprites). Only a local pipe: no network listener.
//
// A session lives here while a client is attached, while it runs, or (background runs) until it finishes; then it is
// closed (it is checkpointed already, so `aits --resume` picks it up from disk). Settings: ~/.config/aits/config.json.
import net from "node:net";
import http from "node:http";
import { appendFileSync, mkdirSync, existsSync, rmSync, readFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { Runner } from "../core/runner.js";
import { FlmManager } from "../core/flm.js";
import { SessionStore, dataDir } from "../core/store.js";
import { readConfig, writeConfig, spentToday, byModelToday } from "../core/ledger.js";
import { prepare, preload, unload, loaded } from "../sandbox/unkernel.js";
import { pipePath, newToken, codeVersion, lines, send } from "./protocol.js";

const VERSION = codeVersion();
const LOG = join(dataDir(), "aitsd.log");
const log = (m) => { try { mkdirSync(dataDir(), { recursive: true }); appendFileSync(LOG, `${new Date().toISOString()} ${m}\n`); } catch { } };
const FLM_IDLE_MS = 15 * 60_000;
const RUNNER_METHODS = new Set(["commands", "expandCommand", "skills", "allowList", "unallow", "forward", "unforward", "forwards", "listening", "send", "bang", "interrupt", "coach", "approve", "state", "recap", "undo", "diff", "pendingSummary", "apply", "readFile", "copyOut",
                                "curateMemory", "memoryIndex", "setModel", "saveTask", "ctxInfo", "setCtx", "stepOutput", "effortInfo", "setEffort", "attachPaths", "attachBytes", "attachments"]);

const finished = new Map();   // sid -> {result, diff, pending} of background runs that already closed (for `wait`)
const live = new Map();   // sid -> {runner, clients:Set<sock>, log:[], bg, result, waiters:[]}
const flm = new FlmManager({ log });
const pool = { filling: null };   // "warm" = the decoded snapshot held in memory (every call restores its own machine from it)
let power = "unknown";   // "ac" | "battery" | "unknown"

// ------------------------------------------------------------ keeping warm
function warmAllowed() {
  const k = readConfig().keepWarm;
  return k === "always" || (k === "plugged" && power !== "battery");
}
async function fillPool() {
  if (loaded() || pool.filling || !warmAllowed()) return;
  pool.filling = (async () => { try { await preload(); log("snapshot loaded (warm)"); } catch (e) { log(`warm load failed: ${e.message}`); } })()
    .finally(() => { pool.filling = null; });
}
async function dropPool() { if (loaded() && ![...live.values()].length) { unload(); log("snapshot unloaded (cold)"); } }

function checkPower() {
  if (process.platform !== "win32") return;
  execFile("powershell", ["-NoProfile", "-Command", "Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SystemInformation]::PowerStatus.PowerLineStatus"],
    { windowsHide: true, timeout: 15000 }, (err, out) => {
      const was = power;
      power = err ? "unknown" : /Offline/i.test(out) ? "battery" : "ac";
      if (power !== was) log(`power: ${power}`);
      housekeeping();
    });
}
function housekeeping() {
  if (warmAllowed()) {
    fillPool();
    if (/^lfm3/.test(process.env.AITS_MODEL || "lfm3")) flm.ensure().catch((e) => log(`flm warm failed: ${e.message}`));
  } else {
    dropPool();
    flm.idleStop(FLM_IDLE_MS);
  }
}

// ------------------------------------------------------------ notices
function toast(title, body) {   // through dust-sprites' local /toast (a Windows toast, or Chippy's tip if set there)
  const data = JSON.stringify({ title, body });
  let token = "";   // dust-sprites gates its POSTs with a per-run token it leaves for local tools
  try { token = readFileSync(join(process.env.LOCALAPPDATA || "", "dust-sprites", "token"), "utf8").trim(); } catch { }
  const req = http.request({ host: "127.0.0.1", port: 8770, path: "/toast", method: "POST", timeout: 3000,
                             headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data), "X-DS-Token": token } },
    (res) => { res.resume(); if (res.statusCode !== 200) log(`toast: dust-sprites answered ${res.statusCode}`); });
  req.on("error", (e) => log(`toast failed (dust-sprites not running?): ${e.message}`));
  req.end(data);
}

// ------------------------------------------------------------ sessions
function broadcast(entry, ev) {
  entry.log.push(ev); if (entry.log.length > 3000) entry.log.splice(0, 1000);
  for (const c of entry.clients) send(c, { sid: entry.runner.id, event: ev });
}
async function closeIfUnused(entry) {
  if (entry.clients.size || entry.runner.busy || entry.bg === "running") return;
  live.delete(entry.runner.id);
  await entry.runner.close();
  log(`closed ${entry.runner.id}`);
}

async function openRunner(params, opener, rid) {
  // resuming a session that is live here: attach to it instead
  if (params.resume && live.has(params.resume.id)) return attach(live.get(params.resume.id), opener, rid);
  let entry = null;
  const early = [];   // events before the entry exists (the sandbox's "ready")
  const on = (ev) => { if (entry) broadcast(entry, ev); else { early.push(ev); if (opener) send(opener, { rid, event: ev }); } };
  const env = { flm, on };
  const o = { model: params.model, coach: params.coach, check: params.check, folder: params.folder, anchor: params.anchor,
              files: Object.fromEntries(Object.entries(params.files || {}).map(([k, v]) => [k, Buffer.from(v, "base64")])),
              maxSteps: params.maxSteps, log: params.log, interactive: params.interactive !== false, bg: !!params.bg, ctx: params.ctx || undefined, effort: params.effort || undefined };
  const runner = params.resume ? await Runner.resume(params.resume, o, env) : await Runner.create(o, env);
  entry = { runner, clients: new Set(opener ? [opener] : []), log: early, bg: params.bg ? "running" : null, result: null, waiters: [] };
  live.set(runner.id, entry);
  log(`${params.resume ? "resumed" : "opened"} ${runner.id} (${o.model}${o.folder ? `, folder ${o.folder}` : ""}${o.bg ? ", background" : ""})`);
  return { id: runner.id, anchor: runner.meta.anchor, folder: runner.folder, where: "daemon" };
}
function attach(entry, sock, rid) {
  entry.clients.add(sock);
  for (const ev of entry.log) send(sock, { sid: entry.runner.id, rid, event: ev, replay: true });
  return { id: entry.runner.id, anchor: entry.runner.meta.anchor, folder: entry.runner.folder, where: "daemon", attached: true };
}

async function runBackground(entry, task, notify) {
  try { entry.result = await entry.runner.send(task); }
  catch (e) { entry.result = { reason: "error", summary: e.message }; }
  const pend = entry.runner.folder ? entry.runner.pendingSummary() : "";
  entry.diff = entry.runner.folder ? entry.runner.diff() : [];   // kept for `wait` (MCP): the runner closes when unused
  entry.pend = pend;
  entry.bg = "finished";
  for (const w of entry.waiters.splice(0)) w(entry.result);
  const r = entry.result || {};
  log(`background ${entry.runner.id} finished: ${r.reason}`);
  try {   // a background run teaches the project's memory too
    const m = await entry.runner.curateMemory();
    if (m.changes?.length) log(`memory: ${m.changes.map((c) => `${c.op} ${c.file}`).join(", ")}`);
  } catch (e) { log(`memory curation failed: ${e.message}`); }
  finished.set(entry.runner.id, { result: entry.result, diff: entry.diff, pending: pend });
  if (finished.size > 50) finished.delete(finished.keys().next().value);
  if (notify) {
    const what = { done: "done", text: "answered", cap: "paused at the daily cap", check_failed: "check still failing", max_steps: "out of steps", error: "error" }[r.reason] || r.reason;
    toast(`aits: ${what}`, `${entry.runner.meta.title || entry.runner.id}${pend ? ` · ${pend}, /apply to review` : ""} · aits --resume ${entry.runner.id}`);
  }
  await closeIfUnused(entry);
}

// ------------------------------------------------------------ requests
async function handle(sock, msg, state) {
  const { rid, op } = msg;
  const reply = (result) => send(sock, { rid, ok: true, result });
  if (op !== "hello" && !state.authed) return send(sock, { rid, ok: false, error: "say hello with the token first" });
  switch (op) {
    case "hello":
      if (msg.token !== state.token) return send(sock, { rid, ok: false, error: "bad token" });
      state.authed = true;
      return reply({ version: VERSION, pid: process.pid, busy: [...live.values()].some((e) => e.runner.busy) });
    case "open": return reply(await openRunner(msg.params, sock, rid));
    case "attach": {
      const e = live.get(msg.sid);
      if (!e) return send(sock, { rid, ok: false, error: "not live in the daemon" });
      return reply(attach(e, sock, rid));
    }
    case "bg": {
      const info = await openRunner({ ...msg.params, bg: true, interactive: false }, null, rid);
      const entry = live.get(info.id);
      runBackground(entry, msg.task, msg.notify !== false);
      return reply(info);
    }
    case "wait": {   // until a background run finishes (the MCP server's aits_run)
      const e = live.get(msg.sid);
      if (!e) { const m = SessionStore.list().find((x) => x.id === msg.sid); return reply({ finished: true, gone: true, meta: m || null, ...(finished.get(msg.sid) || {}) }); }
      if (e.bg === "running") await new Promise((r) => e.waiters.push(r));
      else if (e.runner.busy) await e.runner.waitIdle();
      return reply({ finished: true, result: e.result, diff: e.diff || null, pending: e.pend || "" });
    }
    case "call": {
      const e = live.get(msg.sid);
      if (!e) return send(sock, { rid, ok: false, error: "session not live" });
      if (msg.method === "close") { e.clients.delete(sock); await closeIfUnused(e); return reply(true); }
      if (!RUNNER_METHODS.has(msg.method)) return send(sock, { rid, ok: false, error: `no method ${msg.method}` });
      let r = await e.runner[msg.method](...(msg.args || []));
      if (Buffer.isBuffer(r)) r = { base64: r.toString("base64") };
      return reply(r ?? null);
    }
    // /sh: a pty in the session's sandbox; bytes go both ways as base64 (sh.data / sh.end events to this client only)
    case "sh.open": {
      const e = live.get(msg.sid);
      if (!e) return send(sock, { rid, ok: false, error: "session not live" });
      const sh = await e.runner.openShell({ cols: msg.cols, rows: msg.rows, liveOnly: !!msg.liveOnly });
      const shid = ++state.shellIds;
      state.shells.set(shid, sh);
      reply({ shid, attached: sh.attached });
      sh.onData((d) => send(sock, { sid: msg.sid, event: { type: "sh.data", shid, data: Buffer.from(d).toString("base64") } }));
      sh.ended.then((r) => r, (err) => ({ code: null, how: "error", error: err.message, changed: [] }))
        .then((r) => { state.shells.delete(shid); send(sock, { sid: msg.sid, event: { type: "sh.end", shid, ...r } }); });
      return;
    }
    case "sh.in": state.shells.get(msg.shid)?.write(Buffer.from(msg.data || "", "base64")); return;
    case "sh.resize": state.shells.get(msg.shid)?.resize(msg.cols, msg.rows); return;
    case "sh.close": state.shells.get(msg.shid)?.close(); return;
    case "list":
      return reply([...live.values()].map((e) => ({ ...e.runner.state(), bg: e.bg, clients: e.clients.size })));
    case "status":
      return reply({ pid: process.pid, version: VERSION, power, keepWarm: readConfig().keepWarm, warm: loaded(),
                     flm: { up: await flm.up(), own: flm.ownServer }, cap: readConfig().dailyCapUSD, spentToday: spentToday(),
                     byModel: byModelToday(), sessions: [...live.values()].map((e) => ({ ...e.runner.state(), bg: e.bg, clients: e.clients.size })) });
    case "config": {
      const c = writeConfig(msg.patch || {});
      housekeeping();
      return reply(c);
    }
    case "shutdown":
      reply(true);
      return shutdown("asked to");
    default:
      return send(sock, { rid, ok: false, error: `unknown op ${op}` });
  }
}

async function shutdown(why) {
  log(`shutting down (${why})`);
  for (const e of live.values()) { try { await e.runner.close(); } catch { } }
  await dropPool();
  flm.stop();
  process.exit(0);
}

export async function main() {
  const path = pipePath();
  let token = null;   // written only once the pipe is ours: a second aitsd that loses the race must not replace it
  await prepare({ log });
  const server = net.createServer((sock) => {
    const state = { authed: false, get token() { return token; }, shells: new Map(), shellIds: 0 };
    lines(sock, (msg) => handle(sock, msg, state).catch((e) => send(sock, { rid: msg.rid, ok: false, error: String(e.message || e) })));
    sock.on("close", () => {
      for (const sh of state.shells.values()) sh.close();   // a client that went away takes its shells with it
      for (const e of live.values()) if (e.clients.delete(sock)) closeIfUnused(e);
    });
    sock.on("error", () => {});
  });
  if (process.platform !== "win32" && existsSync(path)) rmSync(path);
  server.on("error", (e) => {
    if (e.code === "EADDRINUSE") { log("another aitsd is running; exiting"); process.exit(0); }
    log(`server error: ${e.message}`); process.exit(1);
  });
  server.listen(path, () => { token = newToken(); log(`aitsd ${VERSION} listening on ${path} (pid ${process.pid})`); });
  checkPower();
  setInterval(checkPower, 60_000);
  setInterval(() => { if (!warmAllowed()) flm.idleStop(FLM_IDLE_MS); }, 60_000);
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}
