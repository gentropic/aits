// Skills: frontmatter, where they come from (and where they don't), and the hint that points small models at them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir, homedir } from "node:os";
import "../helpers.mjs";   // AITS_CONFIG -> a scratch folder
import { frontmatter, findSkills, suggestSkills, stageSkills, unstage } from "../../src/core/skills.js";
import { configDir } from "../../src/core/ledger.js";
import { existsSync, readFileSync } from "node:fs";

const skill = (root, folder, name, description, body = "do it") => {
  mkdirSync(join(root, folder), { recursive: true });
  writeFileSync(join(root, folder, "SKILL.md"), `---\nname: ${name}\ndescription: "${description}"\n---\n${body}\n`);
};

test("frontmatter: name and description, quotes stripped; none without a block", () => {
  assert.deepEqual(frontmatter("---\nname: a-b\ndescription: 'Does X.'\n---\nbody"), { name: "a-b", description: "Does X." });
  assert.deepEqual(frontmatter("no frontmatter"), {});
});

test("findSkills: project .aits beats project .claude beats ~/.config/aits; never ~/.claude", () => {
  const proj = mkdtempSync(join(tmpdir(), "aits-skills-"));
  skill(join(proj, ".aits", "skills"), "rep", "report", "from .aits");
  skill(join(proj, ".claude", "skills"), "rep2", "report", "from .claude (shadowed)");
  skill(join(proj, ".claude", "skills"), "cm", "commit-style", "from .claude");
  skill(join(configDir(), "skills"), "mine", "personal", "from config");
  skill(join(configDir(), "skills"), "rep3", "report", "from config (shadowed)");
  const got = findSkills(proj);
  assert.deepEqual(got.map((s) => [s.name, s.description]), [["commit-style", "from .claude"], ["personal", "from config"], ["report", "from .aits"]]);
  assert.ok(got.every((s) => !s.dir.startsWith(join(homedir(), ".claude"))), "nothing from ~/.claude");
  const dir = stageSkills(got);
  assert.ok(existsSync(join(dir, "report", "SKILL.md")) && /from \.aits/.test(readFileSync(join(dir, "report", "SKILL.md"), "utf8")));
  unstage(dir); assert.ok(!existsSync(dir));
});

test("suggestSkills: clear matches only (generic words don't count)", () => {
  const sk = [{ name: "house-report", description: "How to write a report in this project's house style (file name, header, footer)." },
              { name: "commit-style", description: "How commit messages are written here." },
              { name: "pdf", description: "Fill, merge and split PDF files; extract text and tables from PDFs." }];
  assert.deepEqual(suggestSkills("Write a short report on the column means, following our house style.", sk), ["house-report"]);
  assert.deepEqual(suggestSkills("write the commit message for this change", sk), ["commit-style"]);
  assert.deepEqual(suggestSkills("merge these two PDFs into one", sk), ["pdf"]);
  assert.deepEqual(suggestSkills("save the results to a file with a good name", sk), []);
  assert.deepEqual(suggestSkills("plot sin and cos", sk), []);
});
