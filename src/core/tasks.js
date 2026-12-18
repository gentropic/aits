// Saved tasks: real sessions turned into cases the ladder can replay (bench/ladder.js), so the regression set grows from
// actual work instead of synthetic tasks. A task is a folder under ~/.local/share/aits/tasks/<name>/:
//   task.json   {name, title, created, messages: [...every message the person sent, in order], check, source, reference}
//   files/      the starting files (the folder as it was, or a scratch session's first checkpoint)
import { mkdirSync, writeFileSync, readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join, dirname, relative } from "node:path";
import { dataDir, filesOf } from "./store.js";

export const tasksDir = () => join(dataDir(), "tasks");
const SKIP = new Set([".git", "node_modules", ".venv", "venv", "__pycache__", ".mypy_cache", ".pytest_cache", ".aits"]);
const MAX_FILE = 5 << 20, MAX_TOTAL = 50 << 20;

function folderFiles(root) {
  const out = {}; let total = 0;
  const walk = (d) => {
    for (const n of readdirSync(d)) {
      if (SKIP.has(n)) continue;
      const p = join(d, n), st = statSync(p);
      if (st.isDirectory()) walk(p);
      else if (st.isFile() && st.size <= MAX_FILE && (total += st.size) <= MAX_TOTAL) out[relative(root, p).replace(/\\/g, "/")] = readFileSync(p);
    }
  };
  walk(root);
  return out;
}

const slug = (t) => String(t).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "task";

/** Save a Runner's session as a task. Returns {name, dir, files, messages}. */
export function saveTaskFrom(runner, { name = "", check = "" } = {}) {
  const s = runner.session, t = s.transcript;
  const messages = t.filter((m) => m.role === "user" && !m._bang && !/^\[(aits|coach)\]/.test(m.content)).map((m) => m.content);   // ! turns aren't messages
  if (!messages.length) throw new Error("nothing to save: no messages yet");
  let files;
  if (runner.folder) files = folderFiles(runner.folder);                  // the folder (applied changes included, if any)
  else { const cp0 = runner.store?.load(0); files = cp0 ? filesOf(cp0.work?.manifest || cp0.manifest || []) : {}; }
  const title = messages[0].split("\n")[0].slice(0, 80);
  let base = slug(name || title), n = base;
  for (let i = 2; existsSync(join(tasksDir(), n)); i++) n = `${base}-${i}`;
  const dir = join(tasksDir(), n);
  for (const [p, data] of Object.entries(files)) { const f = join(dir, "files", p); mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, data); }
  mkdirSync(dir, { recursive: true });
  const last = [...t].reverse().find((m) => m.role === "assistant" && m.content?.trim());
  writeFileSync(join(dir, "task.json"), JSON.stringify({
    name: n, title, created: new Date().toISOString(), messages, check: check || runner.o.check || "",
    source: { session: runner.id, model: s.worker.name, coach: s.coachModel?.name || null, folder: runner.folder },
    reference: { summary: last?.content?.slice(0, 2000) || "", steps: s.state.step, cost: +(s.state.cost + s.state.coachCost).toFixed(5) },
  }, null, 1));
  return { name: n, dir, files: Object.keys(files).length, messages: messages.length };
}

/** Every saved task (task.json + the path of its files). */
export function loadTasks(names = []) {
  if (!existsSync(tasksDir())) return [];
  return readdirSync(tasksDir()).filter((n) => !names.length || names.includes(n)).map((n) => {
    try { return { ...JSON.parse(readFileSync(join(tasksDir(), n, "task.json"), "utf8")), dir: join(tasksDir(), n) }; } catch { return null; }
  }).filter(Boolean);
}

/** A task's starting files as {relative path: Buffer}. */
export function taskFiles(task) {
  const root = join(task.dir, "files");
  return existsSync(root) ? folderFiles(root) : {};
}
