// aits -p: the plain front end. Progress goes to stderr as it happens; the final answer goes to stdout,
// so `aits -p "task" > answer.txt` and `x=$(aits -p ...)` work. --json prints every event as JSONL on stdout.
import { readFileSync, writeFileSync, mkdirSync, statSync, readdirSync, fstatSync } from "node:fs";
import { basename, join, relative, dirname, resolve } from "node:path";
import { MODELS, defaultCoach, isPlanName, planRefusal } from "../models/table.js";
import { USAGE_URL } from "../models/chatgpt-auth.js";

const SKIP_DIRS = new Set([".git", "node_modules", "__pycache__", ".venv", "venv", ".mypy_cache", ".pytest_cache"]);
const MAX_INPUT = 64 << 20;   // /work lives in RAM; refuse to copy in more than this

// ---------------------------------------------------------------- styling
const color = process.stderr.isTTY && !process.env.NO_COLOR;
const sgr = (code) => (s) => (color ? `\x1b[${code}m${s}\x1b[0m` : s);
const dim = sgr("2"), bold = sgr("1"), red = sgr("31"), green = sgr("32"), yellow = sgr("33"), cyan = sgr("36");
const width = () => Math.max(40, Math.min(process.stderr.columns || 100, 140));
const err = (s = "") => process.stderr.write(s + "\n");

/** First n lines of text, each cut to the terminal width, plus a "[+N lines]" note. */
function excerpt(text, n, indent = "  ", note = "") {
  const lines = String(text).replace(/\s+$/, "").split("\n");
  const w = width() - indent.length;
  const shown = lines.slice(0, n).map((l) => indent + (l.length > w ? l.slice(0, w - 1) + "…" : l));
  if (lines.length > n) shown.push(indent + dim(`[+${lines.length - n} lines${note}]`));
  return shown.join("\n");
}

// ---------------------------------------------------------------- inputs
/** -i paths -> {relative path under /work: Buffer}. A directory goes in as /work/<name>/..., "." as its contents. */
export function collectInputs(paths, skip = []) {
  const files = {};
  let total = 0;
  // never copy in our own stdout/stderr redirect targets (`aits -i . > answer.txt`) or the --out directory
  const same = (a, b) => a && b && a.ino && a.ino === b.ino && a.dev === b.dev;
  const fds = [1, 2].map((fd) => { try { return fstatSync(fd, { bigint: true }); } catch { return null; } });
  const skipAbs = new Set(skip.filter(Boolean).map((p) => resolve(p)));
  const add = (abs, rel) => {
    if (skipAbs.has(abs)) return;
    const st = statSync(abs, { bigint: true });
    if (fds.some((f) => same(f, st))) return;
    if (st.isDirectory()) {
      for (const name of readdirSync(abs)) if (!SKIP_DIRS.has(name)) add(join(abs, name), rel ? `${rel}/${name}` : name);
    } else if (st.isFile()) {
      total += Number(st.size);
      if (total > MAX_INPUT) throw new Error(`inputs are over ${MAX_INPUT >> 20} MB; pass fewer files with -i`);
      files[rel] = readFileSync(abs);
    }
  };
  for (const p of paths) {
    const abs = resolve(p);
    const isDot = relative(process.cwd(), abs) === "";
    add(abs, isDot ? "" : basename(abs));
  }
  return files;
}

/** Piped stdin, if any. Waits briefly for the first byte so an open-but-silent stdin doesn't hang us. */
async function readStdin() {
  if (process.stdin.isTTY) return null;
  // a pipe or a file (Windows reports pipes as neither FIFO nor file); /dev/null and NUL are character devices
  try { if (fstatSync(0).isCharacterDevice()) return null; } catch { return null; }
  return new Promise((done) => {
    const chunks = [];
    let started = false;
    const timer = setTimeout(() => { if (!started) { process.stdin.pause(); done(null); } }, 300);
    process.stdin.on("data", (c) => { started = true; chunks.push(c); });
    process.stdin.on("end", () => { clearTimeout(timer); done(chunks.length ? Buffer.concat(chunks) : null); });
    process.stdin.on("error", () => { clearTimeout(timer); done(null); });
  });
}

