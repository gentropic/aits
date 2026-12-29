// The clipboard for Alt+V: an image, copied files (Explorer's Copy), or text. Windows asks Windows PowerShell
// (System.Windows.Forms.Clipboard, -STA, no window); macOS uses pngpaste / pbpaste if present; Linux wl-paste or xclip.
// readClipboard() -> {kind: "image", png: Buffer} | {kind: "files", paths} | {kind: "text", text} | {kind: "none"}
//                  | {error}. `run` is swappable (tests): (cmd, args, {encoding}) -> Promise<{code, stdout: Buffer}>.
import { spawn } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export function run(cmd, args, { timeoutMs = 10_000 } = {}) {
  return new Promise((resolve) => {
    let p;
    try { p = spawn(cmd, args, { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }); } catch { resolve({ code: -1, stdout: Buffer.alloc(0) }); return; }
    const chunks = [], timer = setTimeout(() => p.kill(), timeoutMs);
    p.stdout.on("data", (c) => chunks.push(c));
    p.on("error", () => { clearTimeout(timer); resolve({ code: -1, stdout: Buffer.alloc(0) }); });
    p.on("close", (code) => { clearTimeout(timer); resolve({ code, stdout: Buffer.concat(chunks) }); });
  });
}

const PS = (png) => `[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing
$c = [System.Windows.Forms.Clipboard]
if ($c::ContainsImage()) { $c::GetImage().Save('${png.replace(/'/g, "''")}', [System.Drawing.Imaging.ImageFormat]::Png); 'IMAGE' }
elseif ($c::ContainsFileDropList()) { 'FILES'; foreach ($f in $c::GetFileDropList()) { $f } }
elseif ($c::ContainsText()) { 'TEXT'; [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($c::GetText())) }
else { 'NONE' }`;

export async function readClipboard({ platform = process.platform, env = process.env, exec = run } = {}) {
  if (env.SSH_CONNECTION || env.SSH_TTY) return { error: "this is an SSH session: the clipboard is on the other machine" };
  if (platform === "win32") {
    const png = join(tmpdir(), `aits-clip-${process.pid}-${Date.now()}.png`);
    const r = await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-STA", "-EncodedCommand", Buffer.from(PS(png), "utf16le").toString("base64")]);
    if (r.code !== 0) return { error: "couldn't read the clipboard (Windows PowerShell)" };
    const lines = r.stdout.toString("utf8").replace(/^\uFEFF/, "").split(/\r?\n/).filter(Boolean);
    try {
      if (lines[0] === "IMAGE") return { kind: "image", png: readFileSync(png) };
      if (lines[0] === "FILES") return { kind: "files", paths: lines.slice(1) };
      if (lines[0] === "TEXT") return { kind: "text", text: Buffer.from(lines[1] || "", "base64").toString("utf8") };
      return { kind: "none" };
    } finally { rmSync(png, { force: true }); }
  }
  if (platform === "darwin") {
    const img = await exec("pngpaste", ["-"]);
    if (img.code === 0 && img.stdout.length > 8) return { kind: "image", png: img.stdout };
    const t = await exec("pbpaste", []);
    return t.code === 0 && t.stdout.length ? { kind: "text", text: t.stdout.toString("utf8") } : img.code === -1 ? { error: "no image tool: brew install pngpaste" } : { kind: "none" };
  }
  // Linux: Wayland first, then X
  const tools = env.WAYLAND_DISPLAY ? [["wl-paste", ["--list-types"], (t) => ["wl-paste", ["--no-newline", "--type", t]]]] : [];
  tools.push(["xclip", ["-selection", "clipboard", "-t", "TARGETS", "-o"], (t) => ["xclip", ["-selection", "clipboard", "-t", t, "-o"]]]);
  for (const [cmd, list, get] of tools) {
    const types = await exec(cmd, list);
    if (types.code !== 0) continue;
    const ts = types.stdout.toString("utf8").split(/\s+/);
    const pick = async (t) => { const [c, a] = get(t); const r = await exec(c, a); return r.code === 0 ? r.stdout : null; };
    if (ts.includes("image/png")) { const b = await pick("image/png"); if (b) return { kind: "image", png: b }; }
    if (ts.includes("text/uri-list")) {
      const b = await pick("text/uri-list");
      const paths = b ? b.toString("utf8").split(/\r?\n/).filter((l) => l.startsWith("file://")).map((u) => fileURLToPath(u, { windows: false })) : [];
      if (paths.length) return { kind: "files", paths };
    }
    const tt = ts.find((t) => /^(text\/plain;charset=utf-8|UTF8_STRING|text\/plain|STRING)$/.test(t));
    if (tt) { const b = await pick(tt); if (b) return { kind: "text", text: b.toString("utf8") }; }
    return { kind: "none" };
  }
  return { error: "no clipboard tool found (wl-paste or xclip)" };
}
