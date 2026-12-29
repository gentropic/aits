// /model's menu (src/cli/modelmenu.js): what it lists (providers, their models, the ChatGPT plan only when signed in),
// the two-level state machine, and the drawn menu driven through the real Input with fake streams (arrow keys as
// escape sequences, Enter, Esc), checking it erases itself afterwards.
import "../helpers.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { PassThrough, Writable } from "node:stream";
import { modelGroups, Menu, openMenu } from "../../src/cli/modelmenu.js";
import { Input } from "../../src/cli/input.js";

const PLAN = { signedIn: true, list: [{ slug: "gpt-6.2-sol", display_name: "GPT-6.2 Sol" }, { slug: "gpt-new", display_name: "GPT New" }] };
const titles = (gs) => gs.map((g) => g.title);
const names = (g) => g.items.map((i) => i.name || `<${i.ask || "disabled"}>`);

test("groups: Local, Anthropic, ChatGPT plan, OpenRouter, each with its table models and a way to type an id", () => {
  const gs = modelGroups({ plan: PLAN });
  assert.deepEqual(titles(gs), ["Local", "Anthropic", "ChatGPT plan", "OpenRouter"]);
  const [local, anth, cg, or] = gs;
  assert.deepEqual(names(local), ["lfm3", "<openai:>"]);
  assert.deepEqual(names(anth), ["haiku", "sonnet"]);
  assert.deepEqual(names(cg), ["gpt", "chatgpt:gpt-6.2-sol", "chatgpt:gpt-new", "<chatgpt:>"]);
  assert.deepEqual(names(or), ["lfm3-or", "qwen4", "<openrouter:>"]);
  assert.match(cg.items[0].note, /gpt-6\.2-sol.*default/);
  assert.match(cg.items[1].note, /500K · plan/, "window from Codex's table");
  assert.match(cg.items[2].note, /272K · plan/, "unknown slug: the 272K fallback");
  assert.match(anth.items[0].note, /\$0\.10\/\$0\.50 per 1M/);
});

test("not signed in to ChatGPT: the group says so and offers nothing to pick", () => {
  const cg = modelGroups({ plan: { signedIn: false, list: [] } }).find((g) => g.key === "chatgpt");
  assert.equal(cg.items.length, 1); assert.ok(cg.items[0].disabled);
  assert.match(cg.items[0].label, /aits login chatgpt/);
  const m = new Menu([cg], "lfm3");
  m.key("return");
  assert.equal(m.key("return"), null, "a disabled row can't be picked");
});

test("the menu opens on the current model's provider and row; enter picks, esc goes back then cancels", () => {
  const m = new Menu(modelGroups({ plan: PLAN }), "chatgpt:gpt-new");
  assert.equal(m.level, 0); assert.equal(m.groups[m.g].key, "chatgpt");
  assert.equal(m.key("return"), null);
  assert.equal(m.level, 1); assert.equal(m.items[m.i].name, "chatgpt:gpt-new", "the current model is selected");
  assert.deepEqual(m.key("up") ?? m.key("return"), { pick: "chatgpt:gpt-6.2-sol" });
  assert.equal(m.key("escape"), null); assert.equal(m.level, 0);
  assert.deepEqual(m.key("escape"), { cancel: true });
});

test("wrapping moves, the type-an-id rows, and the current model marked", () => {
  const m = new Menu(modelGroups({ plan: PLAN }), "haiku");
  assert.equal(m.groups[m.g].key, "anthropic");
  m.key("up"); m.key("up"); assert.equal(m.groups[m.g].key, "openrouter", "up from the top wraps");
  m.key("right"); m.key("up");
  assert.deepEqual(m.key("return"), { ask: "openrouter:" });
  const lines = new Menu(modelGroups({ plan: PLAN }), "haiku");
  lines.key("return");
  const drawn = lines.lines(80);
  assert.match(drawn[0], /Anthropic/);
  assert.match(drawn[1], /^› ● haiku/);
  assert.ok(drawn.every((l) => l.length <= 80));
});

test("drawn through the real Input: ↓ ↓ enter enter picks; the menu erases itself; esc esc is null", async () => {
  const inp = new PassThrough(); let written = "";
  const out = Object.assign(new Writable({ write(c, _e, cb) { written += c.toString(); cb(); } }), { columns: 100 });
  const input = new Input(out, inp); input.start();
  const tick = () => new Promise((r) => setImmediate(r));
  const type = async (s) => { inp.write(s); await tick(); await tick(); };
  try {
    let p = openMenu({ out, input, current: "lfm3", groups: modelGroups({ plan: PLAN }) });
    assert.match(written, /model.*now lfm3/);
    await type("\x1b[B"); await type("\r");   // Local -> Anthropic, open it
    await type("\x1b[B"); await type("\r");   // haiku -> sonnet, pick
    assert.deepEqual(await p, { pick: "sonnet" });
    assert.ok(written.endsWith("\x1b[0J"), "the menu's lines are erased");
    assert.equal(input.busyKey, null, "keys go back to the TUI");
    p = openMenu({ out, input, current: "lfm3", groups: modelGroups({ plan: PLAN }) });
    await type("\r"); await type("\x1b"); await tick(); await new Promise((r) => setTimeout(r, 600)); await type("\x1b");
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(await p, null);
  } finally { input.stop(); inp.destroy(); }
});

test("/effort's list: opens on the current level, wraps, enter picks, esc cancels", async () => {
  const { ListMenu } = await import("../../src/cli/modelmenu.js");
  const items = ["low", "medium", "high"].map((v) => ({ value: v, label: v, note: `${v} thinking` }));
  const m = new ListMenu("effort · chatgpt:gpt-a", items, "medium");
  assert.equal(m.items[m.i].value, "medium");
  const drawn = m.lines(60);
  assert.match(drawn[0], /effort · chatgpt:gpt-a.*now medium/);
  assert.match(drawn[2], /^› ● medium  medium thinking$/);
  m.key("down"); m.key("down");
  assert.equal(m.items[m.i].value, "low", "wraps");
  assert.deepEqual(m.key("return"), { pick: "low" });
  assert.deepEqual(new ListMenu("e", items, null).key("escape"), { cancel: true });
  assert.match(new ListMenu("e", items, null).lines(60)[0], /now the model's default/);
});
