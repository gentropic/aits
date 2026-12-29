// The Responses adapter (src/models/responses.js) against synthetic SSE streams built from the event shapes in
// OpenAI's docs (text deltas, function calls, reasoning items, usage, response.failed), fed in awkward chunks.
// No network: post() is a fake that records the request and plays a stream back.
import "../helpers.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { chatResponses, toInput, toTools, sseParser, collect, NAMESPACE } from "../../src/models/responses.js";
import { TOOLS } from "../../src/core/tools.js";

const sse = (events) => events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
const chunks = (s, n = 7) => { const out = []; for (let i = 0; i < s.length; i += n) out.push(s.slice(i, i + n)); return out; };
const usage = { input_tokens: 75, input_tokens_details: { cached_tokens: 0 }, output_tokens: 20, output_tokens_details: { reasoning_tokens: 8 }, total_tokens: 95 };
const completed = (output, extra = {}) => ({ type: "response.completed", sequence_number: 99, response: { id: "resp_1", status: "completed", output, usage, ...extra } });

/** A fake post(): each call takes the next scripted reply ({events} for a 200 stream, or {status, body, headers}). */
function fake(replies) {
  const calls = [];
  const post = async (url, headers, body, { onData }) => {
    calls.push({ url, headers, body: JSON.parse(body) });
    const r = replies[Math.min(calls.length - 1, replies.length - 1)];
    if (r.events) { for (const c of chunks(sse(r.events).replace(/\n/g, r.crlf ? "\r\n" : "\n"))) onData(c); return { status: 200, headers: {}, text: "" }; }
    return { status: r.status, headers: r.headers || {}, text: typeof r.body === "string" ? r.body : JSON.stringify(r.body) };
  };
  return { post, calls };
}
const tokens = () => { const seen = []; const token = async (o = {}) => { seen.push(!!o.force); return `tok-${seen.length}`; }; return { token, seen }; };
const sleep = async () => {};
const MSGS = [{ role: "system", content: "You are aits." }, { role: "user", content: "say hi" }];

test("transcript -> input: instructions, messages, namespaced calls and their outputs, reasoning replayed", () => {
  const rs = [{ type: "reasoning", summary: [{ type: "summary_text", text: "plan" }], encrypted_content: "ENC" }];
  const { instructions, input } = toInput([
    { role: "system", content: "sys" },
    { role: "user", content: "task" },
    { role: "assistant", content: "looking", _rs: rs, reasoning: "plan", tool_calls: [{ id: "call_1", type: "function", function: { name: "run", arguments: "{\"lang\":\"sh\",\"code\":\"ls\"}" } }] },
    { role: "tool", tool_call_id: "call_1", content: "a.py\n[exit 0]" },
    { role: "assistant", content: "done", _raw: [{ type: "text", text: "anthropic blocks are ignored here" }] },
  ]);
  assert.equal(instructions, "sys");
  assert.ok(!input.some((i) => i.role === "system"), "no system-role items (the route rejects them)");
  assert.deepEqual(input[0], { type: "message", role: "user", content: [{ type: "input_text", text: "task" }] });
  assert.deepEqual(input[1], rs[0]);
  assert.deepEqual(input[2], { type: "message", role: "assistant", content: [{ type: "output_text", text: "looking" }] });
  assert.deepEqual(input[3], { type: "function_call", call_id: "call_1", name: "run", namespace: NAMESPACE, arguments: "{\"lang\":\"sh\",\"code\":\"ls\"}" });
  assert.deepEqual(input[4], { type: "function_call_output", call_id: "call_1", output: "a.py\n[exit 0]" });
  assert.deepEqual(input[5], { type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] });
  assert.equal(input.length, 6);
});

test("tools go in one namespace, strict, with aits's schemas", () => {
  const [ns] = toTools(TOOLS);
  assert.equal(ns.type, "namespace"); assert.equal(ns.name, NAMESPACE);
  assert.deepEqual(ns.tools.map((t) => t.name), ["run", "edit", "write", "done"]);
  for (const t of ns.tools) { assert.equal(t.type, "function"); assert.equal(t.strict, true); assert.equal(t.parameters.additionalProperties, false); }
  assert.equal(toTools([]), undefined);
});

