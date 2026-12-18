# pyd: the Python that waits inside the sandbox snapshot, with the heavy libraries already imported.
# Built into the snapshot by prepare(): started in the background, it imports everything, writes /run/aits/ready, then
# blocks on /run/aits/req. Every tool call restores a fresh machine from that snapshot, so this process is always the
# untouched one: it serves exactly one request (a code file to run as __main__ in a given directory) and the machine is
# thrown away afterwards. No fork, no state carried between calls.
import os, sys, time

os.environ.setdefault("OPENBLAS_NUM_THREADS", "1")   # a thread pool frozen into a snapshot is asking for trouble
os.environ.setdefault("OMP_NUM_THREADS", "1")
os.environ.setdefault("MPLBACKEND", "Agg")
RUN = "/run/aits"

import numpy, pandas, scipy, scipy.stats, scipy.optimize, scipy.interpolate, scipy.signal  # noqa: E401,F401
import matplotlib, matplotlib.pyplot  # noqa: E401,F401
import PIL.Image  # noqa: F401
import seaborn, sklearn.cluster, sklearn.linear_model, yaml, openpyxl  # noqa: E401,F401
# draw (and throw away) one figure: loads the font manager and the Agg renderer now, so a real plot starts warm
_fig = matplotlib.pyplot.figure(); _fig.gca().plot([0, 1], [0, 1]); _fig.gca().set_title("warm"); _fig.canvas.draw()
matplotlib.pyplot.close("all")
import json, random, runpy, traceback  # noqa: E401

open(f"{RUN}/ready", "w").write(str(os.getpid()))

# one request: {"file": code path, "cwd": dir, "out": path, "err": path}; the exit status goes to the done FIFO
with open(f"{RUN}/req") as f:
    req = json.loads(f.readline())
out, err = open(req["out"], "wb", buffering=0), open(req["err"], "wb", buffering=0)
os.dup2(out.fileno(), 1); os.dup2(err.fileno(), 2)
sys.stdout = open(1, "w", buffering=1, closefd=False); sys.stderr = open(2, "w", buffering=1, closefd=False)
random.seed(); numpy.random.seed()   # every restore starts from the same frozen state: reseed, or "random" repeats
os.chdir(req.get("cwd") or "/work")
# /work, /tmp and ~ were mounted after this process started: drop the import system's cached directory listings, and
# put the script's own directory first, as `python3 file.py` does
import importlib
importlib.invalidate_caches()
sys.path_importer_cache.clear()
sys.path[:0] = [os.path.dirname(os.path.abspath(req["file"])), "/work", "/opt/aits/lib"]
sys.argv = req.get("argv") or [req["file"]]
code = 0
if not os.path.exists(req["file"]):   # what python3 itself says
    print(f"python3: can't open file {os.path.abspath(req['file'])!r}: [Errno 2] No such file or directory", file=sys.stderr)
    code = 2
else:
    try:
        runpy.run_path(req["file"], run_name="__main__")
    except SystemExit as e:
        code = e.code if isinstance(e.code, int) else (0 if e.code is None else 1)
        if not isinstance(e.code, int) and e.code is not None:
            print(e.code, file=sys.stderr)
    except BaseException as e:
        # the traceback as python3 would print it: from the user's code, without this file's and runpy's frames
        tb = e.__traceback__
        while tb and (tb.tb_frame.f_code.co_filename == __file__ or "runpy" in tb.tb_frame.f_code.co_filename):
            tb = tb.tb_next
        traceback.print_exception(type(e), e, tb)
        code = 1
sys.stdout.flush(); sys.stderr.flush()
with open(f"{RUN}/done", "w") as f:
    f.write(f"{code}\n")
