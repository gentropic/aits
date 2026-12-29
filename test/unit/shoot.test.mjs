// shoot's host side (src/core/shoot.js): arguments, what a target is, where the browser is, its command line (no
// network but loopback and an approved host), copying a page's folder out of the overlay, and the capture loop
// against a fake browser. A real Edge run is in test/sandbox/shoot.test.mjs (skipped without a browser).
import "../helpers.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as S from "../../src/core/shoot.js";

test("arguments", () => {
  assert.deepEqual(S.parseArgs(["index.html", "-o", "a.png", "--size", "800x600", "--full", "--wait", "1000", "--dom", "--console"]),
    { target: "index.html", out: "a.png", w: 800, h: 600, full: true, wait: 1000, dom: true, console: true });
  assert.deepEqual(S.parseArgs(["x.html"]), { target: "x.html", out: null, w: 1280, h: 800, full: false, wait: 300, dom: false, console: false });
  assert.deepEqual(S.parseArgs([]), { help: true });
  assert.match(S.parseArgs(["x", "--size", "big"]).error, /WIDTHxHEIGHT/);
  assert.match(S.parseArgs(["a", "b"]).error, /one page at a time/);
  assert.match(S.parseArgs(["a", "--bogus"]).error, /unknown option/);
});

test("targets: a file (relative to the run's cwd), a sandbox server, an external site", () => {
  assert.deepEqual(S.classify("site/index.html", "/work"), { kind: "file", guest: "/work/site/index.html" });
  assert.deepEqual(S.classify("/attach/page.html"), { kind: "file", guest: "/attach/page.html" });
  assert.deepEqual(S.classify("file:///work/a%20b.html"), { kind: "file", guest: "/work/a b.html" });
  assert.deepEqual(S.classify("http://127.0.0.1:8000/app?x=1"), { kind: "local", port: 8000, path: "/app?x=1" });
  assert.deepEqual(S.classify("http://localhost:5173/"), { kind: "local", port: 5173, path: "/" });
  assert.deepEqual(S.classify("https://example.com/a"), { kind: "url", url: "https://example.com/a", host: "example.com" });
});

test("the browser: Edge first on Windows, then Chrome; null when none", () => {
  const env = { "ProgramFiles(x86)": "C:\\PF86", ProgramFiles: "C:\\PF" };
  assert.equal(S.findBrowser({ platform: "win32", env, exists: (p) => p === "C:\\PF86\\Microsoft\\Edge\\Application\\msedge.exe" }), "C:\\PF86\\Microsoft\\Edge\\Application\\msedge.exe");
  assert.equal(S.findBrowser({ platform: "win32", env, exists: (p) => p.endsWith("chrome.exe") }), "C:\\PF86\\Google\\Chrome\\Application\\chrome.exe");
  assert.equal(S.findBrowser({ platform: "linux", env: {}, exists: (p) => p === "/usr/bin/chromium" }), "/usr/bin/chromium");
  assert.equal(S.findBrowser({ platform: "linux", env: {}, exists: () => false }), null);
});

test("the command line: headless, its own profile, DevTools on a free port, DNS only for loopback (+ an approved host)", () => {
  const a = S.browserArgs({ profile: "C:\\t\\p", w: 800, h: 600 });
  for (const f of ["--headless=new", "--disable-gpu", "--remote-debugging-port=0", "--user-data-dir=C:\\t\\p", "--window-size=800,600", "--disable-background-networking", "--no-first-run"]) assert.ok(a.includes(f), f);
  assert.ok(a.includes("--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1"));
  assert.ok(S.browserArgs({ profile: "p", allowHost: "example.com:8443" }).includes("--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1, EXCLUDE example.com"));
  assert.equal(a.at(-1), "about:blank");
});

test("materialize: the page's folder as the overlay has it, skipping .git, .out, .shots, node_modules", () => {
  const files = { "/site/index.html": "<img src=img/a.png>", "/site/img/a.png": "PNG", "/site/.git/HEAD": "x", "/site/node_modules/m.js": "x", "/other.txt": "no" };
  const fs = {
    stat: (p) => files[p] !== undefined ? { type: "file" } : Object.keys(files).some((f) => f.startsWith(p === "/" ? "/" : p + "/")) ? { type: "dir" } : null,
    list: (p) => [...new Set(Object.keys(files).filter((f) => f.startsWith(p === "/" ? "/" : p + "/")).map((f) => f.slice(p === "/" ? 1 : p.length + 1).split("/")[0]))],
    readFile: (p) => Buffer.from(files[p]),
  };
  const out = mkdtempSync(join(tmpdir(), "aits-mat-"));
  const r = S.materialize(fs, "/site", out);
  assert.deepEqual(r, { bytes: 22, files: 2 });
  assert.equal(readFileSync(join(out, "img", "a.png"), "utf8"), "PNG");
  assert.ok(!existsSync(join(out, ".git")) && !existsSync(join(out, "node_modules")));
  assert.throws(() => S.materialize(fs, "/site", mkdtempSync(join(tmpdir(), "aits-mat-")), { limit: 5 }), /over 0 MB/);
});