test("the request: public endpoint, bearer token, store:false, stream:true, nothing the preview rejects", async () => {
  const f = fake([{ events: [completed([{ type: "message", role: "assistant", content: [{ type: "output_text", text: "hi" }] }])] }]);
  const { token } = tokens();
  await chatResponses({ model: "gpt-x", messages: MSGS, tools: TOOLS, token, post: f.post, sleep });
  const { url, headers, body } = f.calls[0];
  assert.equal(url, "https://api.openai.com/v1/responses");
  assert.ok(!/backend-api/.test(url));
  assert.equal(headers.Authorization, "Bearer tok-1");
  assert.equal(body.store, false); assert.equal(body.stream, true);
  assert.equal(body.model, "gpt-x"); assert.equal(body.instructions, "You are aits.");
  assert.deepEqual(body.include, ["reasoning.encrypted_content"]);   // store:false: reasoning comes back only if asked for
  for (const k of ["background", "conversation", "max_output_tokens", "max_tool_calls", "metadata", "moderation", "multi_agent", "prompt",
                   "prompt_cache_retention", "safety_identifier", "temperature", "top_logprobs", "top_p", "truncation", "user", "previous_response_id"])
    assert.ok(!(k in body), `${k} must not be sent`);
  assert.ok(!JSON.stringify(body.tools).match(/"type":"(image_generation|file_search|code_interpreter|computer_use|mcp|tool_search)"/));
});

test("a text stream: deltas, output items, usage; plan usage costs no dollars", async () => {
  const f = fake([{ crlf: true, events: [
    { type: "response.created", sequence_number: 0, response: { id: "resp_1", status: "in_progress" } },
    { type: "response.output_item.added", sequence_number: 1, output_index: 0, item: { type: "message", id: "msg_1", role: "assistant", content: [] } },
    { type: "response.output_text.delta", sequence_number: 2, item_id: "msg_1", output_index: 0, content_index: 0, delta: "Hello, " },
    { type: "response.output_text.delta", sequence_number: 3, item_id: "msg_1", output_index: 0, content_index: 0, delta: "world!" },
    { type: "response.output_item.done", sequence_number: 4, output_index: 0, item: { type: "message", id: "msg_1", role: "assistant", content: [{ type: "output_text", text: "Hello, world!" }] } },
    completed([{ type: "message", id: "msg_1", role: "assistant", content: [{ type: "output_text", text: "Hello, world!" }] }]),
  ] }]);
  const r = await chatResponses({ model: "gpt-x", messages: MSGS, tools: [], token: tokens().token, post: f.post, sleep });
  assert.equal(r.msg.content, "Hello, world!");
  assert.equal(r.msg.tool_calls, undefined);
  assert.equal(r.finish, "stop");
  assert.deepEqual(r.usage, { prompt_tokens: 75, completion_tokens: 20, cost: 0 });
  assert.equal(typeof r.ms, "number");
  assert.equal(f.calls[0].body.tools, undefined, "no tools: no tools field");
});

test("a function-call stream (the docs' event sequence, namespaced) -> tool_calls", async () => {
  const fc = { type: "function_call", id: "fc_1234xyz", call_id: "call_1234xyz", name: "run", namespace: "aits", arguments: "" };
  const args = "{\"lang\":\"sh\",\"code\":\"ls /work\"}";
  const f = fake([{ events: [
    { type: "response.output_item.added", sequence_number: 2, output_index: 0, item: fc },
    ...chunks(args, 5).map((d, i) => ({ type: "response.function_call_arguments.delta", sequence_number: 3 + i, item_id: "fc_1234xyz", output_index: 0, delta: d })),
    { type: "response.function_call_arguments.done", sequence_number: 20, item_id: "fc_1234xyz", output_index: 0, arguments: args },
    { type: "response.output_item.done", sequence_number: 21, output_index: 0, item: { ...fc, arguments: args } },
    { type: "response.completed", sequence_number: 22, response: { status: "completed", output: [], usage } },   // output may be empty: items come from output_item.done
  ] }]);
  const r = await chatResponses({ model: "gpt-x", messages: MSGS, tools: TOOLS, token: tokens().token, post: f.post, sleep });
  assert.deepEqual(r.msg.tool_calls, [{ id: "call_1234xyz", type: "function", function: { name: "run", arguments: args } }]);
  assert.equal(r.finish, "tool_calls");
});

