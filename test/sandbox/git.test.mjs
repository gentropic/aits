// git in the sandbox: an identity (the host's, here a fixed test one) and the aits trailer; the repo's own hooks still run.
import { needJSPI, SANDBOX_TIMEOUT } from "../helpers.mjs";
await needJSPI();
import { test, after } from "node:test";
import assert from "node:assert/strict";
const { open } = await import("../../src/sandbox/unkernel.js");
const { sandboxGitconfig, TRAILER } = await import("../../src/core/gitid.js");

let box;
after(async () => { await box?.close(); });
const T = { timeout: SANDBOX_TIMEOUT };

test("commit works, as the configured person, with the aits trailer; the repo's commit-msg hook runs too", T, async () => {
  box = await open();
  await box.write("/home/user/.gitconfig", sandboxGitconfig({ name: "Test Person", email: "test@example.org" }));
  const r = await box.run([
    "mkdir -p /work/repo && cd /work/repo && git init -q && echo hi > a.txt && git add a.txt",
    "printf '#!/bin/sh\\necho \"hooked: yes\" >> \"$1\"\\n' > .git/hooks/commit-msg && chmod +x .git/hooks/commit-msg",
    "git commit -q -m 'first commit' && git log -1 --format='%an <%ae>%n%B'",
  ].join("\n"));
  assert.equal(r.exitCode, 0, r.full);
  assert.match(r.full, /Test Person <test@example\.org>/);
  assert.ok(r.full.includes(TRAILER), "trailer added: " + r.full);
  assert.match(r.full, /hooked: yes/, "the repo's own hook ran");
  const again = await box.run(`cd /work/repo && echo b >> a.txt && git commit -qam "second" -m "${TRAILER}" && git log -1 --format=%B | grep -c "Co-Authored-By: aits"`);
  assert.equal(again.full.trim().split("\n").pop(), "1", "no duplicate trailer");
});
