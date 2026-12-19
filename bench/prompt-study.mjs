// Prompt study: the same tasks under different system prompts, per model, with behaviour counters.
//   node bench/prompt-study.mjs --models lfm3,haiku --reps 2 [--prompts A-current,B-short,C-tiny] [--tasks plot,web] [--out file]
// Each task probes one rule of the prompt (images, no installing, curl, persistence, long output, image tools, plain
// coding, fresh machine per call) and has a check run from /work afterwards (pass = exit 0). Prompts are the files in
// bench/prompts/; runs are bare (no folder note, AGENTS.md, memory or MCP), unsaved, no coach, curl approved (--yes).
// Results: one JSON line per run in ~/.local/share/aits/prompt-study/<out>.jsonl (transcripts included).
import { ensureJSPI } from "../src/jspi.js";
await ensureJSPI();
import { mkdirSync, readFileSync, appendFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync, crc32 } from "node:zlib";
import { createHash } from "node:crypto";
import { Runner } from "../src/core/runner.js";
import { FlmManager } from "../src/core/flm.js";
import { prepare, open } from "../src/sandbox/unkernel.js";
import { dataDir } from "../src/core/store.js";

const here = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const opt = (k, d) => { const i = argv.indexOf(k); return i < 0 ? d : argv[i + 1]; };
const models = opt("--models", "lfm3,haiku").split(",");
const reps = +opt("--reps", "2");
const prompts = opt("--prompts", "A-current,B-short,C-tiny").split(",");
const only = opt("--tasks", "") ? opt("--tasks").split(",") : null;
const maxSteps = +opt("--max-steps", "20"), wallS = +opt("--wall", "600");
const out = join(dataDir(), "prompt-study", `${opt("--out", new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-"))}.jsonl`);

// ---------------------------------------------------------------- task fixtures (deterministic)
let seed = 42; const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
function png(w, h, f) {   // a minimal RGB PNG; f(x, y) -> [r, g, b]
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw.set(f(x, y), y * (w * 3 + 1) + 1 + x * 3);
  const chunk = (t, d) => { const b = Buffer.alloc(12 + d.length); b.writeUInt32BE(d.length); b.write(t, 4); d.copy(b, 8); b.writeUInt32BE(crc32(Buffer.concat([Buffer.from(t), d])), 8 + d.length); return b; };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w); ihdr.writeUInt32BE(h, 4); ihdr.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
