// FastFlowLM on demand: ensure() starts `flm serve lfm3:1.7b -c 131072` if nothing answers at the endpoint, and waits
// until it does; touch() marks a use; the daemon calls idleStop() to stop a server *it* started once unused for a
// while. A server someone else started is used but never stopped.
import { spawn } from "node:child_process";
import http from "node:http";

const MODEL = process.env.AITS_FLM_MODEL || "lfm3:1.7b";
const CTX = process.env.AITS_FLM_CTX || "131072";

function ping(url, ms = 1500) {
  return new Promise((done) => {
    const u = new URL(url.replace(/\/chat\/completions$/, "/models"));
    const req = http.get(u, { timeout: ms }, (res) => { res.resume(); done(res.statusCode < 500); });
    req.on("timeout", () => { req.destroy(); done(false); });
    req.on("error", () => done(false));
  });
}

export class FlmManager {
  constructor({ endpoint, log = () => {} } = {}) {
    this.endpoint = endpoint || process.env.AITS_FLM_URL || "http://127.0.0.1:52625/v1/chat/completions";
    this.log = log; this.child = null; this.lastUse = 0; this.starting = null;
  }
  get ownServer() { return !!this.child; }
  touch() { this.lastUse = Date.now(); }
  async up() { return ping(this.endpoint); }

  /** Make sure a server answers; start one if not. Resolves when it answers (or throws after timeoutMs). */
  async ensure({ timeoutMs = 120_000, onStart } = {}) {
    this.touch();
    if (await ping(this.endpoint)) return false;
    if (!this.starting) this.starting = (async () => {
      onStart?.();
      this.log(`starting FastFlowLM: flm serve ${MODEL} -c ${CTX}`);
      this.child = spawn("flm", ["serve", MODEL, "-c", CTX], { stdio: "ignore", windowsHide: true, detached: false });
      this.child.on("exit", () => { this.child = null; });
      const t0 = Date.now();
      while (Date.now() - t0 < timeoutMs) {
        if (await ping(this.endpoint)) { this.log(`FastFlowLM up after ${((Date.now() - t0) / 1000).toFixed(1)} s`); return true; }
        if (!this.child) throw new Error("flm serve exited while starting (is FastFlowLM installed? `flm` on PATH?)");
        await new Promise((r) => setTimeout(r, 1000));
      }
      throw new Error(`FastFlowLM didn't answer within ${timeoutMs / 1000} s`);
    })().finally(() => { this.starting = null; });
    return this.starting;
  }

  /** Stop the server this manager started (never someone else's). */
  stop() { if (this.child) { this.log("stopping FastFlowLM"); try { this.child.kill(); } catch { } this.child = null; } }

  /** Stop our server if unused for idleMs. */
  idleStop(idleMs) { if (this.child && !this.starting && Date.now() - this.lastUse > idleMs) this.stop(); }
}
