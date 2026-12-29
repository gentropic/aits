// What the agent changed in an overlaid folder, as diffs the person can approve, and applying the approved ones.
// Nothing reaches the real folder except through apply(). Before writing a path, apply checks that the folder still
// holds what the sandbox started from (OverlayFs.base); if the person edited it meanwhile, that path is a conflict and
// is skipped, never overwritten.
import { existsSync, readFileSync, statSync, readdirSync, writeFileSync, mkdirSync, rmSync, rmdirSync, chmodSync } from "node:fs";
import { join, dirname } from "node:path";
import { createHash } from "node:crypto";

const sha = (b) => createHash("sha256").update(b).digest("hex");
const isBinary = (b) => b.subarray(0, 8000).includes(0);
const real = (ov, p) => join(ov.dir, p);

function realFiles(abs, rel, out = []) {   // every regular file under a real path, as overlay paths
  let st; try { st = statSync(abs); } catch { return out; }
  if (st.isFile()) out.push(rel);
  else if (st.isDirectory()) for (const n of readdirSync(abs)) realFiles(join(abs, n), `${rel === "/" ? "" : rel}/${n}`, out);
  return out;
}

/** The changes: [{path, kind: added|modified|deleted|symlink|dir, before?, after?, mode?, target?, conflict?}], sorted. */
export function changesOf(ov) {
  const out = [], up = ov.upper;
  const walk = (dir) => {
    for (const name of up.list(dir)) {
      const p = dir === "/" ? `/${name}` : `${dir}/${name}`;
      if (p === "/.out" || p === "/.shots") continue;   // aits's own: spilled outputs, shoot's screenshots
      const st = up.stat(p), r = real(ov, p);
      if (st.type === "dir") { if (!existsSync(r)) out.push({ path: p, kind: "dir", mode: st.mode }); walk(p); continue; }
      if (st.type === "symlink") { out.push({ path: p, kind: "symlink", target: up.readlink(p) }); continue; }
      const after = Buffer.from(up.readFile(p));
      let before = null;
      try { if (statSync(r).isFile()) before = readFileSync(r); } catch { }
      if (before && before.equals(after)) continue;   // copied up but not changed (opened for writing, same bytes)
      out.push({ path: p, kind: before ? "modified" : "added", before, after, mode: st.mode });
    }
  };
  walk("/");
  const shown = new Set(out.map((c) => c.path));
  for (const w of [...ov.whiteouts, ...ov.opaque]) {
    for (const f of realFiles(real(ov, w), w)) {
      if (ov.opaque.has(w) && f === w) continue;
      if (!up.exists(f) && !shown.has(f)) { shown.add(f); out.push({ path: f, kind: "deleted", before: readFileSync(real(ov, f)) }); }
    }
  }
  // directories removed in the sandbox that still exist on disk: removed after their files, deepest first, if empty
  const realDirs = (abs, rel, acc) => { try { if (!statSync(abs).isDirectory()) return acc; } catch { return acc; }
    acc.push(rel); for (const n of readdirSync(abs)) realDirs(join(abs, n), `${rel}/${n}`, acc); return acc; };
  for (const w of ov.whiteouts) for (const d of realDirs(real(ov, w), w, [])) if (!up.exists(d)) out.push({ path: d, kind: "rmdir" });
  for (const c of out) c.conflict = c.kind === "rmdir" ? null : conflictOf(ov, c);
  const rank = (c) => (c.kind === "rmdir" ? 1 : 0);
  return out.sort((a, b) => rank(a) - rank(b) || (a.kind === "rmdir" ? b.path.length - a.path.length : a.path.localeCompare(b.path)));
}

/** Has the real folder changed at this path since the sandbox first touched it? Returns a reason, or null. */
function conflictOf(ov, c) {
  const r = real(ov, c.path);
  // the nearest recorded base: the path itself, or the directory that was removed or renamed over it
  let base, p = c.path;
  for (; ; p = p.slice(0, p.lastIndexOf("/")) || "/") { if (ov.base.has(p)) { base = ov.base.get(p); break; } if (p === "/") break; }
  if (base === undefined) return null;
  if (p !== c.path) return null;   // only a directory's base: its files weren't fingerprinted one by one
  let st = null; try { st = statSync(r); } catch { }
  if (base === null) return st ? "created on disk meanwhile" : null;
  if (!st) return c.kind === "deleted" ? null : "deleted on disk meanwhile";
  if (base.dir !== undefined) return null;
  if (st.size === base.size && Math.round(st.mtimeMs) === base.mtimeMs) return null;
  return sha(readFileSync(r)) === base.hash ? null : "edited on disk meanwhile";
}

