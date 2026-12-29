// aits on a terminal: normal scrollback (no fullscreen takeover), one status line at the bottom that is the only thing
// that redraws, a block per step, images inline. Same event stream as -p; this file only renders and reads keys.
//
//   while it works:  Esc stop after this step · c ask the coach · o show the last full output · Ctrl-C twice quits
//   when it waits:   type the next message (empty line or Ctrl-D/Ctrl-C quits)
import readline from "node:readline";
import { Input } from "./input.js";
import { MODELS, defaultCoach, isPlanName, parseCtx } from "../models/table.js";
import { USAGE_URL, cachedModels } from "../models/chatgpt-auth.js";
import { openMenu, openEffortMenu } from "./modelmenu.js";
import { MODES, summarise, Tail, makeScreen } from "./outview.js";
import { readConfig } from "../core/ledger.js";
import { readClipboard } from "./clipboard.js";
import { dropped, parsePaths, isAbsolute, expand } from "../core/attach.js";
import { readdirSync as lsHost, statSync as statHost } from "node:fs";
import { dirname as hostDir, basename as hostBase, join as hostJoin } from "node:path";
import { decodePNG, fit, toKitty, toSixel, toHalfBlocks } from "./image.js";
import { tilde, ago } from "./picker.js";
import { folderFor } from "./connect.js";
import { homedir } from "node:os";
import { resolve, parse, join } from "node:path";
import { existsSync, readdirSync } from "node:fs";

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

// ---------------------------------------------------------------- the screen: scrollback + a small live area
const screen = makeScreen(out, cols);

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

