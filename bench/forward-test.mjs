// /forward end to end: a server in a kept machine, reached from the host through box.forward. node bench/forward-test.mjs
import { ensureJSPI } from "../src/jspi.js";
await ensureJSPI();
const { open } = await import("../src/sandbox/unkernel.js");
const box = await open({ files: { "hello.txt": "hello from the sandbox\n" } });
console.log("before:", await box.listening(), await box.forward(8000).catch((e) => e.message));
await box.run("cd /work && python3 -m http.server 8000 > /tmp/s.log 2>&1 &");
let ports = [];
for (let i = 0; i < 30 && !ports.length; i++) { ports = await box.listening(); if (!ports.length) await new Promise((r) => setTimeout(r, 500)); }
console.log("listening:", ports);
const f = await box.forward(8000);
console.log("forward:", f, "list:", box.forwards());
const t = performance.now();
const r = await fetch(f.url + "hello.txt");
console.log("host fetch:", r.status, JSON.stringify(await r.text()), Math.round(performance.now() - t), "ms");
const big = await fetch(f.url); console.log("index bytes:", (await big.text()).length);
// several at once
const many = await Promise.all([1, 2, 3, 4, 5].map(() => fetch(f.url + "hello.txt").then((x) => x.status)));
console.log("5 parallel:", many);
await box.run("pkill -f http.server; sleep 1");
console.log("after stop: kept", box.kept, "forwards", box.forwards());
const gone = await fetch(f.url).then((x) => x.status, (e) => `refused (${e.cause?.code || e.message})`);
console.log("door after stop:", gone);
await box.close(); process.exit(0);
