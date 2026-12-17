// Project instructions and project memory.
//
// Instructions: AGENTS.md (the shared convention: Codex, Gemini CLI, Cursor read it too), else CLAUDE.md, in the project
// folder and each folder above it up to home, plus a personal ~/.config/aits/AGENTS.md for every project. Read once per
// session into the system prompt, outermost first.
//
// Memory: notes the agent and the coach keep about a project, so the next session doesn't start blank. They live in
// ~/.local/share/aits/memory/<project>/ (never in the person's repo), are mounted read-write at /memory, and MEMORY.md
// (the index) goes into the system prompt. The agent may add a note when it learns something durable; when a session
// ends, the coach curates (adds what's worth keeping, merges, drops what's stale) and the person sees what changed.
// Memory is outside the session checkpoints: /undo doesn't touch it.
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { join, dirname, resolve, basename } from "node:path";
import { homedir } from "node:os";
import { createHash } from "node:crypto";
import { dataDir } from "./store.js";
import { configDir } from "./ledger.js";
import { condense } from "./coach.js";

const INSTR_CAP = 12_000, INDEX_CAP = 4_000, NOTE_CAP = 4_000, MAX_NOTES = 25;
const NOTE_NAME = /^[a-z0-9][a-z0-9._-]{0,60}\.md$/;
const readText = (p) => { try { return readFileSync(p, "utf8"); } catch { return null; } };

/** The project's instruction files, outermost first, as one block for the system prompt ("" if none). */
export function instructions(dir) {
  const found = [];
  const global = join(configDir(), "AGENTS.md");
  if (existsSync(global)) found.push(global);
  const chain = [];
  const home = resolve(homedir());
  for (let d = resolve(dir || "."); ; d = dirname(d)) {
    const f = ["AGENTS.md", "CLAUDE.md"].map((n) => join(d, n)).find((p) => existsSync(p));
    if (f) chain.unshift(f);
    if (d === home || dirname(d) === d) break;
  }
  found.push(...chain);
  if (!found.length) return "";
  let out = "", left = INSTR_CAP;
  for (const f of found) {
    let t = (readText(f) || "").trim();
    if (!t) continue;
    if (t.length > left) t = t.slice(0, Math.max(0, left)) + "\n[... cut: the instruction files are longer than aits reads]";
    out += `\n--- ${f.replace(homedir(), "~")} ---\n${t}\n`;
    left -= t.length;
    if (left <= 0) break;
  }
  return out ? `Project instructions (from AGENTS.md / CLAUDE.md files; follow them):${out}` : "";
}

/** Where a project's memory lives: one folder per project path. */
export function memoryDir(project) {
  const p = resolve(project || ".");
  const slug = basename(p).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 30) || "root";
  const d = join(dataDir(), "memory", `${slug}-${createHash("sha256").update(p.toLowerCase()).digest("hex").slice(0, 8)}`);
  mkdirSync(d, { recursive: true });
  return d;
}

/** The memory part of the system prompt: how to use /memory, and the index. */
export function memoryPrompt(dir) {
  const index = (readText(join(dir, "MEMORY.md")) || "").trim();
  const body = index ? (index.length > INDEX_CAP ? index.slice(0, INDEX_CAP) + "\n[... index cut]" : index) : "(no notes yet)";
  return `Memory: /memory holds notes from earlier sessions on this project; /memory/MEMORY.md is the index (below). ` +
    `Read a note when it's relevant. When you learn something durable about this project (how its data or tools work, a ` +
    `convention, a gotcha), you may add a short note: one topic per file (/memory/<topic>.md) and a line for it in ` +
    `MEMORY.md. Never store task progress or secrets there.\n/memory/MEMORY.md:\n${body}`;
}

function notes(dir) {
  const out = {};
  for (const f of readdirSync(dir)) if (f.endsWith(".md") && statSync(join(dir, f)).isFile()) out[f] = readText(join(dir, f)) || "";
  return out;
}

const CURATOR = `You keep the memory of a project for an AI agent that works on it in sessions. You get the current memory
notes and the transcript of the session that just ended. Update the memory so the next session starts informed:
- keep only DURABLE facts about the project: how its data, files, tools and tests work, conventions, gotchas, what the
  person prefers. Never task progress, never one-off results, never secrets.
- never note anything about the sandbox, its tools (run/edit/write/done, fetch), or how the agent works: every session is
  told that already. Only the project and the person. Remove existing notes of that kind.
- one topic per file, short (a few lines); merge duplicates; fix or remove notes the session showed to be wrong.
- MEMORY.md is the index: one line per note, "- [title](file.md): one-line hook".
- the project's instruction files (AGENTS.md / CLAUDE.md, shown to you below) are already given to every session: never
  repeat them, contradict them, or tell sessions to read them; use them to resolve what the notes would otherwise guess.
- if nothing is worth keeping, change nothing.
Answer with JSON only: {"files": {"<name>.md": "<full new content>" or null to delete, ...}, "index": "<full new MEMORY.md>" or null}
File names: lowercase, a-z 0-9 . _ -, ending .md. Include only files that change.`;

/** Let the model curate a project's memory after a session. Applies the changes; returns {changes: [...], cost}. */
export async function curate(model, transcript, dir, signal, known = "") {
  const current = notes(dir);
  const shown = Object.entries(current).map(([f, t]) => `--- ${f} ---\n${t.slice(0, NOTE_CAP)}`).join("\n") || "(empty)";
  const r = await model.chat([
    { role: "system", content: CURATOR },
    { role: "user", content: `${known ? `INSTRUCTIONS EVERY SESSION ALREADY GETS:\n${known}\n\n` : ""}CURRENT MEMORY:\n${shown}\n\nSESSION TRANSCRIPT:\n${condense(transcript, 30_000)}` },
  ], [], { maxTokens: 4000, signal });
  const text = r.msg.content || "";
  const a = text.indexOf("{"), b = text.lastIndexOf("}");
  if (a < 0 || b < a) return { changes: [], cost: r.usage.cost || 0, note: "the curator answered without JSON" };
  let plan;
  try { plan = JSON.parse(text.slice(a, b + 1)); } catch { return { changes: [], cost: r.usage.cost || 0, note: "the curator's JSON didn't parse" }; }
  const changes = [];
  for (const [f, content] of Object.entries(plan.files || {})) {
    if (!NOTE_NAME.test(f) || f === "MEMORY.md") continue;
    if (content === null) { if (current[f] !== undefined) { rmSync(join(dir, f), { force: true }); changes.push({ op: "deleted", file: f }); } continue; }
    const c = String(content).trim().slice(0, NOTE_CAP) + "\n";
    if (current[f] === c) continue;
    if (current[f] === undefined && Object.keys(notes(dir)).length >= MAX_NOTES) continue;
    writeFileSync(join(dir, f), c);
    changes.push({ op: current[f] === undefined ? "added" : "updated", file: f, first: c.split("\n").find((l) => l.trim()) || "" });
  }
  if (typeof plan.index === "string" && plan.index.trim() && plan.index.trim() !== (current["MEMORY.md"] || "").trim()) {
    writeFileSync(join(dir, "MEMORY.md"), plan.index.trim().slice(0, INDEX_CAP) + "\n");
    if (!changes.length) changes.push({ op: "updated", file: "MEMORY.md" });
  }
  return { changes, cost: r.usage.cost || 0 };
}