/** Hard-wrap one line at w visible columns, keeping colours across the break (an open SGR is closed and reopened). */
function wrapAnsi(s, w) {
  const rows = [], esc = /\x1b\[[0-9;]*m/y;
  let row = "", vis = 0, open = "";
  for (let i = 0; i < s.length;) {
    esc.lastIndex = i;
    const m = esc.exec(s);
    if (m) { row += m[0]; open = m[0] === "\x1b[0m" ? "" : open + m[0]; i += m[0].length; continue; }
    if (vis >= w) { rows.push(row + (open ? "\x1b[0m" : "")); row = open; vis = 0; }
    const ch = String.fromCodePoint(s.codePointAt(i));
    row += ch; vis++; i += ch.length;
  }
  rows.push(row);
  return rows;
}

/** A preview block: long lines wrap (continuations marked ↪), at most n screen rows, then a count of what's left. */
function block(text, n, indent = "  ", colour = (s) => s) {
  const lines = String(text).replace(/\s+$/, "").split("\n"), w = Math.max(20, blockW() - indent.length - 3);
  const shown = [];
  let used = 0;
  for (; used < lines.length && shown.length < n; used++) {
    const rows = wrapAnsi(colour(lines[used]), w);
    rows.forEach((r, i) => { if (shown.length < n) shown.push(indent + (i ? dim("↪ ") : "") + r); });
  }
  const left = lines.length - used;
  if (left > 0) shown.push(indent + dim(`[+${left} lines]`));
  return shown.join("\n");
}

// ---------------------------------------------------------------- terminal capabilities
/** Ask the terminal something and wait briefly for the reply (stdin must be raw). */
function query(seq, re, ms = 250) {
  return new Promise((done) => {
    let buf = "";
    const on = (d) => { buf += d.toString("latin1"); const m = buf.match(re); if (m) { finish(m); } };
    const finish = (m) => { clearTimeout(t); process.stdin.off("data", on); done(m && Object.assign(m, { buf })); };
    const t = setTimeout(() => finish(null), ms);
    process.stdin.on("data", on);
    out.write(seq);
  });
}
async function probeTerminal() {
  const env = process.env.AITS_IMAGES;   // kitty | sixel | blocks | off
  process.stdin.setRawMode(true); process.stdin.resume();
  // a kitty graphics query (a 1x1 image, a=q: answered "OK" by terminals that speak it, ignored by the rest), then the
  // primary device attributes, which every terminal answers: so the reply to the first, if any, arrives before it
  const da = env ? null : await query("\x1b_Gi=31,s=1,v=1,a=q,t=d,f=24;AAAA\x1b\\\x1b[c", /\x1b\[\?([\d;]*)c/);
  const cell = await query("\x1b[16t", /\x1b\[6;(\d+);(\d+)t/);
  process.stdin.setRawMode(false); process.stdin.pause();
  const kitty = env ? env === "kitty" : !!da && /\x1b_Gi=31;OK/.test(da.buf);
  const sixel = env ? env === "sixel" : !!da && da[1].split(";").includes("4");
  return { images: env === "off" ? "off" : kitty ? "kitty" : sixel ? "sixel" : "blocks", cellW: cell ? +cell[2] : 10, cellH: cell ? +cell[1] : 20 };
}

const HELP_TEXT = `commands: /diff (what changed in your folder) · /apply (write changes to disk, after asking) · /undo (take back the last turn)
          /memory (what aits remembers about this project; the coach updates it when you quit)
          /o [step] (a step's whole output; the last one by default) · /out tail|full|quiet (how tool output shows)
          /model (a menu) or /model <name> (switch the worker mid-session) · /effort [level] (reasoning effort, ChatGPT models) · /ctx [n] (context size) · /save-task [name] (this session as a ladder task)
          !cmd (run a command in the sandbox; the agent sees it, /undo takes it back) · /sh (a shell in the sandbox)
          /attach <paths> (copy files in, read-only at /attach; also: drop files on the terminal, Alt+V, @C:\\path\\file)
          /forward (/fw) [port | off [port]] (open a server running in the sandbox on this machine's 127.0.0.1)
          /allow (the approvals kept for every session; /allow rm <command:key> takes one back) · /skills (what the agent can read up on)
          /exit (or /quit, /q, an empty line) · /help
while it works: Esc stop after this step · c ask the coach · o the last step's whole output · s a shell in the machine of
          the step running now (you see its processes live) · Ctrl-C twice quits
anything else you type is the next message to the model; ↑/↓ history, ←/→ Home/End, Ctrl-U/K/W, Tab completes commands
          and @paths, pastes keep their lines; @path names a file in /work precisely (the agent reads what it needs)
your folder is /work, read-only underneath: nothing reaches the disk until you /apply (also offered at /exit)
sessions are saved: aits --continue (latest in this folder), aits --resume [words] (any, from anywhere)`;

// ---------------------------------------------------------------- the session
// The TUI drives a Runner: one in this process, or one inside the daemon (same methods, all awaited). o.openRunner
// (src/cli/connect.js) decides which.
export async function runTUI(o) {
  const term = await probeTerminal();
  const resumed = o.resume || null;   // a session meta from the picker, or null for a new session
  if (resumed && !o.modelGiven) o.model = resumed.model;
  const coach = o.coach === "none" ? null : o.coach ?? (resumed ? resumed.coach : defaultCoach(o.model));

  const st = { phase: "starting", step: 0, prompt: 0, soft: 0, window: 0, cost: 0, t0: Date.now(), spin: 0, lastSpill: null, interrupts: 0, model: o.model };
  let runner = null, info = null;
  // a ChatGPT plan worker: "ChatGPT plan" where the dollars go (plus any paid coach), and once a notice with the link
  const plan = () => isPlanName(st.model) || isPlanName(coach);
  const costText = (usd) => plan() ? `ChatGPT plan${usd > 0 ? ` +$${usd.toFixed(4)}` : ""}` : `$${usd.toFixed(4)}`;
  let planNoted = false;
  const notePlan = () => { if (plan() && !planNoted) { planNoted = true; screen.print(dim(`Using ChatGPT plan · Manage usage: ${USAGE_URL}`)); } };
  const statusLine = () => {
    const sp = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"[st.spin % 10];
    const ctx = st.soft ? `ctx ${(st.prompt / 1000).toFixed(1)}K/${Math.round(st.soft / 1000)}K` : "";
    const busy = st.phase !== "idle";
    const left = `${busy ? cyan(sp) : dim("·")} ${st.model}${st.effort && st.efforts?.length ? dim(` · ${st.effort}`) : ""}${coach ? dim(` +${coach}`) : ""}  ${dim(st.phase)}`;
    const mid = dim(`  step ${st.step}  ${ctx}  ${costText(st.cost)}  ${Math.round((Date.now() - st.t0) / 1000)}s`);
    const keys = busy ? dim("   esc stop · c coach · o output") : "";
    return left + mid + keys;
  };
  const tick = setInterval(() => { st.spin++; if (st.phase !== "idle") screen.setStatus(statusLine()); }, 120);

  const approvals = [];
  // tool output on screen (display only): tail | full | quiet (outview.js); --verbose means full
  const cfgOut = readConfig().output;
  let outMode = o.verbose ? "full" : MODES.includes(cfgOut) ? cfgOut : "tail";
  const tail = new Tail(5);
  const steps = new Map();   // step -> spill path, for /o <step> (older steps: from the transcript, runner.stepOutput)
  const STREAM_MAX = 200;
  const stream = { step: null, buf: "", lines: 0, cut: false };
  const streamLine = (l) => {
    if (stream.lines >= STREAM_MAX) { if (!stream.cut) { stream.cut = true; screen.print(dim("  ┆ … (more; o shows the full output when the step ends)")); } return; }
    stream.lines++; screen.print(dim("  ┆ ") + l);
  };
  const onEvent = (ev) => {
    switch (ev.type) {
      case "ready": st.model = ev.model; st.effort = ev.effort; st.efforts = ev.efforts || []; screen.print(dim(`aits · ${ev.model}${ev.coach ? ` · coach ${ev.coach}` : ""} · sandbox ${(ev.openMs / 1000).toFixed(1)} s · images: ${term.images}`)); notePlan(); break;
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
      case "step.output": {   // a run's output as it comes (long builds, installs)
        if (outMode !== "full") {   // tail: the last lines live above the status line; quiet: nothing until the end
          if (tail.step !== ev.step) tail.reset(ev.step);
          tail.push(ev.text);
          if (outMode === "tail") screen.setTail(tail.view().map((l) => dim("  ┆ ") + l));
          break;
        }
        // full: whole lines into the scrollback, up to STREAM_MAX of them
        if (stream.step !== ev.step) Object.assign(stream, { step: ev.step, buf: "", lines: 0, cut: false });
        stream.buf += ev.text;
        const parts = stream.buf.split("\n"); stream.buf = parts.pop();
        for (const l of parts) streamLine(l);
        break;
      }
      case "step.end": {
        st.phase = "thinking"; st.lastSpill = ev.spill; st.lastStep = ev.step; if (ev.spill) steps.set(ev.step, ev.spill);
        if (outMode !== "full") {   // the window goes; one summary line, a few lines of the output, aits's notes
          screen.setTail([]); tail.reset(null);
          if (ev.tool !== "run") { screen.print((ev.exit === 0 ? dim : red)(`  exit ${ev.exit ?? "?"} · ${ev.ms} ms`)); break; }
          const s = summarise({ output: ev.output, exit: ev.exit, ms: ev.ms, step: ev.step, lines: ev.lines, mode: outMode });
          screen.print((ev.exit === 0 ? dim : red)(`  ${s.line}`));
          if (s.shown.length) screen.print((s.fromEnd ? dim("  │ …") + "\n" : "") + s.shown.map((l) => dim("  │ ") + cut(l, blockW() - 5)).join("\n"));
          if (s.notes.length) screen.print(block(s.notes.join("\n"), 4, "  │ ", (l) => l));
          break;
        }
        const body = String(ev.output || "").replace(/\n?\[exit -?\d+\]\s*$/, "");
        const streamed = stream.step === ev.step && stream.lines > 0;
        if (streamed && stream.buf) { streamLine(stream.buf); stream.buf = ""; }
        screen.print((ev.exit === 0 ? dim : red)(`  exit ${ev.exit ?? "?"} · ${ev.ms} ms`));
        if (ev.tool === "run" && body.trim()) {
          if (!streamed) screen.print(block(body, o.verbose ? 60 : 10, "  │ ", (l) => l));
          else {   // already shown as it came: only aits' own notes (the machine kept, a timeout) still need saying
            const notes = body.split("\n").filter((l) => /^\[(still running|nothing is running|timed out)/.test(l));
            if (notes.length) screen.print(block(notes.join("\n"), 4, "  │ ", (l) => l));
          }
        }
        stream.step = null;
        break;
      }
      case "image": showImage(ev.path); break;
      case "look": screen.print(cyan("  ◉ look ") + ev.path + dim(` · ${String(ev.orig).replace(" ", "x")}${ev.crop ? ` crop ${ev.crop}` : ""} → ${String(ev.size).replace(" ", "x")} for the model`)); break;
      case "search": screen.print(cyan("  ⌕ websearch ") + `"${ev.query}"` + dim(` · ${ev.backend} · ${ev.count} result${ev.count === 1 ? "" : "s"}`)); break;
      case "coach": screen.print(wrap(yellow(`☛ coach (${ev.reason}): `) + ev.hint, proseW() + 10)); break;
      case "check": screen.print(ev.ok ? green("✓ check passed") : red(`✗ check failed (exit ${ev.exit})\n`) + (ev.ok ? "" : block(ev.output, 6, "  │ "))); break;
      case "status":
        if (ev.efforts) { st.effort = ev.effort; st.efforts = ev.efforts; }
        if (ev.note) { screen.print(yellow(`  ${ev.note}`)); if (ev.model) { st.model = ev.model; notePlan(); } }
        else { st.prompt = ev.prompt || st.prompt; st.soft = ev.soft; st.window = ev.window; st.cost = ev.cost; }
        break;
      case "pending": screen.print(dim(`  in the sandbox, not on disk: ${ev.summary} · /diff to see · /apply to write`)); break;
      case "approval.request": approvals.push(ev); screen.print(yellow(`? ${ev.describe}  `) + bold(ev.always ? "y/n/a/p" : "y/n") + (ev.always ? dim("  (a = always, this session · p = permanently, every session; /allow lists them)") : "")); break;
      case "stuck": screen.print(yellow(`⟳ paused: the agent ran \`${ev.command}\` ${ev.times} times with the same output. Tell it what to do differently.`)); break;
      case "interrupted": screen.print(yellow("  stopped")); break;
      case "error": screen.print(red(`error: ${ev.message}`)); break;
      case "done": {
        const tag = { done: green("done"), text: green("answered"), check_failed: red("check still failing"), max_steps: yellow("out of steps"), error: red("error"), cap: yellow("paused at the daily cap"), plan: yellow("stopped (ChatGPT plan)") }[ev.reason] || ev.reason;
        if (ev.reason === "done" && ev.summary) screen.print(md(wrap(ev.summary)));
        screen.print(dim("— ") + tag + dim(` · ${ev.turnSteps ?? ev.steps} steps · ${((ev.turnMs ?? ev.elapsedMs) / 1000).toFixed(1)} s · ${costText(ev.cost)}`));
        break;
      }
    }
    screen.setStatus(statusLine());
  };

  async function showImage(path) {
    const rel = path.replace(/^\/work\//, "");
    if (term.images === "off" || !/\.png$/i.test(rel)) { screen.print(cyan(`  image: /work/${rel}`)); return; }
    try {
      const png = await runner.readFile(`/${rel}`), img = decodePNG(png);
      const maxCols = Math.min(cols() - 4, 120), maxRows = Math.max(8, Math.floor((out.rows || 40) * 0.6));
      screen.print(cyan(`  image: /work/${rel}`) + dim(` (${img.w}×${img.h})`));
      if (term.images === "kitty") {   // the terminal scales it: pick the width in columns that fits both ways, never upscaling
        const scale = Math.min(1, (maxCols * term.cellW) / img.w, (maxRows * term.cellH) / img.h);
        screen.print("  " + toKitty(png, Math.max(1, Math.round((img.w * scale) / term.cellW))));
      } else if (term.images === "sixel") screen.print("  " + toSixel(fit(img, maxCols * term.cellW, maxRows * term.cellH)));
      else screen.print(toHalfBlocks(fit(img, maxCols, maxRows * 2)).split("\n").map((l) => "  " + l).join("\n"));
    } catch (e) { screen.print(cyan(`  image: /work/${rel}`) + dim(` (not shown: ${e.message})`)); }
  }

  // keys while the agent works: raw mode, no line editing
  const onKey = (str, key = {}) => {
    if (key.ctrl && key.name === "c") { if (++st.interrupts > 1) quit(130); screen.print(yellow("  stopping after this step (Ctrl-C again quits)")); runner.interrupt(); return; }
    if (approvals.length) {
      const a = approvals[0];
      if (str === "y" || str === "n" || ((str === "a" || str === "p") && a.always)) {
        approvals.shift(); runner.approve(a.id, str === "a" ? "always" : str === "p" ? "forever" : str === "y");
        screen.print(dim(`  ${str === "a" ? "approved, and for the rest of this session" : str === "p" ? "approved, and from now on in every session (config.json allow; /allow rm to undo)" : str === "y" ? "approved" : "refused"}`));
      }
      return;
    }
    if (key.name === "escape") { screen.print(yellow("  stopping after this step")); runner.interrupt(); }
    else if (str === "c") runner.coach();
    else if (str === "o") showFullOutput(st.lastStep);
    else if (str === "s") { if (st.phase.startsWith("running")) shell({ liveOnly: true }); else screen.print(dim("  nothing is running in the sandbox right now (the model is thinking); press s during a step, or /sh when it waits")); }
  };
  // /sh (and s while a step runs): the terminal goes straight to a bash in the sandbox until it exits (or Ctrl-])
  let inShell = false;
  async function shell({ liveOnly = false } = {}) {
    if (inShell) return;
    inShell = true;
    const wasLive = screen.live;
    let sh;
    try { sh = await runner.openShell({ cols: out.columns || 80, rows: out.rows || 24, liveOnly }); }
    catch (e) { screen.print(red(`  no shell: ${e.message}`)); inShell = false; return; }
    if (liveOnly && !sh.attached) { await sh.close(); inShell = false; screen.print(dim("  the step finished before the shell opened")); return; }
    screen.hide(); screen.hold();
    out.write(dim(`── a shell in the sandbox${sh.attached ? ": the machine of the step running now (it goes away when the step ends)" : ""} · exit or Ctrl-] to leave ──`) + "\r\n");
    input.pause();
    const onData = (d) => { const b = Buffer.isBuffer(d) ? d : Buffer.from(d); if (b.includes(0x1d)) { sh.close(); return; } sh.write(b); };
    const onResize = () => sh.resize(out.columns, out.rows);
    process.stdin.on("data", onData); out.on("resize", onResize);
    sh.onData((d) => out.write(d));
    let r = {};
    try { r = await sh.ended; } catch (e) { r = { error: e.message }; }
    process.stdin.off("data", onData); out.off("resize", onResize);
    input.resume();
    out.write("\x1b[0m\r\n");
    const why = r.how === "lost" && sh.attached ? "the step ended, and its machine with it" : r.error ? `ended: ${r.error}` : "";
    out.write(dim(`── back in aits${why ? ` (${why})` : ""}${r.changed?.length ? ` · you changed ${r.changed.length} file${r.changed.length === 1 ? "" : "s"}${sh.attached ? "" : "; the agent is told"}` : ""} ──`) + "\n");
    screen.release(); if (wasLive) screen.show();
    inShell = false;
  }
  // !cmd: one command in the sandbox, shown like an agent step; it becomes a turn the agent sees
  async function bang(cmd) {
    screen.print(cyan("▸ !") + " " + highlight(cmd, "sh"));
    try {
      const r = await runner.bang(cmd);
      const body = String(r.output || "").replace(/\n?\[exit -?\d+\]\s*$/, "");
      screen.print((r.exit === 0 ? dim : red)(`  exit ${r.exit ?? "?"} · ${r.ms} ms`));
      if (body.trim()) screen.print(block(body, o.verbose ? 60 : 20, "  │ ", (l) => l));
      st.lastSpill = r.spill;
      for (const p of r.images || []) await showImage(p);
    } catch (e) { screen.print(red(`  ${e.message}`)); }
  }
  /** o (while it works) and /o [step]: the whole output of the last step, or of step n of this session. */
  async function showFullOutput(step = st.lastStep) {
    if (!step) { screen.print(dim("  no output yet")); return; }
    try {
      let r = null;
      const spill = steps.get(step);
      if (spill) r = { path: spill, text: (await runner.readFile(spill)).toString("utf8") };
      else r = await runner.stepOutput(step);
      if (!r) { screen.print(dim(`  no step ${step} in this session`)); return; }
      const text = String(r.text).replace(/\n?\[exit -?\d+\]\s*$/, "");
      screen.print(dim(`── step ${step}${r.path ? ` · ${r.path}` : ""} ──`) + "\n" + text + dim("\n── end ──"));
    } catch (e) { screen.print(dim(`  cannot read step ${step}'s output: ${e.message}`)); }
  }
  // keyboard: one raw-mode handler for the whole session (input.js); keys go to onKey while the agent works
  const input = new Input(out);
  // attachments (core/attach.js): Alt+V, a drag and drop (a paste of nothing but paths), /attach, @<host path>
  const said = (r) => [...(r.refused || []).map((x) => `not attached: ${x}`), ...(r.warnings || []).map((x) => `note: ${x}`)].join("\n  ") || undefined;
  input.hooks = {
    drop: (text) => runner ? dropped(text) : null,
    attach: async (paths) => { const r = await runner.attachPaths(paths); return { insert: r.refs.length ? r.refs.join(" ") + " " : "", note: said(r) }; },
    altV: async () => {
      const c = await readClipboard();
      if (c.error) return { note: c.error };
      if (c.kind === "image") return { insert: (await runner.attachBytes(c.png.toString("base64"), "png")) + " " };
      if (c.kind === "files") { const r = await runner.attachPaths(c.paths); return { insert: r.refs.length ? r.refs.join(" ") + " " : "", note: said(r) }; }
      if (c.kind === "text") return { insert: c.text };
      return { note: "nothing on the clipboard to paste" };
    },
  };
  input.start();
  const keysOn = () => input.busy(onKey);
  const keysOff = () => input.busy(null);
  // the next message (with history), when the agent waits; null = quit
  // Tab: commands, then their arguments (model names; ports something listens on in the sandbox)
  const COMMANDS = ["/allow", "/allow rm", "/apply", "/attach", "/skills", "/ctx", "/effort", "/o", "/out", "/out tail", "/out full", "/out quiet", "/diff", "/diff all", "/exit", "/forward", "/fw", "/help", "/memory", "/model", "/quit", "/save-task", "/sh", "/undo"];
  const fw = { ports: [], announced: new Set() };   // what listens in the kept machine (as of the last turn); ports already offered
  let custom = [];   // slash commands of your own (commands.js), loaded once the runner is up
  const complete = (text) => {
    const ha = text.match(/^\/attach\s+(?:.*\s)?(\S*)$/i);   // /attach: host paths (folders end in a separator)
    if (ha) {
      const typed = ha[1], full = expand(typed), sepAt = Math.max(full.lastIndexOf("/"), full.lastIndexOf("\\"));
      const dir = sepAt >= 0 ? full.slice(0, sepAt + 1) : "./", stem = full.slice(sepAt + 1), head = typed.slice(0, typed.length - stem.length);
      try {
        return lsHost(dir).filter((n) => n.toLowerCase().startsWith(stem.toLowerCase())).slice(0, 200).map((n) => {
          let d = false; try { d = statHost(hostJoin(dir, n)).isDirectory(); } catch { }
          return text.slice(0, text.length - typed.length) + head + n + (d ? (full.includes("\\") ? "\\" : "/") : "");
        });
      } catch { return []; }
    }
    const at = text.match(/(^|\s)@([^\s@]*)$/);   // @path: files in the mounted folder (dirs end in /)
    if (at && folder) {
      const typed = at[2], cut = typed.lastIndexOf("/"), dir = typed.slice(0, cut + 1), stem = typed.slice(cut + 1);
      try {
        return readdirSync(join(folder, dir), { withFileTypes: true })
          .filter((d) => d.name.startsWith(stem) && (stem.startsWith(".") || !d.name.startsWith(".")) && !["node_modules", "__pycache__"].includes(d.name))
          .slice(0, 200)
          .map((d) => text.slice(0, text.length - typed.length) + dir + d.name + (d.isDirectory() ? "/" : " "));
      } catch { return []; }
    }
    if (/^\/\S*$/.test(text)) return [...COMMANDS, ...custom.map((c) => `/${c.name}`)].filter((c) => c.startsWith(text) && !c.includes(" ")).concat(text.startsWith("/diff") ? ["/diff all"] : []);
    let m = text.match(/^\/model\s+(\S*)$/i);
    if (m) return [...Object.keys(MODELS), "gpt", ...cachedModels().map((x) => `chatgpt:${x.slug}`)].map((n) => text.slice(0, text.length - m[1].length) + n);
    m = text.match(/^\/effort\s+(\S*)$/i);
    if (m) return (st.efforts || []).map((n) => text.slice(0, text.length - m[1].length) + n);
    m = text.match(/^\/(fw|forward)\s+(?:(off)\s+)?(\S*)$/i);
    if (m) return [...fw.ports.map(String), ...(m[2] ? [] : ["off"])].map((x) => text.slice(0, text.length - m[3].length) + x);
    return [];
  };
  const ask = async (prefill = "") => { const a = await input.readLine({ prompt: "› ", prefill, complete }); return a === null ? null : a || null; };
  // after a turn: a server left running in the sandbox? offer it once (nothing opens unless the person asks)
  async function offerForwards() {
    try {
      const { ports } = await runner.listening();
      fw.ports = ports;
      if (!ports.length) { fw.announced.clear(); return; }
      const open = new Set((await runner.forwards()).map((f) => f.port));
      const fresh = ports.filter((p) => !open.has(p) && !fw.announced.has(p));
      for (const p of fresh) fw.announced.add(p);
      if (fresh.length) screen.print(dim(`  listening in the sandbox: ${fresh.map((p) => `:${p}`).join(", ")} · /fw ${fresh[0]} to open it on this machine`));
    } catch { }
  }
  // @path in a message: a precise reference, not an attachment. The file is already in /work, so the agent reads as much
  // of it as the task needs (cat, head, grep), and sees it as it is now, not as it was when the message was sent. The
  // @word becomes /work/path, and a line confirms each one exists (size, lines), so a typo shows before the model runs.
  async function attachMentions(msg) {
    // @ with a host path (C:\..., ~/..., /abs outside /work, "quoted with spaces"): attached, and the @word becomes
    // its reference; relative @paths (below) stay what they were: files in /work
    const hostRefs = [...msg.matchAll(/(^|\s)@(?:"([^"]+)"|'([^']+)'|(\S+))/g)].filter((m) => {
      const p = m[2] ?? m[3] ?? m[4].replace(/[.,;:!?)]+$/, "");
      return isAbsolute(p) && !/^\/work(\/|$)/.test(p);
    });
    for (const m of hostRefs) {
      const p = m[2] ?? m[3] ?? m[4].replace(/[.,;:!?)]+$/, "");
      try {
        const r = await runner.attachPaths([p]);
        if (said(r)) screen.print(dim(`  ${said(r)}`));
        if (r.refs.length) { msg = msg.replace(m[0], m[1] + r.refs.join(" ")); screen.print(dim(`  attached: ${r.refs.join(" ")}`)); }
      } catch (e) { screen.print(red(`  ${e.message}`)); }
    }
    const found = [];
    const out = await Promise.all([...msg.matchAll(/(^|\s)@([^\s@]+)/g)].map(async (m) => {
      const p = m[2].replace(/[.,;:!?)]+$/, ""), rel = p.replace(/^\/work\//, "").replace(/^\.\//, "").replace(/\/$/, "");
      try {
        const buf = await runner.readFile(`/${rel}`);
        const lines = buf.subarray(0, 8000).includes(0) ? "binary" : (() => { const n = buf.toString("utf8").replace(/\n$/, "").split("\n").length; return `${n} line${n === 1 ? "" : "s"}`; })();
        found.push(`/work/${rel} (${buf.length >= 1024 ? `${Math.round(buf.length / 1024)} KB` : `${buf.length} B`}, ${lines})`);
        return [m[0], m[1] + `/work/${rel}` + m[2].slice(p.length)];
      } catch { return null; }   // not a file (or a directory, or an @ that isn't a path): leave it as typed
    }));
    for (const r of out) if (r) msg = msg.replace(r[0], r[1]);
    if (found.length) { screen.print(dim(`  referenced: ${found.join(", ")}`)); msg += `\n\n[files referenced: ${found.join(", ")}]`; }
    return msg;
  }
  async function forwardCmd(args) {
    try {
      if (!args.length) {
        const list = await runner.forwards(), { ports } = await runner.listening();
        fw.ports = ports;
        if (list.length) for (const f of list) screen.print(`  ${green("open")} sandbox :${f.port} → ${bold(f.url)}`);
        const rest = ports.filter((p) => !list.some((f) => f.port === p));
        if (rest.length) screen.print(dim(`  listening, not open: ${rest.map((p) => `:${p}`).join(", ")} · /fw <port>`));
        if (!list.length && !rest.length) screen.print(dim("  nothing listens in the sandbox (a server the agent starts with & keeps its machine, and shows up here)"));
        return;
      }
      if (/^off$/i.test(args[0])) {
        const closed = await runner.unforward(args[1] ?? null);
        screen.print(dim(closed.length ? `  closed ${closed.map((p) => `:${p}`).join(", ")}` : "  nothing to close"));
        return;
      }
      const f = await runner.forward(args[0]);
      screen.print(`  ${green("open")} sandbox :${f.port} → ${bold(f.url)}` + dim("  (this machine only; closes when the server stops · /fw off to close now)"));
    } catch (e) { screen.print(red(`  ${e.message}`)); }
  }
  const question = async (q) => ((await input.readLine({ prompt: q, history: false })) || "").toLowerCase();

  const quit = async (code = 0) => {
    clearInterval(tick); screen.hide();
    try { input.stop(); } catch { }
    if (o.out && runner && !folder) { const kept = await runner.copyOut(o.out); if (kept.length) out.write(dim(`wrote ${kept.length} file${kept.length === 1 ? "" : "s"} to ${o.out}: ${kept.join(", ")}\n`)); }
    const id = info?.id, turns = runner ? (await runner.state()).turns : 0;
    if (runner && turns && code === 0) {   // the coach curates the project memory from this session
      out.write(dim("updating the project memory ...") + "\r");
      try {
        const m = await runner.curateMemory();
        out.write("\r\x1b[2K");
        if (m.changes?.length) out.write(dim(`memory: ${m.changes.map((c) => `${c.op} ${c.file}${c.first ? ` (${c.first.replace(/^#+\s*/, "").slice(0, 50)})` : ""}`).join(", ")}  · /memory next time to see it\n`));
        else if (m.note) out.write(dim(`memory: ${m.note}\n`));
      } catch (e) { out.write("\r\x1b[2K" + dim(`memory: not updated (${e.message})\n`)); }
    }
    await runner?.close().catch(() => {});
    if (turns) out.write(dim(`session saved · aits --resume ${id}  (or aits --continue in ${tilde(info.anchor)})\n`));
    process.exit(code);
  };

  // the folder shown as /work: this one (read-only underneath, changes in memory until /apply), except with -i files,
  // --no-mount, or in the home folder or a drive root (too big to be a project; a scratch /work then)
  const here = process.cwd(), ff = folderFor(o, here);
  const folder = resumed ? resumed.folder || null : ff.folder;
  if (!resumed && ff.why) screen.print(dim(`  /work is a scratch folder (${ff.why} isn't mounted; cd into a project first)`));
  if (folder && !existsSync(folder)) { screen.print(red(`the session's folder ${folder} is gone`)); process.exit(1); }

  try {
    ({ runner, info } = await o.openRunner({ resume: resumed, model: o.model, coach, check: o.check, folder, anchor: here, files: o.files,
                                             maxSteps: o.maxSteps, ctx: o.ctx, effort: o.effort, log: o.log, interactive: true, log2: (m) => screen.print(dim(m)) }, onEvent));
  } catch (e) { screen.hide(); out.write(red(`aits: ${e.message}\n`)); clearInterval(tick); process.exit(2); }
  if (info.where === "daemon") screen.print(dim(`  running in aitsd${info.attached ? " (attached to a live session)" : ""}`));
  try { custom = await runner.commands(); } catch { }
  if (folder) screen.print(dim(`  /work = ${tilde(folder)} (read-only underneath; /diff to see changes, /apply to write them)`));
  if (info.attached && (await runner.state()).busy) {   // attached to a run going on in the daemon: watch it to the end
    screen.print(dim("  attached to a running session; Esc stops it after the current step"));
    st.phase = "running"; screen.show(); keysOn();
    try { await runner.waitIdle(); } finally { keysOff(); }
  }
  if (resumed) {
    const r = await runner.recap();
    screen.print(bold(`resumed: ${r.title}`) + dim(` · anchored to ${tilde(r.anchor)} · ${r.turns} turn${r.turns === 1 ? "" : "s"} · last ${ago(r.updated)}`));
    if (r.lastUser) screen.print(dim("you: ") + wrap(r.lastUser, proseW() - 5).split("\n").slice(0, 4).join("\n"));
    if (r.lastSaid) screen.print(dim("it:  ") + md(wrap(r.lastSaid, proseW() - 5)).split("\n").slice(0, 6).join("\n"));
    const pend = folder ? await runner.pendingSummary() : "";
    if (pend) screen.print(dim(`  in the sandbox, not on disk: ${pend} · /diff to see · /apply to write`));
  }

  const summary = (list) => { const c = {}; for (const x of list) c[x.kind] = (c[x.kind] || 0) + 1; return Object.entries(c).map(([k, n]) => `${n} ${k}`).join(", "); };
  function showDiff(list, full = false) {
    if (!list.length) { screen.print(dim("  no changes: the sandbox matches your folder")); return; }
    for (const c of list) {
      const mark = { added: green("+"), modified: yellow("~"), deleted: red("-"), dir: green("+"), rmdir: red("-"), symlink: yellow("~") }[c.kind] || "?";
      screen.print(`${mark} ${bold(c.path.slice(1))}` + dim(` ${c.kind}${c.added || c.removed ? ` +${c.added} -${c.removed}` : ""}`) + (c.conflict ? red(`  conflict: ${c.conflict}`) : ""));
      if (c.kind === "added" || c.kind === "modified" || c.kind === "deleted") {
        const body = c.text.split("\n").slice(c.text.startsWith("---") ? 2 : 0);   // the ---/+++ header repeats the path
        const shown = full ? body : body.slice(0, 40);
        screen.print(shown.map((l) => "  " + (l[0] === "+" ? green(l) : l[0] === "-" ? red(l) : l.startsWith("@@") ? cyan(l) : dim(l))).join("\n")
          + (body.length > shown.length ? "\n  " + dim(`[+${body.length - shown.length} lines; /diff all shows everything]`) : ""));
      }
    }
  }
  async function applyFlow(list) {
    const ok = list.filter((c) => !c.conflict), bad = list.filter((c) => c.conflict);
    if (!ok.length) { screen.print(bad.length ? red(`  nothing to apply: ${bad.length} conflict(s)`) : dim("  nothing to apply")); return; }
    const a = await question(`apply ${ok.length} change${ok.length === 1 ? "" : "s"} (${summary(ok)}) to ${tilde(folder)}? ${bold("y")}es all · ${bold("s")}elect · ${bold("n")}o: `);
    let chosen = [];
    if (a === "y" || a === "yes") chosen = ok.map((c) => c.path);
    else if (a === "s") {
      for (const c of ok) {
        const r = await question(`  ${c.kind} ${c.path.slice(1)}? y/n/q: `);
        if (r === "q") break;
        if (r === "y") chosen.push(c.path);
      }
    }
    if (!chosen.length) { screen.print(dim("  nothing written")); return; }
    const res = await runner.apply(chosen);
    screen.print(green(`  wrote ${res.applied.length} change${res.applied.length === 1 ? "" : "s"} to ${tilde(folder)}`)
      + (res.skipped.length ? "\n" + res.skipped.map((x) => red(`  skipped ${x.path.slice(1)}: ${x.why}`)).join("\n") : ""));
    if (bad.length) screen.print(red(`  not applied (conflicts): ${bad.map((c) => c.path.slice(1)).join(", ")}`));
  }

  async function undo() {
    const r = await runner.undo();
    if (r.error) { screen.print(dim(`  ${r.error}`)); return ""; }
    const s2 = await runner.state(); st.step = s2.step; st.cost = s2.cost;
    screen.print(yellow(`  undid turn ${r.turn}`) + dim(" (files and conversation); your message is back in the prompt"));
    if (r.appliedStays) screen.print(yellow("  note: changes you already applied stay on disk; undo only rolls back the sandbox"));
    return r.said;
  }

  let msg = o.task, note = resumed ? "" : o.inputNote || "", prefill = "";   // the input-files note rides on the first message
  for (;;) {
    if (!msg) { st.phase = "idle"; screen.hide(); out.write("\n"); msg = await ask(prefill); prefill = ""; if (!msg) break; }   // a blank line above the prompt
    // a few commands; anything else starting with "/" is refused rather than sent, so a typo never reaches the model
    if (/^\/(exit|quit|q)$/i.test(msg)) break;
    if (/^\/(help|\?)$/i.test(msg)) {
      out.write(dim(HELP_TEXT) + "\n");
      if (custom.length) out.write(dim("your commands (~/.config/aits/commands, the project's .aits/commands or .claude/commands):\n") +
        custom.map((c) => `  /${c.name}${c.hint ? ` ${c.hint}` : ""}${c.description ? dim(`  ${c.description}`) : ""}${dim(` (${c.source})`)}`).join("\n") + "\n");
      msg = null; continue;
    }
    if (/^\/undo$/i.test(msg)) { prefill = await undo(); msg = null; continue; }
    if (/^\/model\b/i.test(msg)) {
      let name = msg.split(/\s+/)[1];
      if (!name) {   // the menu: providers, then their models; the choice goes through setModel like /model <name>
        const r = await openMenu({ out, input, current: st.model, style: { dim, bold, inv: (s) => NO_COLOR ? s : `\x1b[7m${s}\x1b[27m`, cyan } });
        if (r?.ask) { const id = await input.readLine({ prompt: `  model id: ${r.ask}`, history: false }); name = id ? r.ask + id : null; }
        else name = r?.pick || null;
        if (!name) screen.print(dim(`  worker stays ${st.model}`));
      }
      if (name) { try { st.model = await runner.setModel(name); } catch (e) { screen.print(red(`  ${e.message}`)); } }   // the session announces it
      msg = null; continue;
    }
    if (/^\/o(\s+\d+)?$/i.test(msg)) { await showFullOutput(+(msg.split(/\s+/)[1] || 0) || st.lastStep); msg = null; continue; }
    if (/^\/out\b/i.test(msg)) {   // how tool output shows: tail | full | quiet, for this session
      const m = msg.split(/\s+/)[1]?.toLowerCase();
      if (!m) screen.print(dim(`  output: ${outMode} (tail: a live window, then a summary · full: everything · quiet: the exit line) · /out <mode>; for good: "output" in ~/.config/aits/config.json`));
      else if (!MODES.includes(m)) screen.print(red(`  /out wants ${MODES.join(", ")}`));
      else { outMode = m; screen.print(dim(`  output: ${m}`)); }
      msg = null; continue;
    }
    if (/^\/attach\b/i.test(msg)) {   // /attach <host paths>: copied into /attach; their references wait in the next prompt
      const paths = parsePaths(msg.replace(/^\/attach\s*/i, ""));
      if (!paths.length) {
        const list = await runner.attachments();
        screen.print(dim(list.length ? `  attached: ${list.map((a) => `${a.n}. ${a.guest}`).join(" · ")}` : "  nothing attached yet · /attach <path>... (or drop files on the terminal, Alt+V, @C:\\path)"));
        msg = null; continue;
      }
      try {
        const r = await runner.attachPaths(paths);
        if (said(r)) screen.print(yellow(`  ${said(r)}`));
        if (r.refs.length) { screen.print(dim(`  attached: ${r.refs.join(" ")}`)); prefill = r.refs.join(" ") + " "; }
      } catch (e) { screen.print(red(`  ${e.message}`)); }
      msg = null; continue;
    }
    if (/^\/effort\b/i.test(msg)) {   // reasoning effort: bare opens a menu of the worker's levels, /effort <level> sets it
      let level = msg.split(/\s+/)[1]?.toLowerCase();
      try {
        const info = await runner.effortInfo();
        if (!info.levels.length) screen.print(dim(`  reasoning effort doesn't apply to ${info.model}`));
        else {
          if (!level) level = (await openEffortMenu({ out, input, info, style: { dim, bold, inv: (s) => NO_COLOR ? s : `\x1b[7m${s}\x1b[27m`, cyan } }))?.pick;
          if (!level) screen.print(dim(`  effort stays ${info.effort || "the model's default"}`));
          else { const r = await runner.setEffort(level); st.effort = r.effort; }   // the session announces it
        }
      } catch (e) { screen.print(red(`  ${e.message}`)); }
      msg = null; continue;
    }
    if (/^\/ctx\b/i.test(msg)) {   // the context size: bare shows it, /ctx <n> sets this session's soft cap
      const arg = msg.split(/\s+/)[1];
      const K = (n) => `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}K`;
      try {
        if (!arg) {
          const c = await runner.ctxInfo();
          screen.print(dim(`  ctx: ${K(c.prompt)} used of a ${K(c.soft)} soft cap (masking starts there) · window ${K(c.window)} · ${c.model}${c.set ? " (set by --ctx, /ctx or config.json)" : ""}`));
          screen.print(dim(`  /ctx <n> sets the soft cap for this session (400k, 1m, 131072); "models" in ~/.config/aits/config.json sets it for good`));
        } else {
          const n = parseCtx(arg);
          if (!n) screen.print(red("  /ctx wants a token count: 400k, 1m, 131072 (1000 or more)"));
          else { const c = await runner.setCtx(n); st.soft = c.soft; st.window = c.window; }   // the session announces it, with any warnings
        }
      } catch (e) { screen.print(red(`  ${e.message}`)); }
      msg = null; continue;
    }
    if (/^\/save-task\b/i.test(msg)) {
      const name = msg.replace(/^\/save-task\s*/i, "").trim();
      const check = (await input.readLine({ prompt: `check command for this task (exit 0 = pass; empty = none${o.check ? `, default ${o.check}` : ""}): `, history: false })) || o.check || "";
      try { const r = await runner.saveTask({ name, check }); screen.print(green(`  saved task ${r.name}`) + dim(` (${r.messages} message${r.messages === 1 ? "" : "s"}, ${r.files} files${check ? `, check: ${check}` : ", no check"}) · replay: node bench/ladder.js ${r.name}`)); }
      catch (e) { screen.print(red(`  ${e.message}`)); }
      msg = null; continue;
    }
    if (/^\/sh$/i.test(msg)) { await shell(); msg = null; continue; }
    if (/^\/skills$/i.test(msg)) {
      try {
        const l = await runner.skills();
        screen.print(l.length ? l.map((s) => `  ${bold(s.name)}${dim(` (${s.source})`)}  ${s.description}`).join("\n") + dim("\n  (the agent reads them in /skills; yours: ~/.config/aits/skills, the project's: .aits/skills or .claude/skills)")
          : dim("  no skills: folders with a SKILL.md in ~/.config/aits/skills, or the project's .aits/skills or .claude/skills"));
      } catch (e) { screen.print(red(`  ${e.message}`)); }
      msg = null; continue;
    }
    if (/^\/allow(\s|$)/i.test(msg)) {
      const a = msg.trim().split(/\s+/);
      try {
        if (a[1] === "rm" && a[2]) { const gone = await runner.unallow(a[2]); screen.print(dim(gone.length ? `  removed ${gone.join(", ")}` : `  nothing matched ${a[2]}`)); }
        else { const l = await runner.allowList(); screen.print(l.length ? l.map((x) => `  ${x}`).join("\n") + dim("\n  (~/.config/aits/config.json \"allow\"; /allow rm <entry> to take one back)") : dim("  nothing allowed permanently yet: answer p to an approval, or edit ~/.config/aits/config.json \"allow\"")); }
      } catch (e) { screen.print(red(`  ${e.message}`)); }
      msg = null; continue;
    }
    if (/^\/(fw|forward)(\s|$)/i.test(msg)) { await forwardCmd(msg.trim().split(/\s+/).slice(1)); msg = null; continue; }
    if (msg.startsWith("!")) { const cmd = msg.slice(1).trim(); if (cmd) { await bang(cmd); await offerForwards(); } msg = null; continue; }
    if (/^\/memory$/i.test(msg)) { const idx = (await runner.memoryIndex()).trim(); screen.print(idx ? md(idx) : dim("  no project memory yet: it's written when a session ends (the coach curates it)")); msg = null; continue; }
    if (/^\/diff( all)?$/i.test(msg)) { folder ? showDiff(await runner.diff(), /all$/i.test(msg)) : screen.print(dim("  no folder mounted: /work is scratch")); msg = null; continue; }
    if (/^\/apply$/i.test(msg)) { if (folder) { const l = await runner.diff(); showDiff(l); await applyFlow(l); } else screen.print(dim("  no folder mounted")); msg = null; continue; }
    {   // a command of your own: its template becomes the message (built-ins above always win)
      const m = msg.match(/^\/([\w:.-]+)(?:\s+([\s\S]*))?$/);
      if (m && custom.some((c) => c.name === m[1])) {
        try {
          const text = await runner.expandCommand(m[1], m[2] || "");
          if (text) { screen.print(dim(`  /${m[1]} → ${text.split("\n")[0].slice(0, 100)}${text.includes("\n") ? " …" : ""}`)); msg = text; }
          else { screen.print(yellow(`  /${m[1]} is empty`)); msg = null; continue; }
        } catch (e) { screen.print(red(`  /${m[1]}: ${e.message}`)); msg = null; continue; }
      }
    }
    if (/^\/\S*$/.test(msg)) { out.write(yellow(`unknown command ${msg}; /help lists them`) + "\n"); msg = null; continue; }
    if (note) { msg += note; note = ""; }
    msg = await attachMentions(msg);
    out.write("\n");   // and one between the message and the reply
    st.phase = "thinking"; st.interrupts = 0; screen.show(); keysOn();
    try { await runner.send(msg); } finally { keysOff(); }
    await offerForwards();
    msg = null;
  }
  if (folder) {   // leaving with changes that never reached the disk: offer them once; declined ones stay in the session
    const l = await runner.diff();
    if (l.length) { screen.print(yellow(`${l.length} change${l.length === 1 ? "" : "s"} not applied yet (${summary(l)})`)); await applyFlow(l); }
  }
  await quit(0);
}
