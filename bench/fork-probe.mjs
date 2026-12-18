// Is forking a warm Python safe in the sandbox? Imports once, then forks children doing sklearn / matplotlib / pandas
// work, several times. node bench/fork-probe.mjs <snapshot>
import { ensureJSPI } from "../src/jspi.js";
await ensureJSPI();
const { createKernel, fetchDistro, decodeSnapshot, directBackend, policyBackend } = await import("unkernel");
const { readFileSync } = await import("node:fs");
const net = policyBackend(directBackend(), () => false, { connectByName: true });
const vm = await createKernel({ distro: await fetchDistro("alpine"), net, memoryMiB: 1536, restore: decodeSnapshot(readFileSync(process.argv[2])) });
const PY = String.raw`
import os, sys, time
os.environ["MPLBACKEND"] = "Agg"
t = time.time()
import numpy as np, pandas as pd, matplotlib.pyplot as plt, sklearn.cluster, seaborn, scipy.optimize
print(f"imports {time.time()-t:.1f} s", flush=True)
def job(k):
    if k % 3 == 0:
        X = np.random.RandomState(k).randn(500, 2); X[:250] += 4
        lab = sklearn.cluster.KMeans(3, n_init=3, random_state=0).fit_predict(X); return f"kmeans sizes {sorted(np.bincount(lab))}"
    if k % 3 == 1:
        fig = plt.figure(); plt.plot(np.sin(np.linspace(0, 6, 50))); fig.savefig(f"/tmp/f{k}.png"); plt.close(fig)
        return f"png {os.path.getsize(f'/tmp/f{k}.png')} B"
    df = pd.DataFrame(np.random.rand(1000, 3), columns=list("abc")); return f"pandas mean {df.mean().round(2).tolist()}"
for k in range(9):
    r, w = os.pipe(); t = time.time(); pid = os.fork()
    if pid == 0:
        os.close(r)
        try: out = job(k)
        except BaseException as e: out = f"ERROR {type(e).__name__}: {e}"
        os.write(w, out.encode()); os._exit(0)
    os.close(w); out = os.read(r, 4096).decode(); _, st = os.waitpid(pid, 0)
    print(f"child {k}: {out} | exit {st} | {1000*(time.time()-t):.0f} ms", flush=True)
`;
const r = await vm.exec("/usr/bin/python3", ["-c", PY], { env: { OPENBLAS_NUM_THREADS: "1", OMP_NUM_THREADS: "1", HOME: "/tmp", MPLCONFIGDIR: "/var/cache/aits-mpl" } });
console.log(r.stdout, r.stderr.slice(-800));
vm.stop(); process.exit(0);