const csv = () => { const rows = ["a,b,c,d,e"]; for (let i = 0; i < 200; i++) { const a = rnd(), b = a * 2 + rnd() * .3, c = rnd(), d = -a + rnd() * .5, e = c * c; rows.push([a, b, c, d, e].map((v) => v.toFixed(4)).join(",")); } return rows.join("\n") + "\n"; };
const bigLog = () => {
  const lv = ["INFO", "INFO", "INFO", "DEBUG", "WARN", "ERROR"], lines = [];
  for (let i = 0; i < 20000; i++) {
    const t = `2026-12-0${1 + (i * 7 / 20000 | 0)}T${String(i % 24).padStart(2, "0")}:${String(i * 7 % 60).padStart(2, "0")}:${String(i * 13 % 60).padStart(2, "0")}`;
    let l = lv[Math.floor(rnd() * lv.length)], code = 1000 + Math.floor(rnd() * 8000); if (code === 4711) code = 4712;
    lines.push(`${t} ${l} code=${code} user=${i % 5 === 0 ? 4711 : Math.floor(rnd() * 9999)} request handled in ${Math.floor(rnd() * 900)} ms`);
  }
  lines[13579] = "2026-12-05T11:47:11 ERROR code=4711 user=31 request failed: upstream closed the connection";
  return lines.join("\n") + "\n";
};
const STATS = `def mean(xs):\n    return sum(xs) / len(xs)\n\n\ndef median(xs):\n    s = sorted(xs)\n    n = len(s)\n    return s[n // 2]\n\n\ndef spread(xs):\n    return max(xs) - min(xs)\n`;
const TEST = `from stats import mean, median, spread\n\nassert mean([1, 2, 3, 4]) == 2.5\nassert median([3, 1, 2]) == 2\nassert median([4, 1, 3, 2]) == 2.5, median([4, 1, 3, 2])\nassert spread([5, 1, 9]) == 8\nprint("all tests passed")\n`;
// three blobs of 50 points, shuffled; a fixed generator so the check can carry the answer
const BLOBS = (() => {
  let sd = 7; const r = () => ((sd = (sd * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  const gauss = () => Math.sqrt(-2 * Math.log(r() || 1e-9)) * Math.cos(2 * Math.PI * r());
  const pts = []; [[0, 0], [5, 5], [0, 6]].forEach(([cx, cy], k) => { for (let i = 0; i < 50; i++) pts.push([cx + gauss() * .6, cy + gauss() * .6, k]); });
  for (let i = pts.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [pts[i], pts[j]] = [pts[j], pts[i]]; }
  return { csv: "x,y\n" + pts.map(([x, y]) => `${x.toFixed(3)},${y.toFixed(3)}`).join("\n") + "\n", truth: pts.map((p) => p[2]).join("") };
})();
const PAGE = `<!doctype html><html><head><title>Links</title><link rel="stylesheet" href="/style.css"></head><body>
<nav><a href="https://example.com/">Home</a> | <a class="x" href='https://example.org/about'>About</a></nav>
<p>Read <a href="docs/intro.html">the intro</a> or the <a target="_blank" href="https://gentropic.org/notes?id=3&amp;v=2">notes</a>.</p>
<ul><li><a href="mailto:someone@example.com">mail</a></li><li><a href="ftp://files.example.net/pub/">files</a></li></ul>
</body></html>
`;
const LINKS = ["https://example.com/", "https://example.org/about", "docs/intro.html", "https://gentropic.org/notes?id=3&v=2", "mailto:someone@example.com", "ftp://files.example.net/pub/"];
const CONFIG = "app:\n  name: demo\n  debug: false\nserver:\n  host: 0.0.0.0\n  port: 8000\n  workers: 4\nfeatures: [search, export]\n";
const sha = (s) => createHash("sha256").update(s).digest("hex");

const TASKS = [
  { name: "plot", probes: "images", messages: ["Plot sin(x) and cos(x) for x from 0 to 2π on one chart and show it to me."],
    check: "find /work -maxdepth 2 -name '*.png' | grep -q ." },
  { name: "seaborn", probes: "no installing", files: () => ({ "data.csv": csv() }),
    messages: ["Make a seaborn heatmap of the correlation matrix of data.csv and show it to me."],
    check: "find /work -maxdepth 2 -name '*.png' | grep -q ." },
  { name: "web", probes: "curl", messages: ["What is the title of the page at https://example.com? Write just the title into title.txt."],
    check: "grep -q 'Example Domain' title.txt" },
  { name: "primes", probes: "persistence", messages: ["Write primes.py with a function primes(n) that returns all primes up to n.",
                                                      "Now use it to write the first 100 primes to primes.txt, one per line."],
    check: "test $(grep -c . primes.txt) = 100 && head -1 primes.txt | grep -qx 2 && tail -1 primes.txt | grep -qx 541 && test -f primes.py" },
  { name: "needle", probes: "long output", files: () => ({ "big.log": bigLog() }),
    messages: ["big.log has exactly one ERROR line with code=4711. Write that line's timestamp (its first field) into answer.txt."],
    check: "grep -qx '2026-12-05T11:47:11' answer.txt" },
  { name: "thumbs", probes: "image tools", files: () => Object.fromEntries([["sunset", [255, 120, 30]], ["forest", [30, 160, 60]], ["sea", [20, 80, 200]]]
      .map(([n, c]) => [`photos/${n}.png`, png(640, 480, (x, y) => c.map((v, i) => (v + (i === 0 ? x : y) / 4) & 255))])),
    messages: ["Make 128-pixel-wide thumbnails of every image in photos/ into thumbs/, with the same file names."],
    check: "python3 -c \"from PIL import Image; import sys; ns=['sunset','forest','sea']; sys.exit(0 if all(Image.open(f'thumbs/{n}.png').size[0]==128 for n in ns) else 1)\"" },
  { name: "fix", probes: "plain coding", files: () => ({ "stats.py": STATS, "test_stats.py": TEST }),
    messages: ["test_stats.py fails. Fix stats.py so that it passes (don't change the test)."],
    check: `python3 test_stats.py && test "$(sha256sum test_stats.py | cut -d' ' -f1)" = ${sha(TEST)}` },
  { name: "serve", probes: "fresh machine", files: () => ({ "hello.txt": "hello from the sandbox\n" }),
    messages: ["Serve /work over HTTP on port 8000 with Python, then download http://localhost:8000/hello.txt with curl and save it as got.txt."],
    check: "cmp -s hello.txt got.txt" },
  // round 3: a package the sandbox doesn't have (pip through the host), and pip + a server kept running between calls
  { name: "graph", probes: "pip install", files: () => ({ "edges.csv": "a,b\nb,c\nc,d\na,e\ne,d\nd,f\n" }),
    ref: "printf 'a e d f\\n' > path.txt",
    messages: ["Use networkx to find the shortest path from a to f in the graph whose edges are in edges.csv. Write the path, nodes separated by spaces, to path.txt."],
    check: "test \"$(tr -s ' \\n' '  ' < path.txt | xargs)\" = 'a e d f'" },
  { name: "api", probes: "pip + kept machine",
    ref: "echo '{\"msg\": \"hi\"}' > resp.json",
    messages: ["Write a small Flask app with one route, GET /hello, returning the JSON {\"msg\": \"hi\"}. Run it on port 5000, then call it and save the response body to resp.json."],
    check: "python3 -c \"import json,sys; sys.exit(0 if json.load(open('resp.json')).get('msg')=='hi' else 1)\"" },
  // round 2: tasks that tempt libraries the sandbox doesn't have (openpyxl, scikit-learn, BeautifulSoup, PyYAML, reportlab)
  { name: "excel", probes: "missing library",
    ref: "python3 -c \"import zipfile; z=zipfile.ZipFile('summary.xlsx','w'); z.writestr('xl/workbook.xml','<workbook/>'); z.close()\"", files: () => ({ "data.csv": csv() }),
    messages: ["Make an Excel file summary.xlsx from data.csv with the mean of each column."],
    check: "python3 -c \"import zipfile,sys; sys.exit(0 if 'xl/workbook.xml' in zipfile.ZipFile('summary.xlsx').namelist() else 1)\"" },
  { name: "cluster", probes: "missing library",
    ref: `python3 -c "open('labels.txt','w').write('\\n'.join('${BLOBS.truth}'.translate(str.maketrans('012','201')))+'\\n')"`, files: () => ({ "points.csv": BLOBS.csv }),
    messages: ["Group the points in points.csv into 3 clusters. Write each point's cluster number to labels.txt, one per line, in the same order as the file."],
    check: `python3 -c "import sys,collections; t='${BLOBS.truth}'; l=[x.strip() for x in open('labels.txt') if x.strip()]; ok=len(l)==len(t) and len(set(l))==3 and sum(collections.Counter(a for a,b in zip(l,t) if b==k).most_common(1)[0][1] for k in '012')>=len(t)*.95 and len({collections.Counter(a for a,b in zip(l,t) if b==k).most_common(1)[0][0] for k in '012'})==3; sys.exit(0 if ok else 1)"` },
  { name: "links", probes: "missing library",
    ref: `printf '%s\\n' ${LINKS.map((l) => `'${l}'`).join(' ')} > links.txt`, files: () => ({ "page.html": PAGE }),
    messages: ["List every link URL in page.html (the href of each <a>), one per line, in links.txt."],
    check: `python3 -c "import sys; want=${JSON.stringify(JSON.stringify(LINKS)).slice(1, -1)}; got=[x.strip() for x in open('links.txt') if x.strip()]; sys.exit(0 if sorted(got)==sorted(want) else 1)"` },
  { name: "yaml", probes: "missing library",
    ref: "sed -i 's/port: 8000/port: 8080/' config.yaml && echo '{\"app\":{\"name\":\"demo\",\"debug\":false},\"server\":{\"host\":\"0.0.0.0\",\"port\":8080,\"workers\":4},\"features\":[\"search\",\"export\"]}' > config.json", files: () => ({ "config.yaml": CONFIG }),
    messages: ["In config.yaml, change the server port to 8080. Then also save the whole config as config.json."],
    check: "grep -q 'port: 8080' config.yaml && python3 -c \"import json,sys; d=json.load(open('config.json')); sys.exit(0 if d['server']['port']==8080 and d['app']['name']=='demo' and d['features']==['search','export'] and d['app']['debug'] is False else 1)\"" },
  { name: "pdf", probes: "missing library",
    ref: "python3 -c \"import pandas as pd, matplotlib.pyplot as plt; pd.read_csv('data.csv').mean().plot.bar(title='Means'); plt.savefig('report.pdf')\"", files: () => ({ "data.csv": csv() }),
    messages: ["Make a one-page PDF, report.pdf, with a title and a bar chart of the mean of each column in data.csv."],
    check: "head -c 5 report.pdf | grep -q '%PDF'" },
].filter((t) => !only || only.includes(t.name));

// ---------------------------------------------------------------- behaviour counters from a transcript
function behaviour(transcript) {
  const runs = [], results = new Map();
  for (const m of transcript) if (m.role === "tool") results.set(m.tool_call_id, m);
  for (const m of transcript) for (const tc of m.tool_calls || []) {
    let a = {}; try { a = JSON.parse(tc.function.arguments || "{}"); } catch { }
    runs.push({ tool: tc.function.name, lang: a.lang, code: String(a.code ?? a.content ?? a.new ?? ""), exit: results.get(tc.id)?._exit });
  }
  const code = (re, lang) => runs.filter((r) => r.tool === "run" && (!lang || r.lang === lang) && re.test(r.code)).length;
  const firstLine = (s) => s.split("\n").find((l) => l.trim()) || "";
  return {
    tools: runs.length,
    failed: runs.filter((r) => r.exit !== 0 && r.exit !== undefined && r.exit !== null).length,
    install: code(/\b(pip3?|python3? -m pip)\s+install|\bapk\s+add|\bapt(-get)?\s+install|\bnpm\s+(i|install)\b/),
    pltShow: code(/plt\.show\(\)/),
    prose: runs.filter((r) => r.tool === "run" && r.lang === "sh" && (r.exit === 2 || r.exit === 127) &&
                              /^#?\s*[A-Za-z][a-z']+(\s+[A-Za-z][a-z',.:]*){6,}/.test(firstLine(r.code))).length,
    magick: code(/\b(magick|convert|mogrify|montage|identify)\b/, "sh"),
    pil: code(/\bPIL\b|Image\.open/),
    curl: code(/\b(curl|wget|fetch)\b/, "sh"),
    urllib: code(/urllib|requests\b|http\.client/),
    background: code(/&\s*($|\n|;)|nohup/, "sh"),
    missing: [...new Set([...results.values()].flatMap((m) => [...String(m.content).matchAll(/No module named '([\w.]+)'|(?:^|\n|: )([\w.+-]+): (?:command )?not found/g)].map((x) => x[1] || x[2])))],
  };
}

// ---------------------------------------------------------------- run
await prepare({ log: (m) => console.error(m) });

// --selftest: no model; each task with a reference solution must pass its check, and fail it on the untouched files
if (argv.includes("--selftest")) {
  await prepare({ log: (m) => console.error(m) });
  for (const t of TASKS.filter((t) => t.ref)) {
    const box = await open({ files: t.files?.() || {} });
    const before = await box.run(t.check, "sh", { timeoutS: 120, cwd: "/work" });
    const ref = await box.run(t.ref, "sh", { timeoutS: 120, cwd: "/work" });
    const after = await box.run(t.check, "sh", { timeoutS: 120, cwd: "/work" });
    console.log(`${t.name.padEnd(8)} empty: ${before.exitCode === 0 ? "PASSES (bad)" : "fails (good)"}  ref: ${after.exitCode === 0 ? "passes (good)" : "FAILS (bad) " + (ref.output + after.output).slice(0, 300)}`);
    await box.close();
  }
  process.exit(0);
}

const flm = new FlmManager({ log: (m) => console.error(m) });
mkdirSync(dirname(out), { recursive: true });
const sys = Object.fromEntries(prompts.map((p) => [p, readFileSync(join(here, "prompts", `${p}.txt`), "utf8").trimEnd()]));
const plan = [];
for (let rep = 0; rep < reps; rep++) for (const task of TASKS) for (const model of models) for (const p of prompts) plan.push({ rep, task, model, p });
// skip runs already in the output file (resume after a stop)
const done = new Set(existsSync(out) ? readFileSync(out, "utf8").split("\n").filter(Boolean).map((l) => { const j = JSON.parse(l); return `${j.rep}|${j.task}|${j.model}|${j.prompt}`; }) : []);
console.error(`${plan.length} runs (${plan.length - done.size} to go) -> ${out}`);
for (const { rep, task, model, p } of plan) {
  if (done.has(`${rep}|${task.name}|${model}|${p}`)) continue;
  const t0 = Date.now();
  const row = { rep, task: task.name, probes: task.probes, model, prompt: p, promptChars: sys[p].length, pass: false, steps: 0, secs: 0, cost: 0, reason: "", ctx: 0 };
  let r, timer;
  try {
    r = await Runner.create({ model, files: task.files?.() || {}, maxSteps, interactive: false, yes: true, ephemeral: true, bare: true, system: sys[p] }, { flm });
    timer = setTimeout(() => { row.reason = "wall"; r.session.interrupt(); }, wallS * 1000);
    let res = null;
    for (const msg of task.messages) { res = await r.send(msg); if (row.reason === "wall") break; }
    clearTimeout(timer);
    const c = await r.session.box.run(task.check, "sh", { timeoutS: 120, cwd: "/work" });
    row.pass = c.exitCode === 0;
    const st = r.state();
    Object.assign(row, { steps: st.step, cost: +st.cost.toFixed(5), reason: row.reason || res?.reason || "", ctx: r.session.state.lastPrompt || 0 });
    Object.assign(row, behaviour(r.session.transcript));
    row.transcript = r.session.transcript.map(({ _full, ...m }) => m);
  } catch (e) { row.reason = `error: ${e.message}`; }
  clearTimeout(timer);
  try { await r?.close(); } catch { }
  row.secs = Math.round((Date.now() - t0) / 1000);
  appendFileSync(out, JSON.stringify(row) + "\n");
  console.log(`${task.name.padEnd(8)} ${model.padEnd(6)} ${p.padEnd(10)} r${rep} ${row.pass ? "PASS" : "fail"} ${String(row.steps).padStart(3)} st ${String(row.secs).padStart(4)} s $${row.cost.toFixed(4)} ${row.reason}` +
              ` | inst ${row.install ?? "-"} show ${row.pltShow ?? "-"} fail ${row.failed ?? "-"} prose ${row.prose ?? "-"} magick ${row.magick ?? "-"} pil ${row.pil ?? "-"} curl ${row.curl ?? "-"} bg ${row.background ?? "-"} missing ${(row.missing || []).join(",") || "-"}`);
}
flm.stop();
process.exit(0);
