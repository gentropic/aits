// aits: agent in the shell. The core library: a Session emits events; front ends render them.
export { Session } from "./core/session.js";
export { MODELS, resolveModel } from "./models/table.js";
export { prepare as prepareSandbox, open as openSandbox } from "./sandbox/unkernel.js";

/** unkernel needs JSPI; Node 24 before ~24.20 has it behind a flag. Relaunch this process with the flag if missing. */
export async function ensureJSPI() {
  if (typeof WebAssembly.Suspending === "function") return;
  const { spawnSync } = await import("node:child_process");
  const r = spawnSync(process.execPath, ["--experimental-wasm-jspi", ...process.execArgv, ...process.argv.slice(1)], { stdio: "inherit" });
  process.exit(r.status ?? 1);
}
