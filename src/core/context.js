// Context policy: the transcript is kept whole; what the model sees is a view of it.
// - old tool outputs are masked (the full text stays in the sandbox, at the spill path)
// - the more of the soft budget is used, the fewer recent outputs stay unmasked
// - a short ledger (task, files touched, check results) rides on the latest message, so the goal never scrolls away

/** Build the message list for one request. lastPrompt = prompt tokens of the previous request (0 at the start). */
export function view(transcript, { soft, keep = 4, lastPrompt = 0, ledger = "", appendOnly = false }) {
  const pressure = soft ? lastPrompt / soft : 0;
  // append-only providers keep history untouched until the budget really bites
  const k = pressure > 1 ? 1 : pressure > 0.7 ? 2 : appendOnly ? Infinity : keep;
  const toolIdx = transcript.map((m, i) => (m.role === "tool" ? i : -1)).filter((i) => i >= 0);
  const masked = new Set(toolIdx.slice(0, Math.max(0, toolIdx.length - k)));
  const out = transcript.map((m, i) => {
    if (!masked.has(i) || !m._step) return m;
    const lines = (m._full ?? m.content).split("\n").length;
    return { ...m, content: `[output of step ${m._step} masked: ${lines} lines, exit ${m._exit}${m._spill ? `; full text in ${m._spill}` : ""}]` };
  });
  if (ledger) {
    const last = out.length - 1;
    out[last] = { ...out[last], content: `${out[last].content}\n\n---\n${ledger}` };
  }
  return out.map(({ _step, _full, _exit, _spill, ...m }) => m);
}

/** The ledger: what the harness knows for sure, re-shown every turn. */
export function ledgerText(state) {
  const parts = [`[aits] task: ${state.task.length > 300 ? state.task.slice(0, 300) + "..." : state.task}`];
  if (state.files.size) parts.push(`files changed: ${[...state.files].slice(-12).join(", ")}`);
  if (state.checks.length) parts.push(`check: ${state.checks.at(-1).ok ? "PASSED" : "FAILED"} (${state.checks.length} run${state.checks.length > 1 ? "s" : ""})`);
  parts.push(`step ${state.step}`);
  return parts.join(" | ");
}
