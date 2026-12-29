#!/usr/bin/env node
// aits: agent in the shell. On a terminal: the TUI. With -p, or when piped: plain (progress on stderr, answer on stdout).
// `aits mcp`: the MCP server. `aits login chatgpt`: Sign in with ChatGPT (plan usage). --bg: a background run in aitsd. --status / --warm / --cap: the daemon and its settings.
// Only what runs the sandbox in this process needs JSPI (and the relaunch for it); a thin client of aitsd doesn't.
import { parseArgs } from "node:util";
import { ensureJSPI } from "../src/jspi.js";
import { HELP, usage, collectInputs, inputNote } from "../src/cli/plain.js";

if (process.argv[2] === "mcp" && process.argv.length === 3) {
  const { serveMCP } = await import("../src/daemon/mcp.js");
  await serveMCP();
} else if (process.argv[2] === "plugin") {   // aits plugin add | list | remove | enable | disable | approve-mcp | revoke-mcp
  const { pluginCli } = await import("../src/cli/plugin.js");
  process.exitCode = await pluginCli(process.argv.slice(3));
} else if (process.argv[2] === "login" || process.argv[2] === "logout") {   // aits login chatgpt | aits logout chatgpt [--forget]
  const [verb, which, ...rest] = process.argv.slice(2);
  if (which !== "chatgpt" || rest.some((a) => a !== "--forget") || (verb === "login" && rest.length)) { console.error(`usage: aits login chatgpt | aits logout chatgpt [--forget]`); process.exit(2); }
  const auth = await import("../src/models/chatgpt-auth.js");
  try { process.exit(verb === "login" ? await auth.login() : await auth.logout({ forget: rest.includes("--forget") })); }
  catch (e) { console.error(`aits: ${e.message}`); process.exit(1); }
} else await cli();

