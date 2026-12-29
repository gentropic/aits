// shoot: a screenshot of a page, taken on the host (a browser in the sandbox needs 3 GiB and 20-40 s a start:
// docs/browser-probe.md). The sandbox's `shoot` is a host command (session.js); this file is the host side.
//   - the browser: Microsoft Edge (Windows), else Chrome / Chromium; headless, a throwaway profile per call
//   - driven over the DevTools protocol (--remote-debugging-port=0 + Node's WebSocket): one path for the viewport,
//     --full (captureBeyondViewport), --dom (outerHTML after load), --console (console.*, uncaught errors, log entries)
//   - network: DNS for everything but loopback (and, for an approved external URL, its host) resolves to nothing
//     (--host-resolver-rules), so a local page can't phone out while it renders
import { spawn as spawnProc } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { pathToFileURL } from "node:url";

export const HELP = `shoot: a screenshot of a page, taken by a browser on the host.
usage: shoot PATH_OR_URL [-o OUT.png] [--size 1280x800] [--full] [--wait MS] [--dom] [--console]
  PATH        an HTML file under /work or /attach (what's in the sandbox now, unapplied edits included)
  URL         http://127.0.0.1:PORT/... for a server running in the sandbox, or an external site (asks, like curl)
  -o OUT.png  where the PNG goes (default /work/.shots/shot-N.png, which /diff leaves out)
  --size WxH  the viewport (default 1280x800)    --full   the whole page, not just the viewport
  --wait MS   extra time after load (default 300) for scripts and animations to settle
  --dom       print the DOM after load            --console  print console output and uncaught errors
Then look at it: look /work/.shots/shot-1.png
`;

/** Arguments -> {target, out, w, h, full, wait, dom, console} or {help: true} / {error}. */
export function parseArgs(args) {
  const o = { target: null, out: null, w: 1280, h: 800, full: false, wait: 300, dom: false, console: false };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-h" || a === "--help") return { help: true };
    else if (a === "-o" || a === "--out") o.out = args[++i];
    else if (a === "--size") {
      const m = String(args[++i] || "").match(/^(\d{2,5})x(\d{2,5})$/);
      if (!m) return { error: "--size wants WIDTHxHEIGHT, e.g. --size 1280x800" };
      [o.w, o.h] = [+m[1], +m[2]];
    } else if (a === "--full") o.full = true;
    else if (a === "--wait") { o.wait = +args[++i]; if (!(o.wait >= 0 && o.wait <= 60_000)) return { error: "--wait wants milliseconds, 0 to 60000" }; }
    else if (a === "--dom") o.dom = true;
    else if (a === "--console") o.console = true;
    else if (a.startsWith("-")) return { error: `unknown option ${a}` };
    else if (!o.target) o.target = a;
    else return { error: `one page at a time (got ${o.target} and ${a})` };
  }
  return o.target ? o : { help: true };
}

/** What the target is: {kind: "file", guest} | {kind: "local", port, path} | {kind: "url", url, host}. cwd: the run's. */
export function classify(target, cwd = "/work") {
  if (/^https?:\/\//i.test(target)) {
    const u = new URL(target);
    if (/^(127\.0\.0\.1|localhost|\[::1\])$/i.test(u.hostname)) return { kind: "local", port: +(u.port || (u.protocol === "https:" ? 443 : 80)), path: u.pathname + u.search + u.hash };
    return { kind: "url", url: u.href, host: u.host };
  }
  if (/^file:/i.test(target)) target = decodeURIComponent(new URL(target).pathname);
  const guest = target.startsWith("/") ? target : `${cwd.replace(/\/$/, "")}/${target}`;
  return { kind: "file", guest: guest.replace(/\/\.\//g, "/") };
}

/** The browser to use, or null. */
export function findBrowser({ platform = process.platform, env = process.env, exists = existsSync } = {}) {
  const pf = [env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", env.ProgramFiles || "C:\\Program Files", env.LOCALAPPDATA].filter(Boolean);
  const candidates = platform === "win32"
    ? pf.flatMap((d) => [join(d, "Microsoft", "Edge", "Application", "msedge.exe"), join(d, "Google", "Chrome", "Application", "chrome.exe")])
    : platform === "darwin"
      ? ["/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Chromium.app/Contents/MacOS/Chromium"]
      : ["/usr/bin/microsoft-edge", "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/snap/bin/chromium"];
  return candidates.find((p) => exists(p)) || null;
}

/** The command line: headless, a throwaway profile, DevTools on a free port, DNS only for loopback (+ allowHost). */
export function browserArgs({ profile, w = 1280, h = 800, allowHost = null }) {
  const excl = ["localhost", "127.0.0.1", ...(allowHost ? [allowHost.replace(/:\d+$/, "")] : [])].map((x) => `EXCLUDE ${x}`).join(", ");
  return ["--headless=new", "--disable-gpu", "--remote-debugging-port=0", `--user-data-dir=${profile}`, `--window-size=${w},${h}`,
          "--no-first-run", "--no-default-browser-check", "--disable-background-networking", "--disable-sync", "--disable-extensions",
          "--disable-component-update", "--disable-default-apps", "--mute-audio", "--hide-scrollbars", "--allow-file-access-from-files",
          `--host-resolver-rules=MAP * ~NOTFOUND, ${excl}`, "about:blank"];
}

/** Copy a guest directory's current files (the overlay: unapplied edits included) to a host directory. */
export function materialize(fs, guestDir, hostDir, { limit = 200 << 20, skip = new Set([".git", ".out", ".shots", "node_modules"]) } = {}) {
  let bytes = 0, files = 0;
  const walk = (g, h) => {
    mkdirSync(h, { recursive: true });
    for (const name of fs.list(g)) {
      if (skip.has(name)) continue;
      const gp = g === "/" ? `/${name}` : `${g}/${name}`, st = fs.stat(gp);
      if (!st) continue;
      if (st.type === "dir") walk(gp, join(h, name));
      else if (st.type === "file") {
        const buf = Buffer.from(fs.readFile(gp));
        bytes += buf.length; files++;
        if (bytes > limit) throw new Error(`the page's folder is over ${limit >> 20} MB; shoot a file in a smaller folder`);
        writeFileSync(join(h, name), buf);
      }
    }
  };
  walk(guestDir, hostDir);
  return { bytes, files };
}

// ---------------------------------------------------------------- the browser, over the DevTools protocol
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function devtoolsPort(profile, proc, timeoutMs) {
  const f = join(profile, "DevToolsActivePort");
  for (const t0 = Date.now(); Date.now() - t0 < timeoutMs;) {
    if (proc.exitCode !== null) throw new Error(`the browser exited at start (code ${proc.exitCode})`);
    try { const port = +readFileSync(f, "utf8").split("\n")[0]; if (port) return port; } catch { }
    await sleep(100);
  }
  throw new Error("the browser didn't open its DevTools port in time");
}
function cdp(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let id = 0;
  const pending = new Map(), listeners = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result); }
    else for (const l of listeners) l(m);
  };
  const opened = new Promise((ok, fail) => { ws.onopen = ok; ws.onerror = () => fail(new Error("couldn't connect to the browser")); });
  return {
    opened,
    send: (method, params = {}) => new Promise((resolve, reject) => { const i = ++id; pending.set(i, { resolve, reject }); ws.send(JSON.stringify({ id: i, method, params })); }),
    on: (fn) => listeners.push(fn),
    close: () => { try { ws.close(); } catch { } },
  };
}
const fmt = (a) => a.value !== undefined ? (typeof a.value === "string" ? a.value : JSON.stringify(a.value)) : a.description ?? a.type;

