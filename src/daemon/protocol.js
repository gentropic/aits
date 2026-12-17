// What the daemon and its clients share: where the pipe is, the access token, and the code version.
//   pipe:    \\.\pipe\aits-<user> on Windows, ~/.cache/aits/aitsd.sock elsewhere
//   token:   ~/.config/aits/daemon.token, written by the daemon (user-only); a client must present it
//   version: a hash of src/**, so a client running newer code than the daemon can ask it to restart
// Messages are JSON lines. Client -> daemon: {rid, op, ...}. Daemon -> client: {rid, ok, result|error} for answers,
// {sid, rid?, event} for session events (rid tags the events of an `open` until the client knows the session id).
import { readFileSync, writeFileSync, mkdirSync, readdirSync, statSync, existsSync, chmodSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { userInfo } from "node:os";
import { configDir } from "../core/ledger.js";
import { cacheDir } from "../sandbox/paths.js";

export const pipePath = () => process.env.AITSD_PIPE || (process.platform === "win32"
  ? `\\\\.\\pipe\\aits-${userInfo().username}` : join(cacheDir(), "aitsd.sock"));

const tokenFile = () => join(configDir(), "daemon.token");
export function readToken() { try { return readFileSync(tokenFile(), "utf8").trim(); } catch { return null; } }
export function newToken() {
  const t = randomBytes(24).toString("hex");
  mkdirSync(configDir(), { recursive: true });
  writeFileSync(tokenFile(), t, { mode: 0o600 });
  try { chmodSync(tokenFile(), 0o600); } catch { }
  return t;
}

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..");
export function codeVersion() {
  const h = createHash("sha256");
  const walk = (d) => { for (const n of readdirSync(d).sort()) { const p = join(d, n); if (statSync(p).isDirectory()) walk(p); else if (n.endsWith(".js")) h.update(n).update(readFileSync(p)); } };
  walk(SRC);
  return h.digest("hex").slice(0, 12);
}

/** Split a socket's data into JSON messages. */
export function lines(sock, onMessage) {
  let buf = "";
  sock.setEncoding("utf8");
  sock.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      if (line.trim()) { try { onMessage(JSON.parse(line)); } catch { } }
    }
  });
}
export const send = (sock, msg) => { if (!sock.destroyed) sock.write(JSON.stringify(msg) + "\n"); };
