// /attach in a real session: what the person attaches is readable in the sandbox at /attach, the mount refuses
// writes, it never shows in /diff, and a resumed session still has it (it lives in the session's folder).
import { needJSPI, SANDBOX_TIMEOUT } from "../helpers.mjs";
await needJSPI();
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const { prepare } = await import("../../src/sandbox/unkernel.js");
const { Runner } = await import("../../src/core/runner.js");
const { SessionStore } = await import("../../src/core/store.js");

const T = { timeout: SANDBOX_TIMEOUT };
before(async () => { await prepare({ log: (m) => console.error("prepare:", m) }); }, { timeout: 600_000 });

test("attach, read it in the sandbox, can't write it, not in /diff, still there after resume", T, async () => {
  const src = mkdtempSync(join(tmpdir(), "aits-attach-src-"));
  writeFileSync(join(src, "notes.txt"), "attached hello\n");
  const folder = mkdtempSync(join(tmpdir(), "aits-attach-work-"));
  const r = await Runner.create({ model: "lfm3", coach: null, bare: true, folder, anchor: folder }, {});
  const id = r.id;
  try {
    const a = r.attachPaths([join(src, "notes.txt")]);
    assert.deepEqual(a.refs, ["[file 1: /attach/notes.txt (15 B)]"]);
    assert.match(r.attachBytes(Buffer.from("fakepng").toString("base64")), /^\[image 2: \/attach\/paste-1\.png\]$/);
    let x = await r.session.box.run("cat /attach/notes.txt; ls /attach", "sh");
    assert.match(x.full, /attached hello\n/); assert.match(x.full, /paste-1\.png/);
    assert.doesNotMatch((await r.session.box.run("ls -a /attach", "sh")).full, /index\.json/, "the index lives next to the folder, not in it");
    x = await r.session.box.run("echo nope > /attach/notes.txt; echo rc=$?; rm /attach/paste-1.png; echo rc=$?", "sh");
    assert.match(x.full, /Read-only file system|rc=1/); assert.doesNotMatch(x.full, /rc=0/);
    assert.deepEqual(r.diff(), [], "attachments are not changes to the folder");
  } finally { await r.close(); }
  const back = await Runner.resume(SessionStore.open(id).meta, {}, {});
  try {
    assert.deepEqual(back.attachments().map((a) => a.guest), ["/attach/notes.txt", "/attach/paste-1.png"]);
    const x = await back.session.box.run("cat /attach/notes.txt", "sh");
    assert.match(x.full, /attached hello/);
  } finally { await back.close(); }
});
