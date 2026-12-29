# aits

**Agent in the shell.** One command gives a model a Linux machine and a task: code mode, one sandbox, and a person
who can watch, interrupt and undo. Local-first (a small model on the laptop's NPU), with a stronger model as a coach.

An *ait* is a small island in a river: cut off, with the flow going around it. That's the sandbox.

Status (2026-12-29): a personal tool, built on and for one Windows laptop, shared as it is. **The core, the plain CLI (`aits -p`), the TUI, saved sessions, undo, your real folder
(read-only + diff approval), the daemon (`aitsd`), MCP (both ways), pip, servers that keep running (and /forward),
skills, slash commands and plugins work**, with a test suite (`npm test`). The system prompt is one line long: the
sandbox does the rest ([docs/prompt-study](docs/prompt-study/round3/README.md)). See [DESIGN.md](DESIGN.md).

**Needs:** Node 22 or newer. The sandbox ([unkernel](https://github.com/pithings/unkernel), Linux in WebAssembly)
runs anywhere Node does; the CLI, TUI and `aits -p` are developed on Windows and should mostly work elsewhere, but only
Windows is tested. The daemon listens on a named pipe on Windows and a Unix socket elsewhere; its toasts are
Windows-only. A model: an Anthropic or
OpenRouter key, a ChatGPT plan (`aits login chatgpt`), or a local OpenAI-compatible server; `lfm3`, the default, is [FastFlowLM](https://github.com/ROCm/FastFlowLM)
on an AMD Ryzen AI NPU. Images in the TUI need a terminal with kitty graphics or Sixel (Windows Terminal 1.22+).

```sh
npm link                                             # once: puts `aits` on PATH
aits -m haiku                                        # the TUI: Esc stop · c coach · o whole output; images inline (kitty, Sixel or half-blocks)
aits -c                                              # (--continue) the latest session started in this folder
aits --resume wan                                    # any session, from anywhere (picker; one match goes straight in)
aits -p -m haiku "how many primes below 10^6?"       # progress on stderr, the answer on stdout
aits -p -i . -o fixed --check "python3 test.py" "make the test pass"   # copy files in, keep what changed
journalctl -b | aits -p "anything worrying here?"    # piped input lands in /work/stdin.txt
aits -p --json "..." | jq -c 'select(.type=="step.end")'               # every event as JSONL, for programs
```
Exit status: 0 done, 1 check still failing or out of steps, 2 error, 130 interrupted (Ctrl-C once stops after the
current step, twice quits). The default worker is `lfm3` (FastFlowLM on the NPU, `flm serve lfm3:1.7b -c 131072`),
coached by Haiku when an Anthropic key is set; `-m` / `AITS_MODEL` and `-C` / `AITS_COACH` change them. `aits -h` for the rest.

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

**Project instructions and memory.** aits reads `AGENTS.md` (the shared convention), else `CLAUDE.md`, from the project
folder and every folder above it up to home, plus a personal `~/.config/aits/AGENTS.md`, into the system prompt. Each
project also has a memory: notes under `~/.local/share/aits/memory/<project>/` (never in your repo), mounted at
`/memory`, with its index in the system prompt. The agent may add a note when it learns something durable; when you
quit (and after background runs) the coach curates them: adds what's worth keeping, merges, drops what turned out
wrong, and prints what changed. `/memory` shows the index. Memory isn't rolled back by `/undo`.

**The sandbox.** Alpine on ARM64 with Python 3.14 and numpy, pandas, scipy, matplotlib, seaborn, scikit-learn,
openpyxl, XlsxWriter, PyYAML, reportlab and Pillow, plus git, jq, rg, sqlite3, graphviz, node and ImageMagick. Each
call gets a fresh machine (~150-250 ms) with your files mounted; a Python run goes to a Python that already has the
libraries imported. Things models habitually do just work:
- `plt.show()` saves the figure into /work (shown to you); images saved under /work appear in the terminal.
- **pip works**: `pip install X` (also `pip3`, `python -m pip`) fetches wheels from PyPI through aits on the host, for
  the sandbox's platform; packages among PyPI's ~15,000 most downloaded install straight away, others ask you first, before
  anything is sent to PyPI (a name you refuse never leaves the machine; a dependency it pulls in asks after).
  They go to `~/.local` and stay for the session. `apt install python3-X` / `apk add py3-X` become `pip install X`;
  other system packages give a plain no. `sudo` runs the command as the user.
- **A server started with `&` keeps running**: a call that leaves a process running keeps its machine for the next
  calls, until nothing runs any more (or 30 idle minutes, or the session ends). `/fw 8000` (`/forward`) opens that
  server on this machine's `http://127.0.0.1:48000/` (loopback only); after a turn aits offers what newly listens.
- `git commit` works, as you (your git config) with a `Co-Authored-By: aits` trailer; the repo's own hooks still run.
- **curl and wget reach the internet** through aits' `fetch`; each new site asks you: y / n / a (always, this
  session) / p (permanently: kept in `~/.config/aits/config.json` "allow", patterns like `*.github.com` allowed;
  `/allow` lists them, `/allow rm fetch:site` takes one back). Plain runs refuse unless `--yes` or allowed permanently.
- **`look plot.png`** (or `view`, `--crop x,y,w,h`) shows an image to the model itself, if it can see (Claude models,
  ChatGPT models whose list says so): scaled in the sandbox and attached to that command's result. Images you see in the
  TUI aren't sent on their own; the model looks when it wants to. A model that can't see gets a hint to inspect the
  image in code. `"images": "off"` in config.json turns it off for every model.
- **`shoot page.html`** (or `shoot http://127.0.0.1:8000/`) takes a screenshot with a browser on the host (Edge on
  Windows, else Chrome or Chromium): a file under /work or /attach as the sandbox has it now (its folder is copied out,
  unapplied edits included), a server running in the sandbox (forwarded just for the call), or an external site (asks
  per site, like curl). `--size 1280x800`, `--full` (the whole page), `--wait MS`, `--console` (console output and
  uncaught errors), `--dom`, `-o out.png`. The PNG lands in `/work/.shots/` (left out of /diff) and shows in the TUI; the
  model reads it with `look`. While it renders, the browser can't reach the network beyond loopback (and the approved
  site). About 2-3 s a shot.
- **`websearch "query"`** searches the web from the sandbox (numbered title, URL and snippet; `--json`, `-n N`,
  `--first`; in Python `import websearch; websearch.search("q", n=5)`). A query leaves the machine, so it asks like
  fetch: y (this search) / n / a (the rest of this session, kept on resume) / p (always: config.json "allow"
  `"websearch": ["*"]`); the box shows the full query and the backend. Unattended runs search only if allowed for good
  (or `--yes`). Reading a page is still `curl`/`fetch`, which asks per site. The host does the search: with a ChatGPT-plan worker it asks the plan's own web
  search first (a side request that counts against the plan, interactive sessions only unless `"chatgptBackground"`),
  then [Tavily](https://docs.tavily.com/) (`~/.config/aits/keys/tavily.key` or `TAVILY_API_KEY`), then
  [Brave Search](https://api-dashboard.search.brave.com/) (`brave.key` or `BRAVE_API_KEY`); other workers start at
  Tavily. `"websearch": {"backend": "chatgpt|tavily|brave"}` in config.json picks one. No limit in aits: the
  providers enforce their own quotas. Each search shows as `⌕ websearch "q" · tavily · 8 results`.

**In the TUI.** Tool output is compact by default: while a command runs, its last 5 lines show live just above the status line; when it ends they go, and one line stays (`exit 0 · 698 ms · 23 lines · /o 4 shows them`) with the first 3 lines, or the last 10 if it failed. `o` (while it works) or `/o [step]` prints a whole output. `/out full` shows everything as it comes (as `--verbose` does), `/out quiet` only the exit line; `"output": "tail|full|quiet"` in config.json for good. Only the display changes: the model sees the same output either way. Tab completes commands, model names, `/fw` ports and `@paths`.
**Attaching files**: `/attach <paths>` (Tab completes host paths), `@C:\path\report.pdf` or `@"C:\with spaces\x.csv"` in a
message, dropping files on the terminal (a paste that is only paths asks "attach N files?"; Esc keeps the text), or
**Alt+V** (a clipboard image becomes `paste-N.png`; files copied in Explorer come along too; text pastes as text). They're
copied into the session's own folder, read-only at `/attach` in the sandbox (never in /diff, kept with the session),
and the message gets a reference such as `[file 1: /attach/report.pdf (240 KB)]` or `[image 2: /attach/paste-1.png]`;
the model reads files with the usual tools and images with `look`. Credential places (`~/.ssh`, `~/.aws`, aits's
keys, `~/.claude`, `~/.codex`, browser profiles...) and secret-looking files (`.env`, `*.pem`, `id_rsa`) are refused;
add your own with `"attach": {"exclude": ["*.kdbx", "C:\\private\\**"]}` in config.json.
`@src/x.py` in a message names that file precisely (it becomes `/work/src/x.py` plus a line confirming it exists; the
agent reads what it needs). `/model` opens a menu of models by provider (arrows, Enter, Esc); `/model haiku` switches straight away (conversation and files carry over).
`/save-task [name]` saves the session as a task: its starting files, every message you sent and a check command;
`node bench/ladder.js [--arms lfm3,lfm3+haiku,haiku] [tasks]` replays saved tasks against each arm.

**Skills, commands, plugins.** *Skills* are folders with a `SKILL.md` (the Agent Skills format: frontmatter `name` and
`description`, then the how-to); the agent finds them in `/skills` (`skill` lists them, `skill NAME` prints one,
`import skill` in Python), and when your message clearly matches one, aits adds a hint (small models don't look on
their own). *Slash commands* are markdown templates (`$ARGUMENTS`, `$1`...; a subfolder namespaces: `git/msg.md` =
`/git:msg`; `` !`cmd` `` lines run in the sandbox and put their output in the message). Both come from the project's
`.aits/` or `.claude/` folder (`skills/`, `commands/`) and from `~/.config/aits/`; never from `~/.claude`. `/skills` and
`/help` list them. *Plugins* bundle skills, commands and MCP servers in Claude Code's layout:

```sh
aits plugin add https://github.com/anthropics/claude-code#commit-commands   # one plugin out of a marketplace repo
aits plugin add ./my-plugin                                                 # a folder (or a git URL) with skills/, commands/, .mcp.json
aits plugin list | remove NAME | enable NAME | disable NAME | approve-mcp NAME
```
A plugin's MCP servers run on this machine, so they stay off until you approve them (install shows exactly what runs).

**MCP, code mode.** MCP servers configured in `~/.config/aits/mcp.json` or a project's `.mcp.json` (Claude Code's
format; aits never reads Claude Code's own config) run on the host; the agent reaches them from the sandbox with
`mcp` (list, with each tool's exact name), `mcp help <server.tool>` (arguments + an example call) and
`mcp call <server.tool> '<json>'` (or key=value pairs), or `import mcp` in Python. No tool schemas in the prompt; results
can be filtered in code. Tools that declare themselves read-only (or are listed in the server's `"allow"`) run straight
away; any other call asks you (y / n / a = always this tool, this session / p = permanently). Plain runs need `--yes`; background and MCP-started runs
refuse. Servers start on first use and stop with the session.

**The daemon (`aitsd`).** `aits --bg` starts it if needed. (Here, dust-sprites, a personal tray agent, starts it at
login, restarts it and shows the toasts; without it the daemon works the same, just with no toasts.) It keeps a sandbox warm, starts FastFlowLM when a local model is wanted (and keeps it warm), runs
sessions that don't need a terminal, and keeps the ledger. Without it everything still runs in-process.

```sh
aits --bg "dig through ./logs and summarise the errors"   # returns at once; a Windows toast says when it's done
aits --resume <id>                                   # watch a running one, or review and /apply a finished one
aits --status                                        # warm sandbox, FastFlowLM, live sessions, today's paid spend
aits --warm plugged                                  # keep warm: always | plugged (default) | never (also in the tray)
aits --cap 1                                         # daily cap on paid models in USD (0 = none)
```
The cap counts every paid call (Haiku, Sonnet, paid OpenRouter models) across all sessions. An interactive session
asks once when the day's spend passes it; background, plain and MCP runs stop there. Local and free models are never
counted. Settings: `~/.config/aits/config.json`; ledger: `~/.local/share/aits/spend/`.

**Context size.** Each model has a window and a soft cap, where masking of old outputs starts (DESIGN.md §5).
`aits --ctx 400k` (or `/ctx 400k` in the TUI) sets the soft cap for the session and raises the window to match if needed;
bare `/ctx` shows what's used. For good, per model: `"models": {"chatgpt:gpt-6.2-sol": {"window": 872000, "soft":
400000}, "haiku": {"soft": 60000}}` in config.json. aits warns but doesn't refuse past a model's known maximum, when lfm3's
window no longer matches FastFlowLM's `-c`, and when Haiku's soft cap passes 100K (above that its price is 5x per request).

**ChatGPT plan.** `aits login chatgpt` signs in with ChatGPT in the browser (OpenAI's
[Sign in with ChatGPT](https://developers.openai.com/siwc/token-sharing-open-source) for open-source, locally hosted
apps: you name and allow aits on OpenAI's page) and lists the models your account offers; then `aits -m chatgpt:<id>`,
or `aits -m gpt` for the first one listed. Requests go to the public Responses API and count against your ChatGPT plan's
usage limits (shared with your other apps), not dollars: they're outside the ledger and the daily cap, and the status
line says "ChatGPT plan". Manage or limit it at <https://chatgpt.com/settings/usage>; reaching a limit stops the run
with that link. **Only interactive TUI sessions use the plan by default**: `--bg`, MCP, `-p` and the ladder refuse
plan models unless `~/.config/aits/config.json` has `"chatgptBackground": true`. Credentials live in
`~/.config/aits/keys/chatgpt.json` (owner-only); `aits logout chatgpt` revokes and clears them. **Reasoning effort**:
each model's levels come from the account's list (low, medium, high, xhigh, ...); it starts at the model's default,
`/effort` opens a menu (`/effort high` sets it), `--effort high` for a session, `"models": {"chatgpt:<id>": {"effort":
"high"}}` in config.json for good; the status line shows it next to the model, and a level the route refuses is
dropped with a note. Status: built and
tested offline against OpenAI's documented shapes; first real sign-in pending (see
[docs/chatgpt-plan.md](docs/chatgpt-plan.md)).

**MCP.** `aits mcp` is an MCP server on stdio with `aits_run`, `aits_status` and `aits_sessions`, so a Claude seat can
hand a contained task to the sandbox (default lfm3 coached by Haiku). Results come back with the session id and, for a
folder, the diff; applying is never done over MCP: `aits --resume <id>`, then `/apply`. Register it with
`claude mcp add --scope user aits -- node <path-to-aits>/bin/aits.js mcp`.

The library underneath:

```js
import { ensureJSPI, Session } from "./src/index.js";
await ensureJSPI();                       // unkernel needs JSPI (Node 24 < ~24.20: relaunches with the flag)
const s = await Session.create({ model: "lfm3", coach: "haiku", files: { "a.py": "..." }, check: "python3 test.py" });
s.on((ev) => console.log(ev.type, ev));   // thinking, text, step.start/end, image, coach, check, status, done...
const result = await s.send("make the test pass");
```

Models: `lfm3` (FastFlowLM on the NPU), `lfm3-or` (OpenRouter free), `haiku`, `sonnet`, `qwen4`, `openrouter:<id>`,
`openai:<url>#<id>`, and on a ChatGPT plan `chatgpt:<id>` / `gpt`. Keys: `ANTHROPIC_API_KEY` / `OPENROUTER_API_KEY`, or
`~/.config/aits/keys/<provider>.key`; the ChatGPT plan uses `aits login chatgpt` instead of a key.
The sandbox snapshot is built once into `~/.cache/aits/` (needs the network the first time).

Tests: `npm test` (~30 s once the snapshot exists: unit, sandbox and a few network tests; `npm run test:fast` for the
unit ones, `AITS_TEST_OFFLINE=1` skips PyPI). Smoke test with real models: `node bench/smoke.js lfm3-or qwen4`.

Lineage: grew out of the "unharness" experiments (unkernel as an agent sandbox, rounds 1-8: code mode vs classic
tools, memory, compaction, small models, coaching). Those live in a separate lab repo; the findings that shaped the
design are summarised in DESIGN.md.

MIT licence ([LICENSE](LICENSE)).
