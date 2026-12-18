# /// script
# requires-python = ">=3.11"
# dependencies = ["matplotlib", "numpy"]
# ///
"""Round-over-round figures for the prompt study.
uv run bench/prompt-study-compare.py OUTDIR r1.jsonl... -- r2.jsonl...
fig-r1-vs-r2.png: pass rate per model x prompt on the tasks both rounds share.
fig-missing.png: what the models reached for that wasn't there (missing modules / commands), round 2."""
import json, sys, collections, pathlib
import numpy as np
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt

out = pathlib.Path(sys.argv[1]); out.mkdir(parents=True, exist_ok=True)
i = sys.argv.index("--")
load = lambda fs: [json.loads(l) for f in fs for l in open(f, encoding="utf8") if l.strip()]
r1, r2 = load(sys.argv[2:i]), load(sys.argv[i + 1:])
shared = sorted({r["task"] for r in r1} & {r["task"] for r in r2})
plt.rcParams.update({"figure.dpi": 130, "font.size": 9, "axes.spines.top": False, "axes.spines.right": False})

fig, axs = plt.subplots(1, 2, figsize=(9, 3.4))
for ax, m in zip(axs, ("lfm3", "haiku")):
    prompts = sorted({r["prompt"] for r in r1 + r2 if r["model"] == m})
    x = np.arange(len(prompts))
    for k, (rows, lab, c) in enumerate(((r1, "round 1", "#9aa4ae"), (r2, "round 2", "#4C72B0"))):
        ys, txt = [], []
        for p in prompts:
            rs = [r for r in rows if r["model"] == m and r["prompt"] == p and r["task"] in shared]
            ys.append(sum(r["pass"] for r in rs) / len(rs) if rs else np.nan)
            txt.append(f"{sum(r['pass'] for r in rs)}/{len(rs)}" if rs else "not run")
        bars = ax.bar(x + (k - 0.5) * 0.38, np.nan_to_num(ys), 0.36, color=c, label=lab)
        for b, t, y in zip(bars, txt, ys):
            ax.text(b.get_x() + b.get_width() / 2, (0 if np.isnan(y) else y) + 0.02, t, ha="center", fontsize=7)
    ax.set_xticks(x, prompts); ax.set_ylim(0, 1.12); ax.set_title(f"{m}: the {len(shared)} tasks of round 1")
    ax.set_ylabel("tasks passed")
axs[0].legend(frameon=False, fontsize=8, loc="upper left")
fig.suptitle("Same tasks, changed sandbox (seaborn, plt.show() saves, no ImageMagick import)")
fig.tight_layout(); fig.savefig(out / "fig-r1-vs-r2.png"); plt.close(fig)

fig, axs = plt.subplots(1, 2, figsize=(9, 3.2))
for ax, m in zip(axs, ("lfm3", "haiku")):
    c = collections.Counter(x for r in r2 if r["model"] == m for x in r.get("missing") or [])
    items = c.most_common(10)
    if items:
        ax.barh([k for k, _ in items][::-1], [v for _, v in items][::-1], color="#C44E52")
    ax.set_title(f"{m}: reached for, but not there (round 2)"); ax.set_xlabel("times seen")
fig.tight_layout(); fig.savefig(out / "fig-missing.png"); plt.close(fig)
print("ok", shared)
