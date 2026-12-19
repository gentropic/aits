// Skills: folders of instructions (Agent Skills format: SKILL.md with YAML frontmatter `name` and `description`, then
// the how-to; any scripts or reference files beside it). The agent reads them when a job calls for one: they're mounted
// read-only-in-spirit at /skills in the sandbox (a staged copy, so nothing it does reaches the originals), the system
// prompt gets one index line, and the sandbox's `skill` command lists them / prints one. Scripts in a skill run in the
// sandbox, never on the host.
//
// Where, first wins on a name clash: the project's .aits/skills, the project's .claude/skills (Claude Code's project
// skills, plain markdown), then ~/.config/aits/skills. Never ~/.claude (Arthur, 2026-12-18: Claude Code's own stuff
// stays Claude Code's).
import { existsSync, readdirSync, readFileSync, statSync, mkdirSync, cpSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { configDir } from "./ledger.js";
import { pluginRoots } from "./plugins.js";

const MAX_SKILL_BYTES = 20 << 20;   // a skill folder bigger than this isn't staged (it's a mistake, or a dataset)

/** {name, description} from SKILL.md's frontmatter (simple `key: value` lines, quotes optional). */
export function frontmatter(text) {
  const m = String(text).match(/^---\r?\n([\s\S]*?)\r?\n---/);
  const out = {};
  if (!m) return out;
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z_-]+):\s*(.*)$/);
    if (kv) out[kv[1].toLowerCase()] = kv[2].trim().replace(/^(["'])(.*)\1$/, "$2");
  }
  return out;
}

function size(dir) {
  let n = 0;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    n += e.isDirectory() ? size(p) : statSync(p).size;
    if (n > MAX_SKILL_BYTES) return n;
  }
  return n;
}

/** The skills for a project: [{name, description, dir, source}], first source wins on a name. */
export function findSkills(project) {
  const sources = [
    project ? [join(resolve(project), ".aits", "skills"), "project"] : null,
    project ? [join(resolve(project), ".claude", "skills"), "project (.claude)"] : null,
    [join(configDir(), "skills"), "yours"],
    ...pluginRoots("skills"),   // enabled plugins come last
  ].filter(Boolean);
  const out = new Map();
  for (const [root, source] of sources) {
    if (!existsSync(root)) continue;
    let entries = [];
    try { entries = readdirSync(root, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const dir = join(root, e.name), md = join(dir, "SKILL.md");
      if (!existsSync(md)) continue;
      const fm = frontmatter(readFileSync(md, "utf8"));
      const name = (fm.name || e.name).replace(/[^\w.-]+/g, "-");
      if (out.has(name)) continue;
      out.set(name, { name, description: fm.description || "", dir, source, folder: e.name });
    }
  }
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Copy the skills into one folder to mount at /skills (each as /skills/<name>). Returns the folder, or null if none. */
export function stageSkills(skills) {
  if (!skills.length) return null;
  const dir = join(tmpdir(), `aits-skills-${process.pid}-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  for (const s of skills) {
    try { if (size(s.dir) <= MAX_SKILL_BYTES) cpSync(s.dir, join(dir, s.name), { recursive: true }); } catch { }
  }
  return dir;
}

export function unstage(dir) { if (dir) try { rmSync(dir, { recursive: true, force: true }); } catch { } }

// Small models don't go looking (LFM3 ignored the index line and wrote no report, 2026-12-18), so a message that
// clearly matches a skill gets a one-line hint appended (append-only: the prompt caches stay valid). Conservative: a word
// from the skill's name, or two from its description, after dropping short and common words.
const STOP = new Set(("this that with from have your about into what when which there their them then than these those will would should could also just only some more most make made does done over under like want need here please using used each every " +
  // words too common in skill names and descriptions to mean a match on their own
  "write writing written read reading create creating file files name names style guide rule rules tips work note notes " +
  "general basic simple short help helper tool tools thing things project before after first").split(" "));
const words = (t) => new Set(String(t).toLowerCase().match(/[a-z][a-z0-9]{3,}/g)?.map((w) => w.replace(/(ies)$/, "y").replace(/s$/, "")).filter((w) => !STOP.has(w)) || []);
/** Names of the skills a message seems to call for (at most 2). */
export function suggestSkills(text, skills) {
  const msg = words(text), out = [];
  for (const s of skills) {
    const inName = [...words(s.name.replace(/[-_.]/g, " "))].filter((w) => msg.has(w)).length;
    const inDesc = [...words(s.description)].filter((w) => msg.has(w)).length;
    if (inName >= 1 || inDesc >= 2) out.push([s.name, inName * 2 + inDesc]);
  }
  return out.sort((a, b) => b[1] - a[1]).slice(0, 2).map(([n]) => n);
}

export const SKILLS_NOTE = "Skills (how-tos for particular jobs, some with scripts) are in /skills: run `skill` to list them with what each " +
  "is for, and `skill NAME` to read one before doing that kind of job.";
