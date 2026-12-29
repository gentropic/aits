// --ctx and /ctx through a real Runner and Session (lfm3, no model call): the session's soft cap, the window raised to
// match, warnings as status notes, the size carried across /model, and the status event reporting the new soft cap.
import { needJSPI, SANDBOX_TIMEOUT } from "../helpers.mjs";
await needJSPI();
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const { prepare } = await import("../../src/sandbox/unkernel.js");
const { Runner } = await import("../../src/core/runner.js");

const T = { timeout: SANDBOX_TIMEOUT };
const anchor = mkdtempSync(join(tmpdir(), "aits-ctx-"));
before(async () => { await prepare({ log: (m) => console.error("prepare:", m) }); }, { timeout: 600_000 });

test("--ctx, then /ctx, then /model: soft cap, window, warnings, status", T, async () => {
  const events = [];
  const r = await Runner.create({ model: "lfm3", coach: null, ephemeral: true, bare: true, anchor, ctx: 50_000 }, { on: (ev) => events.push(ev) });
  try {
    let c = r.ctxInfo();
    assert.equal(c.soft, 50_000); assert.equal(c.window, 131_072); assert.equal(c.set, true);
    assert.ok(events.some((e) => e.type === "status" && /FastFlowLM's -c/.test(e.note || "")), "the lfm3 note at start");
    c = r.setCtx(200_000);
    assert.equal(c.soft, 200_000); assert.equal(c.window, 200_000);
    assert.ok(events.some((e) => /soft cap 200K, window 200K/.test(e.note || "")));
    r.setModel("lfm3");
    assert.equal(r.ctxInfo().soft, 200_000, "the session's size carries over a model switch");
    r.session.worker.chat = async () => ({ msg: { content: "ok" }, finish: "stop", usage: { prompt_tokens: 1234, completion_tokens: 2, cost: 0 }, ms: 1 });
    await r.send("hi");
    const st = events.filter((e) => e.type === "status" && !e.note).at(-1);
    assert.equal(st.soft, 200_000); assert.equal(st.window, 200_000);
    assert.equal(r.ctxInfo().prompt, 1234);
  } finally { await r.close(); }
});
