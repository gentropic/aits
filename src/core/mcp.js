// MCP, code mode: the sandbox's `mcp` host command reaches MCP servers that run on the host. The model never gets MCP
// tool schemas in its prompt; it lists, reads and calls tools from code (`mcp`, `mcp help s.t`, `mcp call s.t '{...}'`,
// or `import mcp` in Python), so it can chain calls and filter results before they enter its context. Servers and
// their secrets stay on the host; the sandbox only sees results.
//
// Config (Claude Code's format, never Claude Code's own file): ~/.config/aits/mcp.json, then the project's .mcp.json
//   {"mcpServers": {"name": {"command": "...", "args": [...], "env": {...}, "cwd": "..."} | {"url": "...", "headers": {...}},
//                   ... "allow": ["tool", "*"]   (aits extension: tools that run without asking) }}
import { spawn } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { configDir } from "./ledger.js";
import { pluginServers } from "./plugins.js";

const PROTOCOL = "2025-06-18";
const readJSON = (p) => { try { return JSON.parse(readFileSync(p, "utf8")); } catch { return null; } };

/** The servers for a project: personal config, overridden by the project's .mcp.json. */
export function mcpConfig(project) {
  const out = {};
  for (const p of [join(configDir(), "mcp.json"), project ? join(resolve(project), ".mcp.json") : null].filter(Boolean)) {
    const servers = readJSON(p)?.mcpServers;
    if (servers && typeof servers === "object") for (const [k, v] of Object.entries(servers)) if (/^[a-zA-Z0-9_-]+$/.test(k)) out[k] = v;
  }
  // enabled plugins' servers, if the person approved them; a project's or your own of the same name wins
  try { for (const [k, v] of Object.entries(pluginServers())) if (/^[a-zA-Z0-9_-]+$/.test(k) && !(k in out)) out[k] = v; } catch { }
  return out;
}

/** One server connection (stdio or streamable HTTP), JSON-RPC requests in, results out. */
class Connection {
  constructor(name, cfg) { this.name = name; this.cfg = cfg; this.id = 0; this.pending = new Map(); this.child = null; this.session = null; }

  async start() {
    if (this.cfg.url) return this.#rpc("initialize", { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: "aits", version: "0.1" } })
      .then(() => this.#notify("notifications/initialized"));
    this.child = spawn(this.cfg.command, this.cfg.args || [], { cwd: this.cfg.cwd, env: { ...process.env, ...(this.cfg.env || {}) },
                                                             stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    let buf = "";
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (d) => {
      buf += d; let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line) continue;
        let m; try { m = JSON.parse(line); } catch { continue; }
        const p = m.id !== undefined && this.pending.get(m.id);
        if (p) { this.pending.delete(m.id); m.error ? p.reject(new Error(m.error.message || JSON.stringify(m.error))) : p.resolve(m.result); }
      }
    });
    const died = new Promise((_, rej) => this.child.on("exit", (c) => { const e = new Error(`server ${this.name} exited (${c})`); for (const p of this.pending.values()) p.reject(e); this.pending.clear(); rej(e); }));
    died.catch(() => {});
    this.child.on("error", (e) => { for (const p of this.pending.values()) p.reject(e); this.pending.clear(); });
    await this.#rpc("initialize", { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: "aits", version: "0.1" } });
    this.#notify("notifications/initialized");
  }

