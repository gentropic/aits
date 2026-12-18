// Checks the sandbox habits fixes without a model: seaborn imports, plt.show() saves into /work, `import` is gone.
import { ensureJSPI } from "../src/jspi.js";
await ensureJSPI();
const { open, prepare } = await import("../src/sandbox/unkernel.js");
await prepare({ log: (m) => console.error(m) });
const box = await open({});
const show = async (label, code, lang = "py") => { const r = await box.run(code, lang); console.log(`--- ${label} (exit ${r.exit})\n${r.output}`); return r; };
await show("seaborn", "import seaborn, matplotlib; print(seaborn.__version__, matplotlib.get_backend())");
await show("libs", "import sklearn, yaml, openpyxl, xlsxwriter, reportlab; print(sklearn.__version__, yaml.__version__, openpyxl.__version__, xlsxwriter.__version__, reportlab.Version)");
await show("plt.show", "import matplotlib.pyplot as plt\nplt.plot([1,2,3]); plt.show()\nplt.plot([3,2,1]); plt.savefig('mine.png'); plt.show()");
await show("python file", "mkdir -p sub && printf 'import matplotlib.pyplot as plt\\nplt.bar([1,2],[3,4])\\nplt.show()\\n' > sub/p.py && cd sub && python3 p.py && ls", "sh");
await show("ls /work", "ls -R /work | grep -v '^$'", "sh");
await show("import binary", "command -v import || echo 'no import'; import numpy 2>&1 | head -2", "sh");
await box.close?.();
process.exit(0);