// ---------------------------------------------------------------- the run
export async function runPlain(o) {
  const stdin = await readStdin();
  let task = o.task;
  const files = collectInputs(o.inputs, [o.out, o.log]);
  if (!task || task === "-") {
    if (!stdin) throw usage("no task: give one as an argument, or pipe it in");
    task = stdin.toString("utf8").trim();
  } else if (stdin) {
    files["stdin.txt"] = stdin;
    task += "\n\n(The piped input is in /work/stdin.txt.)";
  }
  task += inputNote(files);

  // default coach: Haiku, for workers that aren't already Claude or ChatGPT models
  const coach = o.coach === "none" ? null : o.coach ?? defaultCoach(o.model);
  const refused = planRefusal(o.model, coach);
  if (refused) throw new Error(refused);
  // a Runner that saves nothing: plain runs still get the paid cap (a capped run stops), the ledger, and FastFlowLM
  const [{ Runner }, { FlmManager }, { prepare }] = await Promise.all([import("../core/runner.js"), import("../core/flm.js"), import("../sandbox/unkernel.js")]);
  const say = o.quiet ? () => {} : (m) => err(dim(m));
  await prepare({ log: say });
  const render = o.json ? (ev) => process.stdout.write(JSON.stringify(ev) + "\n") : o.quiet ? () => {} : renderer(o);
  const flm = new FlmManager({ log: say });
  const s = await Runner.create({ model: o.model, coach, files, check: o.check, maxSteps: o.maxSteps, ctx: o.ctx, effort: o.effort, log: o.log, ephemeral: true, interactive: false, yes: o.yes },
                                { flm, on: render });
  s.on((ev) => { if (ev.type === "approval.request") { if (!o.json && !o.quiet) err(yellow(`  refused (no prompt in plain mode): ${ev.describe}`)); s.approve(ev.id, !!o.yes); } });

  // Ctrl-C once: stop after the current step. Twice: leave now.
  let interrupts = 0;
  process.on("SIGINT", () => {
    if (++interrupts > 1) process.exit(130);
    if (!o.json && !o.quiet) err(yellow("\n  interrupting after this step (Ctrl-C again to quit now)"));
    s.interrupt();
  });

  let result;
  try { result = await s.send(task); }
  finally { await copyOut(s.session, o, files).catch((e) => err(red(`  could not copy results out: ${e.message}`))); await s.close(); flm.stop(); }

  if (!result) return 130;   // interrupted
  if (!o.json && result.reason !== "error") process.stdout.write(result.summary.replace(/\s+$/, "") + "\n");
  return { done: 0, text: 0, check_failed: 1, max_steps: 1, cap: 1 }[result.reason] ?? 2;
}

/** Copy what the agent changed under /work into --out, or say what --out would have kept. */
async function copyOut(s, o, inputs) {
  const changes = s.box.changes().filter((c) => c.path !== "stdin.txt" && (c.state === "file" || c.path in inputs));
  if (!changes.length || o.json && !o.out) return;
  const kept = changes.filter((c) => c.state === "file");
  const removed = changes.filter((c) => c.state === "removed");
  if (o.out) {
    for (const c of kept) {
      const dest = join(o.out, c.path);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, s.box.fs.readFile(`/${c.path}`));
    }
  }
  if (o.quiet || o.json) return;
  err(dim(o.out ? `  wrote ${kept.length} file${kept.length === 1 ? "" : "s"} to ${o.out}: ${kept.map((c) => c.path).join(", ")}`
    : `  changed in the sandbox: ${kept.map((c) => c.path).join(", ")}  (add -o DIR to keep them)`));
  if (removed.length) err(dim(`  removed in the sandbox (not applied): ${removed.map((c) => c.path).join(", ")}`));
}

