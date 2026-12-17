// Drive the TUI without a real terminal: a fake TTY stdin that types scripted messages whenever the "›" prompt
// appears, and an stdout that pretends to be a 100-column terminal. For checking the interactive flow by hand: it is
// timing-based (readline redraws its prompt while processing a line, and after /undo prefills it), so now and then it
// skips a scripted entry; read the transcript, don't trust it as a pass/fail test.
//   node bench/tui-drive.mjs [model] "first task" "second message" ...      (an empty line is sent last, to quit)
import { PassThrough } from "node:stream";
import { ensureJSPI } from "../src/index.js";
await ensureJSPI();

const [model = "haiku", ...msgs] = process.argv.slice(2);
const script = [...msgs.slice(1), ""];
const stdin = Object.assign(new PassThrough(), { isTTY: true, isRaw: false, setRawMode(v) { this.isRaw = v; return this; } });
Object.defineProperty(process, "stdin", { value: stdin, configurable: true });
Object.assign(process.stdout, { isTTY: true, columns: +process.env.COLS || 100, rows: 40 });

// every prompt is one Input.readLine() call: type the next scripted entry into it (Ctrl-U first clears a prefill).
// Entries are raw keystrokes, so "\x1b[A" is ↑ (history) and "\x1b[200~a\nb\x1b[201~" a bracketed paste.
const write = process.stdout.write.bind(process.stdout);
let typed = 0;
const { Input } = await import("../src/cli/input.js");
const readLine = Input.prototype.readLine;
Input.prototype.readLine = function (opts) {
  const p = readLine.call(this, opts);
  if (typed < script.length) {
    const next = script[typed++];
    setTimeout(() => { write(`[drive] typing: ${JSON.stringify(next)}\n`); stdin.write("\x15" + next + "\r"); }, 150);
  }
  return p;
};
process.stdout.write = (chunk, ...rest) => {
  return write(chunk, ...rest);
};
process.env.AITS_IMAGES ??= "blocks";
const { runTUI } = await import("../src/cli/tui.js");
const { openRunner } = await import("../src/cli/connect.js");
// RESUME=1: resume the newest saved session instead of starting one (the first message is then typed at the prompt)
let resume = null;
if (process.env.RESUME) { const { SessionStore } = await import("../src/core/store.js"); resume = SessionStore.list()[0]; script.unshift(msgs[0]); }
await runTUI({ model, coach: "none", task: resume ? null : msgs[0], files: {}, maxSteps: 20, verbose: false, resume, modelGiven: true, openRunner });
