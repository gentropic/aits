// Slash commands of your own: markdown files whose text becomes the message. Claude Code's format: optional frontmatter
// (description, argument-hint), then the template; $ARGUMENTS is everything after the command, $1 $2 ... the words.
// A file in a subfolder is a namespaced command: frontend/test.md = /frontend:test. Claude Code's !`command` (its output
// put into the message) runs in the sandbox, in runner.expandCommand.
//
// Where, first wins: the project's .aits/commands, the project's .claude/commands, then ~/.config/aits/commands.
// Never ~/.claude (Claude Code's own stays Claude Code's). The TUI's built-in commands always win over these.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve, relative, sep } from "node:path";
import { configDir } from "./ledger.js";
import { frontmatter } from "./skills.js";
import { pluginRoots } from "./plugins.js";

function walk(dir, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.name.endsWith(".md")) out.push(p);
  }
  return out;
}

/** [{name, description, hint, file, source}], first source wins on a name. */
export function findCommands(project) {
  const sources = [
    project ? [join(resolve(project), ".aits", "commands"), "project"] : null,
    project ? [join(resolve(project), ".claude", "commands"), "project (.claude)"] : null,
    [join(configDir(), "commands"), "yours"],
    ...pluginRoots("commands"),   // enabled plugins come last
  ].filter(Boolean);
  const out = new Map();
  for (const [root, source] of sources) {
    if (!existsSync(root) || !statSync(root).isDirectory()) continue;
    for (const file of walk(root)) {
      const name = relative(root, file).slice(0, -3).split(sep).join(":").replace(/[^\w:.-]+/g, "-");
      if (out.has(name)) continue;
      let fm = {};
      try { fm = frontmatter(readFileSync(file, "utf8")); } catch { continue; }
      out.set(name, { name, description: fm.description || "", hint: fm["argument-hint"] || "", file, source });
    }
  }
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** The message a command becomes: the template without its frontmatter, $ARGUMENTS and $1..$9 filled in. */
export function expandCommand(cmd, args = "") {
  const text = readFileSync(cmd.file, "utf8").replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
  const words = String(args).trim() ? String(args).trim().split(/\s+/) : [];
  let body = text.replace(/\$ARGUMENTS\b/g, String(args).trim()).replace(/\$([1-9])\b/g, (_, i) => words[+i - 1] ?? "");
  // arguments given but the template never asks for them: add them at the end, rather than drop them
  if (String(args).trim() && !/\$ARGUMENTS\b|\$[1-9]\b/.test(text)) body = `${body.trimEnd()}\n\n${String(args).trim()}`;
  return body.trim();
}
