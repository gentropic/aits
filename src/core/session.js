// A session: one sandbox, one worker model, an optional coach, a transcript. Commands in, events out.
//
//   const s = await Session.create({ model: "lfm3", coach: "haiku", files: {...}, check: "pytest -q" });
//   s.send("fix the failing test");
//   for await (const ev of s.events) { ... }      // or s.on(ev => ...)
//
// Events: {type: "thinking"|"text"|"step.start"|"step.output"|"step.end"|"image"|"coach"|"status"|"check"|"approval.request"
//          |"idle"|"done"|"interrupted"|"error", ...}. No terminal, no I/O of its own: front ends render events.
import { appendFileSync } from "node:fs";
import { open as openSandbox } from "../sandbox/unkernel.js";
import { resolveModel, withCtx, ctxWarnings, imageLimit } from "../models/table.js";
import { readConfig } from "./ledger.js";
import * as Shoot from "./shoot.js";
import { mkdtempSync as mkTemp, rmSync as rmTemp } from "node:fs";
import { tmpdir as osTmp } from "node:os";
import { join as joinPath, posix as guestPath } from "node:path";
import { search as webSearch, planned as searchBackend, parseArgs as searchArgs, format as formatResults, HELP as SEARCH_HELP } from "./websearch.js";
import { TOOLS, execTool } from "./tools.js";
import { view, ledgerText, nextMaskBefore, LEDGER_EVERY } from "./context.js";
import { coachHint } from "./coach.js";
import { resultText } from "./mcp.js";
import { pipget } from "./pip.js";
import { allowedForever, allowForever } from "./ledger.js";

// The prompt study (docs/prompt-study, rounds 1-3) took this down from 1,620 characters: the sandbox now handles every
// habit the old rules fought (installs via pip, plt.show() saves, a machine is kept while something runs), the inventory
// measured as nearly nothing, and the one-liner did as well. The images line stays because it's true in a way a model
// can't guess: without it Haiku told the person "I can't display images, open the file" (5 of 5 plot runs, round 3).
const SYSTEM = `You work in a Linux sandbox (cwd /work). Images saved under /work are shown to the person. Call done with a short summary when finished.`;

/** Write a message to a host command's stderr; returns {} (spread into the command's result). */
async function say(call, text) { try { const w = call.stderr.getWriter(); await w.write(text); w.releaseLock(); } catch { } return {}; }
/** A minimal example argument object from a JSON schema (required properties, or the first few), for `mcp help`. */
function exampleArgs(schema = {}, depth = 0) {
  const t = Array.isArray(schema.type) ? schema.type[0] : schema.type;
  if (schema.enum) return schema.enum[0];
  if (t === "object" || schema.properties) {
    const props = schema.properties || {}, keys = (schema.required?.length ? schema.required : Object.keys(props)).slice(0, 4), o = {};
    for (const k of keys) o[k] = depth > 3 ? "..." : exampleArgs(props[k] || {}, depth + 1);
    return o;
  }
  if (t === "array") return [exampleArgs(schema.items || {}, depth + 1)];
  if (t === "number" || t === "integer") return 0;
  if (t === "boolean") return false;
  return "...";
}
/** `mcp call` arguments: one JSON object, or key=value pairs (values parsed as JSON when they are). null if neither. */
function parseArgs(raw, words) {
  if (!raw) return {};
  try { const v = JSON.parse(raw); return v && typeof v === "object" && !Array.isArray(v) ? v : null; } catch { }
  if (!words.length || !words.every((w) => /^[A-Za-z_][\w-]*=/.test(w))) return null;
  const o = {};
  for (const w of words) { const i = w.indexOf("="), k = w.slice(0, i), v = w.slice(i + 1); try { o[k] = JSON.parse(v); } catch { o[k] = v; } }
  return o;
}
/** Write data to a host command's stdout; returns {}. */
async function out(call, data) { try { const w = call.stdout.getWriter(); await w.write(data); w.releaseLock(); } catch { } return {}; }

class Queue {
  constructor() { this.items = []; this.waiters = []; this.closed = false; this.listeners = []; }
  push(ev) {
    for (const l of this.listeners) { try { l(ev); } catch { } }
    if (this.waiters.length) this.waiters.shift()({ value: ev, done: false }); else this.items.push(ev);
  }
  close() { this.closed = true; for (const w of this.waiters.splice(0)) w({ value: undefined, done: true }); }
  [Symbol.asyncIterator]() {
    return { next: () => this.items.length ? Promise.resolve({ value: this.items.shift(), done: false })
      : this.closed ? Promise.resolve({ value: undefined, done: true }) : new Promise((r) => this.waiters.push(r)) };
  }
}

const CUT_KEEP = 400;   // characters of a cut-off reply kept in the transcript
// commands that may change state, so repeating them silently can be legit (see #stuck)
const WRITES = /(^|[^0-9&])>|\b(tee|mv|cp|rm|touch|mkdir|ln|chmod|truncate|pip|apk|git|curl|wget)\b|\bsed\s+-i/;

