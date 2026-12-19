// Shared bits for the test suite. Every test file imports this FIRST: it points aits's data/config directories at a
// throwaway folder (so tests never touch ~/.local/share/aits or ~/.config/aits), and offers the JSPI re-exec the
// sandbox needs. The snapshot cache (~/.cache/aits) is shared on purpose: building it takes 1-2 min.
//
// Env:
//   AITS_TEST_OFFLINE=1   skip the tests that need the network (pip resolving/downloading from PyPI)
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const scratch = mkdtempSync(join(tmpdir(), "aits-test-"));
process.env.AITS_DATA = join(scratch, "data");
process.env.AITS_CONFIG = join(scratch, "config");
process.on("exit", () => { try { rmSync(scratch, { recursive: true, force: true }); } catch { } });

export const OFFLINE = !!process.env.AITS_TEST_OFFLINE && process.env.AITS_TEST_OFFLINE !== "0";
/** For `test(name, { skip: offlineSkip }, ...)`: a reason string when offline, else false. */
export const offlineSkip = OFFLINE ? "AITS_TEST_OFFLINE is set" : false;

/** The sandbox needs WebAssembly JSPI; re-exec node with the flag if this process lacks it (Node < ~24.20). */
export async function needJSPI() {
  const { ensureJSPI } = await import("../src/jspi.js");
  await ensureJSPI();
}

/** Generous per-test timeout for anything that boots a machine. */
export const SANDBOX_TIMEOUT = 180_000;

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Poll fn until it returns something truthy (or the time runs out); returns the last value. */
export async function until(fn, { tries = 30, every = 500 } = {}) {
  let v;
  for (let i = 0; i < tries; i++) { v = await fn(); if (v) return v; await sleep(every); }
  return v;
}
