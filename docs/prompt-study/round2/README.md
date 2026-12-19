# Prompt study, round 2 (2026-12-18)

> **Round 3** (kept machines, pip, the shipped prompt): [../round3/README.md](../round3/README.md).

**Question:** round 1 said "fix the habits in the sandbox, not the prompt". Did the sandbox fixes work, does a
~100-token prompt hold up, and what do models reach for that isn't installed?

**Answer in one line:** the sandbox fixes did most of the work. On round 1's tasks LFM3 went from 8/16 to 13/16
with the *same* prompt, and to 15/16 with the new short draft; Haiku stays at 100% with any prompt. The new
"missing library" tasks show what to install next (openpyxl, PyYAML, scikit-learn: all added since), and that
LFM3's last big habit is the background server.

## What changed since round 1

In the sandbox (aits 05983a9), no prompt changes:

- **seaborn** installed;
- **`plt.show()` saves the figure** to `/work/figure.png` (a small matplotlib backend, `aits_mpl`), and says so;
- **ImageMagick's `import` removed**, so Python sent as a shell script fails with a plain "command not found"
  instead of a screen grabber asking for an X server.

In the study:

- **Prompt D-draft** (391 chars, ~100 tokens), the one round 1 proposed. Prompt B was dropped (round 1 showed its
  wording misled Haiku).

  ```
  You work in an Alpine Linux sandbox (cwd /work). Installed: bash, GNU tools, jq, git, rg, sqlite3, dot, tree, node,
  ImageMagick, and python3 with numpy, pandas, scipy, matplotlib, seaborn and Pillow; nothing can be installed.
  curl and wget reach the internet (the person approves each new site). Images saved under /work are shown to the
  person. Call done with a short summary when finished.
  ```

- **Five new tasks** that need a library the sandbox did *not* have when this ran, to see what models do then:

  | task | the task | the natural library |
  |---|---|---|
  | excel | an Excel file summary.xlsx with the mean of each column of data.csv | openpyxl / XlsxWriter |
  | cluster | 3 clusters of points.csv, labels to labels.txt | scikit-learn |
  | links | every `<a>` href in page.html into links.txt | BeautifulSoup |
  | yaml | change the port in config.yaml, then save it all as config.json | PyYAML |
  | pdf | a one-page PDF with a title and a bar chart | reportlab (matplotlib can do it) |

- **Runs:** 13 tasks × 3 prompts; LFM3 1.7B on the NPU 2 runs per cell (78 runs, 104 min), Haiku 5 per cell
  (195 runs, $0.13). Same harness settings as round 1.

## Results

![pass rate](fig-pass-overall.png)

| model | prompt | chars | passed | median steps (pass) | median s (pass) | failed calls/run | cost |
|---|---|---|---|---|---|---|---|
| lfm3 | A current | 1,620 | 15/26 | 4 | 22 | 2.38 | – |
| lfm3 | C tiny | 65 | 16/26 | 2.5 | 24 | 3.38 | – |
| lfm3 | **D draft** | 391 | **18/26** | 5 | 36 | 2.96 | – |
| haiku | A current | 1,620 | 65/65 | 3 | 7 | 0.18 | $0.042 |
| haiku | C tiny | 65 | 65/65 | 3 | 8 | 0.40 | $0.043 |
| haiku | D draft | 391 | 65/65 | 2 | 7 | 0.23 | $0.043 |

### The sandbox fixes worked

![round 1 vs round 2](fig-r1-vs-r2.png)

On round 1's eight tasks, LFM3 under the **same** prompts went from 8/16 to 13/16 (A) and 9/16 to 13/16 (C):
nothing changed but the sandbox. With D-draft it passed 15/16. **plot** and **seaborn**, 0/6 in round 1 under every
prompt, are 6/6 now: LFM3 still calls `plt.show()` (4 runs per prompt), but now that saves the figure, and seaborn
is simply there.

