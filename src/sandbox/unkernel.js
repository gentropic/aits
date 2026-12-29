// The sandbox: unkernel (Linux in wasm), Alpine with Python and the usual tools. A FRESH MACHINE FOR EVERY CALL.
//
// The snapshot is built once (prepare): packages installed, then a Python (pyd.py) started with numpy, pandas, scipy,
// matplotlib and Pillow imported and waiting, and the machine saved *with that process in it*. Every run, read and write
// restores a new machine from it (~150 ms), mounts the session's three host-side file systems, does the one thing, and
// is thrown away. So between calls:
//   - files persist everywhere the agent can write: /work (the person's folder through an overlay, or scratch), /tmp and
//     /home/user (host-side MemoryFs per session; /var/tmp is a link to /tmp). All three are checkpointed.
//   - nothing else does: no processes, no shell state. The working directory is remembered between sh calls.
//   - EXCEPT when a call leaves something running (a server started with &, nohup, a background job): then that machine
//     is KEPT and the next calls run in it, until nothing is left running (checked after each call, ~5 ms), 30 idle
//     minutes pass, or the session closes. The call's output says so in one line. Files don't care either way: they
//     live in the host-side file systems, mounted the same into any machine. (Option D, 2026-12-18.)
//     A server in a kept machine can be FORWARDED to the person: box.forward(port) listens on the host's 127.0.0.1 (only)
//     and pipes each connection into the guest's 127.0.0.1:<port> through unkernel's vm.connect (no guest network
//     needed). Forwards close with the kept machine. The TUI's /forward (/fw) asks for one; nothing opens unasked.
//   - a `py` run hands its file to the waiting Python, which runs it as __main__ in a forked child (no imports to pay:
//     ~2-3 s for a plot instead of ~20); `python3 file.py` alone on an sh line goes the same way. The parent stays warm,
//     so a kept machine serves every later py run the same way.
// Network closed (DNS refused too); prepare() opens it only to the Alpine mirror. Full outputs spill to /work/.out/N.
import { createKernel, fetchDistro, directBackend, policyBackend, encodeSnapshot, decodeSnapshot, MemoryFs, nodeFs } from "unkernel";
import { existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { createServer } from "node:net";
import { OverlayFs } from "./overlay.js";
import { sandboxGitHooks } from "../core/gitid.js";
import { manifestOf, restoreManifest } from "../core/store.js";
import { cacheDir } from "./paths.js";
export { cacheDir };

// numpy + Pillow, then git/ripgrep/sqlite/graphviz/tree/node, then matplotlib/pandas/scipy (all measured 2026-12-17)
export const PACKAGES = ["bash", "python3", "jq", "grep", "sed", "gawk", "coreutils", "findutils", "diffutils", "patch", "less", "file",
                         "py3-numpy", "py3-pillow", "git", "ripgrep", "sqlite", "graphviz", "tree", "nodejs",
                         "py3-matplotlib", "py3-pandas", "py3-scipy", "py3-seaborn",
                         "py3-openpyxl", "py3-xlsxwriter", "py3-yaml", "py3-reportlab", "py3-scikit-learn",
                         "imagemagick", "imagemagick-jpeg", "imagemagick-webp"];
const PYD = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "pyd.py"));
const MCP_PY = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "mcp_helper.py"));   // `import mcp` in the sandbox
const CURL = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "curl.sh"));   // curl and wget: wrappers over fetch
const WGET = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "wget.sh"));
const MPL = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "aits_mpl.py"));   // plt.show() saves to /work
const PIP = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "aits_pip.py"));   // pip through the host (pipget)
const STUBS = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "stubs.sh"));    // apt, apt-get, apk, sudo
const SKILL = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "skill.sh"));    // skill: list / read /skills
const SKILL_PY = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "skill_py.py")); // import skill (the same, from Python)
const LOOK = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "look.sh"));   // look / view: an image for the model (over aits-look)
const SEARCH_PY = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "websearch_py.py")); // import websearch (over the host command)
const GIT_HOOKS = sandboxGitHooks();   // the aits trailer, then each repo's own hook (core/gitid.js)
const MEM = 1536;   // MiB per machine; the root disk lives in it (scikit-learn did not fit in 1024)
const LAYOUT = 5;   // bump when the snapshot's setup (not the packages or pyd) changes
// the name carries everything that shapes the snapshot, so a change builds a new one and prepare() drops the old ones
const BASE = `base-${createHash("sha256").update(PACKAGES.join(" ")).update(PYD).update(MCP_PY).update(CURL).update(WGET).update(MPL).update(PIP).update(STUBS).update(SKILL).update(SKILL_PY).update(SEARCH_PY).update(LOOK).update(JSON.stringify(GIT_HOOKS)).update(String(LAYOUT)).digest("hex").slice(0, 8)}`;
const MIRROR = "dl-cdn.alpinelinux.org";
const ENV = { PYTHONPATH: "/work:/opt/aits/lib", PYTHONDONTWRITEBYTECODE: "1", PAGER: "cat", GIT_PAGER: "cat", TERM: "dumb", HOME: "/home/user",
              MPLBACKEND: "module://aits_mpl",      // Agg, but plt.show() saves the figures into /work (aits_mpl.py)
              MPLCONFIGDIR: "/var/cache/aits-mpl",  // its font cache, built into the snapshot (home is a mount, empty at first)
              OPENBLAS_NUM_THREADS: "1", OMP_NUM_THREADS: "1",
              PATH: "/run/kw/bin:/home/user/.local/bin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" };   // ~/.local/bin: pip's scripts   // /run/kw/bin: unkernel puts host commands (fetch) there
