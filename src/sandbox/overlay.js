// An overlay file system for /work: a real folder underneath (read-only, never written) and a MemoryFs on top that
// takes every change. Reading falls through to the folder; the first write to a file copies it up; deleting
// something that exists underneath records a "whiteout" that hides it; a directory re-created over a whiteout is
// "opaque" (the folder's old contents stay hidden). The guest sees one ordinary tree.
//
// The folder is only ever touched again by apply() (diff.js), after the person approves. For the conflict check, the
// folder's state of each path is recorded when the agent first changes it (`base`): size + mtime + sha256.
import { MemoryFs, FsError } from "unkernel";
import { nodeFs } from "unkernel";
import { createHash } from "node:crypto";
import { statSync, readFileSync } from "node:fs";
import { join } from "node:path";

const parentOf = (p) => p.slice(0, p.lastIndexOf("/")) || "/";
const ancestors = (p) => { const out = []; for (let q = p; q !== "/"; q = parentOf(q)) out.unshift(q); return out; };   // "/a", "/a/b", ...
const enoent = (p) => new FsError("ENOENT", p);

export class OverlayFs {
  /** dir: the real folder. state: from serialize(), to restore an earlier upper layer. */
  constructor(dir, state = null) {
    this.dir = dir;
    this.lower = nodeFs(dir);
    this.upper = state?.upper || new MemoryFs();
    this.whiteouts = new Set(state?.whiteouts || []);   // paths deleted over the folder
    this.opaque = new Set(state?.opaque || []);         // directories re-created over a whiteout
    this.base = new Map(Object.entries(state?.base || {}));   // path -> the folder's version when first changed (or null: didn't exist)
  }

