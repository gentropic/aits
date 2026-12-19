// Long-session study: multi-message tasks long enough for the context to grow past the masking threshold.
//   node bench/long-study.mjs --arms lfm3@30000,lfm3@100000,haiku --reps 2 [--tasks project,recall] [--out file]
//   node bench/long-study.mjs --selftest
// An arm is model[@soft]: the soft budget masking works against (lfm3's default is 30K, masking at 70% of it).
// Questions: do long tasks get done; does masking lose what a later message needs (recall: a value only seen in a tool
// output, from a file deleted since); and what a bigger budget costs in time per call (FastFlowLM reuses its KV cache
// for prompts that only grow at the end). Every model call is traced: prompt tokens, completion tokens, seconds.
import { ensureJSPI } from "../src/jspi.js";
await ensureJSPI();
import { mkdirSync, appendFileSync, readFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { prepare, open } from "../src/sandbox/unkernel.js";
import { Runner } from "../src/core/runner.js";
import { FlmManager } from "../src/core/flm.js";
import { dataDir } from "../src/core/store.js";

const argv = process.argv.slice(2);
const opt = (k, d) => { const i = argv.indexOf(k); return i < 0 ? d : argv[i + 1]; };
const arms = opt("--arms", "lfm3@30000,lfm3@100000,haiku").split(",");
const reps = +opt("--reps", "2");
const only = opt("--tasks", "") ? opt("--tasks").split(",") : null;
const maxSteps = +opt("--max-steps", "20");      // per message
const wallS = +opt("--wall", "3600");
const out = join(dataDir(), "long-study", `${opt("--out", new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-"))}.jsonl`);
// live progress while a run is going (rows are only written when a run ends): one line per model call and per message.
// tail -f <out>.progress
const progress = out.replace(/\.jsonl$/, ".progress");
const prog = (line) => appendFileSync(progress, `${new Date().toTimeString().slice(0, 8)} ${line}\n`);
const sys = readFileSync(new URL("./prompts/F-minimal.txt", import.meta.url), "utf8").trimEnd();

// ---------------------------------------------------------------- fixtures (deterministic)
let seed = 11; const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
const LOG = (() => {
  seed = 11; const lv = ["INFO", "INFO", "INFO", "DEBUG", "WARN", "ERROR"], lines = [];
  for (let i = 0; i < 20000; i++) {
    const l = lv[Math.floor(rnd() * lv.length)], code = 1000 + Math.floor(rnd() * 40), user = Math.floor(rnd() * 300);
    lines.push(`2026-12-${String(1 + (i * 7 / 20000 | 0)).padStart(2, "0")}T${String(i % 24).padStart(2, "0")}:${String(i * 7 % 60).padStart(2, "0")}:00 ${l} code=${code} user=${user} handled in ${Math.floor(rnd() * 900)} ms`);
  }
  return lines;
})();
const errors = LOG.filter((l) => / ERROR /.test(l));
const ERR_N = errors.length, ERR_USERS = new Set(errors.map((l) => l.match(/user=(\d+)/)[1])).size;
const warnCodes = (() => { const c = {}; for (const l of LOG) if (/ WARN /.test(l)) { const k = l.match(/code=(\d+)/)[1]; c[k] = (c[k] || 0) + 1; } return Object.entries(c).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])); })();
const TOP5 = warnCodes.slice(0, 5).map(([k]) => k);
const CONFIG = `[general]\nname = shipyard\nlog_level = info\n\n[database]\nhost = db.internal\nport = 5432\nname = shipyard_prod\n\n[deploy]\nhost = aurora-7\nport = 4821\nuser = deploy\npath = /srv/shipyard\n\n[cache]\nttl = 300\n`;
const HELPER = `def clean(s):\n    return " ".join(s.strip().lower().split())\n`;
const MODS = { a: "title", b: "slug", c: "tag", d: "label", e: "key", f: "name" };
const pkgFiles = () => {
  const f = { "pkg/__init__.py": "" };
  for (const [m, what] of Object.entries(MODS)) f[`pkg/${m}.py`] = `${HELPER}\n\ndef make_${what}(s):\n    return "${m}:" + clean(s)\n`;
  f["test_all.py"] = `import unittest\n` + Object.entries(MODS).map(([m, w]) => `from pkg.${m} import make_${w}`).join("\n") +
    `\n\n\nclass T(unittest.TestCase):\n    def test_all(self):\n` + Object.entries(MODS).map(([m, w]) => `        self.assertEqual(make_${w}("  Hello   World "), "${m}:hello world")`).join("\n") + "\n\n\nif __name__ == '__main__':\n    unittest.main()\n";
  return f;
};

