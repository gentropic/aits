// shoot for real (skipped when the host has no Edge / Chrome / Chromium): a page in /work, with its stylesheet,
// rendered as the sandbox has it now (an edit made in the sandbox shows), the PNG in /work/.shots (shown to the person,
// not in /diff), console and DOM; a server running in the sandbox, forwarded just for the call; and an external URL
// refused where nobody can approve it.
import { needJSPI, SANDBOX_TIMEOUT } from "../helpers.mjs";
await needJSPI();
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
const { prepare } = await import("../../src/sandbox/unkernel.js");
const { Session } = await import("../../src/core/session.js");
const { findBrowser } = await import("../../src/core/shoot.js");

const skip = findBrowser() ? false : "no Edge, Chrome or Chromium on this machine";
const T = { timeout: SANDBOX_TIMEOUT, skip };
const PAGE = `<!doctype html><link rel=stylesheet href=style.css><h1 id=h>first</h1><script>console.log("page says", 7 * 6)</script>`;
let s; const events = [];
before(async () => {
  if (skip) return;
  await prepare({ log: (m) => console.error("prepare:", m) });
  s = await Session.create({ model: "lfm3", approve: "refuse", files: { "site/index.html": PAGE, "site/style.css": "body{margin:0;background:rgb(0,128,0)}" } });
  s.on((e) => events.push(e));
}, { timeout: 600_000 });
after(async () => { await s?.close(); });
const sh = (code) => s.box.run(code, "sh", { timeoutS: 120 });

test("a file in /work: as the sandbox has it now, its CSS applied, console and DOM, the PNG in .shots", T, async () => {
  await sh("sed -i 's/first/edited in the sandbox/' site/index.html");
  const t0 = Date.now();
  const x = await sh("shoot site/index.html --console --dom --size 640x480");
  console.error(`shoot (file): ${Date.now() - t0} ms for the whole command`);
  assert.equal(x.exitCode, 0, x.full);
  assert.match(x.full, /shoot: \/work\/\.shots\/shot-1\.png \(640x480, \d+ KB\) in [\d.]+ s/);
  assert.match(x.full, /console:\n  log: page says 42/);
  assert.match(x.full, /<h1 id="h">edited in the sandbox<\/h1>/);
  const px = await s.box.run("from PIL import Image; print(Image.open('/work/.shots/shot-1.png').convert('RGB').getpixel((600, 400)))", "py");
  assert.match(px.full, /\(0, 128, 0\)/, "the stylesheet came along");
  assert.ok(events.some((e) => e.type === "image" && e.path === "/work/.shots/shot-1.png"));
  assert.ok(!s.box.changes().some((c) => c.path.includes(".shots")), "not a change to the folder");
});

test("a server in the sandbox: forwarded for the call, then closed", T, async () => {
  await sh("python3 -m http.server 8000 --directory /work/site > /dev/null 2>&1 &");
  for (let i = 0; i < 40 && !(await s.box.listening()).includes(8000); i++) await new Promise((r) => setTimeout(r, 250));
  const t0 = Date.now();
  const x = await sh("shoot http://127.0.0.1:8000/index.html -o served.png");
  console.error(`shoot (server): ${Date.now() - t0} ms`);
  assert.equal(x.exitCode, 0, x.full);
  assert.match(x.full, /shoot: \/work\/served\.png/);
  assert.deepEqual(s.box.forwards(), [], "the door it opened is closed again");
});

test("an external site where nobody can approve: refused, nothing loaded", T, async () => {
  const x = await sh("shoot https://example.com/");
  assert.equal(x.exitCode, 1); assert.match(x.full, /example\.com needs the person's approval/);
});