/** Unified diff of two texts (Myers), 3 lines of context. Returns {text, added, removed}. */
export function unified(a, b, path) {
  const lines_ = (t) => { const l = t.split("\n"); if (l.at(-1) === "") l.pop(); return l; };   // a final newline is not a line
  const A = lines_(a), B = lines_(b);
  if (A.length + B.length > 40000) return { text: `(too large to diff: ${A.length} -> ${B.length} lines)`, added: B.length, removed: A.length };
  // Myers' O(ND) shortest edit script, with the V arrays kept for the backtrack
  const N = A.length, M = B.length, max = N + M, off = max, V = new Int32Array(2 * max + 2), trace = [];
  let found = false;
  for (let d = 0; d <= max && !found; d++) {
    trace.push(V.slice());
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && V[off + k - 1] < V[off + k + 1]) ? V[off + k + 1] : V[off + k - 1] + 1;
      let y = x - k;
      while (x < N && y < M && A[x] === B[y]) { x++; y++; }
      V[off + k] = x;
      if (x >= N && y >= M) { found = true; break; }
    }
  }
  const ops = [];   // [type, line] with type " ", "-", "+"
  let x = N, y = M;
  for (let d = trace.length - 1; d >= 0; d--) {
    const v = trace[d], k = x - y;
    const prevK = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? k + 1 : k - 1;
    const px = v[off + prevK], py = px - prevK;
    while (x > px && y > py) ops.push([" ", A[--x]]), y--;
    if (d > 0) { if (x === px) ops.push(["+", B[--y]]); else ops.push(["-", A[--x]]); }
  }
  ops.reverse();
  let added = 0, removed = 0;
  const lines = [`--- a${path}`, `+++ b${path}`];
  for (let i = 0; i < ops.length;) {
    if (ops[i][0] === " ") { i++; continue; }
    let s = Math.max(0, i - 3), e = i;
    while (e < ops.length) {   // extend the hunk while changes are within 6 lines of each other
      let j = e; while (j < ops.length && ops[j][0] === " ") j++;
      if (j >= ops.length || j - e > 6) break;
      e = j; while (e < ops.length && ops[e][0] !== " ") e++;
    }
    e = Math.min(ops.length, e + 3);
    let la = 1, lb = 1;
    for (let j = 0; j < s; j++) { if (ops[j][0] !== "+") la++; if (ops[j][0] !== "-") lb++; }
    const h = ops.slice(s, e), na = h.filter((o) => o[0] !== "+").length, nb = h.filter((o) => o[0] !== "-").length;
    lines.push(`@@ -${na ? la : la - 1},${na} +${nb ? lb : lb - 1},${nb} @@`);   // an empty side is "-0,0", as diff writes it
    for (const [t, l] of h) { lines.push(t + l); if (t === "+") added++; if (t === "-") removed++; }
    i = e;
  }
  return { text: lines.join("\n"), added, removed };
}

/** A change as text for the person: a diff, or a one-line description. */
export function describe(c) {
  if (c.kind === "dir") return { text: `new directory ${c.path}`, added: 0, removed: 0 };
  if (c.kind === "rmdir") return { text: `remove directory ${c.path}`, added: 0, removed: 0 };
  if (c.kind === "symlink") return { text: `new symlink ${c.path} -> ${c.target}`, added: 0, removed: 0 };
  if ((c.before && isBinary(c.before)) || (c.after && isBinary(c.after)))
    return { text: `binary file ${c.kind}: ${c.path} (${c.before?.length ?? 0} -> ${c.after?.length ?? 0} bytes)`, added: 0, removed: 0 };
  return unified(c.before ? c.before.toString("utf8") : "", c.after ? c.after.toString("utf8") : "", c.path);
}

/** Write the chosen changes into the real folder. Conflicts are skipped. Returns {applied: [...], skipped: [{path, why}]}. */
export function apply(ov, changes) {
  const applied = [], skipped = [];
  for (const c of changes) {
    const why = conflictOf(ov, c);
    if (why) { skipped.push({ path: c.path, why }); continue; }
    const r = real(ov, c.path);
    try {
      if (c.kind === "dir") mkdirSync(r, { recursive: true });
      else if (c.kind === "symlink") { skipped.push({ path: c.path, why: "symlinks are not applied" }); continue; }
      else if (c.kind === "deleted") rmSync(r, { force: true });
      else if (c.kind === "rmdir") { try { rmdirSync(r); } catch (e) { if (e.code !== "ENOENT") { skipped.push({ path: c.path, why: "directory not empty on disk" }); continue; } } }
      else { mkdirSync(dirname(r), { recursive: true }); writeFileSync(r, c.after); if (process.platform !== "win32" && c.mode) chmodSync(r, c.mode & 0o7777); }
      applied.push(c.path);
      // the folder now holds what the sandbox has: that is the new base for later conflict checks
      try { const st = statSync(r); ov.base.set(c.path, { size: st.size, mtimeMs: Math.round(st.mtimeMs), hash: sha(readFileSync(r)) }); }
      catch { ov.base.set(c.path, null); }
    } catch (e) { skipped.push({ path: c.path, why: e.message }); }
  }
  return { applied, skipped };
}