function renderer(o) {
  let last = null;
  const streamS = { step: null, buf: "", lines: 0 };   // live output of the step running now (step.output events)
  return (ev) => {
    switch (ev.type) {
      case "ready": err(dim(`aits · ${ev.model}${ev.coach ? ` · coach ${ev.coach}` : ""} · sandbox ${(ev.openMs / 1000).toFixed(1)} s${isPlanName(ev.model) || isPlanName(ev.coach) ? ` · using ChatGPT plan (manage usage: ${USAGE_URL})` : ""}`)); break;
      case "thinking": if (o.verbose) err(excerpt(ev.text, 12, "  ", "").split("\n").map(dim).join("\n")); break;
      case "text": err(ev.text.replace(/\s+$/, "")); break;
      case "step.start": {
        const { tool, args } = ev;
        const head = tool === "run" ? `${args.lang}` : tool === "edit" || tool === "write" ? args.path : "";
        err(cyan(`▸ ${ev.step} ${tool}`) + (head ? " " + head : ""));
        const body = tool === "run" ? args.code : tool === "write" ? args.content : tool === "edit" ? `- ${args.old}\n+ ${args.new}` : "";
        if (body) err(dim(excerpt(body, o.verbose ? 60 : 8)));
        break;
      }
      case "step.output": {   // a run's output as it comes, to stderr (whole lines, up to 200 per step)
        if (streamS.step !== ev.step) Object.assign(streamS, { step: ev.step, buf: "", lines: 0 });
        streamS.buf += ev.text;
        const parts = streamS.buf.split("\n"); streamS.buf = parts.pop();
        for (const l of parts) if (streamS.lines++ < 200) err(dim("  ┆ " + l));
        break;
      }
      case "step.end": {
        const ok = ev.exit === 0;
        const streamed = streamS.step === ev.step && streamS.lines > 0;
        if (streamed && streamS.buf && streamS.lines++ < 200) err(dim("  ┆ " + streamS.buf));
        streamS.step = null;
        const out = String(ev.output || "").replace(/\n?\[exit -?\d+\]\s*$/, "");
        err((ok ? dim : red)(`  exit ${ev.exit ?? "?"} · ${ev.ms} ms`));
        if (out.trim() && ev.tool === "run" && !streamed) err(excerpt(out, o.verbose ? 80 : 6, "  ", ev.spill ? `, full output in ${ev.spill}` : ""));
        break;
      }
      case "image": err(cyan(`  image: /work/${ev.path.replace(/^\/work\//, "")}`)); break;
      case "look": err(cyan("  ◉ look ") + ev.path + dim(` · ${String(ev.orig).replace(" ", "x")}${ev.crop ? ` crop ${ev.crop}` : ""} → ${String(ev.size).replace(" ", "x")} for the model`)); break;
      case "search": err(cyan("  ⌕ websearch ") + `"${ev.query}"` + dim(` · ${ev.backend} · ${ev.count} result${ev.count === 1 ? "" : "s"}`)); break;
      case "coach": err(yellow(`☛ coach (${ev.reason}): ${ev.hint}`)); break;
      case "check": err(ev.ok ? green(`✓ check passed`) : red(`✗ check failed (exit ${ev.exit})`) + (ev.ok ? "" : "\n" + excerpt(ev.output, 6))); break;
      case "status": if (ev.note) err(yellow(`  ${ev.note}`)); else last = ev; break;
      case "stuck": err(yellow(`⟳ paused: the agent ran \`${ev.command}\` ${ev.times} times with the same output`)); break;
      case "interrupted": err(yellow("  interrupted")); break;
      case "error": err(red(`error: ${ev.message}`) + (/ECONNREFUSED/.test(ev.message) && o.model === "lfm3"
        ? dim("\n  (lfm3 runs on FastFlowLM: start it with `flm serve lfm3:1.7b -c 131072`, or pick another model with -m)") : "")); break;
      case "done": {
        const tag = { done: green("done"), text: green("answered"), check_failed: red("check still failing"), max_steps: yellow("out of steps"), error: red("error"), cap: yellow("stopped at the daily paid cap") }[ev.reason] || ev.reason;
        const ctx = last ? ` · context ${Math.round(last.prompt / 1000)}K/${Math.round(last.window / 1000)}K` : "";
        err(dim("— ") + tag + dim(` · ${ev.steps} steps · ${(ev.elapsedMs / 1000).toFixed(1)} s · $${ev.cost.toFixed(4)}${ev.coachCost ? ` (coach $${ev.coachCost.toFixed(4)})` : ""}${ctx}`));
        break;
      }
    }
  };
}

