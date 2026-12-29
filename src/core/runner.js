// A Runner is one live session and everything around it: the store (checkpoint after every message, undo), the
// folder (diff, apply), the paid-model cap and ledger, and FastFlowLM for local models. Front ends talk only to a
// Runner, so the same TUI drives one in its own process or one inside the daemon (RemoteRunner, same methods).
//
// Events (on): the Session's, plus {type:"pending", summary} after a turn when the folder has unapplied changes, and
// approval.request {kind:"cap"} when the day's paid spend passes the cap in an interactive session.
import { mkdirSync, writeFileSync, readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Session } from "./session.js";
import { SessionStore } from "./store.js";
import { changesOf, describe, apply } from "../sandbox/diff.js";
import { readConfig, spentToday, addSpend, isPaid, CapError, money, allowList, unallow } from "./ledger.js";
import { planRefusal } from "../models/table.js";
import { instructions, memoryDir, memoryPrompt, curate } from "./memory.js";
import { findSkills, stageSkills, unstage, suggestSkills, SKILLS_NOTE } from "./skills.js";
import { findCommands, expandCommand } from "./commands.js";
import { saveTaskFrom } from "./tasks.js";
import { mcpConfig, McpHub } from "./mcp.js";
import { hostIdentity, sandboxGitconfig } from "./gitid.js";
import { Attachments, refText } from "./attach.js";

