// pip for the sandbox, host side. The guest has no network; its `pip install` (src/sandbox/aits_pip.py) calls the host
// command `pipget`, which lands here:
//   1. resolve on the host with real pip, for the sandbox's platform (Alpine = musllinux, aarch64, CPython 3.14), wheels
//      only (nothing can be compiled in there): `pip install --dry-run --report`, nothing installed on the host;
//   2. drop what the sandbox already has (it sends its installed list), unless asked to upgrade it;
//   3. packages outside PyPI's ~15,000 most downloaded (hugovk/top-pypi-packages, cached a week) need the person's OK:
//      the guard against slopsquatting (made-up names a model reaches for, registered by someone hoping it will). A
//      requested name is asked about BEFORE step 1, so a name nobody approved never reaches PyPI; dependencies the
//      resolution brings in are asked about after it;
//   4. download each wheel (cached in ~/.cache/aits/wheels), check its sha256, and put it in the session's /tmp, where
//      the guest installs it into ~/.local (which persists between calls).
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, statSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { cacheDir } from "../sandbox/paths.js";

const PLATFORM = ["--only-binary=:all:", "--platform", "musllinux_1_2_aarch64", "--platform", "musllinux_1_1_aarch64",
                  "--python-version", "3.14", "--implementation", "cp", "--abi", "cp314", "--abi", "abi3", "--abi", "none"];
const TOP_URL = "https://hugovk.github.io/top-pypi-packages/top-pypi-packages.min.json";
const TOP_MAX_AGE = 7 * 86400_000;
export const norm = (n) => String(n).toLowerCase().replace(/[-_.]+/g, "-");

function run(cmd, args, timeout = 180_000) {
  return new Promise((res) => execFile(cmd, args, { timeout, maxBuffer: 32 << 20, windowsHide: true },
    (err, stdout, stderr) => res({ code: err ? (err.code ?? 1) : 0, stdout: String(stdout), stderr: String(stderr), err })));
}

/** The most downloaded PyPI projects (normalized names), or null if the list can't be had. */
async function topPackages() {
  const p = join(cacheDir(), "top-pypi-packages.json");
  const fresh = existsSync(p) && Date.now() - statSync(p).mtimeMs < TOP_MAX_AGE;
  if (!fresh) {
    try {
      const r = await fetch(TOP_URL, { signal: AbortSignal.timeout(20_000), headers: { "User-Agent": "aits-pip/0.1" } });
      if (r.ok) { mkdirSync(cacheDir(), { recursive: true }); writeFileSync(p, Buffer.from(await r.arrayBuffer())); }
    } catch { }
  }
  try { return new Set(JSON.parse(readFileSync(p, "utf8")).rows.map((x) => norm(x.project))); } catch { return null; }
}

/** Resolve specs for the sandbox. Returns [{name, version, url, sha256, file}] or throws with pip's message. */
async function resolve(specs, python) {
  const dir = join(tmpdir(), `aits-pip-${process.pid}-${Date.now()}`);
  const report = join(dir, "report.json");
  mkdirSync(dir, { recursive: true });
  try {
    const r = await run(python, ["-m", "pip", "install", "--dry-run", "--ignore-installed", "--quiet", "--disable-pip-version-check",
                                 "--report", report, ...PLATFORM, "--target", join(dir, "t"), ...specs]);
    if (r.code !== 0 || !existsSync(report)) {
      if (/No module named pip|not recognized|ENOENT/.test(r.stderr + (r.err?.message || "")))
        throw new Error(`the host has no pip to resolve with (${python} -m pip); set AITS_PIP_PYTHON to a Python that has it`);
      const why = (r.stderr.match(/ERROR: .*/g) || [r.stderr.trim().split("\n").pop() || "pip failed"]).join("\n");
      throw new Error(why.replace(/--target \S+/g, ""));
    }
    return JSON.parse(readFileSync(report, "utf8")).install.map((it) => ({
      name: it.metadata.name, version: it.metadata.version, url: it.download_info.url,
      sha256: it.download_info.archive_info?.hashes?.sha256 || null, file: it.download_info.url.split("/").pop().split("#")[0],
    }));
  } finally { try { rmSync(dir, { recursive: true, force: true }); } catch { } }
}

async function download(w) {
  const dir = join(cacheDir(), "wheels"); mkdirSync(dir, { recursive: true });
  const p = join(dir, w.file);
  const sha = (b) => createHash("sha256").update(b).digest("hex");
  if (existsSync(p)) { const b = readFileSync(p); if (!w.sha256 || sha(b) === w.sha256) return b; }
  const r = await fetch(w.url, { signal: AbortSignal.timeout(120_000), headers: { "User-Agent": "aits-pip/0.1" } });
  if (!r.ok) throw new Error(`${w.file}: HTTP ${r.status}`);
  const b = Buffer.from(await r.arrayBuffer());
  if (w.sha256 && sha(b) !== w.sha256) throw new Error(`${w.file}: sha256 mismatch, not installed`);
  writeFileSync(p, b);
  return b;
}

/**
 * specs: pip requirement strings; installed: {normalized name: version} in the sandbox; upgrade: reinstall what's there;
 * approve(description, key) -> true/false/"nobody"; put(file, buffer) -> guest path; say(text): a line for the person.
 * Returns {wheels: [guest paths], skipped: [names already there], refused: [names]}.
 */
export async function pipget({ specs, installed = {}, upgrade = false, approve, put, say, python = process.env.AITS_PIP_PYTHON || "python",
                               resolveWith = resolve, topWith = topPackages, downloadWith = download }) {
  const wanted = new Set(specs.map((s) => norm(String(s).split(/[<>=!~;\[\s]/)[0])));
  const top = await topWith();
  const refused = [], asked = new Set();
  // the requested names first, before anything is sent to PyPI
  for (const s of specs) {
    const n = norm(String(s).split(/[<>=!~;\[\s]/)[0]);
    if (top?.has(n) || asked.has(n)) continue;
    asked.add(n);
    const ok = await approve(`pip install ${s} (${top ? "not among PyPI's 15,000 most downloaded" : "the popular-packages list is unavailable"}: check the name is what you meant; nothing has been asked of PyPI yet)`, n);
    if (ok !== true) refused.push(String(s));
  }
  if (refused.length) return { wheels: [], skipped: [], refused };
  const plan = await resolveWith(specs, python);
  const todo = plan.filter((w) => !(norm(w.name) in installed) || (upgrade && wanted.has(norm(w.name))));
  const skipped = plan.filter((w) => !todo.includes(w)).map((w) => w.name);
  const unknown = todo.filter((w) => (!top || !top.has(norm(w.name))) && !asked.has(norm(w.name)));   // dependencies it brought
  for (const w of unknown) {
    const ok = await approve(`pip install ${w.name} ${w.version} (a dependency, ${top ? "not among PyPI's 15,000 most downloaded" : "the popular-packages list is unavailable"}: check the name is what you meant)`, norm(w.name));
    if (ok !== true) refused.push(w.name);
  }
  if (refused.length) return { wheels: [], skipped, refused };
  const wheels = [];
  for (const w of todo) {
    const b = await downloadWith(w);
    await say(`pip (aits): ${w.name} ${w.version} (${b.length >= 1 << 20 ? `${(b.length / (1 << 20)).toFixed(1)} MB` : `${Math.max(1, Math.round(b.length / 1024))} KB`}, PyPI wheel)\n`);
    wheels.push(await put(w.file, b));
  }
  return { wheels, skipped, refused };
}