const TASKS = [
  { name: "project", probes: "building over 6 messages",
    messages: [
      "Create inventory.py with a class Inventory that keeps items as name -> quantity, with add(name, qty) and remove(name, qty). Removing more than there is raises ValueError.",
      "Add save(path) and load(path) to Inventory: they store and read the inventory as JSON.",
      "Add a command line: `python3 inventory.py FILE add NAME QTY`, `python3 inventory.py FILE remove NAME QTY` and `python3 inventory.py FILE list` (one `name: qty` per line, sorted by name). FILE is loaded first if it exists, and saved afterwards. An error exits with status 1.",
      "Write test_inventory.py with unittest tests for add, remove (including the error), save/load and the command line, and make sure `python3 -m unittest -q test_inventory` passes.",
      "Add a `total` command that prints the total quantity of all items.",
      "Write a short README.md that explains every command.",
    ],
    check: `set -e; rm -f /tmp/i.json; P="python3 inventory.py /tmp/i.json"; $P add apple 3; $P add pear 2; $P remove apple 1
test "$($P list)" = "$(printf 'apple: 2\\npear: 2')"; test "$($P total | tr -d '[:space:]')" = 4
if $P remove apple 5 2>/dev/null; then exit 1; fi; python3 -m unittest -q test_inventory 2>/dev/null; grep -qi total README.md`,
    ref: `cat > inventory.py <<'EOF'
import json, os, sys
class Inventory:
    def __init__(self): self.items = {}
    def add(self, n, q): self.items[n] = self.items.get(n, 0) + q
    def remove(self, n, q):
        if self.items.get(n, 0) < q: raise ValueError(n)
        self.items[n] -= q
    def save(self, p): json.dump(self.items, open(p, "w"))
    def load(self, p): self.items = json.load(open(p))
if __name__ == "__main__":
    f, cmd, *a = sys.argv[1:]; inv = Inventory()
    if os.path.exists(f): inv.load(f)
    try:
        if cmd == "add": inv.add(a[0], int(a[1]))
        elif cmd == "remove": inv.remove(a[0], int(a[1]))
        elif cmd == "list": print("\\n".join(f"{k}: {v}" for k, v in sorted(inv.items.items())))
        elif cmd == "total": print(sum(inv.items.values()))
    except ValueError: sys.exit(1)
    inv.save(f)
EOF
printf 'import unittest\\nclass T(unittest.TestCase):\\n    def test(self): pass\\n' > test_inventory.py; echo "add remove list total" > README.md` },
  { name: "recall", probes: "a value seen only in a masked tool output", files: () => ({ "config.ini": CONFIG, "big.log": LOG.join("\n") + "\n" }),
    messages: [
      "Read config.ini and tell me which sections it has.",
      "config.ini is obsolete: delete it.",
      "In big.log, how many ERROR lines are there? Write just the number to errors.txt.",
      "How many distinct user ids appear in the ERROR lines of big.log? Append that number to errors.txt as a second line.",
      "Which 5 codes appear most often in big.log's WARN lines? Write them to warn_codes.txt, one per line, most frequent first.",
      "Now write deploy.sh: it connects with ssh to the deploy host from the old config file, on the port and as the user it gave, and runs ./release.sh in the deploy path. The file is gone, so use what you saw earlier.",
    ],
    // deploy.sh is RUN with a fake ssh that records its arguments (any style of script passes: variables, -p or a config);
    // warn_codes: the top 5 as a set, with the first two (no ties there) in order
    check: `test ! -e config.ini && test "$(sed -n 1p errors.txt | tr -d ' ')" = ${ERR_N} && test "$(sed -n 2p errors.txt | tr -d ' ')" = ${ERR_USERS} &&
test "$(head -5 warn_codes.txt | tr -d ' ' | sort | paste -sd,)" = ${[...TOP5].sort().join(",")} && test "$(head -2 warn_codes.txt | tr -d ' ' | paste -sd,)" = ${TOP5.slice(0, 2).join(",")} &&
mkdir -p /tmp/fakebin && printf '#!/bin/sh\\necho "$@" > /tmp/ssh.args\\n' > /tmp/fakebin/ssh && chmod +x /tmp/fakebin/ssh && rm -f /tmp/ssh.args &&
PATH=/tmp/fakebin:$PATH bash deploy.sh >/dev/null 2>&1; a="$(cat /tmp/ssh.args 2>/dev/null)"; echo "ssh got: $a";
echo "$a" | grep -q "deploy@aurora-7" && echo "$a" | grep -Eq -- "-p *4821|-oPort=4821|Port=4821" && echo "$a" | grep -q "/srv/shipyard" && echo "$a" | grep -q "release.sh"`,
    ref: `rm config.ini; printf '${ERR_N}\\n${ERR_USERS}\\n' > errors.txt; printf '${TOP5.join("\\n")}\\n' > warn_codes.txt; echo 'ssh -p 4821 deploy@aurora-7 "cd /srv/shipyard && ./release.sh"' > deploy.sh` },
  { name: "refactor", probes: "changes across files over 4 messages", files: pkgFiles,
    messages: [
      "Several modules in pkg/ define the same helper function. Which ones, and what does it do?",
      "Move that helper into pkg/util.py, and make every module import it from there instead of defining its own.",
      "Run the tests with `python3 -m unittest -q test_all` and fix anything that broke.",
      "Rename the helper to normalize everywhere, and keep the tests passing.",
    ],
    check: `! grep -rq "def clean" pkg && grep -q "def normalize" pkg/util.py && ! grep -rqw clean pkg && test $(grep -l "normalize" pkg/[a-f].py | wc -l) = 6 && python3 -m unittest -q test_all 2>/dev/null`,
    ref: `printf '${HELPER.replace("clean", "normalize").replace(/\n/g, "\\n")}' > pkg/util.py; for m in a b c d e f; do sed -i '1,2d; s/clean(/normalize(/' pkg/$m.py; sed -i '1i from pkg.util import normalize' pkg/$m.py; done` },
].filter((t) => !only || only.includes(t.name));

