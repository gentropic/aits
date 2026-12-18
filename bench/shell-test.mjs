// ! and /sh without a model: node bench/shell-test.mjs [--daemon]
import { ensureJSPI } from "../src/jspi.js";
await ensureJSPI();
import { Runner } from "../src/core/runner.js";
import { prepare } from "../src/sandbox/unkernel.js";
await prepare({ log: (m) => console.error(m) });
const r = await Runner.create({ model: "haiku", interactive: true, ephemeral: false, bare: true, files: { "a.txt": "one\n" } });
const b = await r.bang("echo two >> a.txt; mkdir -p sub; cd sub; pwd; cat ../a.txt");
console.log("bang:", JSON.stringify(b.output), "exit", b.exit);
console.log("note:", JSON.stringify(r.session.transcript.at(-1).content.slice(0, 120)), "turns", r.session.state.turns);
const sh = await r.openShell({ cols: 100, rows: 30 });
let out = ""; sh.onData((d) => { out += Buffer.from(d).toString(); });
await new Promise((res) => setTimeout(res, 1500));
await sh.write("pwd; ls; echo three > /work/b.txt; ps | head -5\n");
await new Promise((res) => setTimeout(res, 2500));
await sh.write("exit\n");
const end = await sh.ended;
console.log("shell output:\n" + out.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "").slice(-600));
console.log("ended:", JSON.stringify(end), "| last note:", JSON.stringify(r.session.transcript.at(-1).content), "turns", r.session.state.turns);
try { await r.openShell({ liveOnly: true }); } catch (e) { console.log("liveOnly while idle:", e.message); }
const u = await r.undo(); console.log("undo:", JSON.stringify(u), "b.txt exists:", !!r.session.box.fs.stat("/b.txt"));
const u2 = await r.undo(); console.log("undo2:", JSON.stringify(u2), "a.txt:", JSON.stringify(Buffer.from(r.session.box.fs.readFile("/a.txt")).toString()));
const id = r.id; await r.close();
const { rmSync } = await import("node:fs"); const { join } = await import("node:path"); const { dataDir } = await import("../src/core/store.js");
rmSync(join(dataDir(), "sessions", id), { recursive: true, force: true }); console.log("removed test session", id);
process.exit(0);
