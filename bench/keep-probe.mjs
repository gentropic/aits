// Probe for keeping machines (D): the process list of a fresh machine, the cost of listing it, and whether a `&` process
// survives its call. node bench/keep-probe.mjs <snapshot>
import { ensureJSPI } from "../src/jspi.js";
await ensureJSPI();
const { createKernel, fetchDistro, decodeSnapshot, directBackend, policyBackend } = await import("unkernel");
const net = policyBackend(directBackend(), () => false, { connectByName: true });
const { readFileSync } = await import("node:fs");
const snap = decodeSnapshot(readFileSync(process.argv[2]));
const distro = await fetchDistro("alpine");
const vm = await createKernel({ distro, net, memoryMiB: 1536, restore: snap });
const ps = async () => { const t = performance.now(); const r = await vm.exec("/bin/ps", ["-o", "pid,ppid,stat,args"]); return [Math.round(performance.now() - t), r.stdout.trim()]; };
console.log("fresh:", await ps());
const t = performance.now();
const r = await vm.exec("/usr/bin/timeout", ["30", "/bin/bash", "-c", "python3 -m http.server 8000 >/tmp/s.log 2>&1 & echo started $!"], {});
console.log("bg call:", r.exitCode, r.stdout.trim(), Math.round(performance.now() - t), "ms");
await new Promise((res) => setTimeout(res, 1500));
console.log("after:", await ps());
for (let i = 0; i < 20; i++) {
  const c = await vm.exec("/bin/sh", ["-c", "python3 -c \"import urllib.request as u; print(u.urlopen('http://127.0.0.1:8000/').read()[:60])\" 2>&1 | tail -1"], {});
  console.log(`query ${i}:`, c.stdout.trim().slice(0, 120));
  if (c.stdout.includes("b'")) break;
  await new Promise((res) => setTimeout(res, 2000));
}
console.log("server log:", (await vm.exec("/bin/cat", ["/tmp/s.log"])).stdout.slice(0, 300));
console.log("ps timing:", (await ps())[0], "ms");
vm.stop(); process.exit(0);
