// box.run in the real sandbox (unkernel): exit codes, what persists between calls, the warm Python, timeouts, spills,
// the stubs and wrappers. ONE box for the whole file; tests run in order and some build on earlier ones.
import { needJSPI, SANDBOX_TIMEOUT } from "../helpers.mjs";
await needJSPI();
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
const { prepare, open } = await import("../../src/sandbox/unkernel.js");

let box;
const T = { timeout: SANDBOX_TIMEOUT };
const sh = (code, opts = {}) => box.run(code, "sh", { timeoutS: 60, ...opts });
const py = (code, opts = {}) => box.run(code, "py", { timeoutS: 60, ...opts });

before(async () => {
  await prepare({ log: (m) => console.error("prepare:", m) });
  box = await open({ files: { "a.txt": "work\n" } });
}, { timeout: 600_000 });
after(async () => { await box?.close(); });

test("exit codes, stdout and stderr", T, async () => {
  const r = await sh("echo out; echo err >&2; exit 3");
  assert.equal(r.exitCode, 3);
  assert.equal(r.timedOut, false);
  assert.match(r.full, /^out\n/);
  assert.match(r.full, /err/);
  assert.equal((await sh("true")).exitCode, 0);
  const nf = await sh("no-such-command-xyz");
  assert.equal(nf.exitCode, 127);
  assert.match(nf.full, /not found/);
});

test("files given to open() are in /work, the default cwd", T, async () => {
  const r = await sh("pwd; cat a.txt");
  assert.equal(r.full.trim(), "/work\nwork");
});

test("the working directory persists between sh calls, even after a failing exit", T, async () => {
  await sh("mkdir -p /work/sub && cd /work/sub");
  assert.equal((await sh("pwd")).full.trim(), "/work/sub");
  const r = await sh("cd /tmp; exit 4");
  assert.equal(r.exitCode, 4);
  assert.equal((await sh("pwd")).full.trim(), "/tmp");
  await sh("cd /work");
});

test("a fixed cwd runs there and remembers nothing", T, async () => {
  assert.equal((await sh("pwd; cd /tmp", { cwd: "/work/sub" })).full.trim(), "/work/sub");
  assert.equal((await sh("pwd")).full.trim(), "/work");
});

test("shell variables don't persist (fresh machine per call)", T, async () => {
  await sh("export FOO=1");
  assert.equal((await sh("echo ${FOO:-unset}")).full.trim(), "unset");
});

test("/tmp, /var/tmp and ~ persist between calls", T, async () => {
  await sh("echo kept > /tmp/t.txt; echo hi > ~/note");
  assert.equal((await sh("cat /tmp/t.txt /var/tmp/t.txt ~/note")).full.trim(), "kept\nkept\nhi");
  assert.equal(await box.read("/tmp/t.txt"), "kept\n");
  assert.equal(await box.read("/home/user/note"), "hi\n");
});

test("box.write and box.read: the session's file systems directly, elsewhere refused/read from a machine", T, async () => {
  await box.write("/work/w.txt", "host-written\n");
  assert.equal((await sh("cat /work/w.txt")).full, "host-written\n");
  assert.equal(await box.read("w.txt"), "host-written\n");
  assert.match((await box.read("/etc/alpine-release")).trim(), /^\d+\.\d+/);
  await assert.rejects(box.write("/etc/passwd", "x"), /only \/work, \/tmp and \/home\/user/);
  await assert.rejects(box.read("/work/nope.txt"), /no such file/);
});

test("py: output, exit codes and exceptions", T, async () => {
  const ok = await py("print('hello', 6 * 7)");
  assert.equal(ok.exitCode, 0);
  assert.equal(ok.full.trim(), "hello 42");
  assert.equal((await py("import sys; sys.exit(3)")).exitCode, 3);
  const msg = await py("import sys; sys.exit('bad thing')");
  assert.equal(msg.exitCode, 1);
  assert.match(msg.full, /bad thing/);
  const ex = await py("x = 1\n1/0");
  assert.equal(ex.exitCode, 1);
  assert.match(ex.full, /ZeroDivisionError/);
  assert.match(ex.full, /Traceback/);
  assert.doesNotMatch(ex.full, /runpy|pyd\.py/, "the harness's own frames are hidden");
});

