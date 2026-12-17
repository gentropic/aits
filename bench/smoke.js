// Smoke test for the core: a small buggy script + a check. Prints every event as one line.
//   node bench/smoke.js [worker] [coach]        e.g.  node bench/smoke.js lfm3-or qwen4
import { ensureJSPI, Session, prepareSandbox } from "../src/index.js";
await ensureJSPI();
const [worker = "lfm3-or", coach = "qwen4"] = process.argv.slice(2);
await prepareSandbox({ log: console.log });
const files = {
  "depth.py": "import math\n\ndef vertical_depth(length_m, dip_deg):\n    \"\"\"Vertical depth of a straight hole of length L dipping dip_deg below horizontal.\"\"\"\n    return length_m * math.sin(dip_deg)\n",
  "test_depth.py": "from depth import vertical_depth\nassert abs(vertical_depth(100, 90) - 100) < 1e-6, vertical_depth(100, 90)\nassert abs(vertical_depth(100, 30) - 50) < 1e-6, vertical_depth(100, 30)\nprint('ok')\n",
};
const s = await Session.create({ model: worker, coach: coach === "none" ? null : coach, files, check: "python3 test_depth.py", maxSteps: 20 });
s.on((ev) => {
  const short = (x) => (typeof x === "string" ? x.replace(/\s+/g, " ").slice(0, 160) : x);
  const { type, t, ...rest } = ev;
  console.log(`${String(t).padStart(6)} ms  ${type.padEnd(12)} ${JSON.stringify(Object.fromEntries(Object.entries(rest).map(([k, v]) => [k, short(v)])))}`);
});
const res = await s.send("test_depth.py fails. Find the bug in depth.py and fix it.");
console.log("\nRESULT", JSON.stringify(res));
await s.close();
process.exit(res.reason === "done" ? 0 : 1);