test("reasoning: summary text shown, encrypted item kept (without its id) for the next request", async () => {
  const out = [
    { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "List the folder first." }], encrypted_content: "gAAAA-opaque" },
    { type: "function_call", id: "fc_1", call_id: "call_1", name: "aits.done", arguments: "{\"summary\":\"ok\"}" },
  ];
  const f = fake([{ events: [{ type: "response.reasoning_summary_text.delta", item_id: "rs_1", output_index: 0, summary_index: 0, delta: "List the folder first." }, completed(out)] }]);
  const r = await chatResponses({ model: "gpt-x", messages: MSGS, tools: TOOLS, token: tokens().token, post: f.post, sleep });
  assert.equal(r.msg.reasoning, "List the folder first.");
  assert.deepEqual(r.msg._rs, [{ type: "reasoning", summary: out[0].summary, encrypted_content: "gAAAA-opaque" }]);
  assert.equal(r.msg.tool_calls[0].function.name, "done", "a dotted namespace prefix is dropped");
  const { input } = toInput([...MSGS, { role: "assistant", content: "", ...r.msg }, { role: "tool", tool_call_id: "call_1", content: "ok" }]);
  assert.deepEqual(input.slice(1).map((i) => i.type), ["reasoning", "function_call", "function_call_output"]);
  assert.ok(!("id" in input[1]));
});

test("response.failed with the plan's usage limit: a clear stop with the Manage usage link, no retry", async () => {
  const f = fake([{ events: [
    { type: "response.output_text.delta", delta: "partial" },
    { type: "response.failed", response: { status: "failed", error: { code: "subscription_sharing_usage_limit_exceeded", message: "limit" } } },
  ] }]);
  await assert.rejects(chatResponses({ model: "gpt-x", messages: MSGS, tools: [], token: tokens().token, post: f.post, sleep }),
    (e) => e.name === "PlanError" && e.stop === "plan" && /usage limit/.test(e.message) && e.message.includes("https://chatgpt.com/settings/usage"));
  assert.equal(f.calls.length, 1);
});

test("usage unavailable: bounded retries, then a stop with the link", async () => {
  const failed = { events: [{ type: "response.failed", response: { error: { code: "subscription_sharing_usage_unavailable" } } }] };
  const f = fake([failed]);
  await assert.rejects(chatResponses({ model: "gpt-x", messages: MSGS, tools: [], token: tokens().token, post: f.post, sleep }),
    (e) => e.stop === "plan" && e.message.includes("https://chatgpt.com/settings/usage"));
  assert.equal(f.calls.length, 4);
  const g = fake([failed, { events: [completed([{ type: "message", content: [{ type: "output_text", text: "back" }] }])] }]);
  assert.equal((await chatResponses({ model: "gpt-x", messages: MSGS, tools: [], token: tokens().token, post: g.post, sleep })).msg.content, "back");
});

