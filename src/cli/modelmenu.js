// /model with no argument: a two-level menu (providers, then their models) drawn below the prompt in plain ANSI.
// No alternate screen: like the session picker, it redraws only its own lines and erases them when it closes.
// ↑↓ move · Enter or → opens / picks · ← or Esc goes back (Esc at the top cancels) · Ctrl-C cancels.
// The state machine (modelGroups, Menu) is pure, so the tests drive it with key names; openMenu() wires it to the TUI.
import { MODELS, isPlanName, chatgptWindow } from "../models/table.js";
import { cachedModels, signedIn } from "../models/chatgpt-auth.js";

const K = (n) => (n >= 1_000_000 ? `${n / 1_000_000}M` : `${Math.round(n / 1000)}K`);
const d = (x) => (x < 1 ? x.toFixed(2) : String(x));
const usd = (p) => (p.in === 0 && p.out === 0 ? "free" : `$${d(p.in)}/$${d(p.out)} per 1M`);
const GROUPS = { local: "Local", anthropic: "Anthropic", chatgpt: "ChatGPT plan", openrouter: "OpenRouter" };

/** The menu's content: [{title, note, items: [{name?, label, note, ask?, disabled?}]}]. plan: the ChatGPT sign-in state. */
export function modelGroups({ models = MODELS, plan = { signedIn: signedIn(), list: cachedModels() } } = {}) {
  const groups = Object.fromEntries(Object.entries(GROUPS).map(([k, title]) => [k, { key: k, title, items: [] }]));
  for (const [name, s] of Object.entries(models)) {
    const g = groups[s.provider] ??= { key: s.provider, title: s.provider, items: [] };
    g.items.push({ name, label: name, note: [s.model, s.window ? K(s.window) : "", s.price ? usd(s.price) : ""].filter(Boolean).join(" · ") });
  }
  groups.local.items.push({ label: "local server…", note: "an OpenAI-compatible URL#model", ask: "openai:" });
  groups.openrouter.items.push({ label: "type an id…", note: "any OpenRouter model", ask: "openrouter:" });
  const cg = groups.chatgpt;
  if (!plan.signedIn) { cg.note = "not signed in"; cg.items.push({ label: "not signed in: run aits login chatgpt", disabled: true }); }
  else {
    const list = plan.list || [];
    if (list.length) cg.items.push({ name: "gpt", label: "gpt", note: `= ${list[0].slug} (the account's default) · plan` });
    for (const m of list) cg.items.push({ name: `chatgpt:${m.slug}`, label: `chatgpt:${m.slug}`, note: [m.display_name !== m.slug ? m.display_name : "", K(chatgptWindow(m.slug, list)), "plan"].filter(Boolean).join(" · ") });
    cg.items.push({ label: "type an id…", note: "a model id the account offers", ask: "chatgpt:" });
    cg.note = "your ChatGPT plan's usage";
  }
  for (const g of Object.values(groups)) g.note ??= `${g.items.filter((i) => i.name).length} model${g.items.filter((i) => i.name).length === 1 ? "" : "s"}`;
  return Object.values(groups).filter((g) => g.items.length);
}

const groupOf = (name, models = MODELS) => isPlanName(name) ? "chatgpt" : models[name]?.provider || (/^openrouter:/.test(name || "") ? "openrouter" : /^openai:/.test(name || "") ? "local" : null);

