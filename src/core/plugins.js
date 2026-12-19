// Plugins: a folder that brings skills, slash commands and MCP servers together. Claude Code's layout, so its plugins
// install as they are: .claude-plugin/plugin.json (name, version, description), and at the plugin's root skills/,
// commands/ and .mcp.json. (agents/ and hooks/ are ignored: aits has neither yet.) ${CLAUDE_PLUGIN_ROOT} (or
// ${AITS_PLUGIN_ROOT}) in .mcp.json is the plugin's folder.
//
// Installed into ~/.config/aits/plugins/<name>; the registry is ~/.config/aits/plugins.json. Trust: skills and commands
// are text and sandbox scripts, but MCP servers run ON THE HOST, so a plugin's servers stay off until the person
// approves them (at install, which shows exactly what would run). Plugins come last: a project's or your own skill,
// command or server of the same name wins.
import { existsSync, readFileSync, writeFileSync, mkdirSync, cpSync, rmSync, readdirSync, statSync } from "node:fs";
import { join, resolve, basename } from "node:path";
import { execFileSync } from "node:child_process";
import { configDir } from "./ledger.js";

export const pluginsDir = () => join(configDir(), "plugins");
const REG = () => join(configDir(), "plugins.json");
const readJSON = (p) => { try { return JSON.parse(readFileSync(p, "utf8")); } catch { return null; } };
const registry = () => readJSON(REG()) || {};
const saveRegistry = (r) => { mkdirSync(configDir(), { recursive: true }); writeFileSync(REG(), JSON.stringify(r, null, 2) + "\n"); };

/** The plugin's manifest: .claude-plugin/plugin.json, or plugin.json at its root (aits-native), else just a name. */
export function manifest(dir) {
  return readJSON(join(dir, ".claude-plugin", "plugin.json")) || readJSON(join(dir, "plugin.json")) || { name: basename(dir) };
}

/** What a plugin folder brings: {skills: dir|null, commands: dir|null, mcp: {name: server}}. */
export function components(dir) {
  const has = (p) => existsSync(p) && statSync(p).isDirectory() ? p : null;
  const raw = readJSON(join(dir, ".mcp.json"))?.mcpServers || {};
  const sub = (v) => typeof v === "string" ? v.replace(/\$\{(CLAUDE|AITS)_PLUGIN_ROOT\}/g, dir.replace(/\\/g, "/"))
    : Array.isArray(v) ? v.map(sub) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, sub(x)])) : v;
  return { skills: has(join(dir, "skills")), commands: has(join(dir, "commands")), mcp: sub(raw) };
}

/** Describe an MCP server for the approval question: exactly what would run, or where it connects. */
export const describeServer = (s) => s.url ? `connects to ${s.url}` : `runs ${[s.command, ...(s.args || [])].join(" ")}${s.cwd ? ` (in ${s.cwd})` : ""}`;

/** [{name, dir, version, description, enabled, mcpApproved, source}] */
export function listPlugins() {
  return Object.entries(registry()).map(([name, r]) => {
    const dir = join(pluginsDir(), name), m = existsSync(dir) ? manifest(dir) : {};
    return { name, dir, version: m.version || "", description: m.description || "", enabled: r.enabled !== false, mcpApproved: !!r.mcpApproved, source: r.source };
  });
}
export const enabledPlugins = () => listPlugins().filter((p) => p.enabled && existsSync(p.dir));

/** Skill / command roots of the enabled plugins, for skills.js / commands.js: [[dir, "plugin NAME"]]. */
export function pluginRoots(kind) {
  return enabledPlugins().map((p) => [components(p.dir)[kind], `plugin ${p.name}`]).filter(([d]) => d);
}
/** MCP servers of the enabled plugins whose servers were approved. */
export function pluginServers() {
  const out = {};
  for (const p of enabledPlugins()) if (p.mcpApproved) Object.assign(out, components(p.dir).mcp);
  return out;
}

/**
 * Install from a git URL or a local folder. approveMcp(servers) -> boolean decides whether its MCP servers may run.
 * Returns {name, components, mcpApproved}.
 */
export async function addPlugin(source, { approveMcp = async () => false } = {}) {
  const tmp = join(pluginsDir(), `.incoming-${Date.now()}`);
  mkdirSync(pluginsDir(), { recursive: true });
  try {
    if (/^(https?:\/\/|git@|ssh:\/\/)/.test(source) || /\.git$/.test(source)) {
      execFileSync("git", ["clone", "--depth", "1", "--quiet", source, tmp], { stdio: ["ignore", "ignore", "pipe"], timeout: 120_000 });
      rmSync(join(tmp, ".git"), { recursive: true, force: true });
    } else {
      const src = resolve(source);
      if (!existsSync(src) || !statSync(src).isDirectory()) throw new Error(`no such folder: ${source}`);
      cpSync(src, tmp, { recursive: true, filter: (p) => !/[\\/](\.git|node_modules)([\\/]|$)/.test(p) });
    }
    const name = String(manifest(tmp).name || basename(source).replace(/\.git$/, "")).replace(/[^\w.-]+/g, "-");
    const comp = components(tmp);
    if (!comp.skills && !comp.commands && !Object.keys(comp.mcp).length) throw new Error("this folder has no skills/, commands/ or .mcp.json: not a plugin");
    const dest = join(pluginsDir(), name);
    rmSync(dest, { recursive: true, force: true });
    cpSync(tmp, dest, { recursive: true });
    const final = components(dest);   // paths now point at the installed copy
    const mcpApproved = Object.keys(final.mcp).length ? !!(await approveMcp(final.mcp)) : false;
    const r = registry(); r[name] = { source, enabled: true, mcpApproved, installed: new Date().toISOString() }; saveRegistry(r);
    return { name, components: final, mcpApproved };
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}

export function removePlugin(name) {
  const r = registry();
  if (!r[name]) return false;
  delete r[name]; saveRegistry(r);
  rmSync(join(pluginsDir(), name), { recursive: true, force: true });
  return true;
}

export function setPlugin(name, patch) {
  const r = registry();
  if (!r[name]) return false;
  r[name] = { ...r[name], ...patch }; saveRegistry(r);
  return true;
}

export const pluginNames = () => Object.keys(registry());
