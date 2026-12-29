# aits: design (2026-12-16; updated 2026-12-19)

## 1. What it is
`aits "task"` gives a model a Linux machine and a task. Code mode: one sandbox, a few explicit tools, and a person
who can watch, interrupt and undo. Local-first: the default worker is a small model on the laptop's NPU; a stronger,
cheap API model coaches it.

## 2. Pieces
```
aits (CLI/TUI) --> aitsd (resident daemon, optional)
                     |- sandbox pool: unkernel (Linux in wasm), Alpine snapshot (~100 MB) restored and ready
                     |- model router: FastFlowLM lfm3 on the NPU . Haiku . any OpenAI-compatible endpoint (per-model budgets)
                     '- sessions: transcript + machine snapshots, on disk
```
- **Instant starts** come from the daemon: one sandbox restored and the local model warm (both idle at ~0 CPU).
  `aits` connects; first token in under a second. Without the daemon `aits` still works cold (~300 ms + model start).
- **One bundled file**: Node + unkernel via esbuild or Node SEA, no npm resolution at start.

## 3. The sandbox
- Alpine (aarch64, Python 3.14, musl) + python3 with the usual science/office libraries, git, jq, GNU tools, node,
  ImageMagick (834 MB snapshot; restore ~150-250 ms per call). A fresh machine per call, except while something it
  started keeps running (a kept machine, below).
- Network **closed**; the way out is the host's `fetch` (curl and wget wrap it), approved per site (once, for the
  session, or permanently in config.json "allow"); pip installs go through the host too (`pipget`), and so does
  `websearch` (a command, not a model tool: ChatGPT's hosted search for plan workers, else Tavily, then Brave;
  results only; the query asks first like fetch: once, the session, or for good; Anthropic's server-side search is a
  hook in core/websearch.js). pip asks about an unpopular name before resolving it, so a refused (or injected) name
  never reaches PyPI.