  #notify(method, params) {
    const msg = { jsonrpc: "2.0", method, ...(params ? { params } : {}) };
    if (this.cfg.url) return this.#post(msg).catch(() => {});
    this.child?.stdin.write(JSON.stringify(msg) + "\n");
  }

  async #post(msg) {   // streamable HTTP: the answer is JSON, or an SSE stream whose data lines hold it
    const r = await fetch(this.cfg.url, { method: "POST", signal: AbortSignal.timeout(120_000), body: JSON.stringify(msg),
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...(this.cfg.headers || {}),
                 ...(this.session ? { "Mcp-Session-Id": this.session } : {}) } });
    this.session = r.headers.get("mcp-session-id") || this.session;
    if (!r.ok && r.status !== 202) throw new Error(`HTTP ${r.status} from ${this.name}`);
    const text = await r.text();
    if (!text.trim()) return null;
    if ((r.headers.get("content-type") || "").includes("event-stream")) {
      const datas = text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim());
      for (const d of datas) { try { const m = JSON.parse(d); if (m.id === msg.id) return m; } catch { } }
      return null;
    }
    return JSON.parse(text);
  }

  #rpc(method, params, timeoutMs = 300_000) {
    const id = ++this.id, msg = { jsonrpc: "2.0", id, method, params };
    if (this.cfg.url) return this.#post(msg).then((m) => { if (m?.error) throw new Error(m.error.message || JSON.stringify(m.error)); return m?.result; });
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.pending.delete(id); reject(new Error(`${this.name}: ${method} timed out`)); }, timeoutMs);
      this.pending.set(id, { resolve: (v) => { clearTimeout(t); resolve(v); }, reject: (e) => { clearTimeout(t); reject(e); } });
      this.child.stdin.write(JSON.stringify(msg) + "\n");
    });
  }

  async tools() {
    const all = []; let cursor;
    do { const r = await this.#rpc("tools/list", cursor ? { cursor } : {}); all.push(...(r?.tools || [])); cursor = r?.nextCursor; } while (cursor);
    return all;
  }
  call(tool, args) { return this.#rpc("tools/call", { name: tool, arguments: args || {} }); }
  close() { try { this.child?.kill(); } catch { } }
}

/** A session's MCP servers: started on first use, kept for the session, closed with it. */
export class McpHub {
  constructor(config) { this.config = config; this.conns = new Map(); this.toolCache = new Map(); }
  get names() { return Object.keys(this.config); }

  async #conn(name) {
    if (!this.config[name]) throw new Error(`no MCP server "${name}" (configured: ${this.names.join(", ") || "none"})`);
    if (!this.conns.has(name)) {
      const c = new Connection(name, this.config[name]);
      this.conns.set(name, c.start().then(() => c).catch((e) => { this.conns.delete(name); throw e; }));
    }
    return this.conns.get(name);
  }

  async tools(name) {
    if (!this.toolCache.has(name)) this.toolCache.set(name, (await this.#conn(name)).tools());
    try { return await this.toolCache.get(name); } catch (e) { this.toolCache.delete(name); throw e; }
  }

  async tool(ref) {
    const [server, ...rest] = String(ref).split("."), name = rest.join(".");
    if (!server || !name) throw new Error(`name a tool as server.tool (got "${ref}")`);
    const t = (await this.tools(server)).find((x) => x.name === name);
    if (!t) throw new Error(`no tool "${name}" on ${server} (it has: ${(await this.tools(server)).map((x) => x.name).join(", ")})`);
    return { server, name, def: t };
  }

  /** Runs without asking: the server says it's read-only, or the config allows it. */
  preAllowed(server, def) {
    const allow = this.config[server]?.allow || [];
    return def.annotations?.readOnlyHint === true || allow.includes("*") || allow.includes(def.name);
  }

  async call(server, name, args) { return (await this.#conn(server)).call(name, args); }

  close() { for (const p of this.conns.values()) p.then((c) => c.close()).catch(() => {}); this.conns.clear(); }
}

/** A tool result as text for the sandbox: structuredContent as JSON, else the text parts; images/resources noted. */
export function resultText(r) {
  if (r?.structuredContent !== undefined) return JSON.stringify(r.structuredContent, null, 1);
  const parts = [];
  for (const c of r?.content || []) {
    if (c.type === "text") parts.push(c.text);
    else if (c.type === "image" || c.type === "audio") parts.push(`[${c.type} ${c.mimeType || ""}, ${Math.round((c.data || "").length * 0.75)} bytes]`);
    else if (c.type === "resource") parts.push(c.resource?.text ?? `[resource ${c.resource?.uri || ""}]`);
    else if (c.type === "resource_link") parts.push(`[resource ${c.uri}]`);
  }
  return parts.join("\n");
}
