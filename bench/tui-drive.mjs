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

const write = process.stdout.write.bind(process.stdout);
let typed = 0, timer = null, quietUntil = 0;   // readline redraws the prompt while a typed line is processed: ignore those
process.stdout.write = (chunk, ...rest) => {
  const s = String(chunk);
  // the prompt itself (not the echo of a typed line); a redraw (prefill after /undo) restarts the wait, so each prompt gets one entry
  if (/(› |: )(\x1b\[0m)?$/.test(s) && typed < script.length) {   // the › prompt, or a question ("...? y/n: ")
    clearTimeout(timer);
    timer = setTimeout(() => { const next = script[typed++]; write(`[drive] typing: ${JSON.stringify(next)}\n`); quietUntil = Date.now() + 500; stdin.write("\x15" + next + "\r"); }, Math.max(300, quietUntil - Date.now() + 300));
  }
  return write(chunk, ...rest);
};
process.env.AITS_IMAGES ??= "blocks";
const { runTUI } = await import("../src/cli/tui.js");
const { openRunner } = await import("../src/cli/connect.js");
// RESUME=1: resume the newest saved session instead of starting one (the first message is then typed at the prompt)
let resume = null;
if (process.env.RESUME) { const { SessionStore } = await import("../src/core/store.js"); resume = SessionStore.list()[0]; script.unshift(msgs[0]); }
await runTUI({ model, coach: "none", task: resume ? null : msgs[0], files: {}, maxSteps: 20, verbose: false, resume, modelGiven: true, openRunner });
