// Attachments: files the person hands the agent. Each session has its own folder (sessions/<id>/attach, or a temp
// folder for runs that save nothing), mounted read-only in the sandbox as /attach: not /work, so never in /diff or
// /apply, and kept with the session. Ways in (the TUI): /attach <paths>, @<absolute path> in a message, a drag and drop
// (a paste that is only paths), Alt+V (a clipboard image or copied files). Every way copies the file here and puts a
// reference in the message: [image N: /attach/paste-N.png] or [file N: /attach/report.pdf (240 KB)].
// Nothing is copied without the person's action, and credential places and secret files are refused, with a reason.
import { readdirSync, statSync, mkdirSync, copyFileSync, writeFileSync, readFileSync, existsSync, lstatSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, join, resolve, sep } from "node:path";

export const GUEST = "/attach";
export const BIG = 50 << 20;   // a folder over this asks for a second look (a warning; it still copies)
const IMAGE = /\.(png|jpe?g|gif|webp|bmp|tiff?|svg)$/i;

// where credentials live: never copied, whatever the person points at
const home = () => homedir();
const SECRET_DIRS = () => [".ssh", ".aws", ".gnupg", ".claude", ".codex", ".azure", ".kube", ".docker", ".config/aits/keys", ".config/gcloud",
  ".config/gh", ".mozilla", ".config/google-chrome", ".config/chromium", ".config/BraveSoftware", "Library/Application Support/Google/Chrome",
  "Library/Application Support/Firefox", "AppData/Local/Google/Chrome/User Data", "AppData/Local/Microsoft/Edge/User Data",
  "AppData/Local/BraveSoftware", "AppData/Roaming/Mozilla/Firefox"].map((d) => join(home(), d));
const SECRET_FILES = /^(\.env(\..*)?|\.netrc|\.npmrc|\.pypirc|\.git-credentials|\.claude\.json|id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|.*\.(pem|p12|pfx|kdbx)|credentials(\.json)?)$/i;
const glob = (pat) => new RegExp(`^${pat.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*/g, "\0").replace(/\*/g, "[^/\\\\]*").replace(/\0/g, ".*").replace(/\?/g, ".")}$`, "i");

/** Why a path may not be attached (null: it may). exclude: config.json "attach": {"exclude": [glob, ...]}. */
export function refusal(path, exclude = []) {
  const abs = resolve(path), low = abs.toLowerCase(), name = basename(abs);
  for (const d of SECRET_DIRS()) { const dl = resolve(d).toLowerCase(); if (low === dl || low.startsWith(dl + sep.toLowerCase()) || low.startsWith(dl + "/")) return `${abs} is in ${d}, where credentials live`; }
  if (SECRET_FILES.test(name)) return `${name} looks like a secret (keys, tokens, .env)`;
  const fwd = abs.replace(/\\/g, "/");
  for (const p of exclude) if (glob(p).test(name) || glob(p.replace(/\\/g, "/")).test(fwd)) return `${name} matches "${p}" in config.json's attach exclude`;
  return null;
}

/** Host paths from typed or pasted text: "quoted with spaces", 'single', or bare words; ~ expands. */
export function parsePaths(text) {
  const out = [], re = /"([^"]+)"|'([^']+)'|(\S+)/g;
  for (let m; (m = re.exec(String(text || "")));) out.push(expand(m[1] ?? m[2] ?? m[3]));
  return out;
}
export const expand = (p) => (p === "~" ? home() : /^~[\\/]/.test(p) ? join(home(), p.slice(2)) : p);
export const isAbsolute = (p) => /^([A-Za-z]:[\\/]|\\\\|\/|~[\\/]?)/.test(p);

/** A drag and drop: a paste that is nothing but absolute paths to things that exist. Returns them, or null. */
export function dropped(text, exists = existsSync) {
  const t = String(text || "").trim();
  if (!t || t.includes("\n") && !t.split(/\r?\n/).every((l) => l.trim())) return null;
  const toks = [], re = /"([^"]+)"|'([^']+)'|(\S+)/g;
  for (let m; (m = re.exec(t.replace(/\r?\n/g, " ")));) toks.push(m[1] ?? m[2] ?? m[3]);
  if (!toks.length || !toks.every((p) => isAbsolute(p) && exists(expand(p)))) return null;
  return toks.map(expand);
}

