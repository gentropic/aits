# aits

**Agent in the shell.** One command gives a model a Linux machine and a task: code mode, one sandbox, and a person
who can watch, interrupt and undo. Local-first (a small model on the laptop's NPU), with a stronger model as a coach.

An *ait* is a small island in a river: cut off, with the flow going around it. That's the sandbox.

Status (2026-12-16): **step 1 of the build, the headless core, works.** See [DESIGN.md](DESIGN.md).

```js
import { ensureJSPI, Session } from "./src/index.js";
await ensureJSPI();                       // unkernel needs JSPI (Node 24 < ~24.20: relaunches with the flag)
const s = await Session.create({ model: "lfm3", coach: "haiku", files: { "a.py": "..." }, check: "python3 test.py" });
s.on((ev) => console.log(ev.type, ev));   // thinking, text, step.start/end, image, coach, check, status, done...
const result = await s.send("make the test pass");
```

Models: `lfm3` (FastFlowLM on the NPU), `lfm3-or` (OpenRouter free), `haiku`, `sonnet`, `qwen4`, `openrouter:<id>`,
`openai:<url>#<id>`. Keys: `ANTHROPIC_API_KEY` / `OPENROUTER_API_KEY`, or `~/.config/aits/keys/<provider>.key`.
The sandbox snapshot is built once into `~/.cache/aits/` (needs the network the first time).

Smoke test: `node bench/smoke.js lfm3-or qwen4` (a degrees-vs-radians bug + a check).

Lineage: grew out of the "unharness" experiments (unkernel as an agent sandbox, rounds 1-8: code mode vs classic
tools, memory, compaction, small models, coaching). Those live in a separate lab repo; the findings that shaped the
design are summarised in DESIGN.md.
