// Slash commands of your own: where they come from, namespacing, and how a template becomes the message.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import "../helpers.mjs";   // AITS_CONFIG -> a scratch folder
import { findCommands, expandCommand } from "../../src/core/commands.js";
import { configDir } from "../../src/core/ledger.js";

const put = (root, rel, text) => { mkdirSync(join(root, rel, ".."), { recursive: true }); writeFileSync(join(root, rel), text); };

test("findCommands: sources in order, subfolders namespaced, frontmatter read", () => {
  const proj = mkdtempSync(join(tmpdir(), "aits-cmds-"));
  put(join(proj, ".aits", "commands"), "review.md", "---\ndescription: from .aits\nargument-hint: <file>\n---\nReview $1");
  put(join(proj, ".claude", "commands"), "review.md", "---\ndescription: from .claude (shadowed)\n---\nx");
  put(join(proj, ".claude", "commands"), "git/msg.md", "---\ndescription: namespaced\n---\nMsg for $ARGUMENTS");
  put(join(configDir(), "commands"), "mine.md", "Just text, no frontmatter");
  const got = findCommands(proj);
  assert.deepEqual(got.map((c) => [c.name, c.description, c.hint]), [["git:msg", "namespaced", ""], ["mine", "", ""], ["review", "from .aits", "<file>"]]);
});

test("expandCommand: $ARGUMENTS, $1.., frontmatter dropped, unasked arguments appended", () => {
  const dir = mkdtempSync(join(tmpdir(), "aits-cmd-"));
  const f = (name, text) => { const file = join(dir, name); writeFileSync(file, text); return { file }; };
  assert.equal(expandCommand(f("a.md", "---\ndescription: d\n---\nFix $1 then $2 ($ARGUMENTS)"), "x.py y.py"), "Fix x.py then y.py (x.py y.py)");
  assert.equal(expandCommand(f("b.md", "Explain the code"), "in src/"), "Explain the code\n\nin src/");
  assert.equal(expandCommand(f("c.md", "Missing $2 stays empty: [$2]"), "one"), "Missing  stays empty: []");
});
