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
      continue: { type: "boolean" },
      resume: { type: "boolean", short: "r" },
      list: { type: "boolean" },
      pick: { type: "boolean" },
      "no-mount": { type: "boolean" },
    },
  });
  if (values.help) { console.log(HELP); process.exit(0); }
  const maxSteps = values["max-steps"] ? Number(values["max-steps"]) : 40;
  if (!Number.isInteger(maxSteps) || maxSteps < 1) throw usage("--max-steps wants a positive whole number");
  o = {
    plain: !!values.plain, modelGiven: !!values.model, noMount: !!values["no-mount"],
    cont: !!values.continue, resume: !!values.resume, list: !!values.list, pickOnly: !!values.pick,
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

// sessions: --list, --pick (for a shell function that cds into the session's folder), --continue, --resume [words]
if (o.list || o.pickOnly || o.cont || o.resume) {
  const { printList, pick, latestHere } = await import("../src/cli/picker.js");
  if (o.list) { printList(); process.exit(0); }
  const query = o.task || "";
  const meta = o.cont ? latestHere() : await pick(query);
  if (!meta) { console.error(o.cont ? "aits: no saved session for this folder (aits --resume lists them all)" : "aits: no session picked"); process.exit(1); }
  if (o.pickOnly) { console.log(`${meta.id}\t${meta.anchor || ""}`); process.exit(0); }
  o.resumeMeta = meta; o.task = null;
}

const plain = o.plain || !process.stdin.isTTY || !process.stdout.isTTY;
try {
  if (plain && o.resumeMeta) throw usage("resuming needs a terminal (the TUI)");
  if (plain) process.exit(await runPlain(o));
  const { runTUI } = await import("../src/cli/tui.js");
  const files = collectInputs(o.inputs, [o.out, o.log]);
  await runTUI({ ...o, files, inputNote: inputNote(files), resume: o.resumeMeta || null });
} catch (e) {
  const hint = /ECONNREFUSED.*52625|127\.0\.0\.1:52625/.test(String(e.message)) || (e.code === "ECONNREFUSED" && o.model === "lfm3")
    ? "\n(lfm3 runs on FastFlowLM: start it with `flm serve lfm3:1.7b -c 131072`, or pick another model with -m)" : "";
  console.error(`aits: ${e.message}${hint}${e.usage ? "\n(aits -h for help)" : ""}`);
  process.exit(2);
}
