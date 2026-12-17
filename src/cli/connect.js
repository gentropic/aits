// Where a TUI session runs: in aitsd if it's up (and running the same code), else in this process. Either way the
// TUI gets a Runner-shaped object. In-process sessions manage their own FastFlowLM and stop it on exit.
import { connect, RemoteRunner, spawnDaemon } from "../daemon/client.js";
import { homedir } from "node:os";
import { resolve, parse } from "node:path";

/** The folder to show as /work for a new session started here: this one, unless -i files, --no-mount, or it's the
 *  home folder or a drive root (a scratch /work then). Returns {folder, why} (why: the reason for scratch, or ""). */
export function folderFor(o, here = process.cwd()) {
  const isHome = resolve(here) === resolve(homedir()), isRoot = parse(resolve(here)).root === resolve(here);
  if (o.noMount) return { folder: null, why: "" };
  if (Object.keys(o.files || {}).length) return { folder: null, why: "" };
  if (isHome || isRoot) return { folder: null, why: isHome ? "home" : "a drive root" };
  return { folder: here, why: "" };
}

export async function openRunner(params, onEvent) {
  let c = await connect();
  if (c?.stale && !c.info.busy) {   // the daemon runs older code and nothing is running in it: swap it for a current one
    params.log2?.("aitsd runs older code; restarting it");
    await c.conn.request("shutdown").catch(() => {}); c.conn.end(); c = null;
    await new Promise((r) => setTimeout(r, 500));
    spawnDaemon();
    for (const t0 = Date.now(); !c && Date.now() - t0 < 6000;) { await new Promise((r) => setTimeout(r, 300)); c = await connect(); }
    if (!c) params.log2?.("aitsd isn't back yet; this session runs in-process");
  }
  if (c && !c.stale) {
    const files = Object.fromEntries(Object.entries(params.files || {}).map(([k, v]) => [k, Buffer.from(v).toString("base64")]));
    const { log2, ...rest } = params;
    const info = await c.conn.request("open", { params: { ...rest, files } }, onEvent);
    return { runner: new RemoteRunner(c.conn, info, onEvent), info };
  }
  if (c?.stale) { params.log2?.("aitsd runs older code but is busy; this session runs in-process"); c.conn.end(); }
  // in-process: load the sandbox code only now (a thin client never needs it)
  const [{ Runner }, { FlmManager }, { prepare }] = await Promise.all([import("../core/runner.js"), import("../core/flm.js"), import("../sandbox/unkernel.js")]);
  await prepare({ log: params.log2 || (() => {}) });
  const flm = new FlmManager({ log: params.log2 || (() => {}) });
  const env = { flm, on: onEvent };
  const runner = params.resume ? await Runner.resume(params.resume, params, env) : await Runner.create(params, env);
  const close = runner.close.bind(runner);
  runner.close = async () => { await close(); flm.stop(); };
  return { runner, info: { id: runner.id, anchor: runner.meta.anchor, folder: runner.folder, where: "local" } };
}
