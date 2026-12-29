// How the TUI shows a tool's output (display only: what the model sees never changes). Modes:
//   tail (default)  while a command runs, a live window of its last few lines just above the status line, redrawn in
//                   place and erased when the step ends; then one summary line, plus the first 3 lines (exit 0) or
//                   the last 10 (errors are usually at the end). /o <step> prints the whole output.
//   full            everything, as it comes (the behaviour before tail; --verbose implies it)
//   quiet           only the summary line
// aits's own notes (still running / nothing is running / timed out) always print.
export const MODES = ["tail", "full", "quiet"];
export const NOTE = /^\[(still running|nothing is running|timed out)/;

/** The output text the model got -> {rest: lines, notes: aits's own notes}; the trailing [exit N] goes. */
export function splitOutput(output) {
  const body = String(output || "").replace(/\n?\[exit -?\d+\]\s*$/, "").replace(/\s+$/, "");
  const lines = body ? body.split("\n") : [];
  return { rest: lines.filter((l) => !NOTE.test(l)), notes: lines.filter((l) => NOTE.test(l)) };
}

/** A finished step -> {line (the summary), shown (lines to print), notes}. lines: the full output's line count, when
 *  known (the model's copy may be cut). */
export function summarise({ output, exit, ms, step, lines, mode = "tail", head = 3, tail = 10 }) {
  const { rest, notes } = splitOutput(output);
  const count = Math.max(rest.length, (lines ?? 0) - notes.length);
  const ok = exit === 0;
  const shown = mode === "quiet" ? [] : ok ? rest.slice(0, head) : rest.slice(-tail);
  const all = shown.length >= count;
  const what = count ? `${count} line${count === 1 ? "" : "s"}` : "no output";
  const line = `exit ${exit ?? "?"} · ${ms} ms · ${what}${count && !all && step ? ` · /o ${step} shows them` : ""}`;
  return { line, shown, notes, fromEnd: !ok && rest.length > shown.length };
}

const clean = (l) => l.split("\r").filter(Boolean).pop()?.replace(/\x1b\[[0-9;?]*[A-Za-ln-z]|\x1b[^[]|[\x00-\x08\x0b-\x1a\x1c-\x1f\x7f]/g, "").replace(/\t/g, "    ") ?? "";

/** The live tail of a running command: whole lines in, the last n out (a partial line counts once it's flushed). */
export class Tail {
  constructor(n = 5) { this.n = n; this.reset(null); }
  reset(step) { this.step = step; this.last = []; this.buf = ""; this.count = 0; }
  /** Add streamed text; returns true if the visible lines changed. */
  push(text) {
    this.buf += text;
    const parts = this.buf.split("\n"); this.buf = parts.pop();
    if (!parts.length) return false;
    this.count += parts.length;
    this.last = [...this.last, ...parts].slice(-this.n);
    return true;
  }
  /** The window: the last n lines, the unfinished one included, made safe to redraw in place (a \r progress bar
   *  shows its latest state, cursor moves and other control codes go, tabs become spaces). */
  view() { return [...this.last, ...(this.buf ? [this.buf] : [])].slice(-this.n).map(clean); }
}

// ---------------------------------------------------------------- the screen: scrollback + a small live area
// The live area is the status line and, while a command runs in tail mode, a few lines of its output above it: the
// only thing ever redrawn. Each live row is cut to the terminal width, so n lines are n rows.
const visible = (s) => s.replace(/\x1b\[[0-9;]*m/g, "");
const cut = (s, w) => (visible(s).length <= w ? s : visible(s).slice(0, Math.max(0, w - 1)) + "…");
/** The TUI's screen on out: print() goes to the scrollback above the live area, which is the only thing redrawn. */
export function makeScreen(out, cols = () => out.columns || 100) {
  return {
    status: "", live: false, tail: [], rows: 0,   // rows: tail rows drawn now (above the status line)
    held: null,   // while the person is in /sh: what the agent printed meanwhile, shown afterwards
    clearLive() { out.write((this.rows ? `\x1b[${this.rows}A` : "") + (this.rows ? "\r\x1b[0J" : "\r\x1b[2K")); this.rows = 0; },
    drawLive() {
      if (!this.live || this.held) return;
      const t = this.tail.map((l) => cut(l, cols() - 1));
      out.write(t.map((l) => `\x1b[2K${l}\n`).join("") + "\r\x1b[2K" + cut(this.status, cols() - 1));
      this.rows = t.length;
    },
    /** Print lines above the live area. */
    print(text = "") {
      if (this.held) { this.held.push(text); return; }
      this.clearLive();
      out.write(text.replace(/\n/g, "\x1b[K\n") + "\n");
      this.drawLive();
    },
    hold() { this.held = []; },
    release() { const h = this.held || []; this.held = null; for (const t of h) this.print(t); },
    setStatus(s) { this.status = s; if (this.held) return; if (this.live) out.write("\r\x1b[2K" + cut(s, cols() - 1)); },
    /** The tail window's lines ([] erases it). */
    setTail(lines) {
      const same = lines.length === this.tail.length && lines.every((l, i) => l === this.tail[i]);
      this.tail = lines;
      if (same || this.held || !this.live) return;
      this.clearLive(); this.drawLive();
    },
    show() { this.live = true; this.clearLive(); this.drawLive(); },
    hide() { this.clearLive(); this.live = false; },
  };
}
