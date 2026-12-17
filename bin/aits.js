#!/usr/bin/env node
// aits: agent in the shell. On a terminal: the TUI. With -p, or when piped: plain (progress on stderr, answer on stdout).
import { parseArgs } from "node:util";
import { ensureJSPI } from "../src/index.js";
import { runPlain, HELP, usage, collectInputs, inputNote } from "../src/cli/plain.js";

await ensureJSPI();

let o;
try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      plain: { type: "boolean", short: "p" },
      model: { type: "string", short: "m" },
      coach: { type: "string", short: "c" },
      in: { type: "string", short: "i", multiple: true },
      out: { type: "string", short: "o" },
      check: { type: "string" },
      "max-steps": { type: "string" },
      json: { type: "boolean" },
      log: { type: "string" },
      verbose: { type: "boolean", short: "v" },
      quiet: { type: "boolean", short: "q" },
      yes: { type: "boolean", short: "y" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) { console.log(HELP); process.exit(0); }
  const maxSteps = values["max-steps"] ? Number(values["max-steps"]) : 40;
  if (!Number.isInteger(maxSteps) || maxSteps < 1) throw usage("--max-steps wants a positive whole number");
  o = {
    plain: !!values.plain,
    task: positionals.join(" ").trim() || null,
    model: values.model || process.env.AITS_MODEL || "lfm3",
    coach: values.coach ?? process.env.AITS_COACH,
    inputs: values.in || [],
    out: values.out, check: values.check, maxSteps, json: !!values.json, log: values.log,
    verbose: !!values.verbose, quiet: !!values.quiet, yes: !!values.yes,
  };
} catch (e) {
  console.error(`aits: ${e.message}\n(aits -h for help)`);
  process.exit(2);
}

const plain = o.plain || !process.stdin.isTTY || !process.stdout.isTTY;
try {
  if (plain) process.exit(await runPlain(o));
  const { runTUI } = await import("../src/cli/tui.js");
  const files = collectInputs(o.inputs, [o.out, o.log]);
  await runTUI({ ...o, files, inputNote: inputNote(files) });
} catch (e) {
  const hint = /ECONNREFUSED.*52625|127\.0\.0\.1:52625/.test(String(e.message)) || (e.code === "ECONNREFUSED" && o.model === "lfm3")
    ? "\n(lfm3 runs on FastFlowLM: start it with `flm serve lfm3:1.7b -c 131072`, or pick another model with -m)" : "";
  console.error(`aits: ${e.message}${hint}${e.usage ? "\n(aits -h for help)" : ""}`);
  process.exit(2);
}
