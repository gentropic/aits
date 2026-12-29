// pip asks before it resolves: a requested name outside the popular list is put to the person before anything goes to
// PyPI (a refused or injected name never reaches it); popular names resolve straight away; dependencies the resolution
// brings in are asked about afterwards. Everything here is faked: no network.
import "../helpers.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { pipget } from "../../src/core/pip.js";

function harness(answer) {
  const log = [];
  return { log, opts: {
    topWith: async () => new Set(["requests", "idna", "urllib3"]),
    resolveWith: async (specs) => { log.push(`resolve ${specs.join(" ")}`); return specs.map((s) => ({ name: s.split(/[=<>]/)[0], version: "1.0", file: `${s}-1.0.whl` })).concat(specs.includes("weirdpkg") ? [{ name: "oddep", version: "0.1", file: "oddep.whl" }] : []); },
    downloadWith: async (w) => { log.push(`download ${w.name}`); return Buffer.from("w"); },
    approve: async (describe, key) => { log.push(`ask ${key}: ${describe}`); return answer(key); },
    put: async (f) => `/tmp/.aits/wheels/${f}`, say: async () => {},
  } };
}

test("a name outside the popular list is asked about before PyPI hears of it; refused = never resolved", async () => {
  const h = harness(() => false);
  const r = await pipget({ specs: ["reqeusts"], ...h.opts });
  assert.deepEqual(r.refused, ["reqeusts"]);
  assert.equal(h.log.length, 1); assert.match(h.log[0], /^ask reqeusts: pip install reqeusts .*nothing has been asked of PyPI yet/);
});

test("popular names resolve without asking; approved unknown names resolve after the yes; new dependencies are asked after", async () => {
  const a = harness(() => true);
  await pipget({ specs: ["requests"], ...a.opts });
  assert.deepEqual(a.log, ["resolve requests", "download requests"]);
  const b = harness(() => true);
  const r = await pipget({ specs: ["weirdpkg"], ...b.opts });
  assert.deepEqual(b.log.map((l) => l.split(":")[0]), ["ask weirdpkg", "resolve weirdpkg", "ask oddep", "download weirdpkg", "download oddep"]);
  assert.match(b.log[2], /a dependency/);
  assert.equal(r.wheels.length, 2);
});