const TMP_KEEP_BYTES = 64 << 20;   // files in /tmp or ~ bigger than this aren't stored in checkpoints
const KEEP_IDLE_MS = 30 * 60_000;  // a kept machine (something left running) goes after this long without a call

// What a freshly restored machine runs (kernel threads aside): unkernel's helpers and the warm Python. Learnt from the
// first machine of this process; whatever else is alive after a call was left running by it.
let BASELINE = null;
async function procs(vm) {
  const r = await vm.exec("/bin/ps", ["-o", "pid,ppid,stat,args"]);
  return r.stdout.split("\n").slice(1).map((l) => l.trim().match(/^(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/)).filter(Boolean)
    .map(([, pid, ppid, stat, args]) => ({ pid: +pid, ppid: +ppid, stat, args }))
    .filter((p) => !p.args.startsWith("[") && !p.stat.startsWith("Z") && !p.args.startsWith("/bin/ps "));
}
async function leftovers(vm) { return (await procs(vm)).filter((p) => !BASELINE.has(p.args)); }
// A timed-out run must leave nothing behind (coreutils' timeout doesn't reach a script's children under unkernel, and a
// stuck py child would block the warm Python's next request): kill every process carrying the run's AITS_RUN tag (sh
// runs: it's in their environment from the start), the warm Python's forked child (it writes its pid to
// /run/aits/child), and everything below them.
const KILL_RUN = 'k() { for c in $(ps -o pid,ppid | awk -v p="$1" \'$2==p{print $1}\'); do k "$c"; done; kill -9 "$1" 2>/dev/null; }; ' +
  'for p in /proc/[0-9]*; do tr "\\0" "\\n" < "$p/environ" 2>/dev/null | grep -qx "AITS_RUN=$1" && k "${p#/proc/}"; done; ' +
  '[ -s /run/aits/child ] && k "$(cat /run/aits/child)"; [ -f /run/aits/child ] && : > /run/aits/child; true';   // never create it as root
const killRun = (vm, id) => vm.exec("/bin/sh", ["-c", KILL_RUN, "sh", String(id)], { user: "root" }).catch(() => {});

const snapPath = (name) => join(cacheDir(), `${name}.snap`);

// one policy for build and restore (a restore needs the same devices); `gate` opens it during prepare only
const gate = { open: false };
const direct = directBackend();
const inner = Object.assign(Object.create(direct), {
  lookup: (name, ...rest) => gate.open && name === MIRROR ? direct.lookup(name, ...rest)
    : Promise.reject(Object.assign(new Error(`DNS lookup refused: ${name}`), { code: "ENOTFOUND" })),
});
const net = policyBackend(inner, ({ name }) => gate.open && name === MIRROR, { connectByName: true });

let distro;
const getDistro = async () => (distro ??= await fetchDistro("alpine"));

/** Build the snapshot once (needs the network; ~1-2 min); later calls return the cached path. */
export async function prepare({ name = BASE, extra = [], memoryMiB = MEM, force = false, log = () => {} } = {}) {
  const path = snapPath(name);
  if (existsSync(path) && !force) return path;
  mkdirSync(cacheDir(), { recursive: true });
  if (name === BASE) for (const f of readdirSync(cacheDir()))   // older base snapshots
    if (/^base(-[0-9a-f]{8})?\.snap$/.test(f) && f !== `${BASE}.snap`) { try { rmSync(join(cacheDir(), f)); log(`removed the old snapshot ${f}`); } catch { } }
  log(`building the sandbox snapshot (one-time, 1-2 min: Alpine + ${[...PACKAGES, ...extra].length} packages + a warm Python)`);
  gate.open = true;
  let vm;
  try {
    vm = await createKernel({ distro: await getDistro(), net, memoryMiB });
    const root = (script, input) => vm.exec("/bin/sh", ["-c", script], { user: "root", ...(input ? { input } : {}) });
    // the community repository (numpy, Pillow, ... live there), from the same mirror as main
    await root("grep -q '/community$' /etc/apk/repositories || sed -n 's#/main$#/community#p' /etc/apk/repositories >> /etc/apk/repositories");
    const r = await vm.exec("sudo", ["apk", "add", "-q", ...PACKAGES, ...extra]);
    if (r.exitCode !== 0) throw new Error(`apk add failed: ${r.stderr}`);
    gate.open = false;
    // the agent gets no sudo: unkernel's doas rule lets `user` in without a password; remove it
    await root("rm -f /etc/doas.d/kw-user.conf; delgroup user wheel 2>/dev/null; true");
    const su = await vm.exec("/bin/sh", ["-c", "sudo -n true 2>&1; echo rc=$?"]);
    if (/rc=0\s*$/.test(su.stdout)) throw new Error("the agent user can still sudo");
    // /tmp becomes a plain directory (the session's /tmp is mounted there per call); /var/tmp points at it;
    // pyd's pipes live in /run/aits; matplotlib's cache outside home
    const setup = await root("umount /tmp 2>/dev/null; rm -rf /var/tmp && ln -s /tmp /var/tmp && " +
      "mkdir -p /opt/aits /run/aits /var/cache/aits-mpl /memory /skills /attach && cat > /opt/aits/pyd.py && " +
      "mkfifo /run/aits/req /run/aits/done && chown -R user /run/aits /var/cache/aits-mpl && echo ok", PYD);
    if (!/ok/.test(setup.stdout)) throw new Error(`snapshot setup failed: ${setup.stderr}`);
    await root("mkdir -p /opt/aits/lib && cat > /opt/aits/lib/mcp.py", MCP_PY);
    await root("cat > /opt/aits/lib/aits_mpl.py", MPL);
    // pip, pip3 and `python -m pip` are aits_pip.py (installs through the host); ensurepip only says so; apt, apt-get,
    // apk and sudo are stubs that send Python packages to pip
    await root("cat > /opt/aits/lib/aits_pip.py", PIP);
    await root("mkdir -p /opt/aits/lib/pip /opt/aits/lib/ensurepip && : > /opt/aits/lib/pip/__init__.py && " +
      "printf 'import sys\\nfrom aits_pip import main\\nsys.exit(main())\\n' > /opt/aits/lib/pip/__main__.py && " +
      "printf 'print(\"pip is already here: pip install NAME (aits installs wheels from PyPI through the host)\")\\n' > /opt/aits/lib/ensurepip/__main__.py && : > /opt/aits/lib/ensurepip/__init__.py && " +
      "for n in pip pip3; do printf '#!/usr/bin/python3\\nimport sys\\nsys.path.insert(0, \"/opt/aits/lib\")\\nfrom aits_pip import main\\nsys.exit(main())\\n' > /usr/local/bin/$n; chmod 755 /usr/local/bin/$n; done");
    await root("cat > /usr/local/bin/aits-stubs && chmod 755 /usr/local/bin/aits-stubs && for n in apt apt-get apk sudo; do ln -sf aits-stubs /usr/local/bin/$n; done", STUBS);
    await root("cat > /usr/local/bin/skill && chmod 755 /usr/local/bin/skill", SKILL);
    await root("cat > /opt/aits/lib/skill.py", SKILL_PY);
    await root("cat > /opt/aits/lib/websearch.py", SEARCH_PY);
    await root("cat > /usr/local/bin/look && chmod 755 /usr/local/bin/look && ln -sf look /usr/local/bin/view", LOOK);
    for (const [h, text] of Object.entries(GIT_HOOKS)) await root(`mkdir -p /opt/aits/git-hooks && cat > /opt/aits/git-hooks/${h} && chmod 755 /opt/aits/git-hooks/${h}`, text);
    // ImageMagick's `import` (an X screen grabber) catches Python code sent as a shell script ("import numpy")
    await root("rm -f /usr/bin/import");
    // curl and wget go through the host's approved fetch (busybox's wget would just fail on the closed network)
    await root("cat > /usr/local/bin/curl && chmod 755 /usr/local/bin/curl", CURL);
    await root("cat > /usr/local/bin/wget && chmod 755 /usr/local/bin/wget", WGET);
    // the warm Python: started in the background, saved into the snapshot once its imports are done
    await vm.exec("/bin/sh", ["-c", "nohup /usr/bin/python3 /opt/aits/pyd.py > /run/aits/pyd.log 2>&1 &"], { env: ENV, cwd: "/" });
    const t0 = Date.now();
    for (;;) {
      const s = await vm.exec("/bin/sh", ["-c", "test -e /run/aits/ready && echo READY; cat /run/aits/pyd.log"]);
      if (/READY/.test(s.stdout)) break;
      if (/Traceback|Error/.test(s.stdout) || Date.now() - t0 > 300_000) throw new Error(`the warm Python didn't start: ${s.stdout.slice(-500)}`);
      await new Promise((res) => setTimeout(res, 1000));
    }
    log(`warm Python ready after ${Math.round((Date.now() - t0) / 1000)} s; saving the snapshot`);
    await vm.snapshot({ commit: (s) => writeFileSync(path, encodeSnapshot(s)) });
  } finally { gate.open = false; try { vm?.stop(); } catch { } }
  return path;
}

// the decoded snapshot, once per process (~620 MB in memory; the daemon keeps it warm, unload() frees it)
let cached = null;
async function snapshot(name = BASE, memoryMiB = MEM) {
  if (cached?.name !== name) cached = { name, snap: decodeSnapshot(readFileSync(await prepare({ name, memoryMiB }))) };
  return cached.snap;
}
/** Load the snapshot into memory now (the daemon's "warm"). */
export async function preload(opts = {}) { await snapshot(opts.name, opts.memoryMiB); }
/** Forget the decoded snapshot (the daemon, when keep-warm is off). */
export function unload() { cached = null; }
export const loaded = () => !!cached;

const HEAD = 3000, TAIL = 1000;   // what the model sees of one output; the rest is spilled to /work/.out/N
export function clip(text, spillPath) {
  if (text.length <= HEAD + TAIL + 200) return text;
  const lines = text.split("\n").length;
  return `${text.slice(0, HEAD)}\n... [${text.length} chars, ${lines} lines in all; full output in ${spillPath}] ...\n${text.slice(-TAIL)}`;
}
const IMAGE = /\.(png|jpe?g|gif|svg)$/i;
// `python3 file.py args`, optionally after one `cd dir &&` / `cd dir;`, and nothing else (no pipes, redirects, $...)
// spaces and tabs only between the words: a newline means a second command, which the shell must run (two python3 lines
// in one script once ran as a single warm call of the first, with the second as its arguments)
const PY_LINE = /^[ \t]*(?:cd[ \t]+([^\s;&|<>`$]+)[ \t]*(?:&&|;)[ \t]*)?python3?[ \t]+([^\s;&|<>`$]+\.py)((?:[ \t]+[^\s;&|<>`$]+)*)[ \t]*$/;
const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
/** A host folder with the MemoryFs calls the box uses (readFile, writeFile, stat), for mounts like /memory. */
function hostDir(dir) {
  const real = (p) => join(dir, p);
  return {
    readFile: (p) => readFileSync(real(p)),
    writeFile: (p, data) => { mkdirSync(dirname(real(p)), { recursive: true }); writeFileSync(real(p), data); },
    stat: (p) => { try { const st = statSync(real(p)); return { type: st.isDirectory() ? "dir" : "file", size: st.size }; } catch { return undefined; } },
  };
}

/** A session's sandbox. files: {path under /work: content}; commands: {name: fn} host commands; folder: a real directory
 *  shown as /work (read-only underneath, changes on top; overlay.js). Same interface as before machines became per-call. */
export async function open({ name = BASE, memoryMiB = MEM, files = {}, commands = {}, folder = null, mounts = [] } = {}) {
  // mounts: [{path, dir}] host folders mounted read-write in every call's machine (the project memory at /memory)
  const t0 = performance.now();
  const snap = await snapshot(name, memoryMiB);
  let fs = folder ? new OverlayFs(folder) : new MemoryFs();
  let tmp = new MemoryFs(), home = new MemoryFs();
  for (const [p, c] of Object.entries(files)) fs.writeFile(p.startsWith("/") ? p : `/${p}`, c);
  let cwd = "/work", spills = 0, closed = false, next = null, live = null;   // live: the machine of the call running now
  let kept = null, keptWhat = [], keptTimer = null, keepNote = null;        // kept: a machine with something left running
  const forwards = new Map();   // guest port -> {server, hostPort}: the person's doors into the kept machine
  const closeForwards = () => { for (const f of forwards.values()) try { f.server.close(); } catch { } forwards.clear(); };
  const changed = new Map();   // what changed under /work (relative paths): path -> "file" | "removed"
  let runChanged = new Set();  // /work paths written during the current call (for newImages)
  const note = (type, path, to) => {
    if (path.startsWith("/.out") || path.startsWith("/.shots")) return;   // aits's own files: spills, shoot's PNGs
    if (type === "remove") changed.set(path, "removed");
    else if (type === "rename") { changed.set(path, "removed"); changed.set(to, "file"); runChanged.add(to); }
    else if (type === "create" || type === "write" || type === "truncate") { changed.set(path, "file"); runChanged.add(path); }
  };
  let unwatch = fs.onChange(({ type, path, to }) => note(type, path, to));

  const restore = () => createKernel({ distro, net, memoryMiB, restore: snap });
  await getDistro();
  const prewarm = () => { if (!closed && !next && !kept) next = restore().catch(() => null); };
  const dropKept = () => {   // returns a promise that settles once the machine has really ended (close() waits for it)
    if (!kept) return Promise.resolve();
    const vm = kept; kept = null; keptWhat = []; clearTimeout(keptTimer); closeForwards();
    try { vm.stop(); } catch { }
    prewarm();
    // stop() records the exit at once; the kernel unwinds at its next suspension point (~20 ms). Exiting node before
    // that trips a libuv assertion, so give it a moment.
    return Promise.race([Promise.resolve(vm.exited).catch(() => {}), new Promise((r) => setTimeout(r, 1000))])
      .then(() => new Promise((r) => setTimeout(r, 50)));
  };
  /** One machine for one job: the kept one if there is one, else restored (or the pre-restored one) with the three file
   *  systems mounted. Afterwards it's thrown away, unless `keep` and the job left something running: then it's kept. */
  async function withMachine(job, { keep = false } = {}) {
    let vm, reused = false;
    if (kept) { vm = kept; reused = true; clearTimeout(keptTimer); }
    else {
      vm = next ? await next : null; next = null;
      if (!vm) vm = await restore();
    }
    let keepIt = reused;
    try {
      if (!reused) {
        await vm.mount("/work", fs); await vm.mount("/tmp", tmp); await vm.mount("/home/user", home);
        for (const m of mounts) await vm.mount(m.path, nodeFs(m.dir), m.readOnly ? { readOnly: true } : undefined);   // the mount points exist in the snapshot (/memory, /attach)
        for (const [cmd, fn] of Object.entries(commands)) await vm.addCommand(cmd, fn);
        if (!BASELINE) BASELINE = new Set((await procs(vm)).map((p) => p.args));
      }
      live = vm;
      return await job(vm);
    } finally {
      if (live === vm) live = null;
      if (keep) {
        try {
          const extra = await leftovers(vm);
          keepIt = extra.length > 0;
          // a forked subshell carries our script's name (`( ... ) &`): say what it is instead
          const names = [...new Set(extra.map((p) => /^\/bin\/bash \/tmp\/\.aits\/run-\d+\.sh$/.test(p.args) ? "a background shell job" : p.args))];
          if (keepIt && !reused) keepNote = { started: names };
          else if (!keepIt && reused) keepNote = { ended: true };
          keptWhat = names;
        } catch { keepIt = false; if (reused) keepNote = { ended: true }; }
      }
      if (keepIt && !closed) { kept = vm; keptTimer = setTimeout(dropKept, KEEP_IDLE_MS); keptTimer.unref?.(); }
      else { if (reused) { kept = null; keptWhat = []; closeForwards(); } try { vm.stop(); } catch { } prewarm(); }
    }
  }
  prewarm();
  if (next) await next.then((vm) => { next = Promise.resolve(vm); });   // openMs includes the first restore

  const rel = (p) => { p = String(p ?? ""); return p.startsWith("/") ? p : `/work/${p}`; };
  const where = (p) => {   // which session file system a guest path lives on, and the path inside it
    const a = rel(p).replace(/\/+$/, "") || "/";
    for (const [pre, f] of [["/work", () => fs], ["/tmp", () => tmp], ["/var/tmp", () => tmp], ["/home/user", () => home],
                            ...mounts.map((m) => [m.path, () => hostDir(m.dir)])])
      if (a === pre || a.startsWith(pre + "/")) return { f: f(), p: a.slice(pre.length) || "/" };
    return null;
  };

  const box = {
    get fs() { return fs; },
    folder,
    get openMs() { return openMs; },
    /** Run a script in a fresh machine. Returns {exitCode, output (clipped), full, spill, ms, timedOut}. */
    /** Run a script. onOutput(text): what it prints, as it prints it (polled every 300 ms), for front ends that show
     *  progress; the result still carries everything. */
    async run(code, lang = "sh", { timeoutS = 120, asRoot = false, cwd: fixed = null, onOutput = null } = {}) {   // cwd: run there, remember nothing (the check)
      let dir = fixed || cwd;
      let py = lang === "py" || lang === "python", argv = [];
      if (!py && !asRoot) {   // `python3 file.py args` alone: the warm Python runs it (no 10-20 s of imports)
        const m = String(code).trim().match(PY_LINE);
        if (m) {
          if (m[1]) {   // the cd, as the shell would do it (and remember it)
            const d = m[1].startsWith("/") ? m[1] : `${dir}/${m[1]}`.replace(/\/\.\/?/g, "/");
            const w = where(d);
            if (!w || w.f.stat(w.p)?.type !== "dir") m.length = 0;   // a cd that would fail: leave it to the shell
            else { dir = d.replace(/\/+$/, "") || "/"; if (!fixed) cwd = dir; }
          }
          if (m.length) { py = "file"; argv = [m[2], ...m[3].trim().split(/\s+/).filter(Boolean)]; }
        }
      }
      const id = ++spills;
      const t = performance.now();
      runChanged = new Set();
      // the output goes to files in the session's /tmp (host-side, so we can watch them grow): a process left running
      // in the background keeps a valid place to write (the call's own pipe would give it EPIPE once the call ended, and
      // python's http.server then drops every request it tries to log: LFM3's serve runs, 2026-12-18)
      const outF = `/.aits/out-${id}`, errF = `/.aits/err-${id}`;
      tmp.writeFile(outF, ""); tmp.writeFile(errF, "");
      const readF = (f) => { try { return Buffer.from(tmp.readFile(f)); } catch { return Buffer.alloc(0); } };
      const seen = { [outF]: 0, [errF]: 0 };
      const poll = () => {
        for (const f of [outF, errF]) {
          const b = readF(f);
          if (b.length > seen[f]) { const chunk = b.subarray(seen[f]).toString("utf8"); seen[f] = b.length; try { onOutput(chunk); } catch { } }
        }
      };
      const streamer = onOutput ? setInterval(poll, 300) : null;
      let r;
      try {
        r = await withMachine(async (vm) => {
          const opts = { cwd: "/work", env: { ...ENV, AITS_RUN: String(id) }, maxBuffer: 16 << 20, ...(asRoot ? { user: "root" } : {}) };
          if (py) {
            const file = py === "file" ? (argv[0].startsWith("/") ? argv[0] : `${dir}/${argv[0]}`) : `/tmp/.aits/run-${id}.py`;
            if (py !== "file") tmp.writeFile(`/.aits/run-${id}.py`, code);
            const req = JSON.stringify({ file, cwd: dir, argv: py === "file" ? [file, ...argv.slice(1)] : [file], out: `/tmp${outF}`, err: `/tmp${errF}` });
            const res = await vm.exec("/usr/bin/timeout", [String(timeoutS), "/bin/sh", "-c",
              'printf "%s\\n" "$1" > /run/aits/req; code=$(cat /run/aits/done); exit $code', "sh", req], opts);
            if (res.exitCode === 124) await killRun(vm, id);
            return res;
          }
          // sh: start in the remembered directory; record where it ended (the trap runs on every exit)
          tmp.writeFile(`/.aits/run-${id}.sh`, `cd ${q(dir)} 2>/dev/null || cd /work\ntrap 'pwd > /tmp/.aits/cwd 2>/dev/null' EXIT\n${code}\n`);
          const res = await vm.exec("/usr/bin/timeout", [String(timeoutS), "/bin/bash", "-c", '/bin/bash "$1" > "$2" 2> "$3" < /dev/null',
            "sh", `/tmp/.aits/run-${id}.sh`, `/tmp${outF}`, `/tmp${errF}`], opts);
          if (res.exitCode === 124) await killRun(vm, id);
          try { const d = Buffer.from(tmp.readFile("/.aits/cwd")).toString().trim(); if (d.startsWith("/") && !fixed) cwd = d; } catch { }
          return res;
        }, { keep: true });
      } catch (e) { r = { exitCode: null, stdout: "", stderr: String(e.message || e) }; }
      if (streamer) { clearInterval(streamer); poll(); }
      const stdout = readF(outF).toString("utf8") + (r.stdout || ""), stderr = readF(errF).toString("utf8") + (r.stderr || "");
      // a kept machine may still be writing into them (that's the point); otherwise they go
      for (const f of [`/.aits/run-${id}.py`, `/.aits/run-${id}.sh`, ...(kept ? [] : [outF, errF])]) try { tmp.rm(f, { force: true }); } catch { }
      let full = stdout + (stderr ? (stdout ? "\n" : "") + stderr : "");
      const k = keepNote; keepNote = null;   // tell the model (and the person) when the machine starts or stops being kept
      if (k?.started) full += `${full ? "\n" : ""}[still running after this call, so this machine is kept for the next ones: ${k.started.join("; ").slice(0, 200)}]`;
      else if (k?.ended) full += `${full ? "\n" : ""}[nothing is running any more: each call gets a fresh machine again]`;
      const spill = `/work/.out/${id}`;
      fs.writeFile(`/.out/${id}`, full);
      return { exitCode: r.exitCode, output: clip(full, spill), full, spill, ms: performance.now() - t, timedOut: r.exitCode === 124,
               kept: kept ? [...keptWhat] : null };
    },
    /** An interactive shell for the person (/sh): a pty in the machine of the call running now, if there is one (so you
     *  see the agent's processes live), else in a machine of its own with the same files, held until the shell ends.
     *  Returns {pty, attached, ended: Promise<{code, changed: [paths under /work]}>}. In the live machine the shell
     *  ends with the call (the machine stops). */
    async shell({ cols = 80, rows = 24, liveOnly = false } = {}) {
      if (liveOnly && !live) throw new Error("nothing is running in the sandbox right now");
      const env = { ...ENV, TERM: "xterm-256color", PS1: "\\[\\e[2m\\]sandbox\\[\\e[0m\\] \\w \\$ ", HISTFILE: "/home/user/.bash_history" };
      const touched = new Set();   // /work paths the shell created, wrote, removed or renamed
      const watch = fs.onChange(({ path, to }) => { for (const x of [path, to]) if (x && !x.startsWith("/.out")) touched.add(x); });
      const diff = () => [...touched].sort();
      const spawn = (vm) => vm.spawn("/bin/bash", ["--norc", "-i"], { cols, rows, cwd, env });
      if (live || kept) {   // the call running now, or the kept machine: see the agent's processes live
        const pty = await spawn(live || kept);
        const ended = pty.ended.then((e) => e, () => ({ type: "lost" })).then((e) => { watch(); return { code: e.code ?? null, how: e.type, changed: diff() }; });
        return { pty, attached: true, ended };
      }
      let gotPty;
      const ptyP = new Promise((res, rej) => { gotPty = { res, rej }; });
      const ended = withMachine(async (vm) => {
        let pty;
        try { pty = await spawn(vm); } catch (e) { gotPty.rej(e); throw e; }
        gotPty.res(pty);
        return pty.ended.then((e) => e, () => ({ type: "lost" }));
      }).then((e) => { watch(); return { code: e?.code ?? null, how: e?.type, changed: diff() }; }, (e) => { watch(); throw e; });
      ended.catch(() => {});
      return { pty: await ptyP, attached: false, ended };
    },
    /** Read a file (the session's file systems directly; anything else from a machine). */
    async read(p) {
      const w = where(p);
      if (w) { try { return Buffer.from(await w.f.readFile(w.p)).toString("utf8"); } catch { throw new Error(`cannot read ${p}: no such file`); } }
      const r = await withMachine((vm) => vm.exec("/bin/cat", [rel(p)], { maxBuffer: 32 << 20 }));
      if (r.exitCode) throw new Error(r.stderr.trim() || `cannot read ${p}`);
      return r.stdout;
    },
    /** Read a file's bytes (as read(), without decoding: images and other binaries). */
    async readBytes(p) {
      const w = where(p);
      if (w) { try { return Buffer.from(await w.f.readFile(w.p)); } catch { throw new Error(`cannot read ${p}: no such file`); } }
      throw new Error(`cannot read ${p}: only /work, /tmp and /home/user files can be read as bytes`);
    },
    /** Write a file on the agent's behalf (only where the agent can write: /work, /tmp, ~). */
    async write(p, s) {
      const w = where(p);
      if (!w || w.p === "/") throw new Error(`cannot write ${p}: only /work, /tmp and /home/user are writable`);
      if (w.f === fs && fs.hostWrite) await fs.hostWrite(w.p, s);
      else w.f.writeFile(w.p, s);
      if (w.f === fs) { changed.set(w.p, "file"); runChanged = new Set([w.p]); }
    },
    /** Image files under /work written by the last call (for front ends that show them). */
    async newImages() { return [...runChanged].filter((p) => IMAGE.test(p) && fs.stat(p)?.type === "file").map((p) => `/work${p}`); },
    /** Files created, changed or removed under /work: [{path (relative), state: "file"|"removed"}]. */
    changes() {
      const out = [];
      for (const p of changed.keys()) {
        const type = fs.stat(p)?.type;
        if (type === "file") out.push({ path: p.slice(1), state: "file" });
        else if (!type && changed.get(p) === "removed") out.push({ path: p.slice(1), state: "removed" });
      }
      return out.sort((x, y) => x.path.localeCompare(y.path));
    },
    /** Everything a checkpoint needs: /work (all of it, or the overlay's top layer), /tmp, ~, and the directory. */
    workState() {
      const extra = { tmp: manifestOf(tmp, "/", { skip: ["/.aits"], maxBytes: TMP_KEEP_BYTES }), home: manifestOf(home, "/", { maxBytes: TMP_KEEP_BYTES }), cwd };
      if (!folder) return { kind: "memory", manifest: manifestOf(fs), ...extra };
      return { kind: "overlay", folder, manifest: manifestOf(fs.upper), ...fs.serialize(), ...extra };
    },
    /** Go back to (or resume from) a workState(). The next call's machine simply mounts the restored file systems. */
    async replaceWork(work) {
      dropKept();   // its processes belong to the state we're leaving
      const upper = new MemoryFs();
      restoreManifest(upper, work.manifest);
      const nextFs = work.kind === "overlay" ? new OverlayFs(folder || work.folder, { ...work, upper }) : upper;
      const from = fs.upper || fs;   // the spills carry over: the transcript still points at them
      for (const d of ["/.out", "/.shots"]) if (from.stat(d)) for (const n of from.list(d)) (nextFs.upper || nextFs).writeFile(`${d}/${n}`, from.readFile(`${d}/${n}`));
      unwatch(); fs = nextFs; changed.clear(); unwatch = fs.onChange(({ type, path, to }) => note(type, path, to));
      tmp = new MemoryFs(); if (work.tmp) restoreManifest(tmp, work.tmp);
      home = new MemoryFs(); if (work.home) restoreManifest(home, work.home);
      cwd = work.cwd || "/work";
    },
    /** TCP ports something listens on in the kept machine ([] if none kept). */
    async listening() {
      if (!kept) return [];
      const r = await kept.exec("/bin/netstat", ["-ltn"]).catch(() => ({ stdout: "" }));
      const ports = new Set();
      for (const l of r.stdout.split("\n")) { const m = l.match(/^tcp6?\s+\d+\s+\d+\s+(\S+):(\d+)\s+\S+\s+LISTEN/); if (m) ports.add(+m[2]); }
      return [...ports].sort((a, b) => a - b);
    },
    /** Open a door to the kept machine's 127.0.0.1:<port> on the host's 127.0.0.1. Returns {port, hostPort, url}. */
    async forward(port) {
      port = Number(port);
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`not a port: ${port}`);
      if (!kept) throw new Error("nothing is running in the sandbox (a server started with & keeps its machine; then it can be forwarded)");
      if (forwards.has(port)) { const f = forwards.get(port); return { port, hostPort: f.hostPort, url: `http://127.0.0.1:${f.hostPort}/` }; }
      const vm = kept;
      const server = createServer(async (sock) => {
        sock.pause();
        let gs;
        try { gs = await vm.connect(port, { timeout: 5000 }); } catch { sock.destroy(); return; }
        const w = gs.writable.getWriter();
        sock.on("data", (d) => { sock.pause(); w.write(new Uint8Array(d)).then(() => sock.resume(), () => sock.destroy()); });
        sock.on("end", () => { w.close().catch(() => {}); });
        sock.on("error", () => { gs.close().catch(() => {}); });
        sock.on("close", () => { gs.close().catch(() => {}); });
        sock.resume();
        try {
          for await (const chunk of gs.readable) if (!sock.write(chunk)) await new Promise((res) => sock.once("drain", res));
        } catch { }
        sock.end();
      });
      // a memorable host port when it's free (40000 + the guest port's last four digits), else any
      const listen = (p) => new Promise((res, rej) => { server.once("error", rej); server.listen(p, "127.0.0.1", () => { server.removeListener("error", rej); res(); }); });
      try { await listen(40000 + (port % 10000)); } catch { await listen(0); }
      const hostPort = server.address().port;
      forwards.set(port, { server, hostPort });
      return { port, hostPort, url: `http://127.0.0.1:${hostPort}/` };
    },
    /** Close a door (or all of them). Returns the guest ports closed. */
    unforward(port = null) {
      const which = port == null ? [...forwards.keys()] : [Number(port)].filter((p) => forwards.has(p));
      for (const p of which) { try { forwards.get(p).server.close(); } catch { } forwards.delete(p); }
      return which;
    },
    /** The open doors: [{port, hostPort, url}]. */
    forwards() { return [...forwards].map(([port, f]) => ({ port, hostPort: f.hostPort, url: `http://127.0.0.1:${f.hostPort}/` })); },
    /** What a kept machine still runs (null: none kept, each call gets a fresh machine). */
    get kept() { return kept ? [...keptWhat] : null; },
    async close() { closed = true; const ended = dropKept(); const vm = next ? await next : null; next = null; try { vm?.stop(); } catch { } await ended; },
  };
  const openMs = performance.now() - t0;
  return box;
}
