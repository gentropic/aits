// The PY_LINE regex (src/sandbox/unkernel.js): which sh lines get handed to the warm Python as `python3 file.py args`.
// It isn't exported (and src/ is off limits for the suite), so the literal is read out of the source. If the source
// stops declaring it as `const PY_LINE = /.../;` these tests skip with a note rather than fail.
import "../helpers.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const src = readFileSync(fileURLToPath(new URL("../../src/sandbox/unkernel.js", import.meta.url)), "utf8");
const lit = src.match(/^const PY_LINE = \/(.+)\/([a-z]*);\s*$/m);
const PY_LINE = lit ? new RegExp(lit[1], lit[2]) : null;
const skip = PY_LINE ? false : "PY_LINE literal not found in src/sandbox/unkernel.js";

test("routes plain `python3 file.py` lines, with args and an optional cd", { skip }, () => {
  const cases = [
    ["python3 s.py", [undefined, "s.py", ""]],
    ["python s.py", [undefined, "s.py", ""]],
    ["  python3 s.py one two  ", [undefined, "s.py", " one two"]],
    ["python3 /work/sub/p.py", [undefined, "/work/sub/p.py", ""]],
    ["cd sub && python3 p.py", ["sub", "p.py", ""]],
    ["cd /work/sub; python3 p.py --n 3", ["/work/sub", "p.py", " --n 3"]],
  ];
  for (const [line, [cd, file, args]] of cases) {
    const m = line.match(PY_LINE);
    assert.ok(m, `should route: ${line}`);
    assert.equal(m[1], cd, `cd of ${line}`);
    assert.equal(m[2], file, `file of ${line}`);
    assert.equal(m[3], args, `args of ${line}`);
  }
});

test("leaves anything shell-ish to the shell", { skip }, () => {
  for (const line of [
    "python3 s.py | head",
    "python3 s.py > out.txt",
    "python3 s.py && echo ok",
    "python3 s.py; ls",
    "python3 s.py &",
    "python3 s.py $X",
    "python3 s.py `date`",
    "python3 -c 'print(1)'",
    "python3 -m http.server",
    "python3 s.txt",
    "echo hi; python3 s.py",
    "cd a && cd b && python3 s.py",
    "pythonx s.py",
  ]) assert.equal(PY_LINE.test(line), false, `should not route: ${JSON.stringify(line)}`);
});

// BUG (found by this suite): the args group uses \s+, which matches newlines, so a two-line script
// "python3 s.py\npython3 t.py" is routed as ONE warm run of s.py with argv ["python3", "t.py"]; t.py never runs.
test("a multi-line script of python3 lines is not routed as one call", { skip, todo: "PY_LINE's \\s+ in the args matches newlines" }, () => {
  assert.equal(PY_LINE.test("python3 s.py\npython3 t.py"), false);
  assert.equal(PY_LINE.test("python3 s.py\nls"), false);
});
