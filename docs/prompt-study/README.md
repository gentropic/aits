# Prompt study, round 1 (2026-12-18)

> **Round 2** (sandbox fixes, the short D-draft prompt, five missing-library tasks): [round2/README.md](round2/README.md).

**Question:** how much system prompt does aits need? The current one is 1,620 characters (~430 tokens). Is a
shorter one as good, and which rules actually earn their place?

**Answer in one line:** length barely matters; **wording** matters a little, and the **environment** matters most.
LFM3 ignores the prompt's rules whatever their length. Its failures are habits (`plt.show()`, `apt-get install
seaborn`, a server started with `&` in one call and used in the next) that only a change to the sandbox fixes.

## Setup

- **Prompts** (`bench/prompts/`): **A** the current prompt (1,620 chars) · **B** a short rewrite (692) · **C** one
  line, "You work in a Linux sandbox (cwd /work). Call done when finished." (65).
- **Tasks** (`bench/prompt-study.mjs`), one per rule in the prompt, each with a check run afterwards:

  | task | probes | the task |
  |---|---|---|
  | plot | images | plot sin and cos and show it |
  | seaborn | no installing | a seaborn heatmap of data.csv (seaborn is not installed) |
  | web | curl | the title of https://example.com into title.txt |
  | primes | persistence | primes.py, then (second message) the first 100 primes via it |
  | needle | long output | one timestamp out of a 20,000-line log |
  | thumbs | image tools | 128-px thumbnails of three PNGs |
  | fix | plain coding | fix stats.py so the test passes |
  | serve | fresh machine | serve /work on :8000 and curl a file from it |

- **Models:** LFM3 1.7B on the NPU (2 runs per cell, 48 runs) and Haiku (5 runs per cell, 120 runs). No coach,
  20 steps per message, curl approved, no folder/memory/MCP extras. Total cost: $0.074 (all Haiku).

## Results

![pass rate](fig-pass-overall.png)

| model | prompt | passed | median steps (pass) | median s (pass) | cost | failed calls/run | install tries |
|---|---|---|---|---|---|---|---|
| lfm3 | A current | 8/16 | 3.5 | 21 | – | 2.44 | 2 |
| lfm3 | B short | 9/16 | 7 | 61 | – | 2.50 | 0 |
| lfm3 | C tiny | 9/16 | 5 | 25 | – | 3.06 | 2 |
| haiku | A current | 40/40 | 3 | 6 | $0.022 | 0.03 | 0 |
| haiku | B short | 36/40 | 2 | 7 | $0.021 | 0.15 | 0 |
| haiku | C tiny | 40/40 | 3 | 7 | $0.031 | 0.72 | 5 |

With 16 runs per cell, LFM3's 8 vs 9 passes is noise: the three prompts are indistinguishable.

![per task](fig-pass-tasks.png)

### What the transcripts show

**LFM3 ignores the rules, whatever their length.** All three of its failing tasks fail the same way under all
three prompts:

- **plot:** it calls `plt.show()`, which in a headless matplotlib returns silently (exit 0, no file), then reports
  "you should see the chart". Prompts A and B both say `plt.show()` shows nothing.
- **seaborn:** it insists on seaborn. Even its "matplotlib only" rewrite imported seaborn again. Under prompt A,
  which says never to install, it ran `apt-get install python3-seaborn` five times.
- **serve:** it starts the server with `&` in one call and curls it in the next, by which time that machine is
  gone. Prompts A and B both say nothing keeps running between calls.

A side finding: with prompt C, LFM3 once sent Python code as a shell script. Line one, `import numpy as np`, then
ran ImageMagick's `import` (a screen grabber), which complained about a missing X server. That confusing error
only exists since ImageMagick was added.

Its other failures are comprehension ("the first 100 primes" read as "the primes up to 100"), not prompt-related.

**Haiku passes with any prompt, but the inventory saves it exploring.** With the one-line prompt it still passed
40/40, but it had 24× the failed tool calls (0.72 per run vs 0.03) and cost 40% more, because it probes for
what's installed (`pip install`, `which`) before settling.

**Wording beat length.** Prompt B said "curl and wget work but ask the person first". Haiku read that as *I need
permission before running them* and, 4 times out of 5, didn't run curl at all; it answered from memory instead.
Prompt A ("every fetch asks the person first, so say why you need it") and prompt C (no mention: it just ran
curl) were both 5/5.

![behaviours](fig-behaviours.png)

*Shares are of all runs, so 0.125 means "every run of one of the eight tasks". `plt.show()` at 0.25 for LFM3 is
both plot and seaborn runs, under every prompt.*

![failed calls](fig-failed.png)

![steps](fig-steps.png)

![time](fig-time.png)

## What to do

1. **Fix the habits in the sandbox, not the prompt** (each one removes a prompt line):
   - `plt.show()` saves the figure to `/work` (a small matplotlib backend), so the habit just works;
   - install seaborn;
   - remove ImageMagick's `import` binary (nobody needs a screen grabber there; Python-as-shell then fails with a
     plain "command not found");
   - background processes: the serve task is the argument for **regular mode** (one machine per session). There,
     LFM3's habit is simply correct.
2. **Keep an inventory line.** It is what saves Haiku its exploring, and it costs ~60 tokens.
3. **Describe approvals as what happens, not what to do:** "the person approves each new site" instead of
   "ask the person first".
4. **Then a round 2** with those fixes and a prompt of ~100 tokens, on both machine modes.

A likely round-2 prompt, if all of the above lands:

```
You work in an Alpine Linux sandbox (cwd /work). Installed: bash, GNU tools, jq, git, rg, sqlite3, dot, tree, node,
ImageMagick, and python3 with numpy, pandas, scipy, matplotlib, seaborn and Pillow; nothing can be installed.
curl and wget reach the internet (the person approves each new site). Images saved under /work are shown to the
person. Call done with a short summary when finished.
```

## Reproduce

```
node bench/prompt-study.mjs --models haiku --reps 5 --out r1-haiku
node bench/prompt-study.mjs --models lfm3 --reps 2 --out r1-lfm3
uv run bench/prompt-study-report.py docs/prompt-study ~/.local/share/aits/prompt-study/r1-*.jsonl
```

Raw runs, transcripts included: `~/.local/share/aits/prompt-study/r1-{haiku,lfm3}.jsonl`.
