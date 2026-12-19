# Long-session study (2026-12-18/19)

What happens to aits over a long session with several messages in a row: does the context fill up, does masking kick in, and does the model still remember things it saw early on?

- Harness: `bench/long-study.mjs`. Figures and tables: `uv run bench/long-study-report.py docs/long-study <jsonl…>`.
- Raw rows: `~/.local/share/aits/long-study/long-{haiku,haiku-recall,lfm3}.jsonl` on zg. Each row has the full transcript and a trace for every model call.
- Prompt: the shipped minimal one (F). Limits: 20 steps per message, 1 h wall time per run.

## The tasks

| task | messages | what it checks |
|---|---|---|
| project | 5 (build an inventory CLI, tests, a README, then add a `total` command) | a project built up over several messages; the context grows |
| recall | 6 (read config.ini, delete it, three counting jobs on big.log, then write deploy.sh) | the deploy host, port, user and path are only ever seen in the first tool output, which by the end should be old or masked |
| refactor | 4 (find a duplicated helper, move it into `pkg/util.py`, update its callers, run the tests) | changes across several files |

## Results

| model | arm | project | recall | refactor | max prompt |
|---|---|---|---|---|---|
| Claude Haiku | soft 30K | 3/3 | 3/3 * | 3/3 | 15.7K |
| LFM3 1.7B (NPU) | soft 30K | 0/2 | 0/2 | 1/2 | 49.6K |
| LFM3 1.7B (NPU) | soft 100K | 0/2 | 0/2 | 0/2 | 65.1K |

\* Haiku recall is 3/3 after the check was fixed (deploy.sh is now run against a fake ssh). It was 0/3 with the old literal match.

Haiku never got close to 30K, so it never triggered masking. LFM3 went past 30K in all four project runs, which makes it the run that actually tests context management. Full per-run table: [tables.md](tables.md).

### 1. Masking fired but didn't shrink the prompt

![context growth](fig-context.png)

On the 30K arm masking fired 12 and 14 times, and the prompt kept growing at the same rate anyway, to 46K and 50K. Masking only replaces **old tool outputs**, and tool outputs were only 6 to 10% of the transcript:

![composition](fig-composition.png)

**88 to 92% of LFM3's project transcript is its own assistant text.** The pattern behind it:

1. The model writes up to the 2048-token output limit, reasoning in circles about a failing test import.
2. aits nudges it: "Your reply was cut off at the length limit… act with a tool call now".
3. It runs the same command and gets the same error.
4. It writes another ~8.5K characters of nearly the same reasoning, and the cycle repeats.

There were 12 to 24 cut-offs per project run, and each one left ~2K tokens of dead prose in the context for good. Masking can't touch any of it.

### 2. Masking made calls slower

![call time](fig-call-bins.png)

| prompt size | 30K arm (masked), mean s/call | 100K arm (unmasked), mean s/call |
|---|---|---|
| 20–30K | 81 | 55 |
| 30–40K | 111 | 54 |
| 40–50K | 109 | 67 |

Each masking event rewrites the middle of the prompt. That throws away the server's KV-cache prefix, so the next call re-reads the whole prompt from scratch. On the NPU, a re-read costs more than the tokens masking saves. Masking fired every 2 to 4 calls here, so the cache almost never survived.

A related point: ms per output token climbs steeply with context on the NPU ([fig-call-time.png](fig-call-time.png)). A call at 0–10K averaged 20 s, and one at 40K+ averaged 70 to 130 s.

### 3. Recall worked; LFM3 failed on looping

All four LFM3 recall runs wrote a **correct** `deploy.sh`: `ssh -p 4821 deploy@aurora-7 "cd /srv/shipyard && ./release.sh"`. It got there from a tool output 30 to 40 steps back. The runs failed earlier in the check chain instead:

- **No run wrote `warn_codes.txt`.** LFM3 found the right top-5 list, then re-ran the same pipeline 17 to 20 times in a row (its whole 20-step budget, sometimes twice over) without ever redirecting the output into the file.
- `errors.txt` was missing its second line in 3 of the 4 runs.

So the recall probe didn't really test masked recall for LFM3. These runs peaked at 5K tokens, so nothing was ever masked. The check also prints `ssh got:` even when it bailed out earlier, which made the failures look like recall misses at first glance.

The repeat watcher (`#watchRepeats`) did notice the identical commands, but it only acts by asking a coach model, and the study ran without one. **With no coach configured, a loop gets no response at all.**

### 4. Refactor: model mistakes

In two runs `pkg/util.py` ended up as a **directory**. Otherwise these runs were ordinary wrong edits that used up all 20 steps. Context stayed under 10K.

## What this means

1. **For a small model, the context problem is the model's own output, not tool output.** Observation masking, as in the JetBrains study, is aimed at tool-output bloat, which is the common case for strong models. LFM3 fills its window with cut-off reasoning instead.
2. **Masking on a cache-reusing local server needs to happen rarely and in big steps.** Masking a little at a time on every pressure tick re-reads the whole prompt each time. Fewer, larger masking events would keep the cache warm between them.
3. **Loops are the main cause of failure, and cheap to detect without a model.** Same command, same output, three times in a row. Right now that only helps if a coach is configured.

## Proposed changes (not made yet; to discuss)

| # | change | why |
|---|---|---|
| A | When a reply is **cut off**, keep only its last ~300 characters in the transcript, plus a "[cut: N chars of planning dropped]" marker | removes 80–90% of LFM3's context growth, and the text dropped is dead reasoning |
| B | A **model-free repeat note**: on the 3rd identical run with identical output, add "[aits] Same command and output as before. If this is the answer, write it where asked, or call done." to the tool result | the coach stays optional; recall would likely have passed 4/4 |
| C | **Batch masking**: once masking triggers, mask down to ~50% of soft in one go instead of creeping 70% → 77% → 81% | one cache rebuild instead of a dozen |
| D | Bench: report each part of a check separately (recall vs counting steps) | the `ssh got:` line was misleading |

Re-running LFM3 on 30K vs 100K after A to C would tell whether masking earns its keep on the NPU at all. If it doesn't, the small-model default could be "no masking until close to the real window, then summarise".