/** Render url: {png, dom?, console: [lines], ms, w, h}. spawn is swappable (tests). */
export async function capture({ browser, url, w = 1280, h = 800, full = false, wait = 300, dom = false, allowHost = null, timeoutMs = 60_000, spawn = spawnProc }) {
  const t0 = performance.now();
  const profile = mkdtempSync(join(tmpdir(), "aits-shoot-profile-"));
  const proc = spawn(browser, browserArgs({ profile, w, h, allowHost }), { stdio: "ignore", windowsHide: true });
  let client = null;
  const timer = setTimeout(() => { try { proc.kill(); } catch { } }, timeoutMs);
  try {
    const port = await devtoolsPort(profile, proc, Math.min(timeoutMs, 30_000));
    const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    const page = list.find((t) => t.type === "page");
    if (!page) throw new Error("the browser opened no page");
    client = cdp(page.webSocketDebuggerUrl);
    await client.opened;
    const lines = [];
    let loaded, loadedP = new Promise((r) => (loaded = r));
    client.on((m) => {
      if (m.method === "Page.loadEventFired") loaded();
      else if (m.method === "Runtime.consoleAPICalled") lines.push(`${m.params.type}: ${(m.params.args || []).map(fmt).join(" ")}`);
      else if (m.method === "Runtime.exceptionThrown") { const d = m.params.exceptionDetails || {}; lines.push(`uncaught: ${d.exception?.description || d.text}`); }
      else if (m.method === "Log.entryAdded") { const e = m.params.entry; lines.push(`${e.level}: ${e.text}${e.url ? ` (${e.url})` : ""}`); }
    });
    await client.send("Page.enable"); await client.send("Runtime.enable"); await client.send("Log.enable");
    await client.send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: false });
    const nav = await client.send("Page.navigate", { url });
    if (nav.errorText) throw new Error(`couldn't load ${url}: ${nav.errorText}`);
    await Promise.race([loadedP, sleep(Math.max(5000, timeoutMs - 10_000))]);
    if (wait) await sleep(wait);
    let clip, size = { w, h };
    if (full) {
      const m = await client.send("Page.getLayoutMetrics"), c = m.cssContentSize || m.contentSize;
      size = { w: Math.ceil(Math.max(w, c.width)), h: Math.ceil(Math.min(c.height, 16_384)) };
      clip = { x: 0, y: 0, width: size.w, height: size.h, scale: 1 };
    }
    const shot = await client.send("Page.captureScreenshot", { format: "png", ...(full ? { captureBeyondViewport: true, clip } : {}) });
    const html = dom ? (await client.send("Runtime.evaluate", { expression: "document.documentElement.outerHTML", returnByValue: true })).result?.value : undefined;
    await client.send("Browser.close").catch(() => {});
    return { png: Buffer.from(shot.data, "base64"), dom: html, console: lines, ms: Math.round(performance.now() - t0), ...size };
  } finally {
    clearTimeout(timer);
    client?.close();
    for (let i = 0; i < 20 && proc.exitCode === null; i++) await sleep(100);
    try { proc.kill(); } catch { }
    for (let i = 0; i < 10; i++) { try { rmSync(profile, { recursive: true, force: true }); break; } catch { await sleep(200); } }   // Windows holds files a moment
  }
}

/** A file: URL for a host path. */
export const fileUrl = (p) => pathToFileURL(p).href;
export const parentOf = dirname;
