// Sessions on disk: ~/.local/share/aits/sessions/<id>/ (or $AITS_DATA/sessions/<id>/)
//   meta.json          id, title, anchor (the folder it belongs to), folder (mounted as /work, or null), model, ..., turns, cost,
//                      ctx and effort (the session's own --ctx / --effort, or null)
//   turn-NNN.json      a checkpoint after each message from the person: transcript, harness state, /work manifest
//   lock               pid of the process that has it open
// File contents live once in ~/.local/share/aits/blobs/<sha256> and are shared by every turn and session, so a
// checkpoint is only a manifest: 40 turns over the same files cost 40 small JSON files, not 40 copies.
// No machine snapshot: the sandbox has no network, so nothing worth keeping can live outside /work; a resume is a
// fresh sandbox (0.1 s) with /work and the transcript put back.
import { mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync, rmSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createHash, randomBytes } from "node:crypto";

export const dataDir = () => process.env.AITS_DATA || join(homedir(), ".local", "share", "aits");
const sessionsDir = () => join(dataDir(), "sessions");
const blobsDir = () => join(dataDir(), "blobs");
const pad = (n) => String(n).padStart(3, "0");

function writeJSON(path, value) {   // write-then-rename, so a crash never leaves half a file
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value));
  renameSync(tmp, path);
}
const readJSON = (path) => JSON.parse(readFileSync(path, "utf8"));

function putBlob(bytes) {
  const hash = createHash("sha256").update(bytes).digest("hex");
  const p = join(blobsDir(), hash.slice(0, 2), hash);
  if (!existsSync(p)) { mkdirSync(join(blobsDir(), hash.slice(0, 2)), { recursive: true }); writeFileSync(p, bytes); }
  return hash;
}
const getBlob = (hash) => readFileSync(join(blobsDir(), hash.slice(0, 2), hash));

/** /work as a manifest [{path, type, mode, hash|target}], blobs written as needed. Skips the .out spill directory. */
export function manifestOf(fs, dir = "/", opts = {}) {
  // opts.skip: paths left out (default /.out, the spills); opts.maxBytes: bigger files are noted, not stored (a huge
  // temporary file in /tmp shouldn't ride along in every checkpoint)
  const skip = opts.skip || ["/.out"], out = [];
  for (const name of fs.list(dir)) {
    const p = dir === "/" ? `/${name}` : `${dir}/${name}`;
    if (skip.includes(p)) continue;
    const st = fs.stat(p);
    if (!st) continue;
    if (st.type === "dir") { out.push({ path: p, type: "dir", mode: st.mode }); out.push(...manifestOf(fs, p, opts)); }
    else if (st.type === "symlink") out.push({ path: p, type: "symlink", target: fs.readlink(p) });
    else if (opts.maxBytes && st.size > opts.maxBytes) out.push({ path: p, type: "skipped", size: st.size });
    else out.push({ path: p, type: "file", mode: st.mode, hash: putBlob(fs.readFile(p)) });
  }
  return out;
}
export function restoreManifest(fs, manifest) {
  for (const name of fs.list("/")) if (name !== ".out") fs.rm(`/${name}`, { recursive: true, force: true });   // a fresh fs is empty already
  for (const e of manifest) {
    if (e.type === "dir") fs.mkdirp(e.path, { mode: e.mode });
    else if (e.type === "symlink") fs.writeLink(e.path, e.target);
    else if (e.type === "file") fs.writeFile(e.path, getBlob(e.hash), { mode: e.mode });
  }
}

/** The files of a manifest as {relative path: Buffer}, for opening a fresh sandbox. */
export function filesOf(manifest) {
  const files = {};
  for (const e of manifest) if (e.type === "file") files[e.path.slice(1)] = getBlob(e.hash);
  return files;
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };

export class SessionStore {
  constructor(dir, meta) { this.dir = dir; this.meta = meta; }

