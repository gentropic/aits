// Keyboard input for the TUI: ONE raw-mode keypress handler for the whole session, and a small line editor of our own.
// (Creating and closing a readline interface per prompt, and switching raw mode around runs, lost keystrokes that
// arrived in the gaps.) While the agent works, keys go to a handler (Esc, c, o, y/n); when it waits, readLine() edits:
//   ←/→ Home/End (Ctrl-A/E)  Backspace/Delete  Ctrl-U/K (kill to start/end)  Ctrl-W (word)  ↑/↓ history
//   Enter submits · Ctrl-C clears the line (on an empty line: quit) · Ctrl-D on an empty line: quit
//   Tab completes (readLine's `complete`: the line -> candidate lines): one candidate fills in, several fill in what
//   they share, and a second Tab lists them
//   pasted text (bracketed paste) keeps its newlines, shown as ↵, sent as one message
// History: ~/.local/share/aits/history, one JSON string per line, the last 500, shared by every session.
import readline from "node:readline";
import { readFileSync, appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dataDir } from "../core/store.js";

const HIST = () => join(dataDir(), "history");
const MAX_HIST = 500;

function loadHistory() {
  try {
    const lines = readFileSync(HIST(), "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    if (lines.length > MAX_HIST * 2) writeFileSync(HIST(), lines.slice(-MAX_HIST).map((l) => JSON.stringify(l)).join("\n") + "\n");
    return lines.slice(-MAX_HIST);
  } catch { return []; }
}

export class Input {
  constructor(out = process.stdout, inp = process.stdin) {
    this.out = out; this.inp = inp; this.busyKey = null; this.line = null; this.history = loadHistory();
    this.onKey = (str, key) => this.#key(str, key || {});
  }

  start() {
    readline.emitKeypressEvents(this.inp);
    if (this.inp.isTTY) this.inp.setRawMode(true);
    this.inp.resume();
    this.inp.on("keypress", this.onKey);
    this.out.write("\x1b[?2004h");   // bracketed paste: a paste arrives between markers, so its newlines aren't Enter
  }
  stop() {
    this.out.write("\x1b[?2004l");
    this.inp.off("keypress", this.onKey);
    if (this.inp.isTTY) this.inp.setRawMode(false);
    this.inp.pause();
  }

  /** Hand the raw terminal to someone else (/sh): keys stop being decoded here; resume() takes them back. */
  pause() { this.paused = true; this.out.write("\x1b[?2004l"); this.inp.off("keypress", this.onKey); }
  resume() { if (!this.paused) return; this.paused = false; if (this.inp.isTTY) this.inp.setRawMode(true); this.inp.resume(); this.inp.on("keypress", this.onKey); this.out.write("\x1b[?2004h"); }

  /** While the agent works: every key goes to fn(str, key). */
  busy(fn) { this.busyKey = fn; }

  /** Edit one line. Resolves with the text (trimmed; "" for an empty line), or null on Ctrl-C/Ctrl-D on an empty line. */
  readLine({ prompt = "› ", prefill = "", history = true, complete = null } = {}) {
    this.busyKey = null;
    return new Promise((resolve) => {
      this.line = { prompt, buf: [...prefill], cur: [...prefill].length, hist: history ? [...this.history, ""] : null, hi: history ? this.history.length : 0,
                    pasting: false, resolve, useHistory: history, complete, lastTab: null };
      this.#draw();
    });
  }

  #submit(value) {
    const l = this.line; this.line = null;
    this.out.write("\r\n");
    if (value && l.useHistory && value !== this.history.at(-1)) {
      this.history.push(value);
      try { mkdirSync(dataDir(), { recursive: true }); appendFileSync(HIST(), JSON.stringify(value) + "\n"); } catch { }
    }
    l.resolve(value);
  }

  #draw() {
    const l = this.line, cols = this.out.columns || 100;
    const vis = (c) => (c === "\n" ? "↵" : c);
    const promptW = l.prompt.replace(/\x1b\[[0-9;]*m/g, "").length, room = Math.max(10, cols - promptW - 1);
    let start = 0;   // a window around the cursor when the line is longer than the screen
    if (l.cur > room - 1) start = l.cur - room + 1;
    const shown = l.buf.slice(start, start + room).map(vis).join("");
    this.out.write(`\r\x1b[2K\x1b[1m${l.prompt}\x1b[0m${shown}\r\x1b[${promptW + l.cur - start}C`);
  }

  /** Tab: complete the text before the cursor. */
  #complete() {
    const l = this.line;
    if (!l.complete) return;
    const before = l.buf.slice(0, l.cur).join("");
    const cands = [...new Set((l.complete(before) || []).filter((c) => c.startsWith(before)))];
    if (!cands.length) return;
    let common = cands[0];
    for (const c of cands) while (!c.startsWith(common)) common = common.slice(0, -1);
    if (cands.length === 1) common = cands[0].endsWith(" ") ? cands[0] : cands[0] + " ";
    if (common.length > before.length) {
      const add = [...common.slice(before.length)];
      l.buf.splice(l.cur, 0, ...add); l.cur += add.length; l.lastTab = null;
    } else if (cands.length > 1) {
      if (l.lastTab === before) {   // second Tab on the same text: show the choices, then the line again
        const shown = cands.map((c) => c.slice(c.lastIndexOf(" ", before.length - 1) + 1).trim());
        this.out.write("\r\n\x1b[2m  " + shown.join("   ") + "\x1b[0m\r\n");
      }
      l.lastTab = before;
    }
    this.#draw();
  }

  #key(str, key) {
    if (!this.line) { this.busyKey?.(str, key); return; }
    const l = this.line;
    if (key.name !== "tab") l.lastTab = null;
    if (key.name === "paste-start") { l.pasting = true; return; }
    if (key.name === "paste-end") { l.pasting = false; this.#draw(); return; }
    if (l.pasting) {   // inside a paste: everything is text, Enter included
      const t = key.name === "return" || key.name === "enter" ? "\n" : str;
      if (t) { l.buf.splice(l.cur, 0, ...t.replace(/\r\n?/g, "\n")); l.cur += [...t].length; }
      return;
    }
    const insert = (t) => { const cs = [...t]; l.buf.splice(l.cur, 0, ...cs); l.cur += cs.length; };
    if (key.ctrl && key.name === "c") {
      if (l.buf.length) { l.buf = []; l.cur = 0; }
      else { this.line = null; this.out.write("\r\n"); l.resolve(null); return; }
    } else if (key.ctrl && key.name === "d") {
      if (!l.buf.length) { this.line = null; this.out.write("\r\n"); l.resolve(null); return; }
      l.buf.splice(l.cur, 1);
    } else if (key.name === "return" || key.name === "enter") { this.#submit(l.buf.join("").trim()); return; }
    else if (key.name === "tab" && !key.shift) { this.#complete(); return; }
    else if (key.name === "backspace") { if (l.cur > 0) { l.buf.splice(l.cur - 1, 1); l.cur--; } }
    else if (key.name === "delete") l.buf.splice(l.cur, 1);
    else if (key.name === "left") l.cur = Math.max(0, l.cur - 1);
    else if (key.name === "right") l.cur = Math.min(l.buf.length, l.cur + 1);
    else if (key.name === "home" || (key.ctrl && key.name === "a")) l.cur = 0;
    else if (key.name === "end" || (key.ctrl && key.name === "e")) l.cur = l.buf.length;
    else if (key.ctrl && key.name === "u") { l.buf.splice(0, l.cur); l.cur = 0; }
    else if (key.ctrl && key.name === "k") l.buf.splice(l.cur);
    else if (key.ctrl && key.name === "w") {
      let i = l.cur; while (i > 0 && l.buf[i - 1] === " ") i--; while (i > 0 && l.buf[i - 1] !== " ") i--;
      l.buf.splice(i, l.cur - i); l.cur = i;
    } else if ((key.name === "up" || key.name === "down") && l.hist) {
      l.hist[l.hi] = l.buf.join("");   // keep what was typed, so coming back down returns to it
      l.hi = Math.max(0, Math.min(l.hist.length - 1, l.hi + (key.name === "up" ? -1 : 1)));
      l.buf = [...l.hist[l.hi]]; l.cur = l.buf.length;
    } else if (key.name === "escape") { /* nothing at the prompt */ }
    else if (str && !key.ctrl && !key.meta && str >= " ") insert(str);
    else if (str && key.meta && !key.ctrl && str.length > 1) insert(str.slice(1));   // Alt+char arrives as ESC char
    this.#draw();
  }
}
