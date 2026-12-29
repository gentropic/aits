// Tool output in the TUI (src/cli/outview.js): the summary after a step, the live tail window, and the screen's live
// area (tail + status line) checked on a tiny terminal emulator, so "printed once, only the live rows redrawn" is
// what the terminal really ends up showing.
import "../helpers.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { summarise, splitOutput, Tail, makeScreen, MODES } from "../../src/cli/outview.js";

const lines = (n, f = (i) => `line ${i}`) => Array.from({ length: n }, (_, i) => f(i + 1)).join("\n");

test("summary on success: count, time, the first 3 lines, and how to see the rest", () => {
  const s = summarise({ output: lines(23) + "\n[exit 0]", exit: 0, ms: 698, step: 4 });
  assert.equal(s.line, "exit 0 · 698 ms · 23 lines · /o 4 shows them");
  assert.deepEqual(s.shown, ["line 1", "line 2", "line 3"]);
  assert.equal(s.fromEnd, false);
});

test("summary on failure: the last 10 lines (errors are at the end)", () => {
  const s = summarise({ output: lines(40) + "\nTraceback: boom\n[exit 1]", exit: 1, ms: 12, step: 2 });
  assert.equal(s.shown.length, 10); assert.equal(s.shown.at(-1), "Traceback: boom"); assert.equal(s.shown[0], "line 32");
  assert.equal(s.fromEnd, true);
  assert.match(s.line, /^exit 1 · 12 ms · 41 lines · \/o 2 shows them$/);
});

test("the full output's line count wins over the model's cut copy; short outputs need no hint", () => {
  assert.match(summarise({ output: "a\n[... 9000 chars cut ...]\nz", exit: 0, ms: 1, step: 3, lines: 500 }).line, /500 lines · \/o 3/);
  const s = summarise({ output: "one\ntwo\n[exit 0]", exit: 0, ms: 5, step: 1, lines: 2 });
  assert.equal(s.line, "exit 0 · 5 ms · 2 lines");
  assert.deepEqual(s.shown, ["one", "two"]);
  assert.equal(summarise({ output: "[exit 0]", exit: 0, ms: 3, step: 1 }).line, "exit 0 · 3 ms · no output");
});

test("aits's own notes always come out apart; quiet shows only the summary line", () => {
  const out = "[timed out]\nworking\n[still running after this call, so this machine is kept for the next ones: http.server]\n[exit 124]";
  assert.deepEqual(splitOutput(out).notes.length, 2);
  const q = summarise({ output: out, exit: 124, ms: 60000, step: 7, mode: "quiet" });
  assert.deepEqual(q.shown, []); assert.equal(q.notes.length, 2);
  assert.match(q.line, /exit 124 · 60000 ms · 1 line/);
  assert.deepEqual(MODES, ["tail", "full", "quiet"]);
});

test("Tail keeps the last n lines, the unfinished one included", () => {
  const t = new Tail(5);
  t.reset(1);
  assert.equal(t.push("par"), false); assert.deepEqual(t.view(), ["par"]);
  assert.equal(t.push("tial\n" + lines(8) + "\nhalf"), true);
  assert.deepEqual(t.view(), ["line 5", "line 6", "line 7", "line 8", "half"]);
  assert.equal(t.count, 9);
  t.reset(2); assert.deepEqual(t.view(), []);
});

// a tiny terminal: rows of text, a cursor, and the escapes the screen uses (\r \n, ESC[nA, ESC[2K, ESC[0J, ESC[K, SGR)
function term(cols = 40) {
  const rows = [""]; let r = 0, c = 0;
  const put = (ch) => { const row = rows[r].padEnd(c); rows[r] = row.slice(0, c) + ch + row.slice(c + 1); c++; };
  return {
    columns: cols, rows,
    write(s) {
      for (let i = 0; i < s.length; i++) {
        const ch = s[i];
        if (ch === "\x1b") {
          const m = s.slice(i).match(/^\x1b\[(\d*)([A-Za-z])/);
          if (!m) continue;
          i += m[0].length - 1;
          const n = +m[1] || 0;
          if (m[2] === "A") r = Math.max(0, r - (n || 1));
          else if (m[2] === "K") rows[r] = n === 2 ? "" : rows[r].slice(0, c);
          else if (m[2] === "J") { rows[r] = rows[r].slice(0, c); rows.length = r + 1; }
        } else if (ch === "\r") c = 0;
        else if (ch === "\n") { r++; c = 0; if (rows.length <= r) rows.push(""); }
        else put(ch);
      }
      return true;
    },
    text() { return rows.map((x) => x.replace(/\s+$/, "")).join("\n").replace(/\n+$/, ""); },
  };
}

test("the screen: the tail window redraws in place above the status line, prints go above it, erasing leaves nothing", () => {
  const t = term(40), sc = makeScreen(t);
  sc.print("▸ 1 run sh");
  sc.status = "· model  running"; sc.show();
  sc.setTail(["  ┆ a", "  ┆ b"]);
  assert.equal(t.text(), "▸ 1 run sh\n  ┆ a\n  ┆ b\n· model  running");
  sc.setTail(["  ┆ b", "  ┆ c", "  ┆ d"]);
  assert.equal(t.text(), "▸ 1 run sh\n  ┆ b\n  ┆ c\n  ┆ d\n· model  running", "redrawn in place, not appended");
  sc.print("  stopping after this step");   // something printed mid-run lands above the window
  assert.equal(t.text(), "▸ 1 run sh\n  stopping after this step\n  ┆ b\n  ┆ c\n  ┆ d\n· model  running");
  sc.setTail(["  ┆ " + "x".repeat(100)]);   // cut to the width: one line, one row
  assert.equal(t.rows.length, 4); assert.ok(t.rows[2].length <= 40);
  sc.setTail([]);
  sc.print("  exit 0 · 5 ms · 3 lines");
  assert.equal(t.text(), "▸ 1 run sh\n  stopping after this step\n  exit 0 · 5 ms · 3 lines\n· model  running");
  sc.hide();
  assert.equal(t.text(), "▸ 1 run sh\n  stopping after this step\n  exit 0 · 5 ms · 3 lines");
});

test("the screen while held (/sh): nothing is written; release prints what came, and the window comes back", () => {
  const t = term(40), sc = makeScreen(t);
  sc.status = "· m"; sc.show();
  sc.hide(); sc.hold();
  const before = t.text();
  sc.setTail(["  ┆ during"]); sc.print("held line");
  assert.equal(t.text(), before);
  sc.release(); sc.show();
  assert.equal(t.text(), "held line\n  ┆ during\n· m");
});
