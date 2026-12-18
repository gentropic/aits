// Option D end to end: a server left running keeps the machine; py runs reach it (the forked warm Python); stopping it
// goes back to a fresh machine per call. node bench/keep-test.mjs
import { ensureJSPI } from "../src/jspi.js";
await ensureJSPI();
const { prepare, open } = await import("../src/sandbox/unkernel.js");
await prepare({ log: (m) => console.log("prepare:", m) });
const box = await open();
const step = async (label, code, lang = "sh") => {
  const r = await box.run(code, lang);
  console.log(`--- ${label}: exit ${r.exitCode}, ${Math.round(r.ms)} ms, kept=${JSON.stringify(r.kept)}\n${r.full.trim().slice(0, 400)}`);
  return r;
};
await step("start a server with &", "python3 -m http.server 8000 > /tmp/s.log 2>&1 &\necho started");
await step("query it from py (forked warm Python)", `import time, urllib.request as u
for i in range(30):
    try:
        print(u.urlopen("http://127.0.0.1:8000/").read()[:40]); break
    except OSError as e:
        time.sleep(0.5)
else:
    print("never answered")`, "py");
await step("py again (reseeded?)", "import numpy as np, random; print(np.random.rand(), random.random())", "py");
await step("py again (reseeded?)", "import numpy as np, random; print(np.random.rand(), random.random())", "py");
await step("plot in the kept machine", "import matplotlib.pyplot as plt; plt.plot([1,2,3]); plt.savefig('/work/k.png'); print('saved')", "py");
await step("sklearn, quiet?", "import numpy as np, sklearn.cluster as c; print(np.bincount(c.KMeans(2, n_init=2).fit_predict(np.r_[np.zeros((5,2)), np.ones((5,2))*9])))", "py");
await step("stop the server", "pkill -f http.server; sleep 1; echo stopped");
await step("fresh again", "echo hello; ps -o args | grep -c http.server");
await step("turbo py", "import numpy; print('turbo', numpy.__version__)", "py");
await box.close();
process.exit(0);