test("py: variables don't carry over, but files do", T, async () => {
  await py("x = 41\nopen('/tmp/x.txt', 'w').write('41')");
  const r = await py("print(open('/tmp/x.txt').read()); print(x)");
  assert.equal(r.exitCode, 1);
  assert.match(r.full, /^41/);
  assert.match(r.full, /NameError/);
});

test("py: the warm Python is reseeded, so two runs give different random numbers", T, async () => {
  const code = "import random, numpy as np; print(random.random(), np.random.rand())";
  const a = (await py(code)).full.trim(), b = (await py(code)).full.trim();
  assert.match(a, /^0\.\d+ 0\.\d+$/);
  assert.notEqual(a, b);
  const [ra, na] = a.split(" "), [rb, nb] = b.split(" ");
  assert.notEqual(ra, rb, "random.random repeats");
  assert.notEqual(na, nb, "numpy.random repeats");
});

test("`python3 file.py args` from sh: argv, cwd, the script's dir on sys.path, cd remembered", T, async () => {
  await sh("mkdir -p /work/pk && printf 'X = 5\\n' > /work/pk/helper.py && " +
    "printf 'import sys, os, helper\\nprint(sys.argv[1:], os.getcwd(), helper.X)\\nsys.exit(int(sys.argv[1]))\\n' > /work/pk/s.py");
  const r = await sh("cd pk && python3 s.py 2 b");
  assert.equal(r.exitCode, 2);
  assert.equal(r.full.trim(), "['2', 'b'] /work/pk 5");
  assert.equal((await sh("pwd")).full.trim(), "/work/pk", "the cd is remembered");
  const missing = await sh("python3 nope.py");
  assert.equal(missing.exitCode, 2);
  assert.match(missing.full, /can't open file .*nope\.py/);
  await sh("cd /work");
});

// See test/unit/pyline.test.mjs: PY_LINE lets a newline through as an argument separator.
test("two python3 lines in one sh call both run", { ...T, todo: "PY_LINE routes 'python3 a.py\\npython3 b.py' as one warm run of a.py" }, async () => {
  await sh("echo 'print(\"A\")' > /work/a1.py; echo 'print(\"B\")' > /work/b1.py");
  const r = await sh("python3 a1.py\npython3 b1.py");
  assert.equal(r.full.trim(), "A\nB");
});

/** If a test left the machine kept, wait (up to ~20 s) for it to be let go, so later tests start fresh. */
async function settle() {
  for (let i = 0; i < 40 && box.kept; i++) { await new Promise((res) => setTimeout(res, 500)); await sh("true"); }
}

test("timeout: exit 124, timedOut, partial output kept", T, async () => {
  try {
    const r = await sh("echo before; sleep 8; echo after", { timeoutS: 2 });
    assert.equal(r.exitCode, 124);
    assert.equal(r.timedOut, true);
    assert.match(r.full, /^before\n/);
    assert.doesNotMatch(r.full, /^after$/m);
    const p = await py("import time; print('py-before', flush=True); time.sleep(8)", { timeoutS: 3 });
    assert.equal(p.exitCode, 124);
    assert.equal(p.timedOut, true);
    assert.match(p.full, /py-before/);
  } finally { await settle(); }
});

// BUG (found by this suite): when `timeout` fires, the script's foreground child (here `sleep 8`) survives, so the call
// reports "[still running after this call, so this machine is kept ...: a background shell job]" and the machine is
// kept until the sleep ends on its own. The model is told something is running in the background that it never started.
test("timeout: nothing is left running after a timed-out sh call", { ...T, todo: "a timed-out sh call's children survive and keep the machine" }, async () => {
  try {
    const r = await sh("echo before; sleep 8", { timeoutS: 2 });
    assert.equal(r.exitCode, 124);
    assert.equal(box.kept, null, `kept: ${JSON.stringify(box.kept)}`);
    assert.doesNotMatch(r.full, /still running after this call/);
  } finally { await settle(); }
});

test("timeout: nothing is left running after a timed-out py call", T, async () => {
  try {
    const r = await py("import time; time.sleep(8)", { timeoutS: 2 });
    assert.equal(r.exitCode, 124);
    assert.equal(box.kept, null, `kept: ${JSON.stringify(box.kept)}`);
  } finally { await settle(); }
});

test("long output is clipped for the model and spilled whole to /work/.out/N", T, async () => {
  const r = await sh("seq 1 5000");
  assert.ok(r.output.length < r.full.length);
  assert.equal(r.full.match(/^\d+$/gm).length, 5000);
  assert.match(r.spill, /^\/work\/\.out\/\d+$/);
  assert.match(r.output, new RegExp(`full output in ${r.spill.replace(/\//g, "\\/")}`));
  assert.equal((await sh(`wc -l < ${r.spill}`)).full.trim(), "5000");
});

test("a background job that finishes later still keeps the machine while it runs, then lets go", T, async () => {
  const r = await sh("(sleep 3; echo late > /tmp/late) & echo started");
  assert.match(r.full, /started/);
  assert.ok(box.kept, "kept while the job runs");
  assert.match(r.full, /machine is kept/);
  await new Promise((res) => setTimeout(res, 4000));
  const r2 = await sh("cat /tmp/late");
  assert.equal(r2.full.split("\n")[0], "late");
  assert.match(r2.full, /fresh machine again/);
  assert.equal(box.kept, null);
});

test("stubs: apt-get install of a system package fails cleanly; apt update is a no-op", T, async () => {
  const r = await sh("apt-get install -y foo");
  assert.equal(r.exitCode, 100);
  assert.match(r.full, /system packages can't be installed/);
  assert.match(r.full, /pip install/);
  const u = await sh("apt-get update");
  assert.equal(u.exitCode, 0);
  const a = await sh("apk add htop");
  assert.equal(a.exitCode, 1);
  assert.match(a.full, /system packages can't be installed/);
});

test("stubs: sudo runs the command as the user, with a note", T, async () => {
  const r = await sh("sudo whoami");
  assert.equal(r.exitCode, 0);
  assert.match(r.full, /^user$/m);
  assert.match(r.full, /no root here/);
  const bare = await sh("sudo");
  assert.equal(bare.exitCode, 1);
});

test("python3 -m ensurepip prints its note exactly once", T, async () => {
  const r = await sh("python3 -m ensurepip");
  assert.equal(r.exitCode, 0);
  assert.equal(r.full.match(/pip is already here/g)?.length, 1, JSON.stringify(r.full));
});

test("curl to localhost with nothing listening: a clean error, exit 7", T, async () => {
  const r = await sh("curl http://localhost:8001/x");
  assert.equal(r.exitCode, 7);
  assert.match(r.full, /couldn't get http:\/\/127\.0\.0\.1:8001\/x \(nothing answered/);
  assert.doesNotMatch(r.full, /wget:/, "busybox's own message stays hidden");
  const s = await sh("curl -s localhost:8001; echo rc=$?");
  assert.equal(s.full.trim(), "rc=7", "-s hides the message");
});

test("curl: uploads are refused; without an approved fetch the network is closed", T, async () => {
  const p = await sh("curl -d x=1 https://example.com");
  assert.equal(p.exitCode, 2);
  assert.match(p.full, /only GET and HEAD/);
  // this box was opened without host commands: there's no `fetch`, so nothing can get out
  const r = await sh("curl -s https://example.com");
  assert.notEqual(r.exitCode, 0);
});

test("undo: replaceWork brings back /work, /tmp, ~ and the cwd", T, async () => {
  await sh("cd /work/sub");
  const st = box.workState();
  await sh("rm /tmp/t.txt ~/note /work/a.txt; echo new > /work/new.txt; cd /");
  assert.equal((await sh("ls /work/a.txt 2>&1; pwd")).full.includes("No such file"), true);
  await box.replaceWork(st);
  const r = await sh("cat /tmp/t.txt ~/note /work/a.txt; pwd; ls /work/new.txt 2>&1 | grep -c 'No such'");
  assert.equal(r.full.trim(), "kept\nhi\nwork\n/work/sub\n1");
});

test("changes() lists what changed under /work", T, async () => {
  await sh("cd /work; echo c > changed.txt");
  const c = box.changes();
  assert.ok(c.some((x) => x.path === "changed.txt" && x.state === "file"), JSON.stringify(c));
  assert.ok(!c.some((x) => x.path.startsWith(".out")), "spills aren't changes");
});
