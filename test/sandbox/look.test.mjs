// `look` end to end: an image made in the sandbox, cropped and scaled there (ImageMagick), attached to that step's tool
// result for a model that can see (a ChatGPT-plan worker from a fake sign-in; the model call is scripted); a note,
// exit 0, for a model that can't, or with "images": "off".
import { needJSPI, SANDBOX_TIMEOUT } from "../helpers.mjs";
await needJSPI();
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
const { prepare } = await import("../../src/sandbox/unkernel.js");
const { Session } = await import("../../src/core/session.js");
const { writeCreds, modelsPath } = await import("../../src/models/chatgpt-auth.js");
const { configDir, writeConfig } = await import("../../src/core/ledger.js");

const T = { timeout: SANDBOX_TIMEOUT };
before(async () => {
  await prepare({ log: (m) => console.error("prepare:", m) });
  writeCreds({ client_id: "oaiapp_t", ext_agent_host_id: "urn:uuid:h", refresh_token: "RT", access_token: "AT", expires_at: Date.now() + 3600_000, plan_enabled: true });
  mkdirSync(configDir(), { recursive: true });
  writeFileSync(modelsPath(), JSON.stringify({ models: [{ slug: "gpt-v" }], raw: [{ slug: "gpt-v", input_modalities: ["text", "image"] }] }));
}, { timeout: 600_000 });

const run = (code, i) => ({ msg: { content: "", tool_calls: [{ id: `c${i}`, type: "function", function: { name: "run", arguments: JSON.stringify({ lang: "sh", code }) } }] }, usage: { prompt_tokens: 10, completion_tokens: 5 }, finish: "tool_calls", ms: 1 });
const done = { msg: { content: "", tool_calls: [{ id: "cd", type: "function", function: { name: "done", arguments: "{\"summary\":\"ok\"}" } }] }, usage: { prompt_tokens: 10, completion_tokens: 5 }, finish: "tool_calls", ms: 1 };
async function lookWith(model, code) {
  const s = await Session.create({ model, approve: "refuse", files: {} });
  const events = []; s.on((e) => events.push(e));
  let i = 0;
  const replies = [run("magick -size 2400x1800 xc:red big.png && magick -size 300x200 xc:green small.jpg && echo made", 0), run(code, 1), done];
  s.worker = { ...s.worker, chat: async () => replies[i++] };
  try { await s.send("look"); return { tool: s.transcript.filter((m) => m.role === "tool")[1], events }; } finally { await s.close(); }
}

test("a model that can see: the scaled image rides on the step's result", T, async () => {
  const { tool, events } = await lookWith("chatgpt:gpt-v", "look big.png");
  assert.match(tool.content, /\/work\/big\.png \(2400x1800\) is attached to this result, sent at \d+x\d+/);
  assert.equal(tool._images.length, 1);
  const im = tool._images[0];
  assert.equal(im.mime, "image/png"); assert.equal(im.step, 2);
  assert.ok(im.w <= 2048 && im.w * im.h <= 2_560_000 * 1.01 && Math.abs(im.w / im.h - 4 / 3) < 0.01, `${im.w}x${im.h}`);   // the long side, then the area (ImageMagick rounds a hair over)
  assert.ok(Buffer.from(im.data, "base64").subarray(1, 4).toString() === "PNG");
  assert.ok(events.some((e) => e.type === "look" && e.path === "/work/big.png"));
});

test("--crop before scaling; a jpeg stays a jpeg", T, async () => {
  const a = await lookWith("chatgpt:gpt-v", "look big.png --crop 100,50,400,300");
  assert.equal(a.tool._images[0].w, 400); assert.equal(a.tool._images[0].h, 300);
  assert.match(a.tool.content, /cropped to 100,50,400,300/);
  const b = await lookWith("chatgpt:gpt-v", "view small.jpg");
  assert.equal(b.tool._images[0].mime, "image/jpeg"); assert.equal(b.tool._images[0].w, 300);
});

test("a model that can't see, or images off: a note on inspecting it in code, exit 0, nothing attached", T, async () => {
  const a = await lookWith("lfm3", "look big.png");
  assert.match(a.tool.content, /this model \(lfm3\) can't view images; inspect it in code instead/);
  assert.match(a.tool.content, /from PIL import Image/); assert.match(a.tool.content, /\[exit 0\]/);
  assert.equal(a.tool._images, undefined);
  writeConfig({ images: "off" });
  try {
    const b = await lookWith("chatgpt:gpt-v", "look big.png");
    assert.match(b.tool.content, /images are off/); assert.equal(b.tool._images, undefined);
  } finally { writeConfig({ images: "auto" }); }
});

test("bad input: no such file, not an image, a malformed crop", T, async () => {
  assert.match((await lookWith("chatgpt:gpt-v", "look nope.png")).tool.content, /no such file/);
  assert.match((await lookWith("chatgpt:gpt-v", "echo hi > t.txt; look t.txt")).tool.content, /isn't an image ImageMagick can read/);
  assert.match((await lookWith("chatgpt:gpt-v", "look big.png --crop 1,2")).tool.content, /--crop wants x,y,w,h/);
});
