// pip end to end: a Session (no model calls; the local lfm3 model is resolved but never asked anything) gives the box
// its host commands, so `pip install` in the sandbox goes through pipget on the host. Needs the network; skipped with
// AITS_TEST_OFFLINE=1.
import { needJSPI, SANDBOX_TIMEOUT, offlineSkip } from "../helpers.mjs";
await needJSPI();
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
const { prepare } = await import("../../src/sandbox/unkernel.js");
const { Session } = await import("../../src/core/session.js");

let s;
const T = { timeout: SANDBOX_TIMEOUT, skip: offlineSkip };
const sh = (code) => s.box.run(code, "sh", { timeoutS: 150 });

before(async () => {
  if (offlineSkip) return;
  await prepare({ log: (m) => console.error("prepare:", m) });
  s = await Session.create({ model: "lfm3", approve: "refuse", files: {} });
}, { timeout: 600_000 });
after(async () => { await s?.close(); });

// idna is already in the snapshot (Alpine's py3 packages pull it in), so the install path uses tabulate.
test("pip install of a popular package works without asking, and the package imports (sh and warm py)", T, async () => {
  const pre = await sh("pip install idna");
  assert.equal(pre.exitCode, 0);
  assert.match(pre.full, /Requirement already satisfied: idna/);
  const r = await sh("pip install tabulate");
  assert.equal(r.exitCode, 0, r.full);
  assert.match(r.full, /pip \(aits\): tabulate [\d.]+/);
  const v = await sh("python3 -c 'from tabulate import tabulate; print(tabulate([[1, 2]], tablefmt=\"plain\"))'");
  assert.equal(v.full.trim(), "1  2");
  const p = await s.box.run("import tabulate; print(tabulate.__file__)", "py", { timeoutS: 60 });
  assert.equal(p.exitCode, 0, p.full);
  assert.match(p.full, /\/home\/user\/\.local\//);
  const cli = await sh("echo 'a b' | tabulate");   // its console script, in ~/.local/bin
  assert.equal(cli.exitCode, 0, cli.full);
  assert.match(cli.full, /a\s+b/);
  const again = await sh("pip install tabulate");
  assert.equal(again.exitCode, 0);
  assert.match(again.full, /Requirement already satisfied/);
});

test("pip list shows it; python -m pip works too", T, async () => {
  const r = await sh("pip list 2>&1 | grep -i '^tabulate'; python3 -m pip --version");
  assert.match(r.full, /^tabulate\s+[\d.]+/im);
  assert.match(r.full, /pip \(aits\)/);
});

test("apt-get install python3-<pkg> goes to pip", T, async () => {
  const r = await sh("apt-get install -y python3-idna");
  assert.equal(r.exitCode, 0, r.full);
  assert.match(r.full, /pip install idna/);
  assert.match(r.full, /Requirement already satisfied/);
});

test("a name that isn't on PyPI fails cleanly", T, async () => {
  const r = await sh("pip install aits-test-nonexistent-pkg-0xdeadbeef");
  assert.notEqual(r.exitCode, 0);
  assert.match(r.full, /No matching distribution|Could not find|not installed/i);
});

test("pip install of a local path is refused with a message", T, async () => {
  const r = await sh("pip install -e .");
  assert.equal(r.exitCode, 1);
  assert.match(r.full, /local and git installs aren't supported/);
});
