// Kept machines (Option D) and forwards: a server left running keeps its machine, later calls (sh and py) reach it,
// box.listening() sees it, box.forward() opens a host door to it, and stopping it goes back to fresh machines.
// ONE box for the file; tests run in order.
import { needJSPI, SANDBOX_TIMEOUT, until, sleep } from "../helpers.mjs";
await needJSPI();
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
const { prepare, open } = await import("../../src/sandbox/unkernel.js");

let box, door;
const T = { timeout: SANDBOX_TIMEOUT };
const sh = (code, opts = {}) => box.run(code, "sh", { timeoutS: 60, ...opts });
const py = (code, opts = {}) => box.run(code, "py", { timeoutS: 60, ...opts });

before(async () => {
  await prepare({ log: (m) => console.error("prepare:", m) });
  box = await open({ files: { "hello.txt": "hello from the sandbox\n" } });
}, { timeout: 600_000 });
after(async () => { await box?.close(); });

test("nothing kept at first: listening() is empty and forward() refuses", T, async () => {
  assert.equal(box.kept, null);
  assert.deepEqual(await box.listening(), []);
  await assert.rejects(box.forward(8000), /nothing is running in the sandbox/);
  await assert.rejects(box.forward(0), /not a port/);
  assert.deepEqual(box.forwards(), []);
});

// Regression (2026-12-18): a server started with a plain `&` wrote its log to the call's own pipe; once the call ended,
// http.server got EPIPE and dropped every request it tried to log. Output now goes to files inside the machine.
test("a server started with a plain & keeps the machine and answers curl from later calls", T, async () => {
  const r = await sh("python3 -m http.server 8000 --directory /work &");
  assert.equal(r.exitCode, 0);
  assert.ok(box.kept, "the machine is kept");
  assert.ok(box.kept.some((k) => /http\.server/.test(k)), JSON.stringify(box.kept));
  assert.match(r.full, /still running after this call, so this machine is kept/);
  assert.ok(await until(async () => (await box.listening()).includes(8000)), "port 8000 listening");
  for (let i = 0; i < 3; i++) {   // several calls in a row: the EPIPE bug broke the second and later ones
    const c = await sh("curl -s http://localhost:8000/hello.txt");
    assert.equal(c.exitCode, 0, c.full);
    assert.equal(c.full, "hello from the sandbox\n");
  }
  const o = await sh("curl -s -o /work/got.txt localhost:8000/hello.txt && cat /work/got.txt");
  assert.equal(o.full, "hello from the sandbox\n");
  assert.ok(box.kept, "still kept");
});

test("py runs in the kept machine reach the server too (forked warm Python)", T, async () => {
  const r = await py("import urllib.request as u; print(u.urlopen('http://127.0.0.1:8000/hello.txt').read().decode().strip())");
  assert.equal(r.exitCode, 0, r.full);
  assert.equal(r.full.trim(), "hello from the sandbox");
});

test("the warm Python is reseeded in a kept machine too", T, async () => {
  const code = "import random, numpy as np; print(random.random(), np.random.rand())";
  assert.notEqual((await py(code)).full.trim(), (await py(code)).full.trim());
});

test("wget (through curl) reaches the local server", T, async () => {
  const r = await sh("wget -qO- http://localhost:8000/hello.txt");
  assert.equal(r.full, "hello from the sandbox\n");
});

test("box.forward(port): reachable from the host with fetch, several at once", T, async () => {
  door = await box.forward(8000);
  assert.equal(door.port, 8000);
  assert.match(door.url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
  assert.deepEqual(box.forwards(), [door]);
  assert.deepEqual(await box.forward(8000), door, "asking again returns the same door");
  const res = await fetch(door.url + "hello.txt");
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "hello from the sandbox\n");
  const index = await (await fetch(door.url)).text();
  assert.match(index, /hello\.txt/);
  const many = await Promise.all([1, 2, 3, 4, 5].map(() => fetch(door.url + "hello.txt").then((x) => x.status)));
  assert.deepEqual(many, [200, 200, 200, 200, 200]);
});

test("a second server shows up in listening(); unforward closes one door", T, async () => {
  await sh("python3 -m http.server 8123 --directory /tmp > /tmp/s2.log 2>&1 &");
  assert.ok(await until(async () => (await box.listening()).includes(8123)), "8123 listening");
  const d2 = await box.forward(8123);
  assert.equal(box.forwards().length, 2);
  assert.deepEqual(box.unforward(8123), [8123]);
  assert.deepEqual(box.unforward(8123), [], "already closed");
  assert.equal(box.forwards().length, 1);
  await assert.rejects(fetch(d2.url, { signal: AbortSignal.timeout(5000) }));
  await sh("pkill -f 'http.server 8123'; sleep 1");
  assert.ok(box.kept, "the first server still keeps the machine");
  assert.ok(!(await box.listening()).includes(8123));
});

// The warm Python's parent waits for each forked child before taking the next request. In a kept machine, a py run that
// timed out leaves its child running (its args match the baseline pyd process, so it isn't seen as left over), and the
// next py run then waits behind it.
test("a timed-out py run in a kept machine doesn't block the next py run", { ...T, todo: "pyd waits for the timed-out child; the next py run hangs until it ends" }, async () => {
  const t = await py("import time; time.sleep(25)", { timeoutS: 2 });
  assert.equal(t.exitCode, 124);
  const t0 = performance.now();
  const r = await py("print('next')", { timeoutS: 10 });
  const ms = performance.now() - t0;
  assert.equal(r.exitCode, 0, `exit ${r.exitCode} after ${Math.round(ms)} ms: ${r.full}`);
  assert.equal(r.full.trim(), "next");
});

test("stopping the server drops back to fresh machines and closes the doors", T, async () => {
  const r = await sh("pkill -f http.server; sleep 1; echo stopped");
  assert.match(r.full, /stopped/);
  // the pyd child from the todo test above may still be sleeping; give the machine a few calls to be let go
  for (let i = 0; i < 40 && box.kept; i++) { await sleep(500); await sh("pkill -f 'time.sleep' ; true"); }
  assert.equal(box.kept, null, `kept: ${JSON.stringify(box.kept)}`);
  assert.deepEqual(box.forwards(), []);
  assert.deepEqual(await box.listening(), []);
  await assert.rejects(fetch(door.url, { signal: AbortSignal.timeout(5000) }), "the door is closed");
  const fresh = await sh("ps -o args | grep -c '[h]ttp.server'; echo hi");
  assert.equal(fresh.full.trim(), "0\nhi");
  await assert.rejects(box.forward(8000), /nothing is running/);
});

test("after the server is gone, curl to it fails cleanly", T, async () => {
  const r = await sh("curl http://localhost:8000/hello.txt");
  assert.equal(r.exitCode, 7);
  assert.match(r.full, /nothing answered/);
});
