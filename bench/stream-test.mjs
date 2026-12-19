// Live output: chunks arrive while a run is going (sh and py), and the result still has everything.
// node bench/stream-test.mjs
import { ensureJSPI } from "../src/jspi.js";
await ensureJSPI();
const { open } = await import("../src/sandbox/unkernel.js");
const box = await open();
for (const [lang, code] of [["sh", "for i in 1 2 3 4; do echo line $i; sleep 1; done; echo oops >&2"],
                            ["py", "import time\nfor i in range(4):\n    print('py line', i, flush=True); time.sleep(1)"]]) {
  const t0 = performance.now(), got = [];
  const r = await box.run(code, lang, { onOutput: (t) => got.push([Math.round(performance.now() - t0), JSON.stringify(t)]) });
  console.log(`${lang}: exit ${r.exitCode}, ${Math.round(r.ms)} ms, chunks:`, got.map(([ms, t]) => `${ms}ms ${t}`).join(" | "));
  console.log("  full:", JSON.stringify(r.full));
}
await box.close(); process.exit(0);
