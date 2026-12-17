// Settings and the paid-model ledger.
//   ~/.config/aits/config.json          {"dailyCapUSD": 1, "keepWarm": "plugged"}   (keepWarm: always | plugged | never)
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
