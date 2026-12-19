# /// script
# requires-python = ">=3.11"
# dependencies = ["matplotlib", "numpy"]
# ///
"""Round-over-round figures for the prompt study.
uv run bench/prompt-study-compare.py OUTDIR [--labels "round 1,round 2"] old.jsonl... -- new.jsonl...
fig-<old>-vs-<new>.png: pass rate per model x prompt on the tasks both rounds share (r1-vs-r2 by default).
fig-missing.png: what the models reached for that wasn't there (missing modules / commands), in the newer round."""
import json, sys, collections, pathlib
import numpy as np
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt

out = pathlib.Path(sys.argv[1]); out.mkdir(parents=True, exist_ok=True)
argv = sys.argv[2:]
labels = ("round 1", "round 2")
if argv and argv[0] == "--labels":
    labels = tuple(x.strip() for x in argv[1].split(",")); argv = argv[2:]
i = argv.index("--")
load = lambda fs: [json.loads(l) for f in fs for l in open(f, encoding="utf8") if l.strip()]
r1, r2 = load(argv[:i]), load(argv[i + 1:])
tag = lambda l: "r" + l.split()[-1] if l.startswith("round ") else l.replace(" ", "-")
shared = sorted({r["task"] for r in r1} & {r["task"] for r in r2})
plt.rcParams.update({"figure.dpi": 130, "font.size": 9, "axes.spines.top": False, "axes.spines.right": False})

fig, axs = plt.subplots(1, 2, figsize=(9, 3.4))
for ax, m in zip(axs, ("lfm3", "haiku")):
    prompts = sorted({r["prompt"] for r in r1 + r2 if r["model"] == m})
    x = np.arange(len(prompts))
    for k, (rows, lab, c) in enumerate(((r1, labels[0], "#9aa4ae"), (r2, labels[1], "#4C72B0"))):
        ys, txt = [], []
        for p in prompts:
            rs = [r for r in rows if r["model"] == m and r["prompt"] == p and r["task"] in shared]
            ys.append(sum(r["pass"] for r in rs) / len(rs) if rs else np.nan)
            txt.append(f"{sum(r['pass'] for r in rs)}/{len(rs)}" if rs else "not run")
        bars = ax.bar(x + (k - 0.5) * 0.38, np.nan_to_num(ys), 0.36, color=c, label=lab)
        for b, t, y in zip(bars, txt, ys):
            ax.text(b.get_x() + b.get_width() / 2, (0 if np.isnan(y) else y) + 0.02, t, ha="center", fontsize=7)
    ax.set_xticks(x, prompts); ax.set_ylim(0, 1.12); ax.set_title(f"{m}: the {len(shared)} tasks {labels[0]} had")
    ax.set_ylabel("tasks passed")
axs[0].legend(frameon=False, fontsize=8, loc="upper left")
fig.suptitle(f"Same tasks, {labels[0]} vs {labels[1]}")
fig.tight_layout(); fig.savefig(out / f"fig-{tag(labels[0])}-vs-{tag(labels[1])}.png"); plt.close(fig)

fig, axs = plt.subplots(1, 2, figsize=(9, 3.2))
for ax, m in zip(axs, ("lfm3", "haiku")):
    c = collections.Counter(x for r in r2 if r["model"] == m for x in r.get("missing") or [])
    items = c.most_common(10)
    if items:
        ax.barh([k for k, _ in items][::-1], [v for _, v in items][::-1], color="#C44E52")
    ax.set_title(f"{m}: reached for, but not there ({labels[1]})"); ax.set_xlabel("times seen")
fig.tight_layout(); fig.savefig(out / "fig-missing.png"); plt.close(fig)
print("ok", shared)
