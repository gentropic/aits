# matplotlib backend for the sandbox (MPLBACKEND=module://aits_mpl): Agg, except that plt.show() saves each open
# figure as a PNG under /work, where aits shows it to the person. A figure already saved with savefig() is skipped.
import os

import matplotlib.figure
from matplotlib.backend_bases import FigureManagerBase
from matplotlib.backends.backend_agg import FigureCanvasAgg

FigureCanvas = FigureCanvasAgg
FigureManager = FigureManagerBase

_savefig = matplotlib.figure.Figure.savefig


def _marked_savefig(self, *args, **kwargs):
    self._aits_saved = True
    return _savefig(self, *args, **kwargs)


matplotlib.figure.Figure.savefig = _marked_savefig


def _free_name(folder):
    for i in range(1, 1000):
        p = os.path.join(folder, "figure.png" if i == 1 else f"figure_{i}.png")
        if not os.path.exists(p):
            return p
    return os.path.join(folder, "figure_last.png")


def show(*args, **kwargs):
    import matplotlib.pyplot as plt
    cwd = os.getcwd()
    folder = cwd if (cwd == "/work" or cwd.startswith("/work/")) and os.access(cwd, os.W_OK) else "/work"
    for num in plt.get_fignums():
        fig = plt.figure(num)
        if getattr(fig, "_aits_saved", False):
            continue
        path = _free_name(folder)
        _savefig(fig, path, dpi=100, bbox_inches="tight")
        print(f"[plt.show() saved the figure to {path}]")
    plt.close("all")
