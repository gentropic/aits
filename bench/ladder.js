// The ladder: replay saved tasks (from /save-task) against several worker+coach arms and compare.
//   node bench/ladder.js [--arms lfm3,lfm3+haiku,haiku] [--max-steps 40] [task names...]
// Each run starts from the task's files in a scratch sandbox, sends the person's messages in order, then runs the task's
// check (if it has one) from /work: pass = exit 0. Runs are plain and unsaved (no sessions, no memory), under the
// daily paid cap like any run. Results: a table here and ~/.local/share/aits/ladder/<time>.json.
import { ensureJSPI } from "../src/jspi.js";
await ensureJSPI();
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadTasks, taskFiles } from "../src/core/tasks.js";
import { Runner } from "../src/core/runner.js";
import { FlmManager } from "../src/core/flm.js";
import { prepare } from "../src/sandbox/unkernel.js";
import { dataDir } from "../src/core/store.js";

const argv = process.argv.slice(2);
const opt = (k, d) => { const i = argv.indexOf(k); if (i < 0) return d; const v = argv[i + 1]; argv.splice(i, 2); return v; };
const arms = opt("--arms", "lfm3,lfm3+haiku,haiku").split(",").map((a) => { const [model, coach] = a.split("+"); return { label: a, model, coach: coach || null }; });
const maxSteps = +opt("--max-steps", "40");
const tasks = loadTasks(argv);
if (!tasks.length) { console.error("no saved tasks (save one in the TUI with /save-task)"); process.exit(1); }

await prepare({ log: (m) => console.error(m) });
const flm = new FlmManager({ log: (m) => console.error(m) });
const results = [];
for (const task of tasks) {
  for (const arm of arms) {
    const t0 = Date.now();
    let row = { task: task.name, arm: arm.label, pass: null, steps: 0, cost: 0, secs: 0, reason: "" };
    try {
      const r = await Runner.create({ model: arm.model, coach: arm.coach, files: taskFiles(task), check: task.check || undefined,
                                      maxSteps, interactive: false, ephemeral: true }, { flm });
      let res = null;
      for (const msg of task.messages) res = await r.send(msg);
      if (task.check) { const c = await r.session.box.run(task.check, "sh", { timeoutS: 300, cwd: "/work" }); row.pass = c.exitCode === 0; }
      const st = r.state();
      Object.assign(row, { steps: st.step, cost: +st.cost.toFixed(5), reason: res?.reason || "" });
      await r.close();
    } catch (e) { row.reason = `error: ${e.message}`; }
    row.secs = Math.round((Date.now() - t0) / 1000);
    results.push(row);
    console.log(`${row.task.padEnd(32)} ${row.arm.padEnd(14)} ${row.pass === null ? "  -  " : row.pass ? " PASS" : " fail"}  ${String(row.steps).padStart(3)} steps  $${row.cost.toFixed(4)}  ${String(row.secs).padStart(4)} s  ${row.reason}`);
  }
}
flm.stop();
const dir = join(dataDir(), "ladder"); mkdirSync(dir, { recursive: true });
const file = join(dir, `${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
writeFileSync(file, JSON.stringify({ arms: arms.map((a) => a.label), results }, null, 1));
console.log(`\n${results.filter((r) => r.pass).length}/${results.filter((r) => r.pass !== null).length} passed (tasks with a check) · saved ${file}`);
process.exit(0);
