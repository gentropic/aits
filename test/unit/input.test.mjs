// The TUI's line editor (src/cli/input.js), driven through fake streams: Tab completion, editing keys, paste, history.
import "../helpers.mjs";   // AITS_DATA -> a scratch folder, so history goes there
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { PassThrough, Writable } from "node:stream";
import { Input } from "../../src/cli/input.js";

let inp, out, written, input;
const tick = () => new Promise((r) => setImmediate(r));
async function type(s) { inp.write(s); await tick(); await tick(); }
const strip = (s) => s.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "");

beforeEach(() => {
  inp = new PassThrough();
  written = "";
  out = new Writable({ write(chunk, _e, cb) { written += chunk.toString(); cb(); } });
  out.columns = 100;
  input = new Input(out, inp);
  input.start();
});
afterEach(() => { input.stop(); inp.destroy(); });

const COMMANDS = ["/help", "/history", "/forward", "/fw", "/undo", "/model haiku", "/model lfm3"];
const complete = (line) => COMMANDS.filter((c) => c.startsWith(line));

test("Enter submits the trimmed line", async () => {
  const p = input.readLine();
  await type("  hello world  \r");
  assert.equal(await p, "hello world");
});

test("Tab with one candidate fills it in plus a space", async () => {
  const p = input.readLine({ complete });
  await type("/un\t\r");
  assert.equal(await p, "/undo");   // trimmed on submit; check the space by typing after it
  const p2 = input.readLine({ complete });
  await type("/fo\tx\r");
  assert.equal(await p2, "/forward x");
});

test("Tab with several candidates fills in the shared prefix", async () => {
  const p = input.readLine({ complete });
  await type("/mo\t");   // /model haiku, /model lfm3 -> "/model "
  await type("l\t\r");   // now only /model lfm3
  assert.equal(await p, "/model lfm3");
});

test("a second Tab on the same text lists the candidates; the first doesn't", async () => {
  const p = input.readLine({ complete });
  await type("/h");
  await type("\t");   // /help, /history share only "/h": nothing to add
  assert.doesNotMatch(strip(written), /help {3}history/);
  await type("\t");
  assert.match(strip(written), /\/help {3}\/history|help {3}history/);
  await type("\r");
  assert.equal(await p, "/h");
});

test("Tab with no candidates, or no completer, changes nothing", async () => {
  const p = input.readLine({ complete });
  await type("/zz\t\r");
  assert.equal(await p, "/zz");
  const p2 = input.readLine();
  await type("ab\tc\r");
  assert.equal(await p2, "abc");
});

test("Tab completes only what's before the cursor", async () => {
  const p = input.readLine({ complete });
  await type("/unXYZ");
  await type("\x1b[D\x1b[D\x1b[D");   // three times left: cursor after "/un"
  await type("\t\r");
  assert.equal(await p, "/undo XYZ");
});

test("editing keys: backspace, Ctrl-U, Ctrl-W, Home/End", async () => {
  const p = input.readLine();
  await type("abc\x7f");          // backspace -> "ab"
  await type("\x01X");            // Ctrl-A, X at the start -> "Xab"
  await type("\x05 one two");     // Ctrl-E, append
  await type("\x17");             // Ctrl-W: drop "two"
  await type("\r");
  assert.equal(await p, "Xab one");
  const p2 = input.readLine();
  await type("junk\x15kept\r");   // Ctrl-U
  assert.equal(await p2, "kept");
});

test("Ctrl-C clears a line, and on an empty line resolves null", async () => {
  const p = input.readLine();
  await type("abc\x03");
  await type("\x03");
  assert.equal(await p, null);
});

test("bracketed paste keeps newlines in one message", async () => {
  const p = input.readLine();
  await type("\x1b[200~line one\rline two\x1b[201~\r");
  assert.equal(await p, "line one\nline two");
});

test("history: Up recalls the last submitted line, and it's saved for later sessions", async () => {
  const p = input.readLine();
  await type("first entry\r");
  await p;
  const p2 = input.readLine();
  await type("\x1b[A\r");
  assert.equal(await p2, "first entry");
  const fresh = new Input(out, new PassThrough());
  assert.equal(fresh.history.at(-1), "first entry");
});
