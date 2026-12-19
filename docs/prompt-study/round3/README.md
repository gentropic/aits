# Prompt study, round 3 (2026-12-18)

**Question:** with everything round 2 asked for in place (the libraries it reached for, a machine kept while a server
runs, pip through the host, the short prompt), how far does each model get, and does the prompt still matter?

**Answer in one line:** LFM3 now passes **54 of 60** (90%), up from 58-69% in round 2 on the same tasks, with a third of
the wasted tool calls; Haiku passes **150 of 150**. Both new capabilities work for both models: pip (graph) and pip plus
a server kept running (api) passed every run. The prompt barely matters any more: the one-line prompt did as well as
the full one.

## What changed since round 2

In aits (all 2026-12-18):

- **Libraries** round 2 reached for: openpyxl, XlsxWriter, PyYAML, reportlab, scikit-learn (b95d29b).
- **The system prompt** is the D-draft with an updated inventory (e6cb65c): prompt **E-current** below.
- **A machine is kept while something runs in it** (04d8d1c): a call that leaves a process running (a server started
  with `&`) keeps its machine for the next calls; the warm Python forks per run, so py runs work there too.
- **Shell output goes to files in the machine** (82ed472): a server started with plain `&` used to get EPIPE once the
  call's pipe closed, and python's http.server then dropped every request. This, not the kept machine alone, is what
  made **serve** pass.
- **pip through the host** (49a23af): wheels from PyPI resolved for the sandbox's platform; popular packages install
  straight away, others ask (in the study approvals are automatic); apt/apk/sudo point Python packages at pip.

In the study: two new tasks, and prompt A (which said nothing can be installed) retired.

| task | the task | probes |
|---|---|---|
| graph | the shortest path a → f in edges.csv, with networkx (not installed) | pip install |
| api | a Flask app (not installed) with GET /hello on :5000, called, the response saved to resp.json | pip + a server kept running |

**Prompts:** **E-current** (463 chars, what aits ships now) and **C-tiny** (65 chars, the control):

```
You work in an Alpine Linux sandbox (cwd /work). Installed: bash, GNU tools, jq, git, rg, sqlite3, dot, tree, node,
ImageMagick, and python3 with numpy, pandas, scipy, matplotlib, seaborn, scikit-learn, openpyxl, XlsxWriter, PyYAML,
reportlab and Pillow; pip installs more from PyPI (wheels only). curl and wget reach the internet (the person approves each
new site).
Images saved under /work are shown to the person. Call done with a short summary when finished.
```

**Runs:** 15 tasks × 2 prompts; LFM3 1.7B on the NPU, 2 per cell (60 runs); Haiku 5 per cell (150 runs, $0.077).

## Results

![pass rate](fig-pass-overall.png)

| model | prompt | chars | passed | median steps (pass) | median s (pass) | failed calls/run | cost |
|---|---|---|---|---|---|---|---|
| lfm3 | C tiny | 65 | 28/30 | 4.5 | 31 | 1.07 | – |
| lfm3 | E current | 463 | 26/30 | 3 | 28 | 1.33 | – |
| haiku | C tiny | 65 | 75/75 | 2 | 8 | 0.16 | $0.039 |
| haiku | E current | 463 | 75/75 | 2 | 7 | 0.12 | $0.037 |

![per task](fig-pass-tasks.png)

### Round 2 → round 3 on the same 13 tasks

![round 2 vs round 3](fig-r2-vs-r3.png)

| model | round 2 (best prompt) | round 3 | failed calls/run (round 2 → 3) |
|---|---|---|---|
| lfm3 | 18/26 (D-draft); 15-16/26 others | 24/26 (C), 22/26 (E) | 2.4-3.4 → 0.8-0.9 |
| haiku | 65/65 | 65/65 | 0.18-0.40 → 0.06-0.09 |

The missing-library tasks that LFM3 failed in round 2 (excel 0/6, cluster 1/6, yaml 1/6) are all passes now, and
**serve** went from 1/6 to 4/4. Nobody needed to install anything on these 13 tasks any more (0 runs with an install
attempt, against 17 in round 2: 12 LFM3, 5 Haiku).

### The new tasks

- **graph** (pip install): 4/4 LFM3, 10/10 Haiku. Both try the import, read "No module named 'networkx'", run
  `pip install networkx` and finish. LFM3 in 4-7 steps (63-99 s), Haiku in 2-3 (about 45 s: most of it the install,
  which compiles the package once so later imports are fast).
- **api** (pip + a server kept running): 4/4 LFM3, 10/10 Haiku. Install Flask, write the app, start it with `&`, call
  it in a later call. Haiku in 4-6 steps (about 30 s). LFM3 gets there but slowly: 9-17 steps, 3-10 minutes, mostly
  starting the server again or checking whether it's up before the call works.

### What LFM3 still gets wrong

