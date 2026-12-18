// Quick check of the sandbox's curl/wget wrappers and ImageMagick (no model calls): node bench/tools-test.mjs
import { ensureJSPI } from "../src/jspi.js";
await ensureJSPI();
import { Runner } from "../src/core/runner.js";
import { prepare } from "../src/sandbox/unkernel.js";
await prepare({ log: (m) => console.error(m) });
const r = await Runner.create({ model: "haiku", interactive: false, yes: true, ephemeral: true, bare: true });
const cases = [
  "echo hi > h.txt; (python3 -m http.server 8000 >/dev/null 2>&1 &); sleep 2; curl -s localhost:8000/h.txt; curl http://localhost:8001/x; echo rc=$?",
  "curl -s https://example.com | grep -o '<title>.*</title>'",
  "curl -fsSL -o page.html https://example.com && wc -c < page.html; curl -sO https://example.com/index.html && ls index.html; curl -s https://nope.invalid; echo rc=$?",
  "curl -sI https://example.com | head -1",
  "curl -s https://example.com/nope-404 >/dev/null; echo rc=$?; curl -sf https://example.com/nope-404 >/dev/null; echo rc_f=$?",
  "curl -s -d x=1 https://example.com; echo rc=$?",
  "wget -q https://example.com/ && ls index.html; wget -qO- https://example.com | head -c 60; echo",
  "magick -version | head -1; magick -size 300x200 xc:red a.png && magick a.png -resize 128x b.jpg && magick b.jpg b.webp && identify a.png b.jpg b.webp",
  "montage a.png b.jpg -tile 2x1 -geometry +2+2 m.png && identify m.png",
];
for (const c of cases) {
  const x = await r.session.box.run(c, "sh", { timeoutS: 120, cwd: "/work" });
  console.log(`$ ${c}\n${(x.output ?? x.stdout ?? "").trim()}\n[exit ${x.exitCode}]\n`);
}
await r.close();
process.exit(0);