  static create({ anchor, folder, model, coach, check }) {
    const d = new Date(), stamp = d.toISOString().slice(2, 19).replace(/[-:]/g, "").replace("T", "-");
    const id = `${stamp}-${randomBytes(2).toString("hex")}`;
    const dir = join(sessionsDir(), id);
    mkdirSync(dir, { recursive: true });
    const s = new SessionStore(dir, { id, title: "", anchor: anchor || null, folder: folder || null, model, coach: coach || null, check: check || null,
                                      created: d.toISOString(), updated: d.toISOString(), turns: 0, cost: 0 });
    s.saveMeta();
    return s;
  }

  static open(id) {
    const dir = join(sessionsDir(), id);
    if (!existsSync(join(dir, "meta.json"))) throw new Error(`no session ${id}`);
    return new SessionStore(dir, readJSON(join(dir, "meta.json")));
  }

  /** Every session's meta, newest first. */
  static list() {
    if (!existsSync(sessionsDir())) return [];
    const out = [];
    for (const id of readdirSync(sessionsDir())) {
      try { const m = readJSON(join(sessionsDir(), id, "meta.json")); if (m.turns > 0) out.push(m); } catch { }
    }
    return out.sort((a, b) => b.updated.localeCompare(a.updated));
  }

  saveMeta() { writeJSON(join(this.dir, "meta.json"), this.meta); }

  /** Save a checkpoint as turn n (after the person's n-th message). */
  checkpoint(n, cp) {
    const { transcript, state } = cp;
    writeJSON(join(this.dir, `turn-${pad(n)}.json`), { n, at: new Date().toISOString(), ...cp });   // transcript, state, work
    for (const f of readdirSync(this.dir)) {   // a new turn after an undo replaces the undone ones
      const m = f.match(/^turn-(\d+)\.json$/);
      if (m && +m[1] > n) rmSync(join(this.dir, f), { force: true });
    }
    const said = transcript.filter((m) => m.role === "user" && !/^\[(aits|coach)\]/.test(m.content)).map((m) => m.content);
    Object.assign(this.meta, { turns: n, updated: new Date().toISOString(), cost: state.cost + state.coachCost,
                               title: this.meta.title || titleOf(said[0] || ""), said: said.join(" | ").slice(0, 2000) });
    this.saveMeta();
  }

  /** Load checkpoint n (default: the latest; 0 = before the first message), or null if it isn't there. */
  load(n = this.meta.turns) {
    const p = join(this.dir, `turn-${pad(n)}.json`);
    return existsSync(p) ? readJSON(p) : null;
  }

  /** Forget the turns after n (undo). */
  truncate(n) {
    for (const f of readdirSync(this.dir)) {
      const m = f.match(/^turn-(\d+)\.json$/);
      if (m && +m[1] > n) rmSync(join(this.dir, f), { force: true });
    }
    Object.assign(this.meta, { turns: n, updated: new Date().toISOString() });
    if (!n) this.meta.title = "";
    this.saveMeta();
  }

  /** Take the lock; throws if another live process has the session open. */
  lock() {
    const p = join(this.dir, "lock");
    if (existsSync(p)) {
      const pid = +readFileSync(p, "utf8");
      if (pid && pid !== process.pid && alive(pid)) throw new Error(`session ${this.meta.id} is already open (process ${pid})`);
    }
    writeFileSync(p, String(process.pid));
    const release = () => { try { if (+readFileSync(p, "utf8") === process.pid) rmSync(p); } catch { } };
    process.once("exit", release);
    return release;
  }
}

/** A short title from the first message: its first line, without the input-files note, cut at a word. */
function titleOf(text) {
  const line = String(text).replace(/\n\n\((Input files|The piped input).*$/s, "").split("\n").find((l) => l.trim()) || "";
  return line.length > 70 ? line.slice(0, 70).replace(/\s+\S*$/, "") + "…" : line;
}
