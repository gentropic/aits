// The sandbox: unkernel (Linux in wasm), Alpine + python3, jq and GNU tools, snapshotted once and restored per session.
// Network closed by default (DNS refused too); prepare() opens it only to the Alpine mirror, to install packages.
// /work is a host-side MemoryFs; full tool outputs are spilled to /work/.out/N.
// Adapted from the unharness lab's sandbox.mjs (agents/lab/bench/unkernel), which hardened it over 8 rounds.
import { createKernel, fetchDistro, directBackend, policyBackend, encodeSnapshot, decodeSnapshot, MemoryFs } from "unkernel";
import { existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { OverlayFs } from "./overlay.js";
import { manifestOf, restoreManifest } from "../core/store.js";
import { randomBytes, createHash } from "node:crypto";

// numpy + Pillow (from Alpine's community repo): images and arrays without hand-written PNG bytes. Measured
// 2026-12-17: snapshot 112 -> 178 MB, open 190 -> 270 ms, `import PIL` ~2.7 s, `import numpy` ~3.1 s in the guest.
// git, ripgrep, sqlite, graphviz, tree, nodejs: measured 2026-12-17 at 0.03-0.3 s a run (node 1.3 s), so cheap to carry.
// matplotlib, pandas, scipy (Arthur, 2026-12-17: "if it's slow to import, that's fine"): ~18 / 10 / 20 s a run.
export const PACKAGES = ["bash", "python3", "jq", "grep", "sed", "gawk", "coreutils", "findutils", "diffutils", "patch", "less", "file",
                         "py3-numpy", "py3-pillow", "git", "ripgrep", "sqlite", "graphviz", "tree", "nodejs",
                         "py3-matplotlib", "py3-pandas", "py3-scipy"];
// the snapshot's name carries the package list, so changing it builds a new one (and prepare() drops the old ones)
const BASE = `base-${createHash("sha256").update(PACKAGES.join(" ")).digest("hex").slice(0, 8)}`;
const MIRROR = "dl-cdn.alpinelinux.org";
const ENV = { PYTHONPATH: "/work", PYTHONDONTWRITEBYTECODE: "1", PAGER: "cat", GIT_PAGER: "cat", TERM: "dumb", HOME: "/home/user",
              MPLBACKEND: "Agg" };   // matplotlib writes files only; plt.show() can't go looking for a display
const SAFE = "PATH=/usr/sbin:/usr/bin:/sbin:/bin; export PATH; ";
const sh = (vm, script, args = [], opts = {}) => vm.exec("/bin/sh", ["-c", SAFE + script, "sh", ...args], opts);

import { cacheDir } from "./paths.js";
export { cacheDir };
const snapPath = (name) => join(cacheDir(), `${name}.snap`);

// one policy for boot and restore (a restore needs the same devices); `gate` opens it during prepare only
const gate = { open: false };
const direct = directBackend();
const inner = Object.assign(Object.create(direct), {
  lookup: (name, ...rest) => gate.open && name === MIRROR ? direct.lookup(name, ...rest)
    : Promise.reject(Object.assign(new Error(`DNS lookup refused: ${name}`), { code: "ENOTFOUND" })),
});
const net = policyBackend(inner, ({ name }) => gate.open && name === MIRROR, { connectByName: true });

let distro;
const getDistro = async () => (distro ??= await fetchDistro("alpine"));

/** Build the base snapshot once (needs the network, ~1 min); later calls return the cached path. */
export async function prepare({ name = BASE, extra = [], memoryMiB = 1024, force = false, log = () => {} } = {}) {
  const path = snapPath(name);
  if (existsSync(path) && !force) return path;
  mkdirSync(cacheDir(), { recursive: true });
  if (name === BASE) for (const f of readdirSync(cacheDir()))   // older base snapshots (another package list)
    if (/^base(-[0-9a-f]{8})?\.snap$/.test(f) && f !== `${BASE}.snap`) { try { rmSync(join(cacheDir(), f)); log(`removed the old snapshot ${f}`); } catch { } }
  log(`building sandbox snapshot ${path} (one-time: Alpine + ${[...PACKAGES, ...extra].length} packages)`);
  gate.open = true;
  try {
    const vm = await createKernel({ distro: await getDistro(), net, memoryMiB });
    // the community repository (numpy, Pillow live there), from the same mirror as main
    await vm.exec("/bin/sh", ["-c", "grep -q '/community$' /etc/apk/repositories || sed -n 's#/main$#/community#p' /etc/apk/repositories >> /etc/apk/repositories"], { user: "root" });
    const r = await vm.exec("sudo", ["apk", "add", "-q", ...PACKAGES, ...extra]);
    if (r.exitCode !== 0) throw new Error(`apk add failed: ${r.stderr}`);
    // matplotlib builds a font cache on its first import (in the user's ~/.cache): build it now, once, into the snapshot
    await vm.exec("/usr/bin/python3", ["-c", "import matplotlib.pyplot"], { env: ENV, cwd: "/home/user" });
    // the agent gets no sudo: unkernel's doas rule lets `user` in without a password; remove it
    await vm.exec("/bin/sh", ["-c", "rm -f /etc/doas.d/kw-user.conf; delgroup user wheel 2>/dev/null; true"], { user: "root" });
    const su = await vm.exec("/bin/sh", ["-c", "sudo -n true 2>&1; echo rc=$?"]);
    if (/rc=0\s*$/.test(su.stdout)) throw new Error("the agent user can still sudo");
    gate.open = false;
    await vm.snapshot({ commit: (s) => writeFileSync(path, encodeSnapshot(s)) });
  } finally { gate.open = false; }
  return path;
}

const HEAD = 3000, TAIL = 1000;   // what the model sees of one output; the rest is spilled to /work/.out/N
export function clip(text, spillPath) {
  if (text.length <= HEAD + TAIL + 200) return text;
  const lines = text.split("\n").length;
  return `${text.slice(0, HEAD)}\n... [${text.length} chars, ${lines} lines in all; full output in ${spillPath}] ...\n${text.slice(-TAIL)}`;
}

/** Restore a sandbox from the snapshot. files: {relative path under /work: content}; commands: {name: fn} host commands.
 *  folder: a real directory to show as /work (read-only underneath, changes in memory on top; see overlay.js). */
/** A machine restored from the snapshot, with nothing mounted yet: what the daemon keeps warm. */
export async function boot({ name = BASE, memoryMiB = 1024 } = {}) {
  const snap = decodeSnapshot(readFileSync(await prepare({ name, memoryMiB })));
  return createKernel({ distro: await getDistro(), net, memoryMiB, restore: snap });
}

export async function open({ name = BASE, memoryMiB = 1024, files = {}, commands = {}, folder = null, kernel = null } = {}) {
  const t0 = performance.now();
  const vm = kernel || await boot({ name, memoryMiB });
  // /work is a host-side MemoryFs. replaceWork() swaps in a new one (undo, resume): the guest caches file data and
  // directory entries, and host-side edits don't invalidate them, so a fresh mount is the only clean way back.
  let fs, mount;
  const changed = new Map();   // what the guest changed under /work (paths relative to /work): path -> "file" | "removed"
  const watch = (f) => f.onChange(({ type, path, to }) => {
    if (path.startsWith("/.out")) return;
    if (type === "remove") changed.set(path, "removed");
    else if (type === "rename") { changed.set(path, "removed"); changed.set(to, "file"); }
    else if (type === "create" || type === "write" || type === "truncate") changed.set(path, "file");
  });
  fs = folder ? new OverlayFs(folder) : new MemoryFs();
  for (const [p, c] of Object.entries(files)) fs.writeFile(p.startsWith("/") ? p : `/${p}`, c);
  watch(fs);
  mount = await vm.mount("/work", fs);
  for (const [cmd, fn] of Object.entries(commands)) await vm.addCommand(cmd, fn);
  let spills = 0, mark = 0;

  const box = {
    vm, openMs: performance.now() - t0,
    get fs() { return fs; },
    folder,
    /** /work as data for a checkpoint: the whole tree (scratch), or only the in-memory layer over the folder. */
    workState() {
      if (!folder) return { kind: "memory", manifest: manifestOf(fs) };
      return { kind: "overlay", folder, manifest: manifestOf(fs.upper), ...fs.serialize() };
    },
    /** Unmount /work and mount a fresh one from a workState(); the .out spills carry over. Not while a command runs. */
    async replaceWork(work) {
      const upper = new MemoryFs();
      restoreManifest(upper, work.manifest);
      const next = work.kind === "overlay" ? new OverlayFs(folder || work.folder, { ...work, upper }) : upper;
      const spillsFrom = fs.upper || fs;
      if (spillsFrom.stat("/.out")) for (const n of spillsFrom.list("/.out")) (next.upper || next).writeFile(`/.out/${n}`, spillsFrom.readFile(`/.out/${n}`));
      await mount.unmount();
      fs = next; changed.clear(); watch(fs);
      mount = await vm.mount("/work", fs);
    },
    /** Run a script. Returns {exitCode, output (clipped), full, spill, ms, timedOut}. */
    async run(code, lang = "sh", { timeoutS = 120, asRoot = false } = {}) {
      const py = lang === "py" || lang === "python";
      const path = `/tmp/aits-${randomBytes(4).toString("hex")}.${py ? "py" : "sh"}`;
      await sh(vm, 'cat > "$1"', [path], { input: code });
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), (timeoutS + 5) * 1000);
      const t = performance.now();
      let r;
      try {
        r = await vm.exec("/usr/bin/timeout", [String(timeoutS), py ? "/usr/bin/python3" : "/bin/bash", path],
          { cwd: "/work", env: ENV, signal: ac.signal, maxBuffer: 16 << 20, ...(asRoot ? { user: "root" } : {}) });
      } catch (e) {
        r = { exitCode: null, stdout: "", stderr: String(e.message || e) };
      } finally { clearTimeout(timer); sh(vm, 'rm -f "$1"', [path]).catch(() => {}); }
      const full = (r.stdout || "") + (r.stderr ? (r.stdout ? "\n" : "") + r.stderr : "");
      const spill = `/work/.out/${++spills}`;
      fs.writeFile(`/.out/${spills}`, full);
      return { exitCode: r.exitCode, output: clip(full, spill), full, spill, ms: performance.now() - t,
               timedOut: r.exitCode === 124 || r.signal === 15 };
    },
    async read(p) { const r = await sh(vm, 'cat "$1"', [abs(p)], { maxBuffer: 32 << 20 }); if (r.exitCode) throw new Error(r.stderr.trim() || `cannot read ${p}`); return r.stdout; },
    async write(p, s) { const r = await sh(vm, 'mkdir -p "$(dirname "$1")" && cat > "$1"', [abs(p)], { input: s }); if (r.exitCode) throw new Error(r.stderr.trim() || `cannot write ${p}`); },
    /** Image files under /work changed since the last call (for front ends that can show them). */
    async newImages() {
      const r = await sh(vm, `touch /tmp/.aits-mark-${mark + 1}; [ -e /tmp/.aits-mark-${mark} ] && find /work -path /work/.out -prune -o -type f \\( -name '*.png' -o -name '*.jpg' -o -name '*.jpeg' -o -name '*.gif' -o -name '*.svg' \\) -newer /tmp/.aits-mark-${mark} -print`);
      mark++;
      return r.stdout.split("\n").filter(Boolean);
    },
    /** Files the guest created, changed or removed under /work: [{path (relative), state: "file"|"removed"}]. */
    changes() {
      const out = [];
      for (const p of changed.keys()) {
        const type = fs.stat(p)?.type;
        if (type === "file") out.push({ path: p.slice(1), state: "file" });
        else if (!type && changed.get(p) === "removed") out.push({ path: p.slice(1), state: "removed" });
      }
      return out.sort((x, y) => x.path.localeCompare(y.path));
    },
    async close() { try { await vm.exec("/sbin/poweroff", [], { user: "root" }); } catch { } try { vm.stop?.(); } catch { } },
  };
  await box.newImages();   // set the first mark
  return box;
}

const abs = (p) => { p = String(p ?? ""); return p.startsWith("/") ? p : `/work/${p}`; };