async function cli() {
  let o;
  try {
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      options: {
        plain: { type: "boolean", short: "p" },
        model: { type: "string", short: "m" },
        coach: { type: "string", short: "C" },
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
        continue: { type: "boolean", short: "c" },
        resume: { type: "boolean", short: "r" },
        list: { type: "boolean" },
        pick: { type: "boolean" },
        "no-mount": { type: "boolean" },
        bg: { type: "boolean" },
        status: { type: "boolean" },
        warm: { type: "string" },
        cap: { type: "string" },
        ctx: { type: "string" },
        effort: { type: "string" },
      },
    });
    if (values.help) { console.log(HELP); process.exit(0); }
    const maxSteps = values["max-steps"] ? Number(values["max-steps"]) : 40;
    if (!Number.isInteger(maxSteps) || maxSteps < 1) throw usage("--max-steps wants a positive whole number");
    const { parseCtx } = await import("../src/models/table.js");
    const ctx = values.ctx === undefined ? null : parseCtx(values.ctx);
    if (values.ctx !== undefined && !ctx) throw usage("--ctx wants a token count: 400k, 1m, 131072 (1000 or more)");
    o = {
      plain: !!values.plain, modelGiven: !!values.model, noMount: !!values["no-mount"],
      cont: !!values.continue, resume: !!values.resume, list: !!values.list, pickOnly: !!values.pick,
      bg: !!values.bg, status: !!values.status, warm: values.warm, cap: values.cap,
      task: positionals.join(" ").trim() || null,
      model: values.model || process.env.AITS_MODEL || "lfm3",
      coach: values.coach ?? process.env.AITS_COACH,
      inputs: values.in || [],
      out: values.out, check: values.check, maxSteps, ctx, effort: values.effort?.trim().toLowerCase() || null, json: !!values.json, log: values.log,
      verbose: !!values.verbose, quiet: !!values.quiet, yes: !!values.yes,
    };
  } catch (e) {
    console.error(`aits: ${e.message}\n(aits -h for help)`);
    process.exit(2);
  }

  // the daemon: --status, --warm always|plugged|never, --cap <usd>
  if (o.status || o.warm || o.cap) {
    const { connect } = await import("../src/daemon/client.js");
    const { readConfig, writeConfig, spentToday } = await import("../src/core/ledger.js");
    if (o.warm && !["always", "plugged", "never"].includes(o.warm)) { console.error("aits: --warm wants always, plugged or never"); process.exit(2); }
    if (o.cap && !(Number(o.cap) >= 0)) { console.error("aits: --cap wants a dollar amount (0 = no cap)"); process.exit(2); }
    const patch = { ...(o.warm ? { keepWarm: o.warm } : {}), ...(o.cap ? { dailyCapUSD: Number(o.cap) } : {}) };
    const c = await connect();
    if (Object.keys(patch).length) { if (c) await c.conn.request("config", { patch }); else writeConfig(patch); }
    if (!c) { const cf = readConfig(); console.log(`aitsd: not running · keep warm ${cf.keepWarm} · cap $${cf.dailyCapUSD}/day · paid today $${spentToday().toFixed(4)}`); process.exit(0); }
    const st = await c.conn.request("status");
    console.log(`aitsd ${st.version} (pid ${st.pid})${c.stale ? " · OLDER than this client's code" : ""} · power ${st.power} · keep warm ${st.keepWarm} (${st.warm ? "a sandbox is warm" : "nothing warm"})`);
    console.log(`FastFlowLM: ${st.flm.up ? `up${st.flm.own ? " (started by aitsd)" : ""}` : "down"} · paid today $${st.spentToday.toFixed(4)} of $${st.cap} cap${Object.keys(st.byModel).length ? " · " + Object.entries(st.byModel).map(([m, v]) => `${m} $${v.toFixed(4)}`).join(", ") : ""}`);
    for (const x of st.sessions) console.log(`  ${x.id}  ${x.busy ? "running" : "idle"}${x.bg ? ` (background, ${x.bg})` : ""}  ${x.title}  ${x.clients} attached`);
    c.conn.end(); process.exit(0);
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

  // --bg: hand the task to aitsd (started if needed) and return at once; a toast says when it's done
  if (o.bg) {
    if (!o.task) { console.error("aits: --bg needs a task"); process.exit(2); }
    const { ensureDaemon } = await import("../src/daemon/client.js");
    const { folderFor } = await import("../src/cli/connect.js");
    const { defaultCoach, planRefusal } = await import("../src/models/table.js");
    const files = collectInputs(o.inputs, [o.out, o.log]);
    const { folder } = folderFor({ ...o, files });
    const coach = o.coach === "none" ? null : o.coach ?? defaultCoach(o.model);
    const refused = planRefusal(o.model, coach);
    if (refused) { console.error(`aits: ${refused}`); process.exit(2); }
    const { conn } = await ensureDaemon();
    const info = await conn.request("bg", { task: o.task + inputNote(files), params: { model: o.model, coach, check: o.check, folder, anchor: process.cwd(), maxSteps: o.maxSteps, ctx: o.ctx, effort: o.effort,
      files: Object.fromEntries(Object.entries(files).map(([k, v]) => [k, Buffer.from(v).toString("base64")])) } });
    console.log(`started ${info.id} in the background${folder ? ` on ${folder}` : ""}; a toast says when it's done · aits --resume ${info.id} to watch or apply`);
    conn.end(); process.exit(0);
  }

  const plain = o.plain || !process.stdin.isTTY || !process.stdout.isTTY;
  try {
    if (plain && o.resumeMeta) throw usage("resuming needs a terminal (the TUI)");
    if (plain) { await ensureJSPI(); const { runPlain } = await import("../src/cli/plain.js"); process.exit(await runPlain(o)); }
    // the TUI: through aitsd when it's up and current (no JSPI needed here), else in-process (relaunch for JSPI first)
    const { connect } = await import("../src/daemon/client.js");
    const probe = await connect();
    if (!probe || probe.stale) await ensureJSPI();
    probe?.conn.end();
    const { runTUI } = await import("../src/cli/tui.js");
    const { openRunner } = await import("../src/cli/connect.js");
    const files = collectInputs(o.inputs, [o.out, o.log]);
    await runTUI({ ...o, files, inputNote: inputNote(files), resume: o.resumeMeta || null, openRunner });
  } catch (e) {
    console.error(`aits: ${e.message}${e.usage ? "\n(aits -h for help)" : ""}`);
    process.exit(2);
  }
}