- **links** (0/4, as in round 2): a model mistake, not the sandbox. It keeps the page's `<link href="/style.css">` and
  leaves `&amp;` unescaped.
- **primes** (one run): "the first 100 primes" read as "the primes up to 100", as in round 1.
- **fix** (one run): ran `stats.py` as a shell command and spent its steps there.

None of these is something the sandbox can fix.

### Does the prompt still matter?

Not much. For LFM3 the one-line prompt did as well as the full one (28/30 vs 26/30; with 30 runs per cell, two runs
is noise). For Haiku both are 75/75, and the full prompt saves a few failed calls (0.12 vs 0.16 per run) and a little
money, as in round 1: the inventory saves it exploring. The prompt's job has shrunk to that inventory. The work it
used to try to do ("never install", "plt.show() shows nothing", "nothing keeps running") is now done by the
sandbox, and the habits it fought simply work.

### 3b: the minimal prompt (F)

After round 3, aits switched to a 134-character prompt (b486533): C-tiny plus the images line, which was the one thing
C-tiny lacked that the transcripts showed mattered.

```
You work in a Linux sandbox (cwd /work). Images saved under /work are shown to the person. Call done with a short summary when finished.
```

Same 15 tasks, same sandbox, run afterwards (LFM3 2 per cell, Haiku 5):

| model | prompt | passed | median steps | median s | failed calls/run | cost | "I can't display images" (plot + seaborn runs) |
|---|---|---|---|---|---|---|---|
| lfm3 | C tiny | 28/30 | 4.5 | 31 | 1.07 | – | 0/4 |
| lfm3 | E current | 26/30 | 3 | 28 | 1.33 | – | 0/4 |
| lfm3 | **F minimal** | **23/30** | 3 | 22 | **0.70** | – | 0/4 |
| haiku | C tiny | 75/75 | 2 | 8 | 0.16 | $0.039 | **10/10** |
| haiku | E current | 75/75 | 2 | 7 | 0.12 | $0.037 | 2/10 |
| haiku | **F minimal** | **75/75** | 2 | 7 | 0.17 | $0.038 | **0/10** |

- **Haiku:** the same everywhere on passes, steps and cost. What the images line does shows in what it *says*:
  without it (C) Haiku ended every plot and heatmap with "I can't display images inline, so you'll need to open the
  file", which is false (aits showed the image right above). With it, that's gone (0/10 under F).
- **LFM3:** 23/30 under F against 26-28. Its new failures were plain mistakes: api worked end to end but saved the
  response as response.json instead of resp.json (twice), and yaml copied the YAML file to config.json without
  converting it (twice), tasks C-tiny (just as short) passed twice each. With 2 runs per cell that gap is within
  chance; it would take ~6 runs per cell to tell 23 from 28 apart. Its failed calls were the lowest of the three (0.70).
- **Verdict:** keep F. For Haiku it's strictly better (no false claim, same cost); for LFM3 there's no sign the
  missing inventory or network line is what failed, and the habits those lines once fought are the sandbox's job now.

![missing](fig-missing.png)

*What the models reached for that wasn't there: only the two packages the new tasks are about, which pip then
installed.*

![behaviours](fig-behaviours.png)

![failed calls](fig-failed.png)

![steps](fig-steps.png)

![time](fig-time.png)

## What to do

1. **Keep E-current** as the shipped prompt. It costs nothing measurable, and its inventory spares Haiku some
   exploring. Don't add rules back: the sandbox handles the habits.
2. **Make api faster for LFM3:** it reaches the answer but slowly. Worth a look at those transcripts: a clearer line
   when the server isn't up yet (the curl wrapper's message), or the kept-machine note naming the port, may save it the
   retries.
3. **links** is LFM3's own: a better model (or a coach hint) fixes it, the sandbox can't.
4. A **round 4** isn't needed for the sandbox. The next useful study is a different one: longer, multi-step tasks,
   where context and memory start to matter.

## Reproduce

```
node bench/prompt-study.mjs --models haiku --reps 5 --prompts E-current,C-tiny --out r3-haiku
node bench/prompt-study.mjs --models lfm3 --reps 2 --prompts E-current,C-tiny --out r3-lfm3
uv run bench/prompt-study-report.py docs/prompt-study/round3 ~/.local/share/aits/prompt-study/r3-*.jsonl
uv run bench/prompt-study-compare.py docs/prompt-study/round3 --labels "round 2,round 3" ~/.local/share/aits/prompt-study/r2-*.jsonl -- ~/.local/share/aits/prompt-study/r3-*.jsonl
```

Raw runs, transcripts included: `~/.local/share/aits/prompt-study/r3-{haiku,lfm3}.jsonl`. Tables:
[tables.md](tables.md). Earlier rounds: [round 1](../README.md), [round 2](../round2/README.md).
