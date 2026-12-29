// Attachments (src/core/attach.js, the Input hooks, src/cli/clipboard.js): host path parsing (quotes, spaces, ~, several
// paths), the drag-and-drop rule, the refusals (credential places, secret files, config excludes), copying with
// de-duplicated names and an index, the references, Alt+V and a drop through the real line editor, and the clipboard
// readers with their commands faked.
import "../helpers.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { parsePaths, dropped, refusal, Attachments, refText, isAbsolute, expand } from "../../src/core/attach.js";
import { Input } from "../../src/cli/input.js";
import { readClipboard } from "../../src/cli/clipboard.js";

test("parsePaths: quoted with spaces, single quotes, bare words, ~", () => {
  assert.deepEqual(parsePaths(`"C:\\Users\\me\\My Docs\\a.pdf" 'D:\\b c.csv' C:\\x.txt`), ["C:\\Users\\me\\My Docs\\a.pdf", "D:\\b c.csv", "C:\\x.txt"]);
  assert.deepEqual(parsePaths("~/Downloads/x.pdf /tmp/y"), [join(homedir(), "Downloads/x.pdf"), "/tmp/y"]);
  assert.equal(expand("~"), homedir());
  assert.ok(isAbsolute("C:\\a") && isAbsolute("/a") && isAbsolute("~/a") && isAbsolute("\\\\server\\share") && !isAbsolute("src/a.py") && !isAbsolute("./a"));
});

test("a drop: only absolute paths that exist; anything else is just pasted text", () => {
  const real = new Set(["C:\\a b\\one.pdf", "C:\\two.png"]), exists = (p) => real.has(p);
  assert.deepEqual(dropped(`"C:\\a b\\one.pdf" C:\\two.png`, exists), ["C:\\a b\\one.pdf", "C:\\two.png"]);
  assert.equal(dropped(`C:\\two.png and some words`, exists), null);
  assert.equal(dropped(`C:\\missing.txt`, exists), null);
  assert.equal(dropped(`src/rel.py`, () => true), null, "relative paths aren't a drop");
  assert.equal(dropped("", exists), null);
  assert.deepEqual(dropped("C:\\two.png\r\nC:\\a b\\one.pdf".replace("C:\\a b\\one.pdf", `"C:\\a b\\one.pdf"`), exists), ["C:\\two.png", "C:\\a b\\one.pdf"], "one per line works too");
});

test("refusals: credential places, secret-looking files, config excludes; ordinary files pass", () => {
  for (const p of [".ssh/id_ed25519", ".aws/credentials", ".config/aits/keys/brave.key", ".claude/settings.json", ".codex/auth.json", ".gnupg/x",
                   "AppData/Local/Google/Chrome/User Data/Default/Cookies"]) assert.match(refusal(join(homedir(), p)), /credentials live/, p);
  for (const n of [".env", ".env.local", "id_rsa", "server.pem", ".netrc", "credentials.json", ".claude.json"]) assert.match(refusal(join(tmpdir(), "proj", n)), /looks like a secret/, n);
  assert.match(refusal(join(tmpdir(), "a", "secret-plan.docx"), ["secret-*"]), /matches "secret-\*"/);
  assert.match(refusal("C:\\work\\private\\x.txt", ["C:\\work\\private\\**"]), /matches/);
  assert.equal(refusal(join(tmpdir(), "report.pdf")), null);
  assert.equal(refusal(join(tmpdir(), "environment.md")), null, ".env-like only by name");
});