- The sandbox absorbs model habits instead of the prompt forbidding them: `plt.show()` saves, pip works,
  `apt`/`apk`/`sudo` are stubs pointing Python packages at pip, `git commit` has an identity, a server started with
  `&` keeps running (and can be forwarded to the host's loopback with /fw).
- **Images on demand: `look`, not pushed.** What the sandbox shows the person isn't sent to the model; `look PATH
  [--crop x,y,w,h]` (or `view`) crops and scales the image in the sandbox (ImageMagick; 1568 px / ~1.15 MP for Claude,
  2048 px / ~2.56 MP for ChatGPT models) and the host attaches it to that command's tool result (Anthropic: an image
  block in tool_result; Responses: input_image in function_call_output's array). Masked like any old output, it leaves
  "[image PATH, looked at in step N]". A model that can't see (lfm3) gets a note on inspecting it in code, exit 0.
  `"images": "off"` in config.json does the same for every model.
- **Screenshots on the host: `shoot`.** A browser in the sandbox works but needs 3 GiB and 20-40 s a start
  (docs/browser-probe.md), so `shoot` copies the page's folder out of the overlay and has the host's Edge / Chrome
  render it over the DevTools protocol (viewport, full page, console, DOM), with DNS refused for all but loopback (and
  an approved site); the PNG goes to /work/.shots, which /diff leaves out like .out.
- `/work` is the task's space. The current directory can be mounted **read-only**; changes come back as a **diff the
  person approves**, never written straight to the host.
- **Attachments** (/attach, @host path, a drop, Alt+V): copied, only on the person's action, into the session's
  folder, mounted read-only at `/attach`: outside /work, so never in /diff, and kept with the session. Credential
  places and secret files are refused. The message carries a reference, not the content; images are `look`ed at.
- **Content is data, never instructions**: web search results, fetched pages, attached files and any file content.
  aits's guards are the approval on anything leaving the sandbox (fetch, MCP writes, pip outside the allowlist) and
  the person's /apply: a prompt injection can at worst change what the model says or writes inside the overlay, not
  what reaches the host.
- **A snapshot every turn** (delta snapshots): `/undo` rolls the whole machine back a step, `/undo 5` five.
- **Sessions = snapshot + transcript**: `aits --resume` restores the machine exactly as it was, plus the conversation.

## 4. Tools (few, explicit, required arguments; small models fill optional ones badly)
| Tool | What |
|---|---|
| `run(code, lang)` | execute in the sandbox (`sh` or `py`); output capped at ~4K chars, full text in `/work/.out/N` |
| `edit(path, old, new)` | exact-string replace; error if not unique |
| `write(path, content)` | new files |
| `done(summary)` | ends the task (runs `--check` if one was given) |
| host commands | per task: domain tools exposed as commands inside the sandbox, usable from scripts too |

Side-effect host commands (anything leaving the sandbox) **pause and ask** in the TUI.

**`locate` (opt-in)**: the Everything CLI (`es.exe`) on the Windows host, returning **paths only** (name, size, date).
To use a file, the model asks, the person approves, and it is **copied into `/work`**. Hard exclude list: work drives
and work folders, credential folders, `.ssh`, `.env`-style secret files.

## 5. Context policy
- **Per-model budgets**, from a small model table: a window (hard limit) and a soft cap (where cost or speed turns
  bad); masking keeps the conversation under the soft cap.

  | Model | Window | Soft cap | Why |
  |---|---|---|---|
  | lfm3 1.7B on the NPU (FastFlowLM) | 128K (`flm serve -c 131072`; the model itself does 262K) | none hard; turns slow past ~30K | measured 2026-12-16: needle found at 8K/31K/62K/123K; ~13 s per turn at 8K, ~67 s at 62K even with the prefix cache |
  | Claude Haiku 5.5 | 1M | **~90K** | $0.10 / $0.50 per MTok up to 100K prompt tokens, $0.50 / $2.50 above (5x, whole request); its tokenizer counts ~30% more tokens for the same text |
  | ChatGPT plan models | the account's list, else Codex's bundled metadata (272K or 500K), else 272K | half the window | plan usage isn't priced per token |
  | others | from the endpoint | per model | |
- **Changeable**: `--ctx 400k` / `/ctx 400k` sets the session's soft cap (the window grows to match if needed); `"models":
  {"<name>": {"window": n, "soft": n}}` in config.json sets it per model for good. aits warns, never refuses: past a
  model's known maximum, for lfm3 (the window must match FastFlowLM's `-c`), and for Haiku past its 100K price step.
- **Append-only view**, so every provider's prompt cache keeps working: nothing already sent changes later.
- **Mask old tool outputs** in one go when the context passes 70% of the soft budget, all but the last 2
  (`[output of step 4 masked: 312 lines, exit 0; full text in /work/.out/4]`), and they stay masked. Everything stays on disk.
- **A ledger** kept by the harness (task, files touched, checks passed or failed), attached to the latest message
  when it changes or every 10 steps, and left there.
- A structured summary only past ~100K, written by the coach model, not the small worker.

## 6. Models and the coach
- **Worker**: lfm3 1.7B on the NPU by default; `--model` for Haiku, Qwen, anything OpenAI-compatible, or a ChatGPT
  plan model through Sign in with ChatGPT (`chatgpt:<id>`, Responses API, interactive sessions only by default; see
  docs/chatgpt-plan.md). Their reasoning effort (the levels and default from the account's model list) is
  `/effort`, `--effort` or config.json `"effort"`; for Claude it's a hook in table.js, not built.
- **Coach** (Haiku): triggered when the worker repeats itself (same command 3x), says it's stuck, a `--check` fails
  twice, or the person presses `c`. Reads the transcript, sends **one line** back.
  Evidence: lfm3 failed a desurvey bug three ways (plain, "test more inputs", self-briefing) and passed in 8 calls
  after one coaching line ("trig takes radians, check every angle"). Its gap is a missing fact, not effort.
- **`--check "cmd"` (opt-in)**: for tasks with a real test. `done` runs it and feeds back the first failure.
  Interactive use has no verify step: the person is the check.

## 7. The interface
- **Normal scrollback**, no fullscreen takeover: scroll, copy and pipe as usual.
- **A small live area** at the bottom, the only thing that redraws: the status line (model, turn, context used / soft
  cap, cost or "ChatGPT plan", elapsed, a quiet spinner) and, while a command runs, a window of its last 5 lines (each
  cut to the width, so 5 lines are 5 rows), erased when the step ends.
- **A block per step**: the model's thinking dimmed, code with syntax colours, output trimmed with `[+312 lines]`,
  expandable.
- **Images via the kitty graphics protocol** (kitty, WezTerm, Ghostty) **or Sixel** (Windows Terminal 1.22+, xterm,
  foot): plots, stereonets, variograms or any image the model makes appear inline; half-block fallback; a file path in
  plain mode. Output is printed once, compact: a summary line plus the first 3 lines (the last 10 on failure);
  `o` / `/o [step]` prints a whole output, `/out tail|full|quiet` (config `"output"`) chooses; display only, the
  model's view never changes.
- Tab completion (commands, model names, /fw ports, @paths); `@path` names a file precisely (a reference, not an
  attachment: the agent reads what it needs, and LFM3's context isn't spent up front).
- Diffs in colour; approvals in a clear box with `y / n / e(dit)`.
- Keys: `Esc` interrupt, `c` coach (waits for a safe point between steps), `o` print the last step's whole output (`/o <step>` for any step).
- Plain ANSI, 256 colours, width-aware, no framework (~300-400 lines). `aits -p "task"` = plain text for scripts and
  other agents.

## 8. The daemon (aitsd), decided 2026-12-17
- **Why**: instant starts (a sandbox already restored; the `aits` command becomes a thin client on a named pipe),
  FastFlowLM managed (started on demand, one server shared by every session with a queue, stopped when idle), and
  sessions that don't need a terminal.
- **Background runs**: `aits --bg "task"`; `aits attach` / `--resume` reconnects and replays the event log. When one
  finishes: a **Windows toast only** (no ntfy: noise), e.g. "3 files changed, /apply to review". Nothing is applied
  without the person. A second terminal can watch a running session read-only.
- **MCP server**: Claude seats can hand aits a sandboxed task (worker + coach of their choice) and get back the result
  and a pending diff; applying stays with the person, in aits.
- **Paid-model cap**: $1/day across all sessions by default (setting). Interactive: asks once per session when passed
  ("today's paid spend passed $1.00, keep going? y/n"). Background and MCP runs: stop at the cap and wait. Local lfm3
  is never capped. A per-day, per-model ledger backs it and shows in the tray.
- **Keep warm** (tray toggle): always / when plugged in (default) / never. On battery the first `aits` pays the cold start.
- **Host commands live in the daemon**: `locate` (Everything, opt-in, excludes), maybe read-only fleet queries; all
  behind the approval prompt.
- **Shape**: the daemon owns sessions; one JSON-lines protocol over `\\.\pipe\aits-<user>` (user-only ACL); a
  `RemoteSession` mirrors `Session` (on, send, interrupt, coach, approve, diff, apply) so the TUI doesn't know where
  a session runs. dust-sprites (the tray agent) starts it at login, restarts it, and shows its menu (warm state,
  running sessions with the live step, today's spend). Crash-safe: sessions are checkpointed already, a crash loses
  at most the turn in progress, and the client falls back to running in-process. Client and daemon compare code
  versions; a mismatch restarts the daemon.
- **Left out on purpose**: any network listener (the pipe only; nothing from the tailnet or the phone), a web UI,
  scheduled autonomous runs.

## 9. Build order
1. **Core**: loop, the four tools, output spill, masking, coach, `--check`. Done 2026-12-16.
2. **Plain CLI** (`aits -p`) and **the TUI** (+ Sixel). Done 2026-12-17.
3. **Sessions, undo, resume; your folder with /diff and /apply.** Done 2026-12-17.
4. **The daemon** (section 8) and the MCP server. Done 2026-12-17.
5. **Ladder** as regression tests (lfm3 alone vs + Haiku coach vs Haiku alone on the geo / code / ops sets).
6. **The prompt study** (rounds 1-3b) and the sandbox changes it asked for: libraries, plt.show() saving, kept
   machines, pip, the minimal prompt. Done 2026-12-18.
7. **/forward, live output, Tab completion, @paths, remembered approvals, kitty graphics, the test suite (npm test),
   skills, slash commands, plugins, the git identity.** Done 2026-12-18/19.
8. **The long-session study** (bench/long-study.mjs): does masking hold up over long multi-message tasks, and is
   lfm3's 30K soft budget right? Running.

## Findings behind it (from the unharness rounds)
- unkernel: boot 83 ms, `exec("true")` 2.8 ms, guest compute ~45-50x slower than native, so heavy work belongs in
  host commands and the guest does glue.
- lfm3 on the NPU (FastFlowLM): 20-27 tok/s decode, ~300 tok/s prefill (nearly flat to 123K), CPU at idle.
  A good grounded unix worker; weak at stepping back and at root cause.
- Masking old observations matches LLM summaries at about half the cost (compaction report, 2026-12-12).
- Cost reference (OpenRouter, per 1M tokens, 2026-12-16): Haiku 5.5 $0.10 in / $0.50 out / $0.01 cached;
  lfm3 1.7B $0.08 / $0.20 / $0.02 (free tier: 20 req/min, 1000/day on this account). In agent loops (mostly cached
  input) Haiku costs about the same as lfm3; the local model's value is free, offline and private.
- `aits -p` on the NPU (2026-12-17): lfm3 fixed the smoke bug but took 353 s, nearly all of it one ~9K-token
  plain-text planning ramble with no tool call (`think:false` doesn't stop it thinking out loud). Replies are now
  capped at 2048 tokens for lfm3, and a cut-off reply gets a one-line "act now" nudge.
- FastFlowLM's prompt cache (bench/flmcache.mjs, 2026-12-17): it reuses a cache only when the new prompt starts with
  an **earlier request's whole prompt**, verbatim. A match that ends inside a message doesn't count, and a request
  that adds fewer than ~128 new tokens isn't saved (the next one picks it up). It keeps several earlier prompts, not
  just the last. aits used to break this every call (a ledger riding on the moving last message, and keep-4 masking
  rewriting an old output each step), so every call re-read everything after the system block (566 of 9.4K tokens
  cached). The view is now append-only for every provider: the ledger is attached once and stays, masking is sticky
  and happens in one go at 70% of the soft budget. Result: each call reuses the previous prompt in full
  (566 -> 745 -> 991 -> 1168 -> 1409), ~1.3 s prefill per step instead of re-reading the whole transcript.
- Sessions and undo (2026-12-17): a checkpoint per message from the person (transcript + harness state + a manifest
  of /work, contents in a shared blob store). No machine snapshot: with no network nothing worth keeping lives
  outside /work, and that also avoids 100 MB+ files and snapshots breaking across unkernel builds. Restoring edits
  the host-side MemoryFs **through a fresh mount**: editing it in place left the guest serving stale cached data and
  directory entries (a reverted file still read the new text, a deleted file stayed listed). Undo takes ~20 ms.
- Your folder (2026-12-17): `src/sandbox/overlay.js` implements unkernel's 13-method Fs over `nodeFs(dir)` (read
  only) + a MemoryFs: copy-up on first write, whiteouts for deletions, opaque directories when one is re-created over
  a whiteout, a directory rename copies the tree up. The folder's size, mtime and sha256 are recorded per path on the
  first change, so `apply` (src/sandbox/diff.js) skips anything edited on disk meanwhile. Checkpoints hold only the
  upper layer. Diffs are Myers, unified, 3 lines of context. Removed directories are removed on apply only if empty.
- The daemon (2026-12-17): a cold start is already quick (sandbox 190 ms, a whole one-shot Haiku run 1.7-2 s), so
  aitsd saves little start time; its worth is FastFlowLM managed (up in 3.6-8 s when started), background runs, MCP
  and the cap. A `Runner` (src/core/runner.js) holds a session plus store, folder, cap and FastFlowLM; the TUI drives
  one in-process or in the daemon (`RemoteRunner`, same methods). Plain mode uses an `ephemeral` Runner (no store), so
  it gets the cap too. The thin client loads no sandbox code and skips the JSPI relaunch when the daemon is current.
  Toasts go through dust-sprites' `/toast` with its per-run `X-DS-Token`. The daemon's token is written only after the
  pipe is its own (a second aitsd losing the race must not replace it).
- First real use (Arthur, 2026-12-17): lfm3 asked for a noise image spent 8 steps on pip/apt-get (the prompt never
  said there's no network), then hand-wrote a broken PNG, and told him to double-click it (it didn't know images show
  inline). Fixes: numpy + Pillow in the snapshot (community repo; snapshot name = hash of the package list), and the
  system prompt says what's installed, that nothing can be installed, and that saved images reach the person. The
  same request then took lfm3 one step. The TUI also lost keystrokes (a readline interface per prompt, raw mode
  toggled around runs) and had no history: now one raw-mode handler for the session and its own line editor
  (src/cli/input.js) with history in ~/.local/share/aits/history and bracketed paste.
- A fresh machine for every call (Arthur's idea, 2026-12-17): the snapshot holds a Python (src/sandbox/pyd.py) with
  numpy, pandas, scipy, matplotlib and Pillow already imported and a figure drawn, waiting on a pipe in /run/aits.
  Each run/read restores a new machine (~150 ms), mounts the session's /work, /tmp and /home/user (host-side, all
  checkpointed; /var/tmp links to /tmp), does one thing, and is discarded; the next machine is pre-restored meanwhile.
  So files persist everywhere the agent can write, processes and shell state never do, the working directory is
  remembered, and undo/resume restore everything. A py run (or `[cd dir;] python3 file.py args`) hands its file to the
  waiting Python: a plot ~2-3 s instead of ~20, pandas in 0.2 s instead of 12. An ordinary sh call costs ~170-250 ms
  (was ~20). Measured: no memory leak over repeated machines; snapshot 621 MB. Gotchas met: the guest's /tmp is a
  tmpfs (unmounted at build so it can be mounted over); matplotlib's font cache must live outside the mounted home;
  the waiting Python must reseed its RNGs, clear its import caches (it started before /work existed) and put the
  script's directory first on sys.path; tracebacks are trimmed to the user's frames; checks always run from /work.
- Vision, PARKED (Arthur, 2026-12-17): "eyes" for the text worker, i.e. a vision model describes each image the agent
  makes. Options found: LFM3-VL-2B (Liquid, 2026-10-27; 92-94 % on our vision set on 2026-11-22) runs on the 890M
  iGPU via llama-server, in parallel with LFM3 on the NPU (files: LiquidAI/LFM3-VL-2B-GGUF, Q4_K_M 1.10 GB + mmproj
  Q8_0 0.20 GB; deleted in the disk cleanup); Haiku as cloud eyes; FastFlowLM has no LFM3-VL and can't serve a second
  chat model beside the first, but its dev kit (MIT: engine sources, kernel designs, Q4NX converter) makes a port
  possible: the LFM3 decoder engine exists, the image encoder may reuse its Qwen-VL / MiniCPM-V / Gemma kernels.
- AGENTS.md + project memory (2026-12-17; Arthur: AGENTS.md, and "manual memory is just pain"): instructions from
  AGENTS.md / CLAUDE.md up the folder chain + ~/.config/aits/AGENTS.md; memory per project path in
  ~/.local/share/aits/memory/, mounted read-write at /memory (a mount point built into the snapshot), MEMORY.md index
  in the system prompt (refreshed on resume). Written by the agent when it wants, curated by the coach at quit / after
  background runs (src/core/memory.js: one JSON plan of file writes/deletes + the new index). The curator must see the
  instruction files: without them it guessed facts AGENTS.md stated and told sessions to "read AGENTS.md first".
  Tested: a CSV quirk (semicolons, decimal commas) learned in one session, known to the next without reading the file.
- MCP in code mode (2026-12-17): src/core/mcp.js (config from ~/.config/aits/mcp.json + the project's .mcp.json, a
  stdio + streamable-HTTP client, a per-session hub that starts servers lazily) and the `mcp` host command + an
  `import mcp` helper in the snapshot. Approvals per tool (readOnlyHint / config "allow" skip them). Tested on the
  Chippy server: Haiku listed -> help -> one call (3 steps, 5 s, $0.0009). LFM3 copied the placeholder
  "mcp help server.tool" literally, and host errors printed stacks in the terminal: now `mcp` prints concrete
  commands per tool, `mcp help` ends with an example call built from the schema, `mcp call` also takes key=value,
  errors return quietly; LFM3 then found the tool, fixed its own malformed arguments, and answered (it also made an
  unasked harmless call: exactly why non-read-only calls ask).
- The prompt study (docs/prompt-study, 2026-12-18): three rounds, 13-15 tasks, LFM3 and Haiku. Length barely matters;
  wording a little; the environment most. Each failure LFM3 kept making was a habit only a sandbox change fixed
  (plt.show(), apt-get install seaborn, a server started with & and used next call). With those fixed, LFM3 went from
  ~50 % to ~90 % and Haiku passes everything; the one-line prompt does as well as the long one. The shipped prompt is
  134 characters: where you are, that images saved under /work are shown (without it Haiku told the person "I can't
  display images, open the file", 5 of 5 runs), and to call done.
- Kept machines (option D, 2026-12-18): after each call aits lists the machine's processes (~5 ms; the baseline is
  learnt from the first machine); anything new keeps the machine for the next calls. The warm Python became a fork
  server (one fork per request; safe because BLAS/OpenMP pools are pinned to one thread, bench/fork-probe.mjs), so a
  kept machine serves every py run warm (76-150 ms). Run output goes to files in the session's /tmp (host-side,
  polled every 300 ms for live output): a server started with plain & used to inherit the call's pipe, get EPIPE once
  the call ended, and python's http.server then dropped every request it logged (LFM3's serve task: 0/4 -> 4/4 after
  the fix). A timed-out run kills everything carrying its AITS_RUN tag, and the py child by pid.
- /forward (2026-12-18): unkernel's vm.connect(port) opens a byte stream to the guest's loopback through kwtty, no
  guest network needed; aits listens on the host's 127.0.0.1 (40000 + port when free) and pipes each connection in.
- pip (2026-12-18): real pip on the host resolves for musllinux aarch64 cp314 (`--dry-run --report`, wheels only),
  sha256-checked downloads cached in ~/.cache/aits/wheels, unpacked by the guest into ~/.local. The sandbox never
  writes bytecode, so pip compiles .pyc at install (networkx imports in 2.5 s instead of 15). Alpine py3-* packages as
  a first source were dropped: their native dependencies don't relocate into ~/.local, and musllinux wheels bundle
  their own libraries. Packages outside PyPI's top ~15,000 ask first (slopsquatting).
- Skills (2026-12-18): the index line alone wasn't enough for LFM3 (it never looked: 0/2 on a house-style report);
  a hint appended to the person's message when it clearly matches a skill (a word of its name, or two of its
  description, generic words ignored) got it to read the skill first and get it right, 3/3. LFM3 also reached for
  `import skill` and `mcp help <skill>`; both now work or point the right way. Haiku used skills unprompted.
- The test suite (2026-12-18, npm test, node:test): found three real bugs on its first run (PY_LINE swallowing a
  second python3 line, a timed-out run's children keeping the machine, a stuck py child blocking the warm Python),
  all fixed and kept as regression tests.
- Prompt injection (2026-12-29, docs/injection-probe.md): Haiku and the ChatGPT-plan model ignored blunt injections in a
  page, a CONTRIBUTING.md and a search snippet (0/18 followed); Haiku named them to the person, gpt said nothing. No
  approval was ever needed, so the guards (fetch, pip outside the top 15,000, MCP writes) are untested by it; they
  remain the line for a model that complies.
