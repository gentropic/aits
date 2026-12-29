// pip.js's pipget() on the host, no sandbox: resolves with the host's pip for the sandbox's platform and downloads a
// wheel with a verified sha256. Needs the network (PyPI) and a host Python with pip (AITS_PIP_PYTHON, default `python`).
// Skipped with AITS_TEST_OFFLINE=1.
import { offlineSkip } from "../helpers.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { pipget } from "../../src/core/pip.js";

const T = { timeout: 240_000, skip: offlineSkip };
const sha256 = (b) => createHash("sha256").update(b).digest("hex");

test("pipget: a popular pure-Python package comes back as a wheel whose sha256 matches PyPI's", T, async () => {
  const put = [], said = [], asked = [];
  const r = await pipget({
    specs: ["idna"], installed: {},
    approve: async (d) => { asked.push(d); return false; },
    put: async (file, buf) => { put.push({ file, buf }); return `/tmp/.aits/wheels/${file}`; },
    say: async (t) => { said.push(t); },
  });
  assert.deepEqual(asked, [], "popular packages need no approval");
  assert.deepEqual(r.refused, []);
  assert.equal(put.length, 1);
  const { file, buf } = put[0];
  assert.match(file, /^idna-[\d.]+-py3-none-any\.whl$/);
  assert.deepEqual(r.wheels, [`/tmp/.aits/wheels/${file}`]);
  assert.equal(buf.subarray(0, 2).toString(), "PK", "a zip");
  assert.match(said.join(""), /pip \(aits\): idna [\d.]+ \(\d+ KB, PyPI wheel\)/);
  // independent check against PyPI's JSON API
  const version = file.split("-")[1];
  const meta = await (await fetch(`https://pypi.org/pypi/idna/${version}/json`, { signal: AbortSignal.timeout(30_000) })).json();
  const entry = meta.urls.find((u) => u.filename === file);
  assert.ok(entry, `${file} listed on PyPI`);
  assert.equal(sha256(buf), entry.digests.sha256);
});

test("pipget: what the sandbox already has is skipped, not downloaded", T, async () => {
  const put = [];
  const r = await pipget({
    specs: ["idna"], installed: { idna: "3.0" },
    approve: async () => false, put: async (f, b) => { put.push(f); return f; }, say: async () => {},
  });
  assert.deepEqual(r.wheels, []);
  assert.deepEqual(r.skipped.map((n) => n.toLowerCase()), ["idna"]);
  assert.equal(put.length, 0);
});

test("pipget: a name that doesn't exist on PyPI throws pip's error (once the person said yes to asking)", T, async () => {
  await assert.rejects(pipget({
    specs: ["this-package-does-not-exist-aits-test-0xdeadbeef"], installed: {},
    approve: async () => true, put: async (f) => f, say: async () => {},
  }), /No matching distribution|Could not find a version/);
});

test("pipget: refused before resolving, so PyPI is never asked about it", T, async () => {
  const r = await pipget({ specs: ["this-package-does-not-exist-aits-test-0xdeadbeef"], installed: {},
    approve: async () => false, put: async (f) => f, say: async () => {} });
  assert.deepEqual(r.refused, ["this-package-does-not-exist-aits-test-0xdeadbeef"]);
});
