// Settings and the paid-model ledger.
//   ~/.config/aits/config.json          {"dailyCapUSD": 1, "keepWarm": "plugged"}   (keepWarm: always | plugged | never)
//                                       "chatgptBackground": true lets unattended runs use a ChatGPT plan (off by default)
//   ~/.local/share/aits/spend/<date>.json  {"<model>": usd, ...}   one file per local day
// Every session adds what its paid calls cost; the cap compares today's total with dailyCapUSD. Free models (local
// lfm3, ":free" OpenRouter ones, anything priced at 0) are never counted or capped.
import { readFileSync, writeFileSync, mkdirSync, renameSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { dataDir } from "./store.js";

export const configDir = () => process.env.AITS_CONFIG || join(homedir(), ".config", "aits");
const DEFAULTS = { dailyCapUSD: 1, keepWarm: "plugged" };

export function readConfig() {
  try { return { ...DEFAULTS, ...JSON.parse(readFileSync(join(configDir(), "config.json"), "utf8")) }; }
  catch { return { ...DEFAULTS }; }
}
export function writeConfig(patch) {
  const c = { ...readConfig(), ...patch };
  mkdirSync(configDir(), { recursive: true });
  writeFileSync(join(configDir(), "config.json"), JSON.stringify(c, null, 2) + "\n");
  return c;
}

// Approvals given "permanently" (the p answer, or by hand): config.allow = {command: [key, ...]}. A key is a site for
// fetch (a pattern "*.example.com" covers it and its subdomains), a package for pip, server.tool for mcp; "*" = all.
export function allowedForever(command, key) {
  const list = readConfig().allow?.[command] || [];
  return !!key && list.some((p) => p === key || p === "*" || (p.startsWith("*.") && (key === p.slice(2) || key.endsWith(p.slice(1)))));
}
export function allowForever(command, key) {
  const allow = { ...(readConfig().allow || {}) };
  allow[command] = [...new Set([...(allow[command] || []), key])].sort();
  writeConfig({ allow });
}
/** ["command:key", ...] */
export function allowList() { return Object.entries(readConfig().allow || {}).flatMap(([c, l]) => l.map((k) => `${c}:${k}`)); }
/** Remove "command:key" (or every entry of a bare key). Returns what was removed. */
export function unallow(entry) {
  const allow = { ...(readConfig().allow || {}) }, gone = [];
  const [c, k] = entry.includes(":") ? entry.split(/:(.*)/s) : [null, entry];
  for (const cmd of Object.keys(allow)) {
    if (c && cmd !== c) continue;
    const keep = allow[cmd].filter((x) => { const hit = x === k; if (hit) gone.push(`${cmd}:${x}`); return !hit; });
    if (keep.length) allow[cmd] = keep; else delete allow[cmd];
  }
  if (gone.length) writeConfig({ allow });
  return gone;
}

const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
const dayFile = (day = today()) => join(dataDir(), "spend", `${day}.json`);

/** Is this model paid? (no price, or a price above 0, and not local) */
export const isPaid = (spec) => spec.provider !== "local" && !/:free$/.test(spec.model || "") && !(spec.price && spec.price.in === 0 && spec.price.out === 0);

export function spentToday() {
  try { return Object.values(JSON.parse(readFileSync(dayFile(), "utf8"))).reduce((a, b) => a + b, 0); } catch { return 0; }
}
export function byModelToday() {
  try { return JSON.parse(readFileSync(dayFile(), "utf8")); } catch { return {}; }
}

/** Add usd to today's ledger under model (read-modify-write with a rename: several processes may add). */
export function addSpend(model, usd) {
  if (!(usd > 0)) return;
  const f = dayFile();
  mkdirSync(join(dataDir(), "spend"), { recursive: true });
  let d = {};
  try { d = JSON.parse(readFileSync(f, "utf8")); } catch { }
  d[model] = +((d[model] || 0) + usd).toFixed(6);
  const tmp = `${f}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(d));
  renameSync(tmp, f);
}

/** Dollars for people: 2 decimals, or 4 below a cent (so a tiny spend doesn't read as $0.00). */
export const money = (usd) => (usd > 0 && usd < 0.01 ? usd.toFixed(4) : usd.toFixed(2));

export class CapError extends Error {
  constructor(spent, cap) { super(`today's paid spend ($${money(spent)}) reached the daily cap ($${money(cap)})`); this.name = "CapError"; }
}
