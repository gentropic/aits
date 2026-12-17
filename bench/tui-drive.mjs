// Drive the TUI without a real terminal: a fake TTY stdin that types scripted messages whenever the "›" prompt
// appears, and an stdout that pretends to be a 100-column terminal. For checking the interactive flow in CI-ish runs.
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
let typed = 0;
process.stdout.write = (chunk, ...rest) => {
  const s = String(chunk);
  if (s.includes("› ") && typed < script.length) {
    const next = script[typed++];
    setTimeout(() => { write(`[drive] typing: ${JSON.stringify(next)}\n`); stdin.write(next + "\r"); }, 200);
  }
  return write(chunk, ...rest);
};
process.env.AITS_IMAGES ??= "blocks";
const { runTUI } = await import("../src/cli/tui.js");
await runTUI({ model, coach: "none", task: msgs[0], files: {}, maxSteps: 20, verbose: false });