/** "(Input files are in /work: ...)" for the first message, or "". */
export function inputNote(files) {
  const names = Object.keys(files).filter((n) => n !== "stdin.txt");
  if (!names.length) return "";
  return `\n\n(Input files are in /work: ${names.length > 20 ? names.slice(0, 20).join(", ") + `, and ${names.length - 20} more` : names.join(", ")}.)`;
}

export function usage(msg) { return Object.assign(new Error(msg), { usage: true }); }
export const HELP = `aits: agent in the shell. A model gets a Linux sandbox (no network) and your task.

usage: aits [options] ["task"]                       on a terminal: the interactive TUI
       aits -p [options] "task"                       plain: progress on stderr, the answer on stdout
       cat log.txt | aits -p "what failed here?"      (piped input lands in /work/stdin.txt)
       echo "task" | aits -p                          (or the task itself comes from stdin)

  -m, --model NAME     worker model (default: $AITS_MODEL or lfm3). Known: ${Object.keys(MODELS).join(", ")},
                       openrouter:<id>, openai:<url>#<id>, chatgpt:<id> / gpt (your ChatGPT plan; aits login chatgpt)
  -C, --coach NAME     coach model, or "none" (default: haiku if an Anthropic key is set and the worker isn't Claude or ChatGPT)
  -i, --in PATH        copy a file or directory into /work (repeatable; "." = the current directory's contents)
      --no-mount       TUI: a scratch /work instead of this folder (the default mounts it read-only, changes via /apply)
  -o, --out DIR        copy the files the agent created or changed into DIR afterwards
      --check CMD      run CMD in /work when the agent says it's done; it isn't done until CMD exits 0
      --max-steps N    stop after N tool steps (default 40)
      --effort LEVEL   reasoning effort for a ChatGPT model (one of the levels it lists: low, medium, high, ...);
                       per model for good: "models": {"<name>": {"effort": "high"}} in config.json
      --ctx N          this session's context soft cap (400k, 1m, 131072), the window raised to match if needed;
                       per model for good: "models": {"<name>": {"window": N, "soft": N}} in ~/.config/aits/config.json
      --json           print every event as a JSON line on stdout (for other programs)
      --log FILE       also append every event to FILE as JSONL
  -v, --verbose        show the model's thinking and longer outputs
  -q, --quiet          print only the final answer
  -y, --yes            approve host commands that ask (fetch) without asking; plain mode refuses them otherwise
  -h, --help

the daemon (aitsd; dust-sprites starts it at login, --bg starts it if needed):
      --bg             run the task in the background; a toast says when it's done; --resume to watch or apply
      --status         what aitsd is doing: warm sandbox, FastFlowLM, sessions, today's paid spend
      --warm MODE      keep a sandbox (and FastFlowLM) warm: always | plugged (default) | never
      --cap USD        daily cap on paid models (default 1; 0 = none); interactive sessions ask once when it's passed
  aits mcp             an MCP server on stdio, for Claude seats (tools: aits_run, aits_status, aits_sessions)

ChatGPT plan (Sign in with ChatGPT; usage counts against your plan, not dollars; interactive TUI only by default):
  aits login chatgpt   sign in in the browser, allow plan usage; lists your account's models (-m chatgpt:<id>, -m gpt)
  aits logout chatgpt  revoke and clear the tokens (--forget: the app registration too)

sessions (TUI only; saved under ~/.local/share/aits):
  -c, --continue       resume the latest session started in this folder
  -r, --resume [words] pick a session to resume, from anywhere (one match: straight in)
      --list           list saved sessions
      --pick [words]   print "id<TAB>folder" of the picked session (for a shell function that cds there)

TUI keys: Esc stop after this step · c ask the coach · o show the last full output · Ctrl-C twice quits.
When it waits, type the next message; /exit (or an empty line) quits, /help lists the keys. Images: AITS_IMAGES=sixel|blocks|off (default: ask the terminal).
Prose wraps at AITS_WIDTH columns (default 100), however wide the terminal.

Exit status: 0 done, 1 check still failing or out of steps, 2 error, 130 interrupted.
Keys: ANTHROPIC_API_KEY / OPENROUTER_API_KEY, or ~/.config/aits/keys/<provider>.key.
lfm3 needs FastFlowLM running: flm serve lfm3:1.7b -c 131072`;
