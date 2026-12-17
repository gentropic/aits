// Finding a session: by folder (--continue), by words (--resume wan), or with an interactive list.
// The list draws on stderr, so `aits --pick` can hand "id<TAB>folder" to a shell function on stdout.
import readline from "node:readline";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { SessionStore } from "../core/store.js";

const err = process.stderr;
const C = !process.env.NO_COLOR && err.isTTY;
const dim = (s) => (C ? `\x1b[2m${s}\x1b[0m` : s), bold = (s) => (C ? `\x1b[1m${s}\x1b[0m` : s), inv = (s) => (C ? `\x1b[7m${s}\x1b[0m` : s);

const norm = (p) => (p ? resolve(p).replace(/[\\/]+$/, "") : "").toLowerCase();
export const tilde = (p) => (p ? p.replace(homedir(), "~") : "(no folder)");
export function ago(iso) {
  const s = (Date.now() - Date.parse(iso)) / 1000;
  return s < 90 ? "just now" : s < 5400 ? `${Math.round(s / 60)} min ago` : s < 129600 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} d ago`;
}

/** Sessions matching every word of the query (in id, title, folder or anything the person said), newest first. */
export function search(query = "") {
  const all = SessionStore.list();
  const exact = all.find((m) => m.id === query.trim());
  if (exact) return [exact];
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return all.filter((m) => { const hay = `${m.id} ${m.title} ${m.anchor || ""} ${m.said || ""}`.toLowerCase(); return words.every((w) => hay.includes(w)); });
}

/** The latest session anchored to this folder. */
export const latestHere = (dir = process.cwd()) => SessionStore.list().find((m) => norm(m.anchor) === norm(dir)) || null;

export function line(m, width) {
  const left = `${m.title || "(untitled)"}`, right = `${tilde(m.anchor)} · ${m.turns} turn${m.turns === 1 ? "" : "s"} · ${ago(m.updated)}`;
  const room = Math.max(10, width - right.length - 4);
  return `${left.length > room ? left.slice(0, room - 1) + "…" : left.padEnd(room)}  ${dim(right)}`;
}

/** Pick a session. One match for a non-empty query: that one, no questions. Returns its meta, or null. */
export async function pick(query = "") {
  let q = query, sel = 0;
  const first = search(q);
  if (q && first.length === 1) return first[0];
  if (!process.stdin.isTTY) return first[0] || null;
  if (!SessionStore.list().length) { err.write("no saved sessions yet\n"); return null; }
  readline.emitKeypressEvents(process.stdin);
  process.stdin.setRawMode(true); process.stdin.resume();
  let drawn = 0;
  const draw = () => {
    const list = search(q), rows = Math.min(12, (process.stdout.rows || 24) - 4), w = (err.columns || 100) - 2;
    sel = Math.max(0, Math.min(sel, list.length - 1));
    const top = Math.max(0, Math.min(sel - rows + 1, list.length - rows));
    let out = drawn ? `\x1b[${drawn}A` : "";
    const lines = [`${bold("resume")} ${q}${C ? "\x1b[7m \x1b[0m" : "_"}  ${dim(`${list.length} match${list.length === 1 ? "" : "es"} · ↑↓ move · enter open · esc cancel`)}`];
    for (let i = top; i < Math.min(list.length, top + rows); i++) lines.push((i === sel ? inv("›") : " ") + " " + line(list[i], w));
    while (lines.length < drawn) lines.push("");
    out += lines.map((l) => `\r\x1b[2K${l}`).join("\n") + "\n";
    drawn = lines.length;
    err.write(out);
    return list;
  };
  let list = draw();
  return new Promise((done) => {
    const finish = (v) => { process.stdin.off("keypress", onKey); process.stdin.setRawMode(false); process.stdin.pause(); err.write(`\x1b[${drawn}A\x1b[0J`); done(v); };
    const onKey = (str, key = {}) => {
      if (key.name === "escape" || (key.ctrl && key.name === "c")) return finish(null);
      if (key.name === "return") return finish(list[sel] || null);
      if (key.name === "up") sel--; else if (key.name === "down") sel++;
      else if (key.name === "backspace") { q = q.slice(0, -1); sel = 0; }
      else if (str && !key.ctrl && !key.meta && str >= " ") { q += str; sel = 0; }
      list = draw();
    };
    process.stdin.on("keypress", onKey);
  });
}

/** aits --list */
export function printList() {
  const all = SessionStore.list(), w = process.stdout.columns || 100;
  if (!all.length) { console.log("no saved sessions yet"); return; }
  for (const m of all) console.log(`${dim(m.id)}  ${line(m, w - m.id.length - 2)}`);
}
