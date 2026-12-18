// A server started with plain & (its output on the call's own stdout), then curl to it from the next calls: the case
// that broke LFM3's serve runs (EPIPE on the closed pipe made http.server drop requests). node bench/local-http-probe.mjs
import { ensureJSPI } from "../src/jspi.js";
await ensureJSPI();
const { open } = await import("../src/sandbox/unkernel.js");
const box = await open({ files: { "hello.txt": "hi\n" } });
const show = async (c) => { const r = await box.run(c); console.log("$", c, `-> exit ${r.exitCode}\n`, r.full.trim().slice(0, 300)); };
await show("python3 -m http.server 8000 --directory /work &");
await show("sleep 3; curl -s http://localhost:8000/hello.txt -o /work/got.txt; cat /work/got.txt");
await show("curl -s http://localhost:8000/hello.txt");
await show("echo out; echo err >&2; exit 3");
await show("sleep 5");   // timeout path keeps its output
const t = await box.run("echo before; sleep 10", "sh", { timeoutS: 2 }); console.log("timeout:", t.exitCode, t.timedOut, JSON.stringify(t.full));
await box.close(); process.exit(0);