/** The menu state. key(name) -> null (keep going) or {pick: name} / {ask: prefix} / {cancel: true}. */
export class Menu {
  constructor(groups, current, models = MODELS) {
    this.groups = groups; this.current = current;
    const gi = groups.findIndex((g) => g.key === groupOf(current, models));
    this.level = 0; this.g = Math.max(0, gi); this.i = 0;
  }
  get items() { return this.groups[this.g].items; }
  #open() {
    this.level = 1;
    const at = this.items.findIndex((it) => it.name === this.current);
    this.i = Math.max(0, at >= 0 ? at : this.items.findIndex((it) => !it.disabled));
  }
  key(name) {
    if (name === "cancel") return { cancel: true };
    if (this.level === 0) {
      if (name === "up") this.g = (this.g - 1 + this.groups.length) % this.groups.length;
      else if (name === "down") this.g = (this.g + 1) % this.groups.length;
      else if (name === "return" || name === "right") this.#open();
      else if (name === "escape" || name === "left") return { cancel: true };
      return null;
    }
    const n = this.items.length;
    if (name === "up") this.i = (this.i - 1 + n) % n;
    else if (name === "down") this.i = (this.i + 1) % n;
    else if (name === "escape" || name === "left") this.level = 0;
    else if (name === "return" || name === "right") {
      const it = this.items[this.i];
      if (it.disabled) return null;
      return it.ask ? { ask: it.ask } : { pick: it.name };
    }
    return null;
  }
  /** The lines to draw (ANSI styling through st: {dim, bold, inv, cyan}), cut to width. */
  lines(width = 100, st = { dim: (s) => s, bold: (s) => s, inv: (s) => s, cyan: (s) => s }) {
    const cut = (s, w) => (s.length > w ? s.slice(0, Math.max(0, w - 1)) + "…" : s);
    const row = (sel, mark, label, note, cur) => {
      const left = cut(`${mark}${label}`, width - 3), rest = width - left.length - 4;
      return `${sel ? st.inv("›") : " "} ${cur ? st.cyan(left) : left}${note && rest > 4 ? "  " + st.dim(cut(note, rest)) : ""}`;
    };
    const head = this.level === 0
      ? `${st.bold("model")} ${st.dim(`now ${this.current} · ↑↓ move · enter open · esc cancel`)}`
      : `${st.bold("model")} ${st.dim("›")} ${st.bold(this.groups[this.g].title)} ${st.dim("· ↑↓ move · enter pick · ← or esc back")}`;
    if (this.level === 0) return [head, ...this.groups.map((g, k) => row(k === this.g, "", g.title, g.note, g.key === groupOf(this.current)))];
    return [head, ...this.items.map((it, k) => row(k === this.i, it.name === this.current ? "● " : "  ", it.label, it.note, it.name === this.current))];
  }
}

/** A one-level list (/effort): items [{value, label, note}], the current one marked ●. key() as Menu's. */
export class ListMenu {
  constructor(title, items, current) { this.title = title; this.items = items; this.current = current; this.i = Math.max(0, items.findIndex((it) => it.value === current)); }
  key(name) {
    const n = this.items.length;
    if (name === "cancel" || name === "escape" || name === "left") return { cancel: true };
    if (name === "up") this.i = (this.i - 1 + n) % n;
    else if (name === "down") this.i = (this.i + 1) % n;
    else if (name === "return" || name === "right") return { pick: this.items[this.i].value };
    return null;
  }
  lines(width = 100, st = { dim: (s) => s, bold: (s) => s, inv: (s) => s, cyan: (s) => s }) {
    const cut = (s, w) => (s.length > w ? s.slice(0, Math.max(0, w - 1)) + "…" : s);
    return [`${st.bold(this.title)} ${st.dim(`now ${this.current || "the model's default"} · ↑↓ move · enter pick · esc cancel`)}`,
      ...this.items.map((it, k) => {
        const cur = it.value === this.current, left = cut(`${cur ? "● " : "  "}${it.label}`, width - 3), rest = width - left.length - 4;
        return `${k === this.i ? st.inv("›") : " "} ${cur ? st.cyan(left) : left}${it.note && rest > 4 ? "  " + st.dim(cut(it.note, rest)) : ""}`;
      })];
  }
}
/** /effort's menu: the worker's levels with their descriptions, the default noted. Resolves with {pick} or null. */
export function openEffortMenu({ out, input, info, style }) {
  const items = info.levels.map((l) => ({ value: l.effort, label: l.effort, note: `${l.description}${l.effort === info.default ? " (the default)" : ""}` }));
  return runMenu(new ListMenu(`effort · ${info.model}`, items, info.effort), { out, input, style });
}

/** Show the menu under the prompt; resolves with {pick}, {ask} or null. input: the TUI's Input (keys via busy()). */
export function openMenu({ out, input, current, groups = modelGroups(), style }) {
  return runMenu(new Menu(groups, current), { out, input, style });
}

/** Draw a menu (Menu or ListMenu) under the prompt and feed it keys until it answers; then erase it. */
export function runMenu(menu, { out, input, style }) {
  let drawn = 0;
  const draw = () => {
    const lines = menu.lines((out.columns || 100) - 1, style);
    while (lines.length < drawn) lines.push("");
    out.write((drawn ? `\x1b[${drawn}A` : "") + lines.map((l) => `\r\x1b[2K${l}`).join("\n") + "\n");
    drawn = lines.length;
  };
  draw();
  return new Promise((done) => {
    input.busy((str, key = {}) => {
      const name = key.ctrl && key.name === "c" ? "cancel" : key.name;
      const r = menu.key(name);
      if (!r) { draw(); return; }
      input.busy(null);
      out.write(`\x1b[${drawn}A\x1b[0J`);   // erase the menu: scrollback keeps only what was chosen
      done(r.cancel ? null : r);
    });
  });
}