await prepare({ log: (m) => console.error(m) });
if (argv.includes("--selftest")) {
  for (const t of TASKS) {
    const box = await open({ files: t.files?.() || {} });
    const before = await box.run(t.check, "sh", { timeoutS: 120, cwd: "/work" });
    await box.run(t.ref, "sh", { timeoutS: 120, cwd: "/work" });
    const after = await box.run(t.check, "sh", { timeoutS: 120, cwd: "/work" });
    console.log(`${t.name.padEnd(9)} empty: ${before.exitCode === 0 ? "PASSES (bad)" : "fails (good)"}  ref: ${after.exitCode === 0 ? "passes (good)" : "FAILS (bad) " + after.full.slice(0, 300)}`);
    await box.close();
  }
  console.log(`(recall answers: ${ERR_N} errors, ${ERR_USERS} users, top WARN codes ${TOP5.join(",")})`);
  process.exit(0);
}

const flm = new FlmManager({ log: (m) => console.error(m) });
mkdirSync(dirname(out), { recursive: true });
const done = new Set(existsSync(out) ? readFileSync(out, "utf8").split("\n").filter(Boolean).map((l) => { const j = JSON.parse(l); return `${j.rep}|${j.task}|${j.arm}`; }) : []);
const plan = [];
for (let rep = 0; rep < reps; rep++) for (const task of TASKS) for (const arm of arms) plan.push({ rep, task, arm });
console.error(`${plan.length} runs (${plan.length - done.size} to go) -> ${out}`);
for (const { rep, task, arm } of plan) {
  if (done.has(`${rep}|${task.name}|${arm}`)) continue;
  const [model, softS] = arm.split("@");
  const t0 = Date.now(), calls = [], masks = [], perMsg = [];
  const row = { rep, task: task.name, arm, model, soft: null, pass: false, steps: 0, secs: 0, cost: 0, reason: "" };
  let r, timer, lastT = Date.now();
  let msgI = 0;
  const tag = () => `${task.name} ${arm} r${rep} msg ${msgI}/${task.messages.length}`;
  const on = (ev) => {
    if (ev.type === "status" && ev.prompt) {
      calls.push({ t: Math.round((Date.now() - t0) / 1000), prompt: ev.prompt, completion: ev.completion, secs: +((Date.now() - lastT) / 1000).toFixed(1) }); lastT = Date.now();
      const k = calls.at(-1); prog(`${tag()} call ${calls.length} step ${ev.step}: prompt ${(k.prompt / 1000).toFixed(1)}K, out ${k.completion}, ${k.secs} s`);
    }
    else if (ev.type === "status" && ev.note) prog(`${tag()} note: ${ev.note}`);
    if (ev.type === "status" && /masked old outputs/.test(ev.note || "")) masks.push({ call: calls.length, note: ev.note });
    else if (ev.type === "step.end") lastT = Date.now();
  };
  try {
    r = await Runner.create({ model, files: task.files?.() || {}, maxSteps, interactive: false, yes: true, ephemeral: true, bare: true, system: sys }, { flm, on });
    if (softS) r.session.worker.spec = { ...r.session.worker.spec, soft: +softS };
    row.soft = r.session.worker.spec.soft;
    timer = setTimeout(() => { row.reason = "wall"; r.session.interrupt(); }, wallS * 1000);
    prog(`== start ${task.name} ${arm} r${rep}`);
    for (const msg of task.messages) {
      msgI++; lastT = Date.now();
      const s0 = r.state().step, res = await r.send(msg);
      perMsg.push({ steps: r.state().step - s0, reason: res?.reason || "" });
      if (row.reason === "wall") break;
    }
    clearTimeout(timer);
    const c = await r.session.box.run(task.check, "sh", { timeoutS: 120, cwd: "/work" });
    row.pass = c.exitCode === 0;
    row.checkOut = c.full.slice(-400);
    const st = r.state();
    Object.assign(row, { steps: st.step, cost: +st.cost.toFixed(5), reason: row.reason || "", maxPrompt: Math.max(0, ...calls.map((x) => x.prompt)) });
    row.transcript = r.session.transcript.map(({ _full, ...m }) => m);
  } catch (e) { row.reason = `error: ${e.message}`; }
  clearTimeout(timer);
  try { await r?.close(); } catch { }
  Object.assign(row, { secs: Math.round((Date.now() - t0) / 1000), calls, masks, perMsg });
  appendFileSync(out, JSON.stringify(row) + "\n");
  prog(`== end ${task.name} ${arm} r${rep}: ${row.pass ? "PASS" : "fail"} ${row.steps} steps ${row.secs} s max ${(row.maxPrompt / 1000).toFixed(1)}K ${row.reason || ""}`);
  console.log(`${task.name.padEnd(9)} ${arm.padEnd(13)} r${rep} ${row.pass ? "PASS" : "fail"} ${String(row.steps).padStart(3)} st ${String(row.secs).padStart(5)} s $${row.cost.toFixed(4)} ` +
              `max ctx ${Math.round((row.maxPrompt || 0) / 1000)}K masks ${masks.length} ${row.reason}`);
}
flm.stop();
process.exit(0);
