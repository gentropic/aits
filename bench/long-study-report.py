# /// script
# requires-python = ">=3.11"
# dependencies = ["matplotlib", "numpy"]
# ///
"""Figures + tables for the long-session study (bench/long-study.mjs output).
uv run bench/long-study-report.py OUTDIR file.jsonl [file.jsonl ...]
Writes OUTDIR/fig-*.png and OUTDIR/tables.md."""
import json, sys, collections, pathlib
import numpy as np
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt

outdir = pathlib.Path(sys.argv[1]); outdir.mkdir(parents=True, exist_ok=True)
rows = [json.loads(l) for f in sys.argv[2:] for l in open(f, encoding="utf8") if l.strip()]
plt.rcParams.update({"figure.dpi": 130, "font.size": 9, "axes.spines.top": False, "axes.spines.right": False})
tasks = list(dict.fromkeys(r["task"] for r in rows))
arms = list(dict.fromkeys(r["arm"] for r in rows))
ARM_COLOR = {a: c for a, c in zip(arms, ["#2a6f97", "#e07a1f", "#4c956c", "#8e5572", "#777777"])}
CUT = "cut off at the length limit"


def composition(r):
    c = collections.Counter(); cut = 0; seen = collections.Counter()
    for m in r["transcript"]:
        s = (m.get("content") or "") + json.dumps(m.get("tool_calls") or "")
        c[m["role"]] += len(s)
        cut += CUT in s
        for tc in m.get("tool_calls") or []: seen[tc["function"]["arguments"]] += 1
    return c, cut, (seen.most_common(1)[0][1] if seen else 0)


# 1. context growth per call, project task, with masking events
proj = [r for r in rows if r["task"] == "project"]
fig, ax = plt.subplots(figsize=(7.5, 3.8))
for r in proj:
    c = r["calls"]; x = range(1, len(c) + 1); y = [k["prompt"] / 1000 for k in c]
    ax.plot(x, y, color=ARM_COLOR[r["arm"]], lw=1.4, alpha=.85, ls="-" if r["rep"] == 0 else "--", label=f'{r["arm"]} r{r["rep"]}')
    for mk in r.get("masks") or []:
        i = mk["call"] - 1
        if 0 <= i < len(c): ax.plot(i + 1, c[i]["prompt"] / 1000, "v", color="black", ms=4)
softs = sorted({r["soft"] for r in proj})
for s in softs:
    if s <= 70000: ax.axhline(s / 1000, color="grey", lw=.8, ls=":"); ax.text(1, s / 1000 + .6, f"soft {s // 1000}K", color="grey", fontsize=8)
ax.set_xlabel("model call"); ax.set_ylabel("prompt (K tokens)"); ax.set_title("project task: prompt size per call (▼ = masking event)")
ax.legend(fontsize=7, frameon=False, ncol=2); fig.tight_layout(); fig.savefig(outdir / "fig-context.png"); plt.close(fig)

# 2. what the context is made of
fig, ax = plt.subplots(figsize=(7.5, 3.6))
roles = ["assistant", "tool", "user", "system"]; rc = {"assistant": "#c0504d", "tool": "#4f81bd", "user": "#9bbb59", "system": "#bbbbbb"}
labels = []; bottoms = None
comp = [composition(r)[0] for r in rows]
mat = np.array([[c[k] / max(sum(c.values()), 1) * 100 for k in roles] for c in comp])
bottoms = np.zeros(len(rows))
for j, k in enumerate(roles):
    ax.bar(range(len(rows)), mat[:, j], bottom=bottoms, color=rc[k], label=k); bottoms += mat[:, j]
ax.set_xticks(range(len(rows)), [f'{r["task"][:4]}\n{r["soft"] // 1000}K r{r["rep"]}' for r in rows], fontsize=7)
ax.set_ylabel("% of transcript characters"); ax.set_title("What fills the context (whole transcript)")
ax.legend(fontsize=7, frameon=False, loc="lower right"); fig.tight_layout(); fig.savefig(outdir / "fig-composition.png"); plt.close(fig)

# 3. call time vs prompt size
fig, ax = plt.subplots(figsize=(7, 3.8))
for a in arms:
    pts = [(k["prompt"] / 1000, k["secs"] / max(k["completion"], 1) * 1000) for r in rows if r["arm"] == a for k in r["calls"] if k["completion"] >= 16]
    if pts: ax.scatter(*zip(*pts), s=7, alpha=.5, color=ARM_COLOR[a], label=a)
ax.set_yscale("log"); ax.set_xlabel("prompt (K tokens)"); ax.set_ylabel("ms per output token (log)")
ax.set_title("Call cost vs context (calls with ≥16 output tokens)"); ax.legend(fontsize=7, frameon=False)
fig.tight_layout(); fig.savefig(outdir / "fig-call-time.png"); plt.close(fig)

# 4. mean call seconds per 10K bin, project task
fig, ax = plt.subplots(figsize=(6.5, 3.4))
w = .8 / max(len(arms), 1)
for i, a in enumerate(arms):
    bins = collections.defaultdict(list)
    for r in proj:
        if r["arm"] == a:
            for k in r["calls"]: bins[k["prompt"] // 10000].append(k["secs"])
    ks = sorted(bins)
    ax.bar([k + i * w for k in ks], [np.mean(bins[k]) for k in ks], width=w, color=ARM_COLOR[a], label=a)
ax.set_xticks([k + .4 - w / 2 for k in range(0, 7)], [f"{k * 10}–{k * 10 + 10}K" for k in range(0, 7)], fontsize=7)
ax.set_ylabel("mean seconds per call"); ax.set_title("project task: call time by prompt size"); ax.legend(fontsize=7, frameon=False)
fig.tight_layout(); fig.savefig(outdir / "fig-call-bins.png"); plt.close(fig)

# tables
L = ["# Long-session study: tables", "", "| task | arm | rep | pass | steps | wall s | max prompt | masks | cut-offs | max same cmd | assistant % | end |", "|---|---|---|---|---|---|---|---|---|---|---|---|"]
for r in rows:
    c, cut, rep = composition(r); tot = max(sum(c.values()), 1)
    L.append(f'| {r["task"]} | {r["arm"]} | {r["rep"]} | {"PASS" if r["pass"] else "fail"} | {r["steps"]} | {r["secs"]} | {r["maxPrompt"] / 1000:.1f}K | {len(r.get("masks") or [])} | {cut} | {rep} | {c["assistant"] / tot * 100:.0f} | {r.get("reason") or ""} |')
L += ["", "| task | arm | passes |", "|---|---|---|"]
for t in tasks:
    for a in arms:
        rr = [r for r in rows if r["task"] == t and r["arm"] == a]
        if rr: L.append(f"| {t} | {a} | {sum(r['pass'] for r in rr)}/{len(rr)} |")
(outdir / "tables.md").write_text("\n".join(L) + "\n", encoding="utf8")
print("wrote", outdir)
