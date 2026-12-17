// aits on a terminal: normal scrollback (no fullscreen takeover), one status line at the bottom that is the only thing
// that redraws, a block per step, images inline. Same event stream as -p; this file only renders and reads keys.
//
//   while it works:  Esc stop after this step · c ask the coach · o show the last full output · Ctrl-C twice quits
//   when it waits:   type the next message (empty line or Ctrl-D/Ctrl-C quits)
import readline from "node:readline";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { prepareSandbox, Session, MODELS } from "../index.js";
import { keyFor } from "../models/table.js";
import { decodePNG, fit, toSixel, toHalfBlocks } from "./image.js";
import { SessionStore } from "../core/store.js";
import { tilde, ago } from "./picker.js";

const out = process.stdout;
const NO_COLOR = !!process.env.NO_COLOR;
const sgr = (code) => (s) => (NO_COLOR ? s : `\x1b[${code}m${s}\x1b[0m`);
const dim = sgr("2"), bold = sgr("1"), red = sgr("31"), green = sgr("32"), yellow = sgr("33"), blue = sgr("34"), magenta = sgr("35"), cyan = sgr("36");
const cols = () => out.columns || 100;
// readable widths on wide terminals: prose wraps at AITS_WIDTH (default 100), code and output blocks stop at 160
const PROSE = Math.max(40, +process.env.AITS_WIDTH || 100);
const proseW = () => Math.min(cols() - 1, PROSE);
const blockW = () => Math.min(cols(), 160);
/** Word-wrap plain text to w columns, keeping blank lines, list indents and fenced code as they are. */
function wrap(text, w = proseW()) {
  let fenced = false;
  return text.split("\n").map((line) => {
    if (/^\s*```/.test(line)) { fenced = !fenced; return line; }
    if (fenced || line.length <= w) return line;
    const indent = line.match(/^(\s*(?:[-*•]|\d+[.)])?\s*)/)[1], pad = " ".repeat(indent.length), lines = [];
    let cur = "";
    for (const word of line.slice(indent.length).split(/ +/)) {
      if (cur && (indent.length + cur.length + 1 + word.length) > w) { lines.push(cur); cur = word; }
      else cur = cur ? `${cur} ${word}` : word;
    }
    lines.push(cur);
    return lines.map((l, i) => (i ? pad : indent) + l).join("\n");
  }).join("\n");
}
const visible = (s) => s.replace(/\x1b\[[0-9;]*m/g, "");
const cut = (s, w) => (visible(s).length <= w ? s : visible(s).slice(0, Math.max(0, w - 1)) + "…");

// ---------------------------------------------------------------- the screen: scrollback + one status line
const screen = {
  status: "", live: false,
  /** Print lines above the status line. */
  print(text = "") {
    out.write("\r\x1b[2K" + text.replace(/\n/g, "\x1b[K\n") + "\n");
    if (this.live) out.write(cut(this.status, cols() - 1));
  },
  setStatus(s) { this.status = s; if (this.live) out.write("\r\x1b[2K" + cut(s, cols() - 1)); },
  show() { this.live = true; out.write("\r\x1b[2K" + cut(this.status, cols() - 1)); },
  hide() { this.live = false; out.write("\r\x1b[2K"); },
};

// ---------------------------------------------------------------- light syntax colouring
const KW = { py: /\b(def|class|return|import|from|as|if|elif|else|for|while|in|not|and|or|try|except|finally|with|lambda|yield|None|True|False|print)\b/g,
             sh: /\b(if|then|else|elif|fi|for|while|do|done|case|esac|in|function|export|local|echo|cd|grep|sed|awk|cat|head|tail|find|python3)\b/g };
function highlight(code, lang) {
  return code.split("\n").map((l) => {
    const hash = l.search(/(^|\s)#/);
    const [body, comment] = hash >= 0 && !/^#!/.test(l) ? [l.slice(0, hash), l.slice(hash)] : [l, ""];
    const b = NO_COLOR ? body : body.replace(/("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/g, (m) => `\x1b[32m${m}\x1b[39m`)
      .replace(KW[lang] || KW.sh, (m) => `\x1b[34m${m}\x1b[39m`);
    return b + (comment ? dim(comment) : "");
  }).join("\n");
}
/** Inline markdown that reads well in a terminal: **bold**, `code`, # headings. */
const md = (t) => NO_COLOR ? t : t.replace(/\*\*([^*]+)\*\*/g, (_, x) => bold(x)).replace(/`([^`\n]+)`/g, (_, x) => cyan(x))
  .replace(/^(#{1,4}) (.*)$/gm, (_, h, x) => bold(x));

function block(text, n, indent = "  ", colour = (s) => s) {
  const lines = String(text).replace(/\s+$/, "").split("\n"), w = blockW() - indent.length - 1;
  const shown = lines.slice(0, n).map((l) => indent + colour(cut(l, w)));
  if (lines.length > n) shown.push(indent + dim(`[+${lines.length - n} lines]`));
  return shown.join("\n");
}

// ---------------------------------------------------------------- terminal capabilities
/** Ask the terminal something and wait briefly for the reply (stdin must be raw). */
function query(seq, re, ms = 250) {
  return new Promise((done) => {
    let buf = "";
    const on = (d) => { buf += d.toString("latin1"); const m = buf.match(re); if (m) { finish(m); } };
    const finish = (m) => { clearTimeout(t); process.stdin.off("data", on); done(m); };
    const t = setTimeout(() => finish(null), ms);
    process.stdin.on("data", on);
    out.write(seq);
  });
}
async function probeTerminal() {
  const env = process.env.AITS_IMAGES;   // sixel | blocks | off
  process.stdin.setRawMode(true); process.stdin.resume();
  const da = env ? null : await query("\x1b[c", /\x1b\[\?([\d;]*)c/);
  const cell = await query("\x1b[16t", /\x1b\[6;(\d+);(\d+)t/);
  process.stdin.setRawMode(false); process.stdin.pause();
  const sixel = env ? env === "sixel" : !!da && da[1].split(";").includes("4");
  return { images: env === "off" ? "off" : sixel ? "sixel" : "blocks", cellW: cell ? +cell[2] : 10, cellH: cell ? +cell[1] : 20 };
}

const HELP_TEXT = `commands: /undo (take back the last turn: files and conversation) · /exit (or /quit, /q, an empty line) · /help
while it works: Esc stop after this step · c ask the coach · o show the last full output · Ctrl-C twice quits
anything else you type is the next message to the model
sessions are saved: aits --continue (latest in this folder), aits --resume [words] (any, from anywhere)`;

// ---------------------------------------------------------------- the session
export async function runTUI(o) {
  const term = await probeTerminal();
  const resumed = o.resume || null;   // a session meta from the picker, or null for a new session
  if (resumed && !o.modelGiven) o.model = resumed.model;
  const coach = o.coach === "none" ? null : o.coach ?? (resumed ? resumed.coach : MODELS[o.model]?.provider !== "anthropic" && keyFor("anthropic") ? "haiku" : null);
  await prepareSandbox({ log: (m) => screen.print(dim(m)) });

  const st = { phase: "starting", step: 0, prompt: 0, soft: 0, window: 0, cost: 0, t0: Date.now(), spin: 0, lastSpill: null, lastFull: null, interrupts: 0 };
  let s, store;
  const statusLine = () => {
    const sp = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"[st.spin % 10];
    const ctx = st.soft ? `ctx ${(st.prompt / 1000).toFixed(1)}K/${Math.round(st.soft / 1000)}K` : "";
    const busy = st.phase !== "idle";
    const left = `${busy ? cyan(sp) : dim("·")} ${s?.worker.name ?? o.model}${coach ? dim(` +${coach}`) : ""}  ${dim(st.phase)}`;
    const mid = dim(`  step ${st.step}  ${ctx}  $${st.cost.toFixed(4)}  ${Math.round((Date.now() - st.t0) / 1000)}s`);
    const keys = busy ? dim("   esc stop · c coach · o output") : "";
    return left + mid + keys;
  };
  const tick = setInterval(() => { st.spin++; if (st.phase !== "idle") screen.setStatus(statusLine()); }, 120);

  const onEvent = (ev) => {
    switch (ev.type) {
      case "ready": screen.print(dim(`aits · ${ev.model}${ev.coach ? ` · coach ${ev.coach}` : ""} · sandbox ${(ev.openMs / 1000).toFixed(1)} s · images: ${term.images}`)); break;
      case "thinking": screen.print(block(wrap(ev.text, proseW() - 2), o.verbose ? 40 : 6, "  ", dim)); break;
      case "text": screen.print(md(wrap(ev.text.replace(/\s+$/, "")))); break;
      case "step.start": {
        st.step = ev.step; st.phase = `running ${ev.tool}`;
        const { tool, args } = ev;
        if (tool === "run") { screen.print(cyan(`▸ ${ev.step} run`) + dim(` ${args.lang}`)); screen.print(block(highlight(String(args.code), args.lang), o.verbose ? 60 : 14)); }
        else if (tool === "edit") {
          screen.print(cyan(`▸ ${ev.step} edit`) + ` ${args.path}`);
          screen.print(block(String(args.old), 8, "  - ", red)); screen.print(block(String(args.new), 8, "  + ", green));
        } else if (tool === "write") { screen.print(cyan(`▸ ${ev.step} write`) + ` ${args.path}` + dim(` (${String(args.content).split("\n").length} lines)`)); screen.print(block(String(args.content), 6, "  ", dim)); }
        else screen.print(cyan(`▸ ${ev.step} ${tool}`));
        break;
      }
      case "step.end": {
        st.phase = "thinking"; st.lastSpill = ev.spill;
        const body = String(ev.output || "").replace(/\n?\[exit -?\d+\]\s*$/, "");
        const head = (ev.exit === 0 ? dim : red)(`  exit ${ev.exit ?? "?"} · ${ev.ms} ms`);
        screen.print(head);
        if (ev.tool === "run" && body.trim()) screen.print(block(body, o.verbose ? 60 : 10, "  │ ", (l) => l));
        break;
      }
      case "image": showImage(ev.path); break;
      case "coach": screen.print(wrap(yellow(`☛ coach (${ev.reason}): `) + ev.hint, proseW() + 10)); break;
      case "check": screen.print(ev.ok ? green("✓ check passed") : red(`✗ check failed (exit ${ev.exit})\n`) + (ev.ok ? "" : block(ev.output, 6, "  │ "))); break;
      case "status":
        if (ev.note) screen.print(yellow(`  ${ev.note}`));
        else { st.prompt = ev.prompt || st.prompt; st.soft = ev.soft; st.window = ev.window; st.cost = ev.cost; }
        break;
      case "approval.request": approvals.push(ev); break;
      case "interrupted": screen.print(yellow("  stopped")); break;
      case "error": screen.print(red(`error: ${ev.message}`) + (/ECONNREFUSED/.test(ev.message) && o.model === "lfm3" ? dim("\n  (lfm3 needs FastFlowLM: flm serve lfm3:1.7b -c 131072, or pick another model with -m)") : "")); break;
      case "done": {
        const tag = { done: green("done"), text: green("answered"), check_failed: red("check still failing"), max_steps: yellow("out of steps"), error: red("error") }[ev.reason] || ev.reason;
        if (ev.reason === "done" && ev.summary) screen.print(md(wrap(ev.summary)));
        screen.print(dim("— ") + tag + dim(` · ${ev.steps} steps · ${(ev.elapsedMs / 1000).toFixed(1)} s · $${ev.cost.toFixed(4)}`));
        break;
      }
    }
    screen.setStatus(statusLine());
  };

  async function showImage(path) {
    const rel = path.replace(/^\/work\//, "");
    if (term.images === "off" || !/\.png$/i.test(rel)) { screen.print(cyan(`  image: /work/${rel}`)); return; }
    try {
      const img = decodePNG(Buffer.from(s.box.fs.readFile(`/${rel}`)));
      const maxCols = Math.min(cols() - 4, 120), maxRows = Math.max(8, Math.floor((out.rows || 40) * 0.6));
      screen.print(cyan(`  image: /work/${rel}`) + dim(` (${img.w}×${img.h})`));
      if (term.images === "sixel") screen.print("  " + toSixel(fit(img, maxCols * term.cellW, maxRows * term.cellH)));
      else screen.print(toHalfBlocks(fit(img, maxCols, maxRows * 2)).split("\n").map((l) => "  " + l).join("\n"));
    } catch (e) { screen.print(cyan(`  image: /work/${rel}`) + dim(` (not shown: ${e.message})`)); }
  }

  // keys while the agent works: raw mode, no line editing
  const approvals = [];
  const onKey = (str, key = {}) => {
    if (key.ctrl && key.name === "c") { if (++st.interrupts > 1) quit(130); screen.print(yellow("  stopping after this step (Ctrl-C again quits)")); s.interrupt(); return; }
    if (approvals.length) {
      const a = approvals[0];
      if (str === "y" || str === "n") { approvals.shift(); s.approve(a.id, str === "y"); screen.print(dim(`  ${str === "y" ? "approved" : "refused"}`)); }
      return;
    }
    if (key.name === "escape") { screen.print(yellow("  stopping after this step")); s.interrupt(); }
    else if (str === "c") s.coach();
    else if (str === "o") showFullOutput();
  };
  function showFullOutput() {
    if (!st.lastSpill) { screen.print(dim("  no output yet")); return; }
    try { screen.print(dim(`── ${st.lastSpill} ──`) + "\n" + s.box.fs.readText(st.lastSpill.replace(/^\/work/, "")) + dim("\n── end ──")); }
    catch (e) { screen.print(dim(`  cannot read ${st.lastSpill}: ${e.message}`)); }
  }
  const keysOn = () => { readline.emitKeypressEvents(process.stdin); process.stdin.setRawMode(true); process.stdin.resume(); process.stdin.on("keypress", onKey); };
  const keysOff = () => { process.stdin.off("keypress", onKey); process.stdin.setRawMode(false); process.stdin.pause(); };

  // the next message, with line editing, when the agent waits
  const ask = (prefill = "") => new Promise((done) => {
    const rl = readline.createInterface({ input: process.stdin, output: out, terminal: true, historySize: 100 });
    let answered = false;
    rl.on("SIGINT", () => { answered = true; rl.close(); done(null); });
    rl.on("close", () => { if (!answered) done(null); });
    rl.question(bold("› "), (a) => { answered = true; rl.close(); done(a.trim() || null); });
    if (prefill) rl.write(prefill);
  });

  const quit = async (code = 0) => {
    clearInterval(tick); screen.hide();
    try { keysOff(); } catch { }
    if (o.out && s) copyOut();
    await s?.close().catch(() => {});
    if (store?.meta.turns) out.write(dim(`session saved · aits --resume ${store.meta.id}  (or aits --continue in ${tilde(store.meta.anchor)})\n`));
    process.exit(code);
  };
  function copyOut() {
    const kept = s.box.changes().filter((c) => c.state === "file");
    for (const c of kept) { const dest = join(o.out, c.path); mkdirSync(dirname(dest), { recursive: true }); writeFileSync(dest, s.box.fs.readFile(`/${c.path}`)); }
    if (kept.length) out.write(dim(`wrote ${kept.length} file${kept.length === 1 ? "" : "s"} to ${o.out}: ${kept.map((c) => c.path).join(", ")}\n`));
  }

  // the session on disk: new, anchored to this folder, or the one being resumed (locked to this process either way)
  if (resumed) store = SessionStore.open(resumed.id);
  else store = SessionStore.create({ anchor: process.cwd(), model: o.model, coach, check: o.check });
  store.lock();
  const cp = resumed ? store.load() : null;
  s = await Session.create({ model: o.model, coach, files: o.files, check: o.check ?? resumed?.check ?? undefined, maxSteps: o.maxSteps,
                             logFile: o.log, interactive: true, on: onEvent, restore: cp || undefined });
  if (!resumed) store.checkpoint(0, s.checkpoint());
  else recap(cp);

  function recap(cp) {
    const m = store.meta;
    screen.print(bold(`resumed: ${m.title}`) + dim(` · anchored to ${tilde(m.anchor)} · ${m.turns} turn${m.turns === 1 ? "" : "s"} · last ${ago(m.updated)}`));
    const t = cp.transcript;
    const lastUser = [...t].reverse().find((x) => x.role === "user" && !/^\[(aits|coach)\]/.test(x.content));
    const lastSaid = [...t].reverse().find((x) => x.role === "assistant" && x.content?.trim());
    if (lastUser) screen.print(dim("you: ") + wrap(lastUser.content.replace(/\n\n\((Input files|The piped input).*$/s, ""), proseW() - 5).split("\n").slice(0, 4).join("\n"));
    if (lastSaid) screen.print(dim("it:  ") + md(wrap(lastSaid.content, proseW() - 5)).split("\n").slice(0, 6).join("\n"));
  }

  async function undo() {
    const n = s.state.turns;
    if (!n) { screen.print(dim("  nothing to undo")); return ""; }
    const prev = store.load(n - 1);
    if (!prev) { screen.print(red(`  can't undo: turn ${n - 1} isn't saved`)); return ""; }
    const said = s.transcript[prev.transcript.length]?.content || "";
    await s.restoreTo(prev);
    store.truncate(n - 1);
    st.step = s.state.step; st.cost = s.state.cost + s.state.coachCost;
    screen.print(yellow(`  undid turn ${n}`) + dim(" (files and conversation); your message is back in the prompt"));
    return String(said).replace(/\n\n\((Input files|The piped input).*$/s, "");
  }

  let msg = o.task, note = resumed ? "" : o.inputNote || "", prefill = "";   // the input-files note rides on the first message
  for (;;) {
    if (!msg) { st.phase = "idle"; screen.hide(); msg = await ask(prefill); prefill = ""; if (!msg) break; }
    // a few commands; anything else starting with "/" is refused rather than sent, so a typo never reaches the model
    if (/^\/(exit|quit|q)$/i.test(msg)) break;
    if (/^\/(help|\?)$/i.test(msg)) { out.write(dim(HELP_TEXT) + "\n"); msg = null; continue; }
    if (/^\/undo$/i.test(msg)) { prefill = await undo(); msg = null; continue; }
    if (/^\/\S*$/.test(msg)) { out.write(yellow(`unknown command ${msg}; /help lists them`) + "\n"); msg = null; continue; }
    if (note) { msg += note; note = ""; }
    st.phase = "thinking"; st.interrupts = 0; screen.show(); keysOn();
    try { await s.send(msg); } finally { keysOff(); }
    store.checkpoint(s.state.turns, s.checkpoint());
    msg = null;
  }
  await quit(0);
}