const FOLDER_NOTE = "/work is the person's own project folder. Your changes stay in the sandbox until they review and apply them, so edit freely, but keep changes focused on the task.";
const stripNote = (t) => String(t || "").replace(/\n\n\((Input files|The piped input).*$/s, "");

export class Runner {
  /** o: {model, coach, check, folder, anchor, files, maxSteps, interactive, log, bg}; env: {kernel, flm} */
  static async create(o, env = {}) {   // o.ephemeral: nothing saved (plain mode)
    const store = o.ephemeral ? null : SessionStore.create({ anchor: o.anchor, folder: o.folder, model: o.model, coach: o.coach, check: o.check });
    const r = new Runner(store, o, env);
    await r.#open(null);
    r.#saveTuning();
    store?.checkpoint(0, r.session.checkpoint());
    return r;
  }

  /** Resume a saved session (meta from the store). o may override model/coach/check. */
  static async resume(meta, o = {}, env = {}) {
    const store = SessionStore.open(meta.id);
    const r = new Runner(store, { ...o, model: o.model || meta.model, coach: o.coach === undefined ? meta.coach : o.coach,
                                  check: o.check ?? meta.check ?? undefined, folder: meta.folder, anchor: meta.anchor,
                                  ctx: o.ctx ?? meta.ctx ?? undefined, effort: o.effort ?? meta.effort ?? undefined }, env);
    await r.#open(store.load());
    return r;
  }

  constructor(store, o, env) {
    this.store = store; this.o = o; this.env = env;
    this.listeners = env.on ? [env.on] : []; this.approvals = new Map(); this.capAsked = false;   // env.on: from the start, so it sees "ready"
    this.coachSpent = 0; this.workerSpent = 0;
    this.release = store ? store.lock() : null;
  }

  get id() { return this.store?.meta.id || "ephemeral"; }
  get meta() { return this.store?.meta || {}; }
  get folder() { return this.o.folder || null; }
  get busy() { return !!this.session?.state.busy; }

  async #open(cp) {
    this.session = await Session.create({
      model: this.o.model, coach: this.o.coach || null, files: cp ? {} : this.o.files || {}, folder: this.folder,
      check: this.o.check, maxSteps: this.o.maxSteps || 40, logFile: this.o.log, interactive: this.o.interactive !== false, ctx: this.o.ctx || undefined, effort: this.o.effort || undefined,
      // fetch & co.: ask the person in the TUI; plain mode only with --yes; background and MCP runs can't ask
      approve: this.o.bg ? "refuse" : this.o.interactive === false ? (this.o.yes ? "yes" : "refuse") : "ask",
      // o.system replaces the built-in prompt; o.bare drops the extras (folder note, AGENTS.md, memory, MCP): the prompt study
      restore: cp || undefined, system: this.o.system, systemExtra: this.o.bare ? "" : this.#systemExtra(),
      mounts: [{ path: "/memory", dir: this.memDir }, ...(this.skillsDir ? [{ path: "/skills", dir: this.skillsDir }] : []),
               { path: "/attach", dir: this.attach.dir, readOnly: true }], mcp: this.mcp,
      gate: (model, role) => this.#gate(model, role), on: (ev) => this.#onEvent(ev),
    });
    this.workerSpent = this.session.state.cost; this.coachSpent = this.session.state.coachCost;
    // git commit works in the sandbox, as the person, with an aits trailer (gitid.js); a resumed session keeps its own
    if (!this.o.bare) {
      try { await this.session.box.read("/home/user/.gitconfig"); }
      catch { try { await this.session.box.write("/home/user/.gitconfig", sandboxGitconfig(hostIdentity(this.project))); } catch { } }
    }
    // a resumed session gets today's instructions and memory index (notes may have changed since it was saved)
    if (cp && this.session.transcript[0]?.role === "system") this.session.transcript[0].content = this.session.baseSystem + "\n" + this.#systemExtra();
  }

  /** The session's attachments (attach.js): sessions/<id>/attach, kept with it; a temp folder for runs that save nothing. */
  get attach() {
    return this._attach ??= new Attachments(this.store ? join(this.store.dir, "attach") : join(this._attachTmp = mkdtempSync(join(tmpdir(), "aits-attach-")), "attach"),
                                            readConfig().attach?.exclude || []);
  }
  /** /attach, @/abs/path, a drop: copy host paths in. Returns {refs: [text], refused, warnings}. */
  attachPaths(paths) { const r = this.attach.addPaths(paths); return { refs: r.added.map(refText), refused: r.refused, warnings: r.warnings }; }
  /** Alt+V's image: bytes (base64) as paste-N.<ext>. Returns its reference. */
  attachBytes(base64, ext = "png") { return refText(this.attach.addBytes(Buffer.from(base64, "base64"), ext)); }
  attachments() { return this.attach.list(); }

  /** The project folder (or, for scratch sessions, where it started): instructions and memory hang off it. */
  get project() { return this.o.folder || this.o.anchor || process.cwd(); }
  get memDir() { return this._memDir ??= memoryDir(this.project); }
  get mcp() { return this._mcp ??= new McpHub(mcpConfig(this.project)); }
  /** The project's skills (see skills.js), and their staged copy mounted at /skills (null without skills or in bare runs). */
  get skillList() { return this._skills ??= this.o.bare ? [] : findSkills(this.project); }
  get skillsDir() { return this._skillsDir ??= stageSkills(this.skillList); }
  skills() { return this.skillList.map(({ name, description, source }) => ({ name, description, source })); }
  /** Slash commands of your own (commands.js): the list, and the message one becomes (null: no such command). */
  commands() { return findCommands(this.project).map(({ name, description, hint, source }) => ({ name, description, hint, source })); }
  async expandCommand(name, args = "") {
    const c = findCommands(this.project).find((x) => x.name === name);
    if (!c) return null;
    let text = expandCommand(c, args);
    // Claude Code's !`command`: run it and put its output in the message. Here it runs IN THE SANDBOX (against /work),
    // never on the host, and doesn't count as a turn
    const calls = [...new Set([...text.matchAll(/!`([^`\n]+)`/g)].map((m) => m[1]))].slice(0, 10);
    for (const cmd of calls) {
      let out;
      try { const r = await this.session.box.run(cmd, "sh", { timeoutS: 30 }); out = (r.output || "").trim() || "(no output)"; }
      catch (e) { out = `(failed: ${e.message})`; }
      text = text.split(`!\`${cmd}\``).join(out.length > 4000 ? out.slice(0, 4000) + "\n[... cut]" : out);
    }
    return text;
  }
  #systemExtra() {
    const mcp = this.mcp.names.length ? `MCP tools (servers: ${this.mcp.names.join(", ")}): run "mcp" to list them with their exact names; "mcp help <name>" shows ` +
      `a tool's arguments and an example call to copy; "mcp call <name> '<json>'" calls it (in Python: import mcp; mcp.call("<name>", key=value)). ` +
      `Discover tools when you need them, filter big results in code; calls that can change things ask the person first.` : "";
    return [this.folder ? FOLDER_NOTE : "", instructions(this.project), memoryPrompt(this.memDir), mcp, this.skillList.length ? SKILLS_NOTE : ""]
      .filter(Boolean).join("\n\n");
  }

  /** After a session: the coach (or a Claude worker) curates the project memory. Returns {changes, cost, note?}. */
  async curateMemory() {
    const model = this.session.coachModel || (this.session.worker.spec.provider === "anthropic" ? this.session.worker : null);
    if (!model) return { changes: [], cost: 0, note: "no coach model to curate memory (set one with -c)" };
    if (this.session.state.turns === 0) return { changes: [], cost: 0, note: "nothing happened this session" };
    try { await this.#gate(model, "coach"); } catch (e) { return { changes: [], cost: 0, note: e.message }; }
    const res = await curate(model, this.session.transcript, this.memDir, undefined, instructions(this.project));
    if (res.cost) { addSpend(model.name, res.cost); this.coachSpent += res.cost; }
    return res;
  }
  memoryIndex() { try { return readFileSync(join(this.memDir, "MEMORY.md"), "utf8"); } catch { return ""; } }

  on(fn) { this.listeners.push(fn); return () => { this.listeners = this.listeners.filter((l) => l !== fn); }; }
  #emit(ev) { for (const l of this.listeners) { try { l(ev); } catch { } } }

  #onEvent(ev) {
    // the ledger: what each paid call cost, per model (status carries the running total, coach events their own cost)
    if (ev.type === "coach" && ev.cost) { addSpend(this.session.coachModel.name, ev.cost); this.coachSpent += ev.cost; }
    if (ev.type === "status" && ev.cost !== undefined && !ev.note) {
      const worker = ev.cost - this.coachSpent;
      if (worker > this.workerSpent + 1e-9) { if (isPaid(this.session.worker.spec)) addSpend(this.session.worker.name, worker - this.workerSpent); this.workerSpent = worker; }
    }
    this.#emit(ev);
  }

  /** Before every model call: start FastFlowLM for local models; keep unattended runs off the ChatGPT plan; enforce the paid cap. */
  async #gate(model, role) {
    if (model.spec.provider === "chatgpt" && (this.o.bg || this.o.interactive === false)) {
      const why = planRefusal(model.name);
      if (why) throw Object.assign(new Error(why), { stop: "plan" });
    }
    if (model.spec.provider === "local") {
      if (this.env.flm) await this.env.flm.ensure({ onStart: () => this.#emit({ type: "status", note: "starting FastFlowLM (first local call; a few seconds)" }) });
      return;
    }
    if (!isPaid(model.spec)) return;
    const cap = +readConfig().dailyCapUSD, spent = spentToday();
    if (!(cap > 0) || spent < cap) return;
    if (this.o.interactive === false || this.o.bg) throw new CapError(spent, cap);   // nobody to ask: stop and wait
    if (this.capAsked) return;
    this.capAsked = true;
    const id = `cap-${Date.now()}`;
    const yes = await new Promise((resolve) => {
      this.approvals.set(id, resolve);
      this.#emit({ type: "approval.request", id, kind: "cap", describe: `today's paid spend passed the $${money(cap)} cap ($${money(spent)} so far); keep going with ${model.name} for this session?` });
    });
    if (!yes) throw new CapError(spent, cap);
  }

  approve(id, yes) {   // yes: true | false | "always" (that site/package for the rest of the session) | "forever" (config.json allow)
    const p = this.approvals.get(id);
    if (p) { this.approvals.delete(id); p(!!yes); } else this.session.approve(id, yes);
  }

  /** /allow: the approvals kept in config.json (["command:key"]), and removing one. */
  allowList() { return allowList(); }
  unallow(entry) { return unallow(entry); }

  /** Switch the worker model for the following turns (the conversation and files carry over). */
  setModel(name) {
    const got = this.session.setWorker(name);
    if (this.store) { this.store.meta.model = got; this.store.saveMeta(); }
    this.#saveTuning();
    return got;
  }
  /** The session's own --ctx / /ctx and --effort / /effort go in meta.json, so --continue and --resume bring them back
   *  (null: the model's own, with config.json overrides). */
  #saveTuning() {
    if (!this.store) return;
    const ctx = this.session.opts.ctx || null, effort = this.session.opts.effort || null;
    if (this.store.meta.ctx === ctx && this.store.meta.effort === effort) return;
    Object.assign(this.store.meta, { ctx, effort }); this.store.saveMeta();
  }

  /** /o <step>: the whole output of a step of this session (its spill file, else what the model got), or null. */
  stepOutput(n) {
    const m = this.session.transcript.find((x) => x.role === "tool" && x._step === n);
    if (!m) return null;
    if (m._spill) { try { return { step: n, path: m._spill, text: this.readFile(m._spill).toString("utf8") }; } catch { } }
    return { step: n, path: null, text: m._full ?? m.content ?? "" };
  }

  /** /ctx: the context size now, and setting this session's soft cap. */
  ctxInfo() { return this.session.ctxInfo(); }
  setCtx(n) { const r = this.session.setCtx(n); this.#saveTuning(); return r; }
  /** /effort: the reasoning effort now (and its levels), and setting it. */
  effortInfo() { return this.session.effortInfo(); }
  setEffort(level) { const r = this.session.setEffort(level); this.#saveTuning(); return r; }

  /** Save this session as a task the ladder can replay: the starting files, every message the person sent, a check. */
  saveTask({ name = "", check = "" } = {}) {
    return saveTaskFrom(this, { name, check });
  }

  /** A message from the person; checkpoints when the run stops. Resolves with the Session's result (null = idle). */
  async send(text) {
    const hint = this.skillList.length ? suggestSkills(text, this.skillList) : [];
    if (hint.length) {
      text += `\n\n[a skill may help: ${hint.join(", ")}. Read it first with this shell command: skill ${hint[0]}]`;
      this.#emit({ type: "status", note: `skill hint: ${hint.join(", ")}` });
    }
    const res = await this.session.send(text);
    this.#saveTuning();   // a refused effort level is forgotten during the turn
    this.store?.checkpoint(this.session.state.turns, this.session.checkpoint());
    const summary = this.pendingSummary();
    if (summary) this.#emit({ type: "pending", summary });
    return res;
  }
  interrupt() { this.session.interrupt(); }

  /** `!cmd`: the person runs a command in the sandbox; its own turn (checkpointed, so /undo takes it back). */
  async bang(cmd) {
    const r = await this.session.personRun(cmd);
    this.store?.checkpoint(this.session.state.turns, this.session.checkpoint());
    return r;
  }

  /** `/sh`: an interactive shell in the sandbox (see box.shell). Returns {attached, onData(fn), write, resize, close, ended};
   *  ended resolves with {code, changed} after the agent got a note about the changed files (if any). */
  async openShell({ cols = 80, rows = 24, liveOnly = false } = {}) {
    const { pty, attached, ended } = await this.session.box.shell({ cols, rows, liveOnly });
    const fns = [], early = [];
    (async () => {   // pump the pty: keep reading, or the guest program blocks
      try { for await (const chunk of pty.output) { if (fns.length) for (const f of fns) f(chunk); else early.push(chunk); } } catch { }
    })();
    return {
      attached,
      onData(fn) { fns.push(fn); for (const c of early.splice(0)) fn(c); },
      write: (data) => pty.write(data).catch(() => {}),
      resize: (c, r) => { try { pty.resize(c, r); } catch { } },
      close: () => pty.close().catch(() => {}),
      ended: ended.then((r) => {
        // a note for the agent only between turns: during a run the files it changed show up in its own results
        if (!this.busy && this.session.noteShell(r.changed)) this.store?.checkpoint(this.session.state.turns, this.session.checkpoint());
        return r;
      }),
    };
  }
  /** /forward: doors from this machine's 127.0.0.1 into a server in the kept sandbox machine (see box.forward). */
  forward(port) { return this.session.box.forward(port); }
  unforward(port = null) { return this.session.box.unforward(port); }
  forwards() { return this.session.box.forwards(); }
  async listening() { return { ports: await this.session.box.listening(), kept: this.session.box.kept }; }
  async waitIdle() { while (this.busy) await new Promise((r) => setTimeout(r, 200)); }
  coach() { return this.session.coach(); }

  state() {
    const st = this.session.state;
    return { id: this.id, turns: st.turns, step: st.step, cost: st.cost + st.coachCost, busy: st.busy, model: this.session.worker.name,
             coach: this.session.coachModel?.name || null, folder: this.folder, title: this.meta.title, anchor: this.meta.anchor };
  }

  recap() {
    const cp = this.store.load(), t = cp?.transcript || [];
    const lastUser = [...t].reverse().find((x) => x.role === "user" && !x._bang && !/^\[(aits|coach)\]/.test(x.content));
    const lastSaid = [...t].reverse().find((x) => x.role === "assistant" && x.content?.trim());
    return { title: this.meta.title, anchor: this.meta.anchor, turns: this.meta.turns, updated: this.meta.updated,
             lastUser: stripNote(lastUser?.content), lastSaid: lastSaid?.content || "" };
  }

  /** Take back the last turn: files and conversation. Returns {said} (the message, for the prompt) or {error}. */
  async undo() {
    const n = this.session.state.turns;
    if (!n) return { error: "nothing to undo" };
    const prev = this.store.load(n - 1);
    if (!prev) return { error: `turn ${n - 1} isn't saved` };
    const m = this.session.transcript[prev.transcript.length];
    const said = m?._bang ? (m._bang === "/sh" ? "" : `!${m._bang}`) : m?.content || "";   // a ! turn comes back as !cmd
    await this.session.restoreTo(prev);
    this.store.truncate(n - 1);
    return { turn: n, said: stripNote(said), appliedStays: (this.meta.appliedTurn ?? -1) >= n };
  }

  // ------------------------------------------------------------ the folder
  #changes() { return this.folder ? changesOf(this.session.box.fs) : []; }
  /** Unapplied changes as text: [{path, kind, conflict, text, added, removed}]. */
  diff() { return this.#changes().map((c) => ({ path: c.path, kind: c.kind, conflict: c.conflict, ...describe(c) })); }
  pendingSummary() {
    const counts = {};
    for (const c of this.#changes()) counts[c.kind] = (counts[c.kind] || 0) + 1;
    return Object.entries(counts).map(([k, n]) => `${n} ${k}`).join(", ");
  }
  /** Write the given paths (all unapplied, non-conflicting ones if paths is null) to the folder. */
  apply(paths = null) {
    const want = paths ? new Set(paths) : null;
    const chosen = this.#changes().filter((c) => !c.conflict && (!want || want.has(c.path)));
    const res = apply(this.session.box.fs, chosen);
    if (res.applied.length) {
      this.meta.appliedTurn = this.session.state.turns; this.store.saveMeta();
      this.store.checkpoint(this.session.state.turns, this.session.checkpoint());   // the new conflict-check bases
    }
    return res;
  }

  // ------------------------------------------------------------ reading files (images, full outputs)
  readFile(path) { return Buffer.from(this.session.box.fs.readFile(path.replace(/^\/work/, "") || "/")); }

  /** Scratch sessions: copy what the agent created or changed into dir (the -o option). */
  copyOut(dir) {
    const kept = this.session.box.changes().filter((c) => c.state === "file");
    for (const c of kept) { const dest = join(dir, c.path); mkdirSync(dirname(dest), { recursive: true }); writeFileSync(dest, this.session.box.fs.readFile(`/${c.path}`)); }
    return kept.map((c) => c.path);
  }

  async close() {
    await this.session?.close().catch(() => {}); this._mcp?.close(); unstage(this._skillsDir); this.release?.();
    if (this._attachTmp) rmSync(this._attachTmp, { recursive: true, force: true });
  }
}
