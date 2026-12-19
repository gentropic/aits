// The skill command and `import skill` in the sandbox, with a staged /skills mount.
import { needJSPI, SANDBOX_TIMEOUT } from "../helpers.mjs";
await needJSPI();
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const T = { timeout: SANDBOX_TIMEOUT };
const src = mkdtempSync(join(tmpdir(), "aits-skillsrc-"));
mkdirSync(join(src, "house-report"), { recursive: true });
writeFileSync(join(src, "house-report", "SKILL.md"), "---\nname: house-report\ndescription: How reports look here.\n---\nFirst line: Status: draft\n");
writeFileSync(join(src, "house-report", "template.md"), "# title\n");
let box;
after(async () => { await box?.close(); });

test("skill lists and prints; import skill reads the same", T, async () => {
  const { open } = await import("../../src/sandbox/unkernel.js");
  box = await open({ mounts: [{ path: "/skills", dir: src }] });
  const ls = await box.run("skill");
  assert.match(ls.full, /house-report: How reports look here\./);
  const one = await box.run("skill house-report");
  assert.match(one.full, /Status: draft/); assert.match(one.full, /template\.md/);
  const none = await box.run("skill nope");
  assert.equal(none.exitCode, 1);
  const py = await box.run("import skill\nprint(skill.list())\nprint('Status' in skill.read('house-report'), 'Status' in skill.house_report)", "py");
  assert.match(py.full, /house-report: How reports look here\./); assert.match(py.full, /True True/);
});