test("admission errors before the stream: 429 limit as JSON error, 403 eligibility, {detail} bodies", async () => {
  const lim = fake([{ status: 429, headers: { "x-request-id": "req_9" }, body: { error: { code: "subscription_sharing_usage_limit_exceeded", message: "x" } } }]);
  await assert.rejects(chatResponses({ model: "m", messages: MSGS, tools: [], token: tokens().token, post: lim.post, sleep }), (e) => e.stop === "plan" && /req_9/.test(e.message));
  assert.equal(lim.calls.length, 1);
  const el = fake([{ status: 403, body: { error: { code: "subscription_sharing_user_not_eligible", message: "workspace policy" } } }]);
  await assert.rejects(chatResponses({ model: "m", messages: MSGS, tools: [], token: tokens().token, post: el.post, sleep }), (e) => e.stop === "plan" && /isn't available/.test(e.message));
  const det = fake([{ status: 403, body: { detail: "region not permitted" } }]);
  await assert.rejects(chatResponses({ model: "m", messages: MSGS, tools: [], token: tokens().token, post: det.post, sleep }), (e) => e.stop === "plan" && /region not permitted/.test(e.message));
  const busy = fake([{ status: 503, body: { detail: "direct routing unavailable" } }, { events: [completed([{ type: "message", content: [{ type: "output_text", text: "ok" }] }])] }]);
  assert.equal((await chatResponses({ model: "m", messages: MSGS, tools: [], token: tokens().token, post: busy.post, sleep })).msg.content, "ok");
});

test("401: one forced token refresh and a second try", async () => {
  const f = fake([{ status: 401, body: { detail: "bad token" } }, { events: [completed([{ type: "message", content: [{ type: "output_text", text: "ok" }] }])] }]);
  const t = tokens();
  const r = await chatResponses({ model: "m", messages: MSGS, tools: [], token: t.token, post: f.post, sleep });
  assert.equal(r.msg.content, "ok");
  assert.deepEqual(t.seen, [false, true]);
  assert.equal(f.calls[1].headers.Authorization, "Bearer tok-2");
  const g = fake([{ status: 401, body: { detail: "bad token" } }]);
  await assert.rejects(chatResponses({ model: "m", messages: MSGS, tools: [], token: tokens().token, post: g.post, sleep }), (e) => e.stop === "plan" && /aits login chatgpt/.test(e.message));
  assert.equal(g.calls.length, 2);
});

test("an unsupported reasoning field is dropped once; other unsupported fields stop", async () => {
  const f = fake([{ status: 400, body: { error: { code: "subscription_sharing_unsupported_capability", param: "reasoning.summary" } } },
                  { events: [completed([{ type: "message", content: [{ type: "output_text", text: "ok" }] }])] }]);
  assert.equal((await chatResponses({ model: "m", messages: MSGS, tools: [], token: tokens().token, post: f.post, sleep })).msg.content, "ok");
  assert.ok(f.calls[0].body.reasoning && !f.calls[1].body.reasoning);
  const g = fake([{ status: 400, body: { error: { code: "subscription_sharing_unsupported_capability", param: "model" } } }]);
  await assert.rejects(chatResponses({ model: "m", messages: MSGS, tools: [], token: tokens().token, post: g.post, sleep }), (e) => e.stop === "plan" && /\(model\)/.test(e.message));
  assert.equal(g.calls.length, 1);
});

test("an unsupported include is dropped once", async () => {
  const f = fake([{ status: 400, body: { error: { code: "subscription_sharing_unsupported_capability", param: "include" } } },
                  { events: [completed([{ type: "message", content: [{ type: "output_text", text: "ok" }] }])] }]);
  assert.equal((await chatResponses({ model: "m", messages: MSGS, tools: [], token: tokens().token, post: f.post, sleep })).msg.content, "ok");
  assert.ok(f.calls[0].body.include && !f.calls[1].body.include);
});

test("a stream that ends without response.completed is retried; incomplete at the length limit reads as length", async () => {
  const f = fake([{ events: [{ type: "response.output_text.delta", delta: "half" }] }, { events: [completed([{ type: "message", content: [{ type: "output_text", text: "whole" }] }])] }]);
  assert.equal((await chatResponses({ model: "m", messages: MSGS, tools: [], token: tokens().token, post: f.post, sleep })).msg.content, "whole");
  assert.equal(f.calls.length, 2);
  const r = collect([{ type: "response.output_text.delta", delta: "and then I would" },
                     { type: "response.incomplete", response: { status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [], usage } }]);
  assert.equal(r.finish, "length"); assert.equal(r.msg.content, "and then I would");
});

test("the SSE parser: split anywhere, CRLF, [DONE] and comments skipped", () => {
  const p = sseParser();
  const text = ": keepalive\r\n\r\nevent: response.output_text.delta\r\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"a\"}\r\n\r\ndata: [DONE]\n\n";
  const got = [];
  for (const c of chunks(text, 3)) got.push(...p.push(c));
  assert.deepEqual(got, [{ type: "response.output_text.delta", delta: "a" }]);
});

test("reasoning effort: sent with the summary when given, left out when not", async () => {
  const ok = { events: [completed([{ type: "message", content: [{ type: "output_text", text: "ok" }] }])] };
  const f = fake([ok]);
  await chatResponses({ model: "m", messages: MSGS, tools: [], effort: "high", token: tokens().token, post: f.post, sleep });
  assert.deepEqual(f.calls[0].body.reasoning, { summary: "auto", effort: "high" });
  const g = fake([ok]);
  await chatResponses({ model: "m", messages: MSGS, tools: [], token: tokens().token, post: g.post, sleep });
  assert.deepEqual(g.calls[0].body.reasoning, { summary: "auto" });
});

test("a refused effort level: dropped once (the summary stays), and the caller is told", async () => {
  const ok = { events: [completed([{ type: "message", content: [{ type: "output_text", text: "ok" }] }])] };
  for (const refusal of [{ status: 400, body: { error: { code: "subscription_sharing_unsupported_capability", param: "reasoning.effort" } } },
                         { status: 400, body: { error: { type: "invalid_request_error", code: "unsupported_value", param: "reasoning.effort", message: "Unsupported value: 'ultra'" } } }]) {
    const f = fake([refusal, ok]);
    const r = await chatResponses({ model: "m", messages: MSGS, tools: [], effort: "ultra", token: tokens().token, post: f.post, sleep });
    assert.equal(r.msg.content, "ok"); assert.equal(r.effortRefused, "ultra");
    assert.deepEqual(f.calls[1].body.reasoning, { summary: "auto" });
  }
  const once = fake([{ status: 400, body: { error: { code: "unsupported_value", param: "reasoning.effort" } } }]);
  await assert.rejects(chatResponses({ model: "m", messages: MSGS, tools: [], effort: "x", token: tokens().token, post: once.post, sleep }));
  assert.equal(once.calls.length, 2, "only once: the second refusal is an error");
});