export class Session {
  static async create(opts = {}) {
    const s = new Session(opts);
    s.worker = s.#sized(resolveModel(opts.model || "lfm3"));
    s.coachModel = opts.coach ? resolveModel(opts.coach) : null;
    s.box = await openSandbox({ files: opts.restore ? {} : opts.files || {}, folder: opts.folder || null, mounts: opts.mounts || [], commands: s.#wrapCommands({ ...s.#builtins(), ...(opts.commands || {}) }) });
    if (opts.restore) await s.#restore(opts.restore);   // resuming: the transcript, the harness state and /work as they were
    s.#emit({ type: "ready", model: s.worker.name, coach: s.coachModel?.name || null, openMs: Math.round(s.box.openMs), ...s.#effortFields() });
    s.#ctxNotes();
    return s;
  }

  constructor(opts) {
    this.opts = { maxSteps: 40, maxChecks: 5, keep: 2, ...opts };
    this.events = new Queue();
    this.baseSystem = opts.system || SYSTEM;
    this.transcript = [{ role: "system", content: this.baseSystem + (opts.systemExtra ? `\n${opts.systemExtra}` : "") }];
    this.state = { task: "", step: 0, files: new Set(), checks: [], cost: 0, coachCost: 0, lastPrompt: 0, started: Date.now(),
                   runs: new Map(), same: new Map(), coached: new Set(), busy: false, result: null,
                   maskBefore: 0, ledger: "", ledgerStep: 0, turns: 0 };
    this.pendingApprovals = new Map();
    this.allowed = new Set();   // "command:key" approved "always" for this session (e.g. fetch:example.org)
    if (opts.on) this.on(opts.on);   // a listener from the start, so it sees "ready" too
  }

  on(listener) { this.events.listeners.push(listener); return this; }

  #emit(ev) {
    ev.t = Date.now() - this.state.started;
    if (this.opts.logFile) { try { appendFileSync(this.opts.logFile, JSON.stringify(ev) + "\n"); } catch { } }
    this.events.push(ev);
  }

  /** A message from the person. The first one is the task. Runs the loop until done, idle, interrupt or max steps. */
  async send(text) {
    if (this.state.busy) throw new Error("busy: interrupt first, or wait for idle");
    if (!this.state.task) { this.state.task = text; this.state.ledger = ledgerText(this.state); }   // the task alone needs no reminder yet
    this.state.turns++;
    this.transcript.push({ role: "user", content: text });
    return this.#loop();
  }

  /** The person ran a command in the sandbox (`!cmd` in the TUI): a machine like the agent's (same files, same working
   *  directory), and a turn of its own in the conversation, so the agent knows and /undo takes it back. */
  async personRun(cmd) {
    if (this.state.busy) throw new Error("busy: wait for the agent, or stop it first");
    const r = await this.box.run(cmd, "sh");
    this.state.turns++;
    this.transcript.push({ role: "user", content: `[the person ran this in the sandbox]\n$ ${cmd}\n${r.output}\n[exit ${r.exitCode}]`, _bang: cmd });
    const images = await this.box.newImages().catch(() => []);
    return { exit: r.exitCode, output: r.output, spill: r.spill, ms: Math.round(r.ms), images };
  }

  /** After the person's /sh: a note for the agent when files changed (a turn of its own). Returns true if noted. */
  noteShell(changed) {
    if (!changed?.length) return false;
    const list = changed.slice(0, 30).map((p) => p.replace(/^\//, "")).join(", ") + (changed.length > 30 ? ` and ${changed.length - 30} more` : "");
    this.state.turns++;
    this.transcript.push({ role: "user", content: `[the person used a shell in the sandbox and changed: ${list}]`, _bang: "/sh" });
    return true;
  }

  /** Stop after the current model call or tool step. */
  interrupt() { this.interrupted = true; this.ac?.abort(); }

  /** Ask the coach (the person pressed c). While the loop runs it waits for a safe point (between steps), so it can
   *  never land between a tool call and its result. */
  async coach(reason = "the person asked for a hint") {
    if (this.state.busy) { this.coachPending = reason; this.#emit({ type: "status", note: "coach queued for the next step", model: this.worker.name, step: this.state.step }); return null; }
    return this.#coach(reason);
  }

  /** Answer an approval.request. */
  approve(id, yes) { const p = this.pendingApprovals.get(id); if (p) { this.pendingApprovals.delete(id); p(yes === "always" || yes === "forever" ? yes : !!yes); } }

  async close() { await this.box?.close(); this.events.close(); }

  /** Everything needed to come back to this exact point: transcript, harness state, /work (as a blob manifest). */
  checkpoint() {
    const st = this.state;
    return { transcript: structuredClone(this.transcript),
             state: { task: st.task, step: st.step, turns: st.turns, files: [...st.files], checks: st.checks, cost: st.cost, coachCost: st.coachCost,
                      lastPrompt: st.lastPrompt, maskBefore: st.maskBefore, ledger: st.ledger, ledgerStep: st.ledgerStep,
                      allowed: [...this.allowed] },   // "a" answers (a site, websearch) last as long as the session, resumes too
             work: this.box.workState() };
  }

  /** Go back to a checkpoint (undo), or start from one (resume). Not while the loop runs. */
  async restoreTo(cp) {
    if (this.state.busy) throw new Error("busy: interrupt first");
    await this.#restore(cp);
  }

  async #restore(cp) {
    this.transcript = structuredClone(cp.transcript);
    const st = cp.state;
    const { allowed = [], ...rest } = st;
    Object.assign(this.state, { ...rest, files: new Set(st.files), runs: new Map(), same: new Map(), coached: new Set(), result: null });
    this.allowed = new Set(allowed);
    await this.box.replaceWork(cp.work || { kind: "memory", manifest: cp.manifest });   // cp.manifest: sessions saved before overlays
  }

  // ---------------------------------------------------------------- the loop
  async #loop() {
    this.state.busy = true; this.interrupted = false;
    const first = this.state.step;   // the step budget is per message from the person
    this.turn = { first, t0: Date.now() };   // the done line reports this message's steps and time, not the session's
    try {
      while (this.state.step - first < this.opts.maxSteps) {
        if (this.interrupted) { this.#emit({ type: "interrupted" }); return this.#idle(); }
        if (this.coachPending) { const why = this.coachPending; this.coachPending = null; await this.#coach(why); }
        const msgs = this.#view();
        this.ac = new AbortController();
        // the gate (opts.gate): the runner's spending cap, "is FastFlowLM up", plan usage only when attended; a CapError
        // or an error with .stop ends the run
        if (this.opts.gate) {
          try { await this.opts.gate(this.worker, "worker"); }
          catch (e) { if (e.name === "CapError" || e.stop) { this.#emit({ type: "error", message: e.message }); return this.#finish(e.message, e.stop || "cap"); } throw e; }
          if (this.interrupted) { this.#emit({ type: "interrupted" }); return this.#idle(); }
        }
        let r;
        try { r = await this.worker.chat(msgs, TOOLS, { signal: this.ac.signal }); }
        catch (e) { if (e.name === "AbortError" || this.interrupted) { this.#emit({ type: "interrupted" }); return this.#idle(); } throw e; }
        if (r.effortRefused) {   // the route turned the level down: stop asking for one; the model's own default it is
          this.opts.effort = null;
          this.worker = { ...this.worker, spec: { ...this.worker.spec, effort: null } };
          this.#emit({ type: "status", note: `effort: the route refused "${r.effortRefused}" for ${this.worker.name}; it runs at the model's default now (/effort to pick another)`, model: this.worker.name, step: this.state.step, ...this.#effortFields() });
        }
        this.state.lastPrompt = r.usage.prompt_tokens || this.state.lastPrompt;
        this.state.cost += r.usage.cost || 0;
        if (r.msg.reasoning) this.#emit({ type: "thinking", text: r.msg.reasoning });
        if (r.msg.content) this.#emit({ type: "text", text: r.msg.content });
        this.transcript.push({ role: "assistant", content: r.msg.content || "", ...(r.msg.tool_calls ? { tool_calls: r.msg.tool_calls } : {}),
                               ...(r.msg._raw ? { _raw: r.msg._raw } : {}), ...(r.msg._rs ? { _rs: r.msg._rs } : {}), reasoning: r.msg.reasoning || undefined });
        this.#status(r);
        if (!r.msg.tool_calls && /^(length|max_tokens)$/.test(r.finish || "")) {
          // cut off mid-ramble: not an answer. Say so and let it act (a small model will otherwise plan forever).
          // Keep only the end of it: in the long study LFM3's cut-off essays were ~90% of its context, repeated
          // near-verbatim, and never read again. Still the newest message, so trimming it costs no cache.
          const cut = this.transcript.at(-1), text = cut.content || "";
          if (text.length > CUT_KEEP + 200) cut.content = `[aits: ${text.length - CUT_KEEP} characters of this reply were dropped (cut off at the length limit); its end:]\n...${text.slice(-CUT_KEEP)}`;
          this.transcript.push({ role: "user", content: "[aits] Your reply was cut off at the length limit before you called a tool. Keep planning to a few lines; act with a tool call now." });
          this.#emit({ type: "status", note: "reply cut at the token limit", model: this.worker.name, step: this.state.step });
          continue;
        }
        if (!r.msg.tool_calls) {
          // a plain reply: headless sessions take it as the answer; interactive ones wait for the person
          if (this.opts.interactive) return this.#idle();
          if (this.opts.check) {            // a plain answer still has to pass the check
            const fin = await this.#done(null, { summary: r.msg.content || "" });
            if (fin) return fin;
            continue;
          }
          return this.#finish(r.msg.content || "(no answer)", "text");
        }
        let loopNudge = false;
        for (const [i, tc] of r.msg.tool_calls.entries()) {
          if (this.interrupted) {
            for (const rest of r.msg.tool_calls.slice(i)) this.#toolResult(rest, { text: "[not run: interrupted by the person]", exit: null });
            break;
          }
          let args = {};
          try { args = JSON.parse(tc.function.arguments || "{}"); }
          catch { this.#toolResult(tc, { text: "error: arguments were not valid JSON; send a JSON object", exit: 2 }); continue; }
          const name = tc.function.name;
          if (name === "done") {
            const fin = await this.#done(tc, args);
            if (fin === "reply") return this.#idle();
            if (fin) return fin;
            continue;
          }
          const step = ++this.state.step;
          this.#emit({ type: "step.start", step, tool: name, args });
          let res;
          const stuck = name === "run" ? this.#stuck(args) : null;
          if (stuck) res = { text: stuck, exit: null };
          else {
            this.looked = [];   // only what this step looks at rides on its result (a !cmd's look goes nowhere)
            try { res = await execTool(this.box, name, args, { onOutput: (text) => this.#emit({ type: "step.output", step, text }) }); }
            catch (e) { res = { text: `error: ${e.message || e}`, exit: 1 }; }
          }
          if ((name === "edit" || name === "write") && res.exit === 0) this.state.files.add(args.path);
          this.#emit({ type: "step.end", step, tool: name, exit: res.exit, output: res.text, spill: res.spill || null, ms: Math.round(res.ms || 0),
                       ...(res.full != null ? { lines: res.full.replace(/\s+$/, "").split("\n").length } : {}) });   // for the display: the model's copy may be cut
          const again = name === "run" && !stuck ? this.#repeatNote(args, res) : null;
          if (again) res = { ...res, text: `${res.text}\n${again}` };
          this.#toolResult(tc, res, step);
          if (stuck && this.opts.interactive) {
            // a person is there: hand it back instead of nudging a model that is in a rut
            for (const rest of r.msg.tool_calls.slice(i + 1)) this.#toolResult(rest, { text: "[not run: paused, the agent was looping]", exit: null });
            const cmd = String(args.code).replace(/\s+/g, " ").trim();
            this.#emit({ type: "stuck", command: cmd.length > 90 ? `${cmd.slice(0, 87)}...` : cmd, times: this.state.same.get(this.#cmdKey(args)).n - 1 });
            return this.#idle();
          }
          if (stuck) loopNudge = true;
          for (const path of await this.box.newImages().catch(() => [])) this.#emit({ type: "image", step, path });
          if (name === "run") await this.#watchRepeats(args);
        }
        if (loopNudge) this.transcript.push({ role: "user", content: "[aits] You are stuck repeating one command. Its output will not change. Re-read the last request and do the part that is still missing (for example, if it asks for a file, write the result into that file), or call done." });
      }
      return this.#finish(`stopped: reached ${this.opts.maxSteps} steps`, "max_steps");
    } catch (e) {
      this.#emit({ type: "error", message: String(e.message || e) });
      return e.stop ? this.#finish(e.message, e.stop) : this.#finish(`error: ${e.message || e}`, "error");   // e.stop: a ChatGPT plan stop
    } finally { this.state.busy = false; }
  }

  /** The append-only view (see context.js): sticky masking under pressure, a ledger attached only when it changed. */
  #view() {
    const before = this.state.maskBefore;
    this.state.maskBefore = nextMaskBefore(this.transcript, { soft: this.worker.spec.soft, lastPrompt: this.state.lastPrompt, current: before, keep: this.opts.keep });
    if (this.state.maskBefore > before) this.#emit({ type: "status", note: `masked old outputs (context at ${Math.round(100 * this.state.lastPrompt / this.worker.spec.soft)}% of ${Math.round(this.worker.spec.soft / 1000)}K)`, model: this.worker.name, step: this.state.step });
    const last = this.transcript.at(-1);
    if (this.transcript.length > 2 && last.role !== "assistant" && !last._ledger) {
      const l = ledgerText(this.state);
      if (l !== this.state.ledger || this.state.step - this.state.ledgerStep >= LEDGER_EVERY) {
        last._ledger = this.state.step - this.state.ledgerStep >= LEDGER_EVERY ? `${l} | step ${this.state.step}` : l;
        this.state.ledger = l; this.state.ledgerStep = this.state.step;
      }
    }
    // a masked look image is never sent again: drop its bytes (checkpoints stay small), keep what it was
    for (let i = 0; i < this.state.maskBefore; i++) { const m = this.transcript[i]; if (m._images?.some((im) => im.data)) m._images = m._images.map(({ data, ...im }) => im); }
    return view(this.transcript, { maskBefore: this.state.maskBefore });
  }

  #toolResult(tc, res, step) {
    // images `look` attached during this step ride on its result (at most 4; the adapters that can send them do)
    const images = this.looked?.splice(0, 4);
    this.transcript.push({ role: "tool", tool_call_id: tc.id, content: res.text, _step: step, _full: res.full, _exit: res.exit, _spill: res.spill,
                           ...(images?.length ? { _images: images.map((im) => ({ ...im, step })) } : {}) });
  }

  async #done(tc, args) {
    const summary = String(args.summary ?? "");
    const reply = (text, exit) => tc ? this.#toolResult(tc, { text, exit }) : this.transcript.push({ role: "user", content: `[aits] ${text}` });
    // `done` with no tool step in this turn, in a session with a person: that's a reply (GPT answers chat this way), so
    // it reads like one: the text, then the prompt, as a plain-text reply would (no "done · 0 steps"). A --check run
    // still runs its check; headless runs still finish with it.
    if (!this.opts.check && this.opts.interactive && tc && this.turn && this.state.step === this.turn.first) {
      reply("ok", 0);
      if (summary.trim()) this.#emit({ type: "text", text: summary });
      return "reply";
    }
    if (!this.opts.check) { reply("ok", 0); return this.#finish(summary, "done"); }
    const r = await this.box.run(this.opts.check, "sh", { timeoutS: this.opts.checkTimeoutS || 300, cwd: "/work" });   // always from /work
    const ok = r.exitCode === 0;
    this.state.checks.push({ ok, exit: r.exitCode });
    this.#emit({ type: "check", ok, exit: r.exitCode, output: r.output.slice(0, 2000), n: this.state.checks.length });
    if (ok) { if (tc) reply("check passed", 0); return this.#finish(summary, "done"); }
    const first = r.full.split("\n").filter((l) => l.trim()).slice(0, 30).join("\n");
    reply(`the check (${this.opts.check}) FAILED, so the task is not done yet. First lines:\n${first}\nKeep going; call done when it passes.`, 1);
    const fails = this.state.checks.filter((c) => !c.ok).length;
    if (fails >= this.opts.maxChecks) return this.#finish(summary, "check_failed");
    if (fails === 2) await this.#coach("the check failed twice");
    return null;
  }

  /** Loop breaker, no model needed: the same command giving the same output again means nothing changed since last time.
   *  Small models re-run a finished pipeline 17-20 times instead of writing its result (long study, 2026-12-19), and a
   *  note inside the tool result does not stop them (re-run: 20 repeats with 22-32 notes). So: a note on the 2nd identical
   *  result, and from the 3rd the command is NOT run (its output would be the same) plus a nudge as a user turn. */
  #cmdKey(args) { return `${args.lang}:${String(args.code).replace(/\s+/g, " ").trim()}`; }
  #repeatNote(args, res) {
    const k = this.#cmdKey(args), prev = this.state.same.get(k);
    const n = prev && prev.out === res.text ? prev.n + 1 : 1;
    this.state.same.set(k, { out: res.text, n });
    if (n < 2) return null;
    this.#emit({ type: "status", note: `same command, same output (${n}x)`, model: this.worker.name, step: this.state.step });
    return "[aits] Same command, same output as before: nothing changed.";
  }
  #stuck(args) {
    const prev = this.state.same.get(this.#cmdKey(args));
    // a silent command that can change something (an append, a move) may be legit to repeat; a silent pipeline is a loop
    if (!prev || prev.n < 2 || (/^\(no output\)/.test(prev.out) && WRITES.test(String(args.code).replace(/[0-9]?>\s*\/dev\/null/g, "")))) return null;
    prev.n++;
    this.#emit({ type: "status", note: `loop: not running the same command a ${prev.n}th time`, model: this.worker.name, step: this.state.step });
    return `[aits] Not run: you already ran exactly this ${prev.n - 1} times and got the same output each time (it is above).`;
  }

  async #watchRepeats(args) {
    const k = `${args.lang}:${String(args.code).replace(/\s+/g, " ").trim()}`;
    const n = (this.state.runs.get(k) || 0) + 1;
    this.state.runs.set(k, n);
    if (n >= 3 && !this.state.coached.has(k)) { this.state.coached.add(k); await this.#coach("the worker ran the same command 3 times"); }
  }

  async #coach(reason) {
    if (!this.coachModel) return null;
    if (this.opts.gate) {
      try { await this.opts.gate(this.coachModel, "coach"); }
      catch (e) { this.#emit({ type: "status", note: `no coach: ${e.message}`, model: this.worker.name, step: this.state.step }); return null; }
    }
    try {
      const { hint, cost } = await coachHint(this.coachModel, this.state.task, this.transcript, reason);
      this.state.coachCost += cost;
      if (!hint) return null;
      this.#emit({ type: "coach", reason, hint, cost });
      this.transcript.push({ role: "user", content: `[coach] ${hint}` });
      return hint;
    } catch (e) { this.#emit({ type: "error", message: `coach failed: ${e.message || e}` }); return null; }
  }

  #status(r) {
    this.#emit({ type: "status", model: this.worker.name, step: this.state.step, prompt: r.usage.prompt_tokens, completion: r.usage.completion_tokens,
                 soft: this.worker.spec.soft, window: this.worker.spec.window, cost: +(this.state.cost + this.state.coachCost).toFixed(5),
                 elapsedMs: Date.now() - this.state.started, callMs: Math.round(r.ms), ...this.#effortFields() });
  }

  #finish(summary, reason) {
    this.state.result = { summary, reason, steps: this.state.step, cost: this.state.cost + this.state.coachCost, coachCost: this.state.coachCost,
                          checks: this.state.checks, elapsedMs: Date.now() - this.state.started,
                          ...(this.turn ? { turnSteps: this.state.step - this.turn.first, turnMs: Date.now() - this.turn.t0 } : {}) };
    this.#emit({ type: "done", ...this.state.result });
    return this.state.result;
  }

  #idle() { this.#emit({ type: "idle" }); return null; }

  // host commands: {name: fn} or {name: {fn, sideEffect: true, describe(c)}}; side effects wait for approve()
  // host commands: {name: fn} or {name: {fn, sideEffect: true, describe(call), key(call)}}. A side-effect command asks the
  // person (approval.request) unless opts.approve says otherwise: "ask" (interactive, default), "yes" (plain --yes),
  // "refuse" (background, MCP: nobody to ask). Answering "always" allows that command + key (e.g. a site) for the session.
  #wrapCommands(commands) {
    const out = {};
    for (const [name, c] of Object.entries(commands)) {
      const spec = typeof c === "function" ? { fn: c } : c;
      out[name] = !spec.sideEffect ? spec.fn : async (call) => {
        const ok = await this.#approval(name, spec.key?.(call) ?? "", spec.describe?.(call) || `${name} ${call.args.join(" ")}`, !!spec.key);
        if (ok === "nobody") return { exitCode: 1, ...(await say(call, `${name}: needs the person's approval, and nobody can answer in this run; do without it\n`)) };
        return ok ? spec.fn(call) : `${name}: refused by the person\n`;
      };
    }
    return out;
  }

  /** Ask the person (or decide by opts.approve). Returns true, false, or "nobody" (a run that can't ask). */
  async #approval(command, key, describe, canAlways) {
    const mode = this.opts.approve || (this.opts.interactive ? "ask" : "refuse");
    const k = `${command}:${key}`;
    if (mode === "yes" || this.allowed.has(k) || (canAlways && allowedForever(command, key))) return true;
    if (mode === "refuse") return "nobody";
    const id = `${command}-${Date.now()}`;
    const answer = await new Promise((resolve) => {
      this.pendingApprovals.set(id, resolve);
      this.#emit({ type: "approval.request", id, command, describe, always: canAlways });
    });
    if (answer === "always" || answer === "forever") this.allowed.add(k);
    if (answer === "forever") { try { allowForever(command, key); } catch { } }   // config.json allow: every session from now on
    return !!answer;
  }

  /** The built-in host commands. fetch: the one way out of the closed network, one approved URL at a time. Like
   *  `curl -sL`: the body goes to stdout (save it with `> file` inside the machine), a status line to stderr. */
  #builtins() {
    // fetch [--text] [--head] [-H 'Name: value']... URL   (curl and wget in the sandbox are wrappers over this)
    const parse = (args) => {
      const o = { url: "", text: false, head: false, headers: {} };
      for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (a === "--text") o.text = true;
        else if (a === "--head") o.head = true;
        else if (a === "-H" && i + 1 < args.length) { const h = args[++i], c = h.indexOf(":"); if (c > 0) o.headers[h.slice(0, c).trim()] = h.slice(c + 1).trim(); }
        else if (!a.startsWith("-") && !o.url) o.url = a;
      }
      return o;
    };
    const host = (u) => { try { return new URL(u).host; } catch { return ""; } };
    return {
      fetch: {
        sideEffect: true,
        key: (call) => host(parse(call.args).url),
        describe: (call) => `fetch ${parse(call.args).url}`,
        fn: async (call) => {
          const { url, text, head, headers } = parse(call.args);
          if (!/^https?:\/\//i.test(url)) throw new Error("usage: fetch [--text] [--head] [-H 'Name: value'] URL   (http/https; save with: fetch URL > file)");
          let r;
          try {
            r = await fetch(url, { method: head ? "HEAD" : "GET", redirect: "follow", signal: AbortSignal.timeout(60_000),
                                   headers: { "User-Agent": "aits-fetch/0.1", ...headers } });
          } catch (e) {   // a quiet message + curl's exit codes, never a thrown host error (unkernel prints those in the terminal)
            const code = e.cause?.code || e.name || "";
            const why = /ENOTFOUND|EAI_AGAIN/.test(code) ? "couldn't resolve the host" : /Timeout|Abort/.test(code) ? "timed out after 60 s"
              : /ECONNREFUSED/.test(code) ? "connection refused" : `${e.message}${code ? ` (${code})` : ""}`;
            return { exitCode: /resolve/.test(why) ? 6 : /timed out/.test(why) ? 28 : 7, ...(await say(call, `fetch: ${url}: ${why}\n`)) };
          }
          if (head) {   // like curl -I: the status line and headers on stdout
            const lines = [`HTTP ${r.status} ${r.statusText}`, ...[...r.headers].map(([k, v]) => `${k}: ${v}`)];
            return { exitCode: r.ok ? 0 : 22, ...(await out(call, lines.join("\r\n") + "\r\n\r\n")) };
          }
          const type = r.headers.get("content-type") || "";
          const buf = Buffer.from(await r.arrayBuffer());
          if (buf.length > 50 << 20) throw new Error(`${buf.length} bytes: over the 50 MB fetch limit`);
          await say(call, `fetch: HTTP ${r.status}, ${buf.length} bytes, ${type || "unknown type"}\n`);
          if (!text) return { exitCode: r.ok ? 0 : 22, ...(await out(call, buf)) };   // 22 = curl -f's "HTTP error"
          let t = buf.toString("utf8");
          if (/html/i.test(type)) t = t.replace(/<(script|style)[\s\S]*?<\/\1>/gi, "").replace(/<[^>]+>/g, " ")
            .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n\n");
          return { exitCode: r.ok ? 0 : 22, ...(await out(call, t.trim() + "\n")) };
        },
      },
      // pip's way out (src/core/pip.js): pipget [--upgrade] SPEC... resolves on the host, downloads the wheels into
      // /tmp/.aits/wheels and prints their guest paths; the sandbox's pip (aits_pip.py) installs them. It reads the
      // sandbox's installed list from /tmp/.aits/pip-installed.json. Popular packages need no approval; others ask.
      pipget: async (call) => {
        const fail = async (msg, code = 1) => ({ exitCode: code, ...(await say(call, `pip (aits): ${msg}\n`)) });
        const upgrade = call.args.includes("--upgrade"), specs = call.args.filter((a) => a !== "--upgrade");
        if (!specs.length) return fail("nothing to install");
        let installed = {};
        try { installed = JSON.parse(await this.box.read("/tmp/.aits/pip-installed.json")); } catch { }
        try {
          const r = await pipget({
            specs, installed, upgrade,
            approve: (describe, key) => this.#approval("pip", key, describe, true),
            put: async (file, buf) => { await this.box.write(`/tmp/.aits/wheels/${file}`, buf); return `/tmp/.aits/wheels/${file}`; },
            say: (text) => say(call, text),
          });
          if (r.refused.length) return fail(`not installed: ${r.refused.join(", ")} (refused, or nobody could approve it in this run)`, 3);
          return { exitCode: 0, ...(await out(call, r.wheels.join("\n") + (r.wheels.length ? "\n" : ""))) };
        } catch (e) { return fail(String(e.message || e).split("\n").slice(0, 6).join("\n")); }
      },
      // aits-look (the sandbox's `look`, look.sh): --ask PATH prints "maxSide maxArea" for a model that can see, else a
      // note on inspecting the image in code (exit 3); --attach FILE PATH "W H" "W H" [CROP] queues the scaled image for
      // this step's result. Images go to the model only this way, on request; never pushed.
      "aits-look": async (call) => {
        const [mode, a1, a2, orig, sent, crop] = call.args;
        const lim = readConfig().images === "off" ? null : imageLimit(this.worker.spec);
        if (mode === "--ask") {
          if (lim) return out(call, `${lim.max} ${lim.area}\n`);
          const why = readConfig().images === "off" ? "images are off in this aits (\"images\": \"off\" in config.json)" : `this model (${this.worker.name}) can't view images`;
          const p = a1 || "IMAGE";
          return { exitCode: 3, ...(await out(call, `look: ${why}; inspect it in code instead, e.g.\n  python3 -c "from PIL import Image; im = Image.open('${p}'); print(im.size, im.mode, im.getcolors(16) or im.getextrema())"\n  magick identify -verbose '${p}' | head -40\n`)) };
        }
        if (mode !== "--attach" || !a1 || !a2) return { exitCode: 2, ...(await say(call, "aits-look: run look PATH instead\n")) };
        if (!lim) return { exitCode: 3, ...(await say(call, "look: this model can't view images\n")) };
        let data;
        try { data = await this.box.readBytes(a1); } catch (e) { return { exitCode: 1, ...(await say(call, `look: ${e.message}\n`)) }; }
        const mime = /\.jpe?g$/i.test(a1) ? "image/jpeg" : "image/png";
        const [w, h] = String(sent || "").split(" ").map(Number);
        (this.looked ??= []).push({ path: a2, mime, data: data.toString("base64"), w, h, orig, crop: crop || null });
        this.#emit({ type: "look", path: a2, size: sent, orig, crop: crop || null, step: this.state.step });
        return out(call, `[${a2} (${orig.replace(" ", "x")}${crop ? `, cropped to ${crop}` : ""}) is attached to this result, sent at ${String(sent).replace(" ", "x")}]\n`);
      },
      // shoot PAGE (core/shoot.js): a host browser renders a file of the sandbox (copied out as it is now, unapplied
      // edits included), a sandbox server (forwarded for the call), or an approved external site; the PNG goes to
      // /work/.shots (left out of /diff) and is shown to the person; the model can then `look` at it
      shoot: async (call) => {
        const a = Shoot.parseArgs(call.args);
        if (a.help) return { exitCode: call.args.length ? 2 : 0, ...(await out(call, Shoot.HELP)) };
        const fail = async (m, code = 1) => ({ exitCode: code, ...(await say(call, `shoot: ${m}\n`)) });
        if (a.error) return fail(a.error, 2);
        const browser = Shoot.findBrowser();
        if (!browser) return fail("no browser on the host to take it with (Microsoft Edge, Chrome or Chromium)");
        const t = Shoot.classify(a.target, call.cwd || "/work");
        let url, allowHost = null, tmp = null, opened = null;
        try {
          if (t.kind === "file") {
            const mount = (this.opts.mounts || []).find((m) => t.guest === m.path || t.guest.startsWith(m.path + "/"));
            if (mount) url = Shoot.fileUrl(joinPath(mount.dir, t.guest.slice(mount.path.length)));   // /attach and co: real files
            else {
              if (!t.guest.startsWith("/work/")) return fail(`${t.guest}: shoot renders files under /work or /attach`);
              const rel = t.guest.slice(5), fs = this.box.fs;
              if (fs.stat(rel)?.type !== "file") return fail(`${t.guest}: no such file`);
              tmp = mkTemp(joinPath(osTmp(), "aits-shoot-"));
              const dir = guestPath.dirname(rel);   // the page's folder, as the sandbox has it now (its assets ride along)
              Shoot.materialize(fs, dir, joinPath(tmp, "page"));
              url = Shoot.fileUrl(joinPath(tmp, "page", guestPath.relative(dir, rel)));
            }
          } else if (t.kind === "local") {
            const had = this.box.forwards().find((f) => f.port === t.port);
            let f = had;
            if (!f) { try { f = await this.box.forward(t.port); opened = t.port; } catch (e) { return fail(`port ${t.port}: ${e.message}`); } }
            url = `http://127.0.0.1:${f.hostPort}${t.path || "/"}`;
          } else {
            const ok = await this.#approval("fetch", t.host, `shoot ${t.url} (a browser on this machine loads it)`, true);
            if (ok === "nobody") return fail(`${t.host} needs the person's approval, and nobody can answer in this run`);
            if (!ok) return fail(`${t.host}: refused by the person`);
            url = t.url; allowHost = t.host;
          }
          const r = await Shoot.capture({ browser, url, w: a.w, h: a.h, full: a.full, wait: a.wait, dom: a.dom, allowHost });
          let dest = a.out ? (a.out.startsWith("/") ? a.out : `${(call.cwd || "/work").replace(/\/$/, "")}/${a.out}`) : null;
          if (!dest) { const fs = this.box.fs, n = (fs.stat("/.shots") ? fs.list("/.shots").length : 0) + 1; dest = `/work/.shots/shot-${n}.png`; }
          if (!dest.startsWith("/work/")) return fail(`-o: the PNG goes under /work (got ${dest})`);
          if (dest.startsWith("/work/.shots/")) this.box.fs.writeFile(dest.slice(5), r.png);   // aits's own: not a change to the folder
          else await this.box.write(dest, r.png);
          this.#emit({ type: "image", step: this.state.step, path: dest });
          const kb = Math.max(1, Math.round(r.png.length / 1024));
          let text = `shoot: ${dest} (${r.w}x${r.h}, ${kb} KB) in ${(r.ms / 1000).toFixed(1)} s · look ${dest} to see it\n`;
          if (a.console) text += r.console.length ? `console:\n${r.console.map((l) => `  ${l}`).join("\n")}\n` : "console: (nothing)\n";
          else if (r.console.some((l) => /^(error|uncaught)/.test(l))) text += `(the page logged ${r.console.filter((l) => /^(error|uncaught)/.test(l)).length} error(s); --console shows them)\n`;
          if (a.dom) text += `dom:\n${r.dom || ""}\n`;
          return out(call, text);
        } catch (e) { return fail(e.message); }
        finally {
          if (opened) this.box.unforward(opened);
          if (tmp) rmTemp(tmp, { recursive: true, force: true });
        }
      },
      // websearch [-n N] [--json] [--first] QUERY (core/websearch.js): results only, no approval (fetching a page still
      // asks); each search is an event the front ends show ("search")
      websearch: async (call) => {
        const a = searchArgs(call.args);
        if (a.help) return { exitCode: call.args.length ? 2 : 0, ...(await out(call, SEARCH_HELP)) };
        // a query leaves the machine: the person says so first (y: this one, a: the rest of this session, p: always,
        // config.json allow "websearch"); unattended runs only if allowed for good (or --yes)
        const via = searchBackend(this.worker.name) || "no backend set up";
        const ok = await this.#approval("websearch", "*", `websearch "${a.q}" (via ${via})`, true);
        if (ok === "nobody") return { exitCode: 1, ...(await say(call, `websearch: needs the person's approval, and nobody can answer in this run (they can allow it for good: "allow": {"websearch": ["*"]} in config.json, or run with --yes)\n`)) };
        if (!ok) return { exitCode: 1, ...(await say(call, "websearch: the person said no to this search\n")) };
        try {
          const r = await webSearch(a.q, a.n, { worker: this.worker.name, unattended: !this.opts.interactive });
          this.#emit({ type: "search", query: a.q, backend: r.backend, count: r.results.length, step: this.state.step });
          if (!r.results.length) return { exitCode: 1, ...(await say(call, `websearch: no results (${r.backend})\n`)) };
          if (a.first) return out(call, r.results[0].url + "\n");
          if (a.json) return out(call, JSON.stringify(r.results) + "\n");
          return out(call, formatResults(r.results));
        } catch (e) { return { exitCode: 1, ...(await say(call, `websearch: ${e.message}\n`)) }; }
      },
      // MCP in code mode: list / help / call the host's MCP servers from the sandbox (src/core/mcp.js). Errors come back as
      // a message on stderr + exit 1 (never a thrown host error: unkernel would print its stack in the person's terminal).
      mcp: async (call) => {
        const fail = async (msg) => ({ exitCode: 1, ...(await say(call, `mcp: ${msg}\n`)) });
        // a skill's name given to mcp (LFM3 mixed the two up): point at the right command
        for (const n of [call.args[1], call.args[0]].filter((x) => x && !x.includes(".") && /^[\w-]+$/.test(x))) {
          try { await this.box.read(`/skills/${n}/SKILL.md`); return fail(`${n} is a skill, not an MCP tool: read it with the shell command  skill ${n}`); } catch { }
        }
        const hub = this.opts.mcp;
        if (!hub || !hub.names.length) return fail("no MCP servers configured (~/.config/aits/mcp.json or the project's .mcp.json)");
        const [sub = "list", ref, ...rest] = call.args;
        try {
          if (sub === "list" || sub === "ls") {   // concrete commands, not placeholders: small models copy what they see
            const lines = [];
            for (const server of hub.names) {
              try {
                for (const t of await hub.tools(server)) {
                  lines.push(`${server}.${t.name}: ${(t.description || "").split("\n")[0].slice(0, 110)}${hub.preAllowed(server, t) ? " [runs without asking]" : ""}`);
                  lines.push(`  arguments and an example: mcp help ${server}.${t.name}`);
                }
              } catch (e) { lines.push(`${server}: unavailable (${e.message})`); }
            }
            return lines.join("\n") + "\n";
          }
          if (sub === "help") {
            const { server, name, def } = await hub.tool(ref);
            return `${server}.${name}\n${def.description || ""}\n\ninput schema:\n${JSON.stringify(def.inputSchema || {}, null, 1)}\n\n` +
              `example call (replace the values):\n  mcp call ${server}.${name} '${JSON.stringify(exampleArgs(def.inputSchema))}'\n`;
          }
          if (sub === "call") {
            let raw = rest.join(" ").trim();
            if (!raw) { const chunks = []; for await (const c of call.stdin) chunks.push(Buffer.from(c)); raw = Buffer.concat(chunks).toString("utf8").trim(); }
            const args = parseArgs(raw, rest);
            if (args === null) return fail(`arguments must be one JSON object, e.g. mcp call ${ref} '{"key": "value"}' (or key=value pairs); got: ${raw.slice(0, 80)}`);
            const { server, name, def } = await hub.tool(ref);
            if (!hub.preAllowed(server, def)) {
              const ok = await this.#approval("mcp", `${server}.${name}`, `mcp ${server}.${name} ${JSON.stringify(args).slice(0, 200)}`, true);
              if (ok === "nobody") return fail(`${server}.${name} needs the person's approval, and nobody can answer in this run`);
              if (!ok) return fail(`${server}.${name} refused by the person`);
            }
            const r = await hub.call(server, name, args);
            const text = resultText(r);
            return r?.isError ? fail(text) : text + "\n";
          }
          return fail("usage: mcp | mcp help <server.tool> | mcp call <server.tool> '{json}'   (run mcp to see the tools)");
        } catch (e) { return fail(e.message); }
      },
    };
  }

  /** Switch the worker model (idle only); the conversation carries over (and a --ctx / /ctx size with it). */
  setWorker(name) {
    if (this.state.busy) throw new Error("busy: wait for the turn to end");
    this.worker = this.#sized(resolveModel(name));
    this.#emit({ type: "status", note: `worker is now ${this.worker.name} (the conversation and files carry over)`, model: this.worker.name, step: this.state.step, ...this.#effortFields() });
    this.#ctxNotes();
    return this.worker.name;
  }

  // the context size: opts.ctx (--ctx, /ctx) is this session's soft cap for whichever worker; else the model's own
  // (with config.json overrides, see table.js). The effort: opts.effort (--effort, /effort) if the worker offers that
  // level, else the worker's default, and opts.effort is forgotten (said once the session can speak, #ctxNotes)
  #sized(w) {
    let spec = this.opts.ctx ? withCtx(w.spec, this.opts.ctx) : w.spec;
    const want = this.opts.effort;
    if (want) {
      if (spec.efforts?.some((e) => e.effort === want)) spec = { ...spec, effort: want };
      else {
        this.opts.effort = null;
        (this.laterNotes ??= []).push(spec.efforts ? `effort: ${w.name} doesn't offer "${want}"; it runs at its default (${spec.effort || "the model's own"})`
                                                   : `effort: reasoning effort doesn't apply to ${w.name}; "${want}" is dropped`);
      }
    }
    return spec === w.spec ? w : { ...w, spec };
  }
  #effortFields() { const s = this.worker.spec; return s.efforts ? { effort: s.effort || null, efforts: s.efforts.map((e) => e.effort) } : { effort: null, efforts: [] }; }
  #ctxNotes() {
    for (const n of this.laterNotes?.splice(0) || []) this.#emit({ type: "status", note: n, model: this.worker.name, step: this.state.step, ...this.#effortFields() });
    if (!this.worker.spec.ctxSet) return [];
    const warn = ctxWarnings(this.worker.name, this.worker.spec);
    for (const n of warn) this.#emit({ type: "status", note: `ctx: ${n}`, model: this.worker.name, step: this.state.step });
    return warn;
  }
  /** Context size now: {model, window, soft, prompt (the last call's prompt tokens), set, warnings}. */
  ctxInfo() {
    const s = this.worker.spec;
    return { model: this.worker.name, window: s.window, soft: s.soft, prompt: this.state.lastPrompt, set: !!s.ctxSet, warnings: s.ctxSet ? ctxWarnings(this.worker.name, s) : [] };
  }
  /** /ctx <n>: the soft cap for the rest of the session (the window grows to match if needed). */
  setCtx(n) {
    if (this.state.busy) throw new Error("busy: wait for the turn to end");
    this.opts.ctx = n;
    this.worker = { ...this.worker, spec: withCtx(this.worker.spec, n) };
    this.#emit({ type: "status", note: `ctx: soft cap ${Math.round(n / 1000)}K, window ${Math.round(this.worker.spec.window / 1000)}K for ${this.worker.name}`, model: this.worker.name, step: this.state.step });
    this.#ctxNotes();
    return this.ctxInfo();
  }

  /** The reasoning effort now: {model, effort, default, levels: [{effort, description}]} (levels [] = it doesn't apply). */
  effortInfo() {
    const s = this.worker.spec;
    return { model: this.worker.name, effort: s.effort || null, default: s.defaultEffort || null, levels: s.efforts || [] };
  }
  /** /effort <level>: from the next model call; kept across /model while the new worker offers it. */
  setEffort(level) {
    if (this.state.busy) throw new Error("busy: wait for the turn to end");
    const s = this.worker.spec;
    if (!s.efforts) throw new Error(`reasoning effort doesn't apply to ${this.worker.name}`);
    if (!s.efforts.some((e) => e.effort === level)) throw new Error(`${this.worker.name} offers: ${s.efforts.map((e) => e.effort).join(", ")}`);
    this.opts.effort = level;
    this.worker = { ...this.worker, spec: { ...s, effort: level } };
    this.#emit({ type: "status", note: `effort: ${level} for ${this.worker.name} (from the next call)`, model: this.worker.name, step: this.state.step, ...this.#effortFields() });
    return this.effortInfo();
  }
}
