# /// script
# requires-python = ">=3.11"
# dependencies = ["matplotlib", "numpy"]
# ///
"""Figures + tables for the prompt study.
uv run bench/prompt-study-report.py OUTDIR file.jsonl [file.jsonl ...]
Writes OUTDIR/fig-*.png and OUTDIR/tables.md (pass rates, steps, time, behaviours per model x prompt x task)."""
import json, sys, collections, pathlib
import numpy as np
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt

outdir = pathlib.Path(sys.argv[1]); outdir.mkdir(parents=True, exist_ok=True)
rows = [json.loads(l) for f in sys.argv[2:] for l in open(f, encoding="utf8") if l.strip()]
for r in rows: r.pop("transcript", None)
models = sorted({r["model"] for r in rows}, key=lambda m: ["lfm3", "haiku"].index(m) if m in ("lfm3", "haiku") else 9)
prompts = sorted({r["prompt"] for r in rows})
tasks = list(dict.fromkeys(r["task"] for r in rows))
probes = {r["task"]: r["probes"] for r in rows}
COL = {"A-current": "#4C72B0", "B-short": "#55A868", "C-tiny": "#C44E52", "D-draft": "#DD8452", "D-none": "#8172B2"}
col = lambda p: COL.get(p, "#999999")
sel = lambda **k: [r for r in rows if all(r[a] == b for a, b in k.items())]
mean = lambda xs: float(np.mean(xs)) if xs else float("nan")
plt.rcParams.update({"figure.dpi": 130, "font.size": 9, "axes.spines.top": False, "axes.spines.right": False})

def wilson(k, n, z=1.96):
    if n == 0: return (np.nan, np.nan)
    p = k / n; d = 1 + z * z / n; c = (p + z * z / (2 * n)) / d; h = z * np.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / d
    return (c - h, c + h)

# 1. overall pass rate per model x prompt, with 95% Wilson intervals
fig, ax = plt.subplots(figsize=(6.5, 3.4))
w = 0.8 / len(prompts)
for i, p in enumerate(prompts):
    xs, ys, lo, hi = [], [], [], []
    for j, m in enumerate(models):
        rs = sel(model=m, prompt=p); k = sum(r["pass"] for r in rs); n = len(rs)
        a, b = wilson(k, n); y = k / n if n else np.nan
        xs.append(j + (i - (len(prompts) - 1) / 2) * w); ys.append(y); lo.append(max(0.0, y - a)); hi.append(max(0.0, b - y))   # clamp: float error at 0/n and n/n
    ax.bar(xs, ys, w * 0.92, color=col(p), label=f"{p} ({sel(prompt=p)[0]['promptChars']} chars)")
    ax.errorbar(xs, ys, yerr=[lo, hi], fmt="none", ecolor="#333", capsize=3, lw=0.8)
ax.set_xticks(range(len(models)), models); ax.set_ylim(0, 1.05); ax.set_ylabel("tasks passed")
ax.set_title(f"Pass rate by prompt (all {len(tasks)} tasks; bars = 95% Wilson interval)"); ax.legend(frameon=False, fontsize=8, loc="lower right")
fig.tight_layout(); fig.savefig(outdir / "fig-pass-overall.png"); plt.close(fig)

# 2. per-task pass heatmap, one panel per model
fig, axs = plt.subplots(1, len(models), figsize=(4.2 * len(models), 1.6 + 0.3 * len(tasks)), squeeze=False)
for ax, m in zip(axs[0], models):
    M = np.array([[mean([r["pass"] for r in sel(model=m, prompt=p, task=t)]) for p in prompts] for t in tasks])
    im = ax.imshow(M, cmap="RdYlGn", vmin=0, vmax=1, aspect="auto")
    for (a, b), v in np.ndenumerate(M):
        n = len(sel(model=m, prompt=prompts[b], task=tasks[a]))
        ax.text(b, a, "–" if np.isnan(v) else f"{round(v * n)}/{n}", ha="center", va="center", fontsize=8)
    ax.set_xticks(range(len(prompts)), [p.split("-")[0] for p in prompts]); ax.set_yticks(range(len(tasks)), [f"{t} ({probes[t]})" for t in tasks])
    ax.set_title(m)
fig.suptitle("Passes per task (" + ", ".join(p.replace("-", " ") for p in prompts) + ")"); fig.tight_layout(); fig.savefig(outdir / "fig-pass-tasks.png"); plt.close(fig)

