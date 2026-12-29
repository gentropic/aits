// The client side of aitsd: connect (with the token), check versions, start the daemon if asked, and RemoteRunner,
// which has the Runner's methods (all returning promises) over the pipe.
import net from "node:net";
import { spawn } from "node:child_process";
import { join, dirname } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { pipePath, readToken, codeVersion, lines, send } from "./protocol.js";

const AITSD = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "bin", "aitsd.js");

export class Conn {
  constructor(sock) {
    this.sock = sock; this.rid = 0; this.pending = new Map(); this.handlers = new Map();
    lines(sock, (m) => {
      if (m.event) { const h = this.handlers.get(m.sid) || this.handlers.get(`rid:${m.rid}`); h?.(m.event, m); return; }
      const p = this.pending.get(m.rid);
      if (p) { this.pending.delete(m.rid); m.ok ? p.resolve(m.result) : p.reject(new Error(m.error)); }
    });
    sock.on("close", () => { for (const p of this.pending.values()) p.reject(new Error("aitsd went away")); this.pending.clear(); this.closed = true; });
    sock.on("error", () => {});
  }
  /** Send a request; onEvent (optional) gets the events tagged with this request until the session id is known. */
  request(op, args = {}, onEvent = null) {
    const rid = ++this.rid;
    if (onEvent) this.handlers.set(`rid:${rid}`, onEvent);
    return new Promise((resolve, reject) => { this.pending.set(rid, { resolve, reject }); send(this.sock, { rid, op, ...args }); })
      .finally(() => { if (onEvent) setTimeout(() => this.handlers.delete(`rid:${rid}`), 5000); });
  }
  end() { try { this.sock.end(); } catch { } }
}

function dial(ms) {
  return new Promise((resolve) => {
    const sock = net.connect(pipePath());
    const t = setTimeout(() => { sock.destroy(); resolve(null); }, ms);
    sock.once("connect", () => { clearTimeout(t); resolve(sock); });
    sock.once("error", () => { clearTimeout(t); resolve(null); });
  });
}

/** Connect and say hello. null if no daemon (or AITS_NO_DAEMON=1). {conn, info, stale} otherwise. */
export async function connect({ timeoutMs = 400 } = {}) {
  if (process.env.AITS_NO_DAEMON === "1") return null;
  const sock = await dial(timeoutMs);
  if (!sock) return null;
  const conn = new Conn(sock);
  try {
    const info = await conn.request("hello", { token: readToken() });
    return { conn, info, stale: info.version !== codeVersion() };
  } catch { conn.end(); return null; }
}

/** Start aitsd in the background (detached; it outlives this process). */
export function spawnDaemon() {
  // cwd: home, not wherever the client was (Windows won't let anyone delete a folder a process sits in)
  const child = spawn(process.execPath, ["--experimental-wasm-jspi", AITSD], { detached: true, stdio: "ignore", windowsHide: true, cwd: homedir() });
  child.unref();
}

/** A connection to an up-to-date daemon, starting (or restarting) it if needed. Throws if it doesn't come up. */
export async function ensureDaemon({ waitMs = 30_000 } = {}) {
  let c = await connect();
  if (c?.stale && !c.info.busy) { await c.conn.request("shutdown").catch(() => {}); c.conn.end(); c = null; await new Promise((r) => setTimeout(r, 500)); }
  if (c) return c;
  spawnDaemon();
  const t0 = Date.now();
  while (Date.now() - t0 < waitMs) {
    await new Promise((r) => setTimeout(r, 300));
    c = await connect();
    if (c) return c;
  }
  throw new Error("aitsd didn't start (see ~/.local/share/aits/aitsd.log)");
}

/** A Runner that lives in the daemon. */
export class RemoteRunner {
  constructor(conn, info, onEvent) {
    this.conn = conn; this.info = info; this.id = info.id;
    this.shells = new Map();   // shid -> {fns, early, end}
    conn.handlers.set(info.id, (ev) => {
      if (ev.type === "sh.data" || ev.type === "sh.end") return this.#shellEvent(ev);
      onEvent?.(ev);
    });
  }
  #shell(shid) { let s = this.shells.get(shid); if (!s) this.shells.set(shid, s = { fns: [], early: [], end: null, ended: null }); return s; }
  #shellEvent(ev) {
    const s = this.#shell(ev.shid);
    if (ev.type === "sh.data") { const b = Buffer.from(ev.data, "base64"); if (s.fns.length) for (const f of s.fns) f(b); else s.early.push(b); }
    else { const { type, shid, ...r } = ev; if (s.end) s.end(r); else s.result = r; this.shells.delete(ev.shid); }
  }
  /** /sh over the pipe: the same shape as Runner.openShell. */
  async openShell({ cols = 80, rows = 24, liveOnly = false } = {}) {
    const { shid, attached } = await this.conn.request("sh.open", { sid: this.id, cols, rows, liveOnly });
    const s = this.#shell(shid);
    const ended = new Promise((res) => { if (s.result) res(s.result); else s.end = res; });
    const raw = (msg) => send(this.conn.sock, { rid: 0, ...msg, shid });
    return {
      attached,
      onData(fn) { s.fns.push(fn); for (const c of s.early.splice(0)) fn(c); },
      write: (data) => raw({ op: "sh.in", data: Buffer.from(data).toString("base64") }),
      resize: (c, r) => raw({ op: "sh.resize", cols: c, rows: r }),
      close: () => raw({ op: "sh.close" }),
      ended,
    };
  }
  bang(cmd) { return this.#call("bang", cmd); }
  forward(port) { return this.#call("forward", port); }
  allowList() { return this.#call("allowList"); }
  skills() { return this.#call("skills"); }
  commands() { return this.#call("commands"); }
  expandCommand(name, args = "") { return this.#call("expandCommand", name, args); }
  unallow(entry) { return this.#call("unallow", entry); }
  unforward(port = null) { return this.#call("unforward", port); }
  forwards() { return this.#call("forwards"); }
  listening() { return this.#call("listening"); }
  #call(method, ...args) { return this.conn.request("call", { sid: this.id, method, args }); }
  send(text) { return this.#call("send", text); }
  interrupt() { return this.#call("interrupt"); }
  waitIdle() { return this.conn.request("wait", { sid: this.id }); }
  coach() { return this.#call("coach"); }
  approve(id, yes) { return this.#call("approve", id, yes); }
  state() { return this.#call("state"); }
  recap() { return this.#call("recap"); }
  undo() { return this.#call("undo"); }
  diff() { return this.#call("diff"); }
  pendingSummary() { return this.#call("pendingSummary"); }
  apply(paths) { return this.#call("apply", paths); }
  async readFile(path) { const r = await this.#call("readFile", path); return Buffer.from(r.base64, "base64"); }
  copyOut(dir) { return this.#call("copyOut", dir); }
  curateMemory() { return this.#call("curateMemory"); }
  memoryIndex() { return this.#call("memoryIndex"); }
  setModel(name) { return this.#call("setModel", name); }
  ctxInfo() { return this.#call("ctxInfo"); }
  setCtx(n) { return this.#call("setCtx", n); }
  stepOutput(n) { return this.#call("stepOutput", n); }
  effortInfo() { return this.#call("effortInfo"); }
  setEffort(level) { return this.#call("setEffort", level); }
  attachPaths(paths) { return this.#call("attachPaths", paths); }
  attachBytes(base64, ext) { return this.#call("attachBytes", base64, ext); }
  attachments() { return this.#call("attachments"); }
  saveTask(o) { return this.#call("saveTask", o); }
  async close() { await this.#call("close").catch(() => {}); this.conn.end(); }
}