  // ------------------------------------------------------------ what's visible where
  #lowerVisible(p) {
    for (const a of ancestors(p)) {
      if (this.whiteouts.has(a)) return false;
      if (this.opaque.has(a) && a !== p) return false;
    }
    return true;
  }
  async #lowerAttr(p) {
    if (!this.#lowerVisible(p)) return null;
    try { return await this.lower.getattr(p); } catch { return null; }
  }
  #inUpper(p) { return this.upper.exists(p); }
  async #exists(p) { return this.#inUpper(p) || !!(await this.#lowerAttr(p)); }

  /** Remember the folder's version of p before the first change to it (for the conflict check at apply time). */
  #recordBase(p) {
    if (this.base.has(p)) return;
    try {
      const st = statSync(join(this.dir, p));
      this.base.set(p, st.isFile() ? { size: st.size, mtimeMs: Math.round(st.mtimeMs), hash: createHash("sha256").update(readFileSync(join(this.dir, p))).digest("hex") }
                                   : { dir: st.isDirectory() });
    } catch { this.base.set(p, null); }
  }

  async #ensureParents(p) {
    for (const a of ancestors(parentOf(p))) {
      if (this.upper.exists(a)) continue;
      const la = await this.#lowerAttr(a);
      if (!la && !this.upper.exists(a)) throw enoent(a);
      this.upper.mkdirp(a, { mode: la?.mode ?? 0o755 });
    }
  }

  async #copyUp(p) {
    if (this.#inUpper(p)) return;
    const la = await this.#lowerAttr(p);
    if (!la) throw enoent(p);
    this.#recordBase(p);
    await this.#ensureParents(p);
    if (la.type === "dir") { this.upper.mkdirp(p, { mode: la.mode }); return; }
    if (la.type === "symlink") { this.upper.writeLink(p, await this.lower.readlink(p)); return; }
    this.upper.writeFile(p, readFileSync(join(this.dir, p)), { mode: la.mode });
  }

  /** Copy a whole directory tree up (before a rename of a directory). */
  async #copyUpTree(p) {
    await this.#copyUp(p);
    const a = await this.getattr(p);
    if (a.type !== "dir") return;
    for (const e of await this.readdir(p)) await this.#copyUpTree(p === "/" ? `/${e.name}` : `${p}/${e.name}`);
  }

  #clearWhiteout(p, isDir) {
    if (!this.whiteouts.delete(p)) return;
    if (isDir) this.opaque.add(p);
  }

  // ------------------------------------------------------------ the Fs interface
  async getattr(p) {
    if (this.#inUpper(p)) return this.upper.getattr(p);
    const la = await this.#lowerAttr(p);
    if (!la) throw enoent(p);
    return la;
  }

  async readdir(p) {
    const seen = new Map();
    if (this.#inUpper(p)) for (const e of this.upper.readdir(p)) seen.set(e.name, e);
    if (!this.opaque.has(p) && (await this.#lowerAttr(p))?.type === "dir") {
      for (const e of await this.lower.readdir(p)) {
        const child = p === "/" ? `/${e.name}` : `${p}/${e.name}`;
        if (!seen.has(e.name) && !this.whiteouts.has(child)) seen.set(e.name, e);
      }
    } else if (!this.#inUpper(p)) throw enoent(p);
    return [...seen.values()];
  }

  async open(p, flags) {
    if (this.#inUpper(p)) return this.upper.open(p, flags);
    if (flags.write || flags.truncate || flags.append) { await this.#copyUp(p); return this.upper.open(p, flags); }
    if (!(await this.#lowerAttr(p))) throw enoent(p);
    return this.lower.open(p, flags);
  }

  async create(p, mode) {
    if (await this.#exists(p)) throw new FsError("EEXIST", p);
    this.#recordBase(p);
    await this.#ensureParents(p);
    this.#clearWhiteout(p, false);
    return this.upper.create(p, mode);
  }

  async mkdir(p, mode) {
    if (await this.#exists(p)) throw new FsError("EEXIST", p);
    await this.#ensureParents(p);
    this.upper.mkdir(p, mode);
    this.#clearWhiteout(p, true);
  }

  async symlink(p, target) {
    if (await this.#exists(p)) throw new FsError("EEXIST", p);
    this.#recordBase(p);
    await this.#ensureParents(p);
    this.upper.symlink(p, target);
    this.#clearWhiteout(p, false);
  }

  async readlink(p) {
    if (this.#inUpper(p)) return this.upper.readlink(p);
    if (!(await this.#lowerAttr(p))) throw enoent(p);
    return this.lower.readlink(p);
  }

  async remove(p, dir) {
    const a = await this.getattr(p);
    if (dir && a.type !== "dir") throw new FsError("ENOTDIR", p);
    if (!dir && a.type === "dir") throw new FsError("EISDIR", p);
    if (dir && (await this.readdir(p)).length) throw new FsError("ENOTEMPTY", p);
    this.#recordBase(p);
    if (this.#inUpper(p)) this.upper.remove(p, dir);
    if (await this.#lowerAttr(p)) this.whiteouts.add(p);
    this.opaque.delete(p);
  }

  async rename(from, to) {
    const a = await this.getattr(from);
    const t = await this.getattr(to).catch(() => null);
    if (t) {
      if (t.type === "dir" && a.type !== "dir") throw new FsError("EISDIR", to);
      if (t.type !== "dir" && a.type === "dir") throw new FsError("ENOTDIR", to);
      await this.remove(to, t.type === "dir");
    }
    if (a.type === "dir") await this.#copyUpTree(from); else await this.#copyUp(from);
    this.#recordBase(to);
    await this.#ensureParents(to);
    this.upper.rename(from, to);
    if (await this.#lowerAttr(from)) this.whiteouts.add(from);
    this.#clearWhiteout(to, a.type === "dir");
  }

  async setattr(p, attr) {
    await this.#copyUp(p);
    this.upper.setattr(p, attr);
  }

  async statfs() { return this.lower.statfs ? this.lower.statfs() : {}; }

  // ------------------------------------------------------------ host side
  // the host-side MemoryFs-style calls the rest of aits uses (spills, images, `o`): upper first, then the folder
  writeFile(p, data, opts) { this.upper.writeFile(p, data, opts); }
  /** A write from the host on the agent's behalf (the edit/write tools): the same bookkeeping as a write from the guest
   *  (the folder's version recorded for the conflict check, parents copied up, a whiteout cleared). */
  async hostWrite(p, data) {
    if (this.#inUpper(p)) { this.upper.writeFile(p, data); return; }
    const la = await this.#lowerAttr(p);
    if (la && la.type !== "file") throw new FsError("EISDIR", p);
    this.#recordBase(p);
    await this.#ensureParents(p).catch(() => {});
    this.upper.writeFile(p, data, la ? { mode: la.mode } : undefined);   // MemoryFs makes missing parents
    this.#clearWhiteout(p, false);
  }
  stat(p) { if (this.upper.exists(p)) return this.upper.stat(p); if (!this.#lowerVisible(p)) return undefined; try { const s = statSync(join(this.dir, p)); return { type: s.isDirectory() ? "dir" : "file", size: s.size }; } catch { return undefined; } }
  list(p) { if (this.upper.exists(p)) return this.upper.list(p); return []; }
  readFile(p) { return this.upper.exists(p) ? this.upper.readFile(p) : (this.#lowerVisible(p) ? readFileSync(join(this.dir, p)) : (() => { throw enoent(p); })()); }
  readText(p) { return Buffer.from(this.readFile(p)).toString("utf8"); }
  onChange(fn) { return this.upper.onChange(fn); }

  /** The upper layer and the bookkeeping, for a checkpoint (the folder itself is not saved: it's on disk). */
  serialize() {
    return { whiteouts: [...this.whiteouts], opaque: [...this.opaque], base: Object.fromEntries(this.base) };
  }
}
