// Feasibility probe (not a feature): can a headless Chromium run inside the unkernel sandbox?
// Builds a throwaway snapshot with Alpine's chromium in its own cache dir (never the shared ~/.cache/aits), then:
// starts it, screenshots a small canvas page twice, dumps the DOM, and samples the machine's memory meanwhile.
//   node bench/browser-probe.mjs [memoryMiB=1536] [more memory sizes to try...]      results: printed as JSON
// Findings (docs/browser-probe.md): it takes 3072 (the install doesn't fit in 1536 or 2048: the root disk is memory).
// The cache dir: $AITS_PROBE_CACHE, default <tmp>/aits-browser-probe (delete it afterwards: a snapshot is ~1 GB).
import { mkdirSync, existsSync, statSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
process.env.AITS_CACHE = process.env.AITS_PROBE_CACHE || join(tmpdir(), "aits-browser-probe");
mkdirSync(process.env.AITS_CACHE, { recursive: true });
const { ensureJSPI } = await import("../src/index.js");
await ensureJSPI();
const { prepare, open, cacheDir } = await import("../src/sandbox/unkernel.js");

const PAGE = `<!doctype html><meta charset="utf-8"><title>probe</title>
<body style="margin:0;background:#fff"><h1 id="h">hello from the sandbox</h1><canvas id="c" width="400" height="200"></canvas>
<script>
const c = document.getElementById("c").getContext("2d");
c.fillStyle = "#1e90ff"; c.fillRect(20, 20, 160, 120); c.fillStyle = "#e33"; c.beginPath(); c.arc(300, 100, 60, 0, 7); c.fill();
console.log("probe: canvas drawn", 6 * 7);
document.getElementById("h").textContent += " (script ran)";
</script>`;
// /tmp and /work are host-backed (unkernel mounts): a Unix socket can't be bound there ("Not supported (95)", the first
// run), so the profile and Chromium's temp files go on the guest's own root file system (/run/aits: the one place there the user may write)
const FLAGS = "--headless=new --no-sandbox --disable-gpu --disable-dev-shm-usage --no-first-run --no-zygote --window-size=800,600 --user-data-dir=/run/aits/chrome/profile";
const ENV = "mkdir -p /run/aits/chrome && export TMPDIR=/run/aits/chrome XDG_RUNTIME_DIR=/run/aits/chrome HOME=/run/aits/chrome;";

async function probe(memoryMiB) {
  const name = `probe-chromium-${memoryMiB}`, res = { memoryMiB, name };
  const t0 = Date.now();
  try { await prepare({ name, extra: ["chromium", "font-dejavu"], memoryMiB, log: (m) => console.error(`[${memoryMiB}] ${m}`) }); }
  catch (e) { res.build = { ok: false, error: String(e.message || e).slice(0, 2000), s: (Date.now() - t0) / 1000 }; return res; }
  const snap = join(cacheDir(), `${name}.snap`);
  res.build = { ok: true, s: (Date.now() - t0) / 1000, snapshotMB: Math.round(statSync(snap).size / 2 ** 20) };
  const box = await open({ name, memoryMiB, files: { "test.html": PAGE } });
  const sh = async (code, timeoutS = 600) => { const t = performance.now(); const r = await box.run(code, "sh", { timeoutS }); return { exit: r.exitCode, s: +((performance.now() - t) / 1000).toFixed(1), out: r.full.slice(-3000) }; };
  try {
    res.version = await sh("chromium --version 2>&1 || chromium-browser --version 2>&1; uname -m");
    res.installed = await sh("apk info -s chromium 2>/dev/null | tail -2; du -sh /usr/lib/chromium 2>/dev/null");
    // memory: MemAvailable sampled every 0.5 s while the browser runs (the root disk lives in the machine's memory too)
    const sample = `${ENV} rm -f /tmp/mem.log /tmp/mem.stop; (while [ ! -e /tmp/mem.stop ]; do awk '/MemAvailable/{print $2}' /proc/meminfo >> /tmp/mem.log; sleep 0.5; done) & S=$!; `;
    const stop = "; touch /tmp/mem.stop; wait $S; echo; echo min_available_kB=$(sort -n /tmp/mem.log | head -1) total_kB=$(awk '/MemTotal/{print $2}' /proc/meminfo)";
    res.shot1 = await sh(`${sample} timeout 500 chromium ${FLAGS} --enable-logging=stderr --v=0 --screenshot=/work/shot.png file:///work/test.html 2>&1 | tail -40; echo exit=$? ${stop}; ls -l /work/shot.png 2>&1`);
    res.shot2 = await sh(`${sample} timeout 500 chromium ${FLAGS} --screenshot=/work/shot2.png file:///work/test.html 2>&1 | tail -20; echo exit=$? ${stop}; ls -l /work/shot2.png 2>&1`);
    res.dom = await sh(`${ENV} timeout 500 chromium ${FLAGS} --dump-dom file:///work/test.html 2>&1 | tail -15`);
    res.png = await sh("python3 -c \"from PIL import Image; im=Image.open('/work/shot.png'); print(im.size, im.getpixel((100,100)), im.getpixel((300,140)))\" 2>&1");
  } finally { await box.close(); }
  res.hostRssMB = Math.round(process.memoryUsage().rss / 2 ** 20);
  return res;
}

const sizes = process.argv.slice(2).map(Number).filter(Boolean);
const results = [];
for (const m of sizes.length ? sizes : [1536]) {
  const r = await probe(m);
  results.push(r);
  console.log(JSON.stringify(r, null, 1));
}
const base = readdirSync(cacheDir()).filter((f) => f.endsWith(".snap")).map((f) => `${f} ${Math.round(statSync(join(cacheDir(), f)).size / 2 ** 20)} MB`);
console.log(JSON.stringify({ cache: cacheDir(), snapshots: base }, null, 1));
process.exit(0);