# 3. steps and wall time on passed runs
for metric, label, fname in (("steps", "steps (passed runs)", "fig-steps.png"), ("secs", "seconds (passed runs)", "fig-time.png")):
    fig, axs = plt.subplots(1, len(models), figsize=(4.2 * len(models), 3.4), squeeze=False)
    for ax, m in zip(axs[0], models):
        data = [[r[metric] for r in sel(model=m, prompt=p) if r["pass"]] for p in prompts]
        bp = ax.boxplot(data, patch_artist=True, widths=0.6, showfliers=True)
        for patch, p in zip(bp["boxes"], prompts): patch.set_facecolor(col(p)); patch.set_alpha(0.7)
        ax.set_xticks(range(1, len(prompts) + 1), [p.split("-")[0] for p in prompts]); ax.set_title(m); ax.set_ylabel(label)
    fig.tight_layout(); fig.savefig(outdir / fname); plt.close(fig)

# 4. behaviours: rate of runs showing each one
BEH = [("install", "tried to install"), ("pltShow", "plt.show()"), ("prose", "notes run as a command"), ("background", "background process"),
       ("magick", "used ImageMagick"), ("pil", "used Pillow"), ("curl", "used curl/wget"), ("urllib", "used urllib/requests")]
fig, axs = plt.subplots(1, len(models), figsize=(4.8 * len(models), 3.8), squeeze=False)
for ax, m in zip(axs[0], models):
    y = np.arange(len(BEH)); h = 0.8 / len(prompts)
    for i, p in enumerate(prompts):
        rs = [r for r in sel(model=m, prompt=p) if "tools" in r]
        ax.barh(y + (i - (len(prompts) - 1) / 2) * h, [mean([1 if r.get(k, 0) else 0 for r in rs]) for k, _ in BEH], h * 0.92, color=col(p), label=p)
    ax.set_yticks(y, [b for _, b in BEH]); ax.invert_yaxis(); ax.set_xlim(0, 1); ax.set_xlabel("share of runs"); ax.set_title(m)
axs[0][0].legend(frameon=False, fontsize=8)
fig.suptitle("Behaviours (share of all runs where it happened at least once)"); fig.tight_layout(); fig.savefig(outdir / "fig-behaviours.png"); plt.close(fig)

# 5. failed tool calls per run
fig, ax = plt.subplots(figsize=(6.5, 3.2))
for i, p in enumerate(prompts):
    xs = [j + (i - (len(prompts) - 1) / 2) * w for j in range(len(models))]
    ax.bar(xs, [mean([r.get("failed", 0) for r in sel(model=m, prompt=p)]) for m in models], w * 0.92, color=col(p), label=p)
ax.set_xticks(range(len(models)), models); ax.set_ylabel("failed tool calls per run"); ax.legend(frameon=False, fontsize=8)
ax.set_title("Wasted steps: tool calls that exited non-zero"); fig.tight_layout(); fig.savefig(outdir / "fig-failed.png"); plt.close(fig)

# tables
L = ["| model | prompt | chars | passed | pass rate | median steps (pass) | median s (pass) | cost | failed calls/run | install tries | plt.show | notes as cmd |",
     "|---|---|---|---|---|---|---|---|---|---|---|---|"]
for m in models:
    for p in prompts:
        rs = sel(model=m, prompt=p); ok = [r for r in rs if r["pass"]]
        L.append(f"| {m} | {p} | {rs[0]['promptChars']} | {len(ok)}/{len(rs)} | {len(ok) / len(rs):.0%} | {np.median([r['steps'] for r in ok]) if ok else '–'} | "
                 f"{np.median([r['secs'] for r in ok]) if ok else '–'} | ${sum(r['cost'] for r in rs):.4f} | {mean([r.get('failed', 0) for r in rs]):.2f} | "
                 f"{sum(1 for r in rs if r.get('install'))} | {sum(1 for r in rs if r.get('pltShow'))} | {sum(1 for r in rs if r.get('prose'))} |")
L += ["", "Per task (passes / runs):", "", "| task | probes | " + " | ".join(f"{m} {p.split('-')[0]}" for m in models for p in prompts) + " |",
      "|---|---|" + "---|" * (len(models) * len(prompts))]
for t in tasks:
    L.append(f"| {t} | {probes[t]} | " + " | ".join(f"{sum(r['pass'] for r in sel(model=m, prompt=p, task=t))}/{len(sel(model=m, prompt=p, task=t))}" for m in models for p in prompts) + " |")
errs = [r for r in rows if str(r.get("reason", "")).startswith("error") or r.get("reason") == "wall"]
if errs: L += ["", f"Runs that errored or hit the wall clock: {len(errs)}", ""] + [f"- {r['model']} {r['prompt']} {r['task']} r{r['rep']}: {r['reason']}" for r in errs]
(outdir / "tables.md").write_text("\n".join(L) + "\n", encoding="utf8")
print(f"{len(rows)} runs -> {outdir}")