const size = (n) => (n >= 1 << 20 ? `${(n / 2 ** 20).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`);
/** The reference that goes in the message. */
export const refText = (a) => a.kind === "image" ? `[image ${a.n}: ${a.guest}]` : `[${a.dir ? "folder" : "file"} ${a.n}: ${a.guest} (${size(a.bytes)})]`;

function treeBytes(p) {
  const st = lstatSync(p);
  if (st.isSymbolicLink()) return 0;
  if (!st.isDirectory()) return st.size;
  return readdirSync(p).reduce((n, f) => n + treeBytes(join(p, f)), 0);
}
function copyTree(from, to, exclude, skipped) {
  mkdirSync(to, { recursive: true });
  for (const f of readdirSync(from)) {
    const src = join(from, f), st = lstatSync(src);
    if (st.isSymbolicLink()) continue;
    const why = refusal(src, exclude);
    if (why) { skipped.push(why); continue; }
    if (st.isDirectory()) copyTree(src, join(to, f), exclude, skipped); else copyFileSync(src, join(to, f));
  }
}

export class Attachments {
  constructor(dir, exclude = []) { this.dir = dir; this.exclude = exclude; mkdirSync(dir, { recursive: true }); this.index = `${dir}.index.json`; }
  /** What's here now, numbered in the order it came: [{n, name, kind, guest, bytes, dir}]. The index sits next to the
   *  folder, not in it, so it never shows in /attach (sessions from before kept it inside: read as a fallback). */
  list() {
    for (const f of [this.index, join(this.dir, ".index.json")]) { try { return JSON.parse(readFileSync(f, "utf8")); } catch { } }
    return [];
  }
  #add(name, kind, bytes, isDir = false) {
    const idx = this.list(), a = { n: idx.length + 1, name, kind, guest: `${GUEST}/${name}`, bytes, ...(isDir ? { dir: true } : {}) };
    idx.push(a);
    writeFileSync(this.index, JSON.stringify(idx, null, 1));
    return a;
  }
  /** A free name: report.pdf, then report-2.pdf, report-3.pdf... */
  #free(name) {
    const ext = extname(name), stem = name.slice(0, name.length - ext.length);
    let n = name;
    for (let i = 2; existsSync(join(this.dir, n)); i++) n = `${stem}-${i}${ext}`;
    return n;
  }
  /** Copy host files or folders in. Returns {added: [attachment], refused: [reason], warnings: [text]}. */
  addPaths(paths, { confirmBig = () => true } = {}) {
    const added = [], refused = [], warnings = [];
    for (const raw of paths) {
      const p = resolve(expand(raw));
      if (!existsSync(p)) { refused.push(`${raw}: no such file or folder`); continue; }
      const why = refusal(p, this.exclude);
      if (why) { refused.push(why); continue; }
      const st = statSync(p);
      if (st.isDirectory()) {
        const bytes = treeBytes(p);
        if (bytes > BIG) { warnings.push(`${p} is ${size(bytes)}`); if (!confirmBig(p, bytes)) { refused.push(`${p}: not copied (${size(bytes)})`); continue; } }
        const name = this.#free(basename(p)), skipped = [];
        copyTree(p, join(this.dir, name), this.exclude, skipped);
        refused.push(...skipped.map((s) => `inside ${basename(p)}: ${s}`));
        added.push(this.#add(name, "file", bytes, true));
      } else {
        const name = this.#free(basename(p));
        copyFileSync(p, join(this.dir, name));
        added.push(this.#add(name, IMAGE.test(name) ? "image" : "file", st.size));
      }
    }
    return { added, refused, warnings };
  }
  /** Bytes from the clipboard (an image): paste-N.png. */
  addBytes(buf, ext = "png") {
    const k = this.list().filter((a) => /^paste-\d+\./.test(a.name)).length + 1;
    const name = this.#free(`paste-${k}.${ext}`);
    writeFileSync(join(this.dir, name), buf);
    return this.#add(name, "image", buf.length);
  }
}