test("copying: files, de-duplicated names, a folder recursively (secrets inside skipped), bytes as paste-N.png, an index", () => {
  const src = mkdtempSync(join(tmpdir(), "aits-src-")), dir = join(mkdtempSync(join(tmpdir(), "aits-att-")), "attach");
  writeFileSync(join(src, "report.pdf"), "x".repeat(2048));
  mkdirSync(join(src, "data")); writeFileSync(join(src, "data", "a.csv"), "1,2\n"); writeFileSync(join(src, "data", ".env"), "TOKEN=x");
  const a = new Attachments(dir);
  let r = a.addPaths([join(src, "report.pdf"), join(src, "report.pdf"), join(src, "data"), join(src, "nope.txt"), join(src, "data", ".env")]);
  assert.deepEqual(r.added.map(refText), ["[file 1: /attach/report.pdf (2 KB)]", "[file 2: /attach/report-2.pdf (2 KB)]", "[folder 3: /attach/data (11 B)]"]);
  assert.ok(existsSync(join(dir, "data", "a.csv"))); assert.ok(!existsSync(join(dir, "data", ".env")), "a secret inside a folder isn't copied");
  assert.equal(r.refused.length, 3); assert.match(r.refused.join("|"), /no such file.*\|.*looks like a secret|looks like a secret.*no such file/);
  const img = a.addBytes(Buffer.from("png-bytes"));
  assert.equal(refText(img), "[image 4: /attach/paste-1.png]");
  assert.equal(refText(a.addBytes(Buffer.from("again"))), "[image 5: /attach/paste-2.png]");
  assert.equal(readFileSync(join(dir, "paste-1.png"), "utf8"), "png-bytes");
  assert.deepEqual(new Attachments(dir).list().map((x) => x.name), ["report.pdf", "report-2.pdf", "data", "paste-1.png", "paste-2.png"], "the index survives");
  assert.match(refText(a.addPaths([join(src, "data", "a.csv")]).added[0]), /^\[file 6: \/attach\/a\.csv/);
});

// ---------------------------------------------------------------- through the line editor
function editor() {
  const inp = new PassThrough(); let written = "";
  const out = Object.assign(new Writable({ write(c, _e, cb) { written += c.toString(); cb(); } }), { columns: 100 });
  const input = new Input(out, inp); input.start();
  const tick = () => new Promise((r) => setImmediate(r));
  return { input, type: async (s) => { inp.write(s); for (let i = 0; i < 4; i++) await tick(); }, written: () => written, close: () => { input.stop(); inp.destroy(); } };
}

test("Alt+V (ESC v) runs the hook and inserts what it gives at the cursor; plain v still types", async () => {
  const e = editor();
  try {
    e.input.hooks.altV = async () => ({ insert: "[image 1: /attach/paste-1.png] " });
    const p = e.input.readLine();
    await e.type("look at "); await e.type("\x1bv"); await e.type("please v\r");
    assert.equal(await p, "look at [image 1: /attach/paste-1.png] please v");
    e.input.hooks.altV = async () => ({ note: "nothing on the clipboard to paste" });
    const q = e.input.readLine();
    await e.type("\x1bv"); await e.type("x\r");
    assert.equal(await q, "x"); assert.match(e.written(), /nothing on the clipboard/);
  } finally { e.close(); }
});

test("a dropped set of paths asks: Enter attaches (references inserted), Esc keeps the pasted text", async () => {
  const e = editor();
  try {
    const attached = [];
    e.input.hooks.drop = (t) => (t.startsWith("C:\\") ? parsePaths(t) : null);
    e.input.hooks.attach = async (paths) => { attached.push(...paths); return { insert: "[file 1: /attach/a.pdf (1 KB)] " }; };
    let p = e.input.readLine();
    await e.type("\x1b[200~C:\\a.pdf\x1b[201~");
    assert.match(e.written(), /attach 1 file\? Enter \/ Esc keeps the text/);
    await e.type("\r"); await e.type("read it\r");
    assert.equal(await p, "[file 1: /attach/a.pdf (1 KB)] read it"); assert.deepEqual(attached, ["C:\\a.pdf"]);
    p = e.input.readLine();
    await e.type("\x1b[200~C:\\a.pdf\x1b[201~"); await e.type("\x1b"); await new Promise((r) => setTimeout(r, 600)); await e.type("\r");
    assert.equal(await p, "C:\\a.pdf", "Esc: the text as pasted");
    p = e.input.readLine();
    await e.type("\x1b[200~just some\ntext\x1b[201~\r");
    assert.equal(await p, "just some\ntext", "not paths: a normal paste, newlines kept");
  } finally { e.close(); }
});

// ---------------------------------------------------------------- clipboard readers, commands faked
const fakeExec = (answers) => async (cmd, args) => {
  const k = `${cmd} ${args.join(" ")}`;
  for (const [re, r] of answers) if (re.test(k)) return typeof r === "function" ? r(cmd, args) : r;
  return { code: -1, stdout: Buffer.alloc(0) };
};
test("clipboard on Windows: image (saved by PowerShell), files, text, nothing; over SSH a clear note", async () => {
  const ps = (out, save) => [[/^powershell\.exe -NoProfile -NonInteractive -STA -EncodedCommand/, (cmd, args) => {
    const script = Buffer.from(args.at(-1), "base64").toString("utf16le");
    if (save) writeFileSync(script.match(/Save\('([^']+)'/)[1], "PNGDATA");
    return { code: 0, stdout: Buffer.from(out) };
  }]];
  const env = {};
  assert.deepEqual(await readClipboard({ platform: "win32", env, exec: fakeExec(ps("IMAGE\r\n", true)) }), { kind: "image", png: Buffer.from("PNGDATA") });
  assert.deepEqual(await readClipboard({ platform: "win32", env, exec: fakeExec(ps("FILES\r\nC:\\a b\\x.pdf\r\nC:\\y.png\r\n")) }), { kind: "files", paths: ["C:\\a b\\x.pdf", "C:\\y.png"] });
  assert.deepEqual(await readClipboard({ platform: "win32", env, exec: fakeExec(ps(`TEXT\r\n${Buffer.from("héllo\nworld").toString("base64")}\r\n`)) }), { kind: "text", text: "héllo\nworld" });
  assert.deepEqual(await readClipboard({ platform: "win32", env, exec: fakeExec(ps("NONE\r\n")) }), { kind: "none" });
  assert.match((await readClipboard({ platform: "win32", env: { SSH_CONNECTION: "1 2 3 4" }, exec: fakeExec([]) })).error, /other machine/);
});
test("clipboard on Linux (X): copied files arrive as a uri-list", async () => {
  const exec = fakeExec([[/TARGETS/, { code: 0, stdout: Buffer.from("TARGETS\ntext/uri-list\nUTF8_STRING\n") }],
                         [/-t text\/uri-list/, { code: 0, stdout: Buffer.from("file:///home/u/a%20b.pdf\r\nfile:///tmp/c.txt\n") }]]);
  assert.deepEqual(await readClipboard({ platform: "linux", env: {}, exec }), { kind: "files", paths: ["/home/u/a b.pdf", "/tmp/c.txt"] });
});