With 16 runs per cell, D's 15 vs A's 13 is suggestive, not proof. What is solid is that D is no worse than the
1,620-character prompt for either model, at a quarter of the length.

![per task](fig-pass-tasks.png)

### What's left for LFM3

- **serve** (1/6): it still starts the server with `&` in one call and curls it in the next, when that machine is
  gone. Every LFM3 serve run used a background process; five hit the step limit retrying. This is the one habit
  only **regular mode** (one machine per session) fixes: there, the habit is correct.
- **The missing-library tasks** (excel 0/6, cluster 1/6, yaml 1/6): mostly the library not being there. LFM3
  doesn't work around a missing module; it tries to install it (`pip`, `apt-get`: 78 install attempts in 78 runs)
  and then gives up or writes something that fails the check.
- **links** (0/6): a model mistake, not the sandbox: it included the page's `<link href="/style.css">` and left
  `&amp;` unescaped in the URLs.
- **pdf** (6/6): matplotlib's `savefig("report.pdf")` is enough, and LFM3 found it every time.

### Haiku works around what's missing

Haiku passed all five missing-library tasks under every prompt, without the libraries: for **excel** it wrote the
spreadsheet's XML into a zip by hand (an .xlsx is just that), for **yaml** it edited the file as text and wrote
the JSON itself. It still probed first (it imported openpyxl, PyYAML and XlsxWriter before settling), which shows
up as failed calls: 0.18 per run with prompt A, 0.40 with the one-line C.

### What they reached for

![missing](fig-missing.png)

*Counted from "No module named …" and "…: command not found" in the tool output, all prompts.*

- **Python modules:** openpyxl, PyYAML, XlsxWriter, reportlab and scikit-learn for both models. All five were
  added to the sandbox after this round (aits b95d29b; machines now get 1,536 MiB, the snapshot is 834 MB and still
  restores in ~150-250 ms).
- **Installers:** LFM3 reached for `apt-get` (10) and `pip` (8, once after bootstrapping pip with `ensurepip`),
  Haiku for `pip` (5). That is the case for an install path (below).
- **`ss`** (5, LFM3): checking whether its server was listening, in the serve task. Only useful in regular mode.
- **`import`** (2, LFM3): Python sent as a shell script, now a plain "command not found", as intended.

![behaviours](fig-behaviours.png)

![failed calls](fig-failed.png)

![steps](fig-steps.png)

![time](fig-time.png)

## What to do

1. **Switch the system prompt to D-draft.** Best for LFM3, equal for Haiku, a quarter of the length. Update its
   inventory line for the libraries added since (openpyxl, XlsxWriter, PyYAML, reportlab, scikit-learn).
2. **An install path, so "missing" stops being a dead end:** a `pip` shim (`pip`, `pip3`, `python -m pip`) that
   fetches wheels from PyPI through the host, with a visible install line; `apt`/`apk`/`sudo` stubs that redirect
   `python3-*` / `py3-*` package names to it. Pre-approve PyPI, wheels only.
3. **Regular mode** for the background-server habit (serve), with iproute2 (`ss`) there.
4. **Round 3** after 1-3: the same 13 tasks, now with the libraries, D-draft updated, both machine modes.

## Reproduce

```
node bench/prompt-study.mjs --models haiku --reps 5 --prompts A-current,C-tiny,D-draft --out r2-haiku
node bench/prompt-study.mjs --models lfm3 --reps 2 --prompts A-current,C-tiny,D-draft --out r2-lfm3
uv run bench/prompt-study-report.py docs/prompt-study/round2 ~/.local/share/aits/prompt-study/r2-*.jsonl
uv run bench/prompt-study-compare.py docs/prompt-study/round2 ~/.local/share/aits/prompt-study/r1-*.jsonl -- ~/.local/share/aits/prompt-study/r2-*.jsonl
```

Raw runs, transcripts included: `~/.local/share/aits/prompt-study/r2-{haiku,lfm3}.jsonl`. Tables:
[tables.md](tables.md). Round 1: [../README.md](../README.md).
