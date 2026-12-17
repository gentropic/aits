# aits

**Agent in the shell.** One command gives a model a Linux machine and a task: code mode, one sandbox, and a person
who can watch, interrupt and undo. Local-first (a small model on the laptop's NPU), with a stronger model as a coach.

An *ait* is a small island in a river: cut off, with the flow going around it. That's the sandbox.

Status (2026-12-17): **the core, the plain CLI (`aits -p`), the TUI, saved sessions, undo, and working on your real folder (read-only + diff approval) work**; the daemon is next. See [DESIGN.md](DESIGN.md).

```sh
npm link                                             # once: puts `aits` on PATH
aits -m haiku                                        # the TUI: Esc stop · c coach · o full output; images inline (Sixel or half-blocks)
aits --continue                                      # the latest session started in this folder
aits --resume wan                                    # any session, from anywhere (picker; one match goes straight in)
aits -p -m haiku "how many primes below 10^6?"       # progress on stderr, the answer on stdout
aits -p -i . -o fixed --check "python3 test.py" "make the test pass"   # copy files in, keep what changed
journalctl -b | aits -p "anything worrying here?"    # piped input lands in /work/stdin.txt
aits -p --json "..." | jq -c 'select(.type=="step.end")'               # every event as JSONL, for programs
```
Exit status: 0 done, 1 check still failing or out of steps, 2 error, 130 interrupted (Ctrl-C once stops after the
current step, twice quits). The default worker is `lfm3` (FastFlowLM on the NPU, `flm serve lfm3:1.7b -c 131072`),
coached by Haiku when an Anthropic key is set; `-m` / `AITS_MODEL` and `-c` / `AITS_COACH` change them. `aits -h` for the rest.

**Your folder.** `aits` in a project folder shows it to the agent as `/work`, read-only underneath: every change stays
in memory on top until you `/apply` it (all, or file by file; also offered when you quit, and kept in the session if
you decline). `/diff` shows what would be written. A file you edited on disk meanwhile is a conflict and is skipped,
never overwritten. `/undo` rolls back the sandbox, not what you already applied. In your home folder, a drive root,
with `-i`, or with `--no-mount`, `/work` is a scratch folder instead.

**Sessions** are saved under `~/.local/share/aits/` (`AITS_DATA` to move it): a checkpoint after every message,
file contents stored once and shared, so they stay small. `/undo` in the TUI takes back the last turn, files and
conversation, and puts your message back in the prompt. `aits --list` lists them. A session belongs to the folder
it started in; to resume from anywhere *and* move your shell there, add this to your PowerShell profile:

```powershell
function aitsr { $p = aits --pick @args; if ($p) { $id, $dir = $p -split "`t", 2; if ($dir) { Set-Location $dir }; aits --resume $id } }
```

The library underneath:

```js
import { ensureJSPI, Session } from "./src/index.js";
await ensureJSPI();                       // unkernel needs JSPI (Node 24 < ~24.20: relaunches with the flag)
const s = await Session.create({ model: "lfm3", coach: "haiku", files: { "a.py": "..." }, check: "python3 test.py" });
s.on((ev) => console.log(ev.type, ev));   // thinking, text, step.start/end, image, coach, check, status, done...
const result = await s.send("make the test pass");
```

Models: `lfm3` (FastFlowLM on the NPU), `lfm3-or` (OpenRouter free), `haiku`, `sonnet`, `qwen4`, `openrouter:<id>`,
`openai:<url>#<id>`. Keys: `ANTHROPIC_API_KEY` / `OPENROUTER_API_KEY`, or `~/.config/aits/keys/<provider>.key`.
The sandbox snapshot is built once into `~/.cache/aits/` (needs the network the first time).

Smoke test: `node bench/smoke.js lfm3-or qwen4` (a degrees-vs-radians bug + a check).

Lineage: grew out of the "unharness" experiments (unkernel as an agent sandbox, rounds 1-8: code mode vs classic
tools, memory, compaction, small models, coaching). Those live in a separate lab repo; the findings that shaped the
design are summarised in DESIGN.md.
