// Images on demand (`look`): who can see, how each adapter sends an image that rides on a tool result (Anthropic: an
// image block inside tool_result; Responses: an input_image in function_call_output's array), chat endpoints never
// get them, and masking turns old ones into a line saying what was there (with their tokens counted as freed).
import "../helpers.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { convert } from "../../src/models/anthropic.js";
import { toInput } from "../../src/models/responses.js";
import { strip } from "../../src/models/openai.js";
import { view, nextMaskBefore, imageTokens } from "../../src/core/context.js";
import { resolveModel, imageLimit, MODELS } from "../../src/models/table.js";
import { writeCreds, modelsPath, credPath } from "../../src/models/chatgpt-auth.js";
import { configDir, writeConfig } from "../../src/core/ledger.js";

const IMG = { path: "/work/plot.png", mime: "image/png", data: "iVBORw0KGgo=", w: 800, h: 600, orig: "1600 1200", crop: null, step: 3 };
const transcript = () => [
  { role: "system", content: "sys" },
  { role: "user", content: "look at the plot" },
  { role: "assistant", content: "", tool_calls: [{ id: "call_1", type: "function", function: { name: "run", arguments: "{\"lang\":\"sh\",\"code\":\"look plot.png\"}" } }] },
  { role: "tool", tool_call_id: "call_1", content: "[/work/plot.png (1600x1200) is attached to this result, sent at 800x600]", _step: 3, _exit: 0, _images: [IMG] },
];

test("Anthropic: the image is a base64 image block inside the tool_result", () => {
  const { messages } = convert(view(transcript()));
  const tr = messages.at(-1).content[0];
  assert.equal(tr.type, "tool_result"); assert.equal(tr.tool_use_id, "call_1");
  assert.deepEqual(tr.content[1], { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } });
  assert.equal(tr.content[0].type, "text"); assert.match(tr.content[0].text, /attached to this result/);
});

test("Responses: function_call_output carries an array of input_text + input_image (data URL, detail high)", () => {
  const { input } = toInput(view(transcript()));
  const out = input.at(-1);
  assert.equal(out.type, "function_call_output"); assert.equal(out.call_id, "call_1");
  assert.deepEqual(out.output[1], { type: "input_image", image_url: "data:image/png;base64,iVBORw0KGgo=", detail: "high" });
  assert.equal(out.output[0].type, "input_text");
  const plain = toInput([{ role: "tool", tool_call_id: "c", content: "text only" }]).input[0];
  assert.equal(plain.output, "text only", "no images: still a plain string");
});

test("chat-completions endpoints never get images", () => {
  assert.ok(!("_images" in strip(view(transcript())[3])));
});

test("masking: an old image becomes a line naming it; its tokens count as freed", () => {
  const t = transcript();
  const v = view(t, { maskBefore: 4 });
  assert.equal(v[3]._images, undefined);
  assert.match(v[3].content, /\[image \/work\/plot\.png, looked at in step 3\]$/);
  assert.equal(imageTokens([IMG]), 640);
  // with enough of them, masking moves even though the text is tiny
  const many = [{ role: "system", content: "" }];
  for (let i = 0; i < 6; i++) many.push({ role: "tool", content: "x", _step: i + 1, _images: [{ ...IMG, w: 1568, h: 1000 }] });
  assert.ok(nextMaskBefore(many, { soft: 10_000, lastPrompt: 9_000, keep: 2 }) > 0);
});

test("who can see: Claude models, ChatGPT models whose list says image; config can switch it off; lfm3 never", () => {
  assert.ok(imageLimit(MODELS.haiku)); assert.equal(imageLimit(MODELS.haiku).max, 1568);
  assert.equal(imageLimit(MODELS.lfm3), null); assert.equal(imageLimit(MODELS.qwen4), null);
  writeCreds({ client_id: "oaiapp_t", refresh_token: "RT", plan_enabled: true });
  mkdirSync(configDir(), { recursive: true });
  writeFileSync(modelsPath(), JSON.stringify({ models: [{ slug: "gpt-a" }, { slug: "gpt-b" }], raw: [{ slug: "gpt-a", input_modalities: ["text", "image"] }, { slug: "gpt-b", input_modalities: ["text"] }] }));
  assert.equal(imageLimit(resolveModel("chatgpt:gpt-a").spec).max, 2048);
  assert.equal(imageLimit(resolveModel("chatgpt:gpt-b").spec), null);
  writeConfig({ models: { "chatgpt:gpt-a": { vision: false } } });
  assert.equal(imageLimit(resolveModel("chatgpt:gpt-a").spec), null);
  writeConfig({ models: {} });
  rmSync(credPath(), { force: true }); rmSync(modelsPath(), { force: true });
});
