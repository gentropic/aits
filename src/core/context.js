// Context policy: the transcript is kept whole; what the model sees is a view of it, and the view is APPEND-ONLY.
// Every provider caches prompt prefixes (Anthropic's prompt cache, FastFlowLM's KV cache, OpenRouter's upstreams), and
// FastFlowLM only reuses a cache when the new prompt starts with an earlier prompt verbatim. So nothing already sent
// may change on a later call:
// - masking is sticky and rare: when the context passes 70% of the soft budget, every tool output except the last
//   few is masked at once (full text stays in the sandbox at its spill path), and stays masked
// - the ledger (task, files touched, check result) is attached to a message once and stays there; a new one is
//   attached only when it changes or every LEDGER_EVERY steps, so the goal never scrolls away

export const LEDGER_EVERY = 10;

/** Build the message list for one request. maskBefore: tool outputs at transcript index < maskBefore are masked. */
export function view(transcript, { maskBefore = 0 } = {}) {
  return transcript.map((m, i) => {
    let content = m.content;
    if (m.role === "tool" && i < maskBefore && m._step) {
      const lines = (m._full ?? m.content).split("\n").length;
      content = `[output of step ${m._step} masked: ${lines} lines, exit ${m._exit}${m._spill ? `; full text in ${m._spill}` : ""}]`;
    }
    if (m._ledger) content = `${content}\n\n---\n${m._ledger}`;
    const { _step, _full, _exit, _spill, _ledger, _bang, ...rest } = m;
    return { ...rest, content };
  });
}

/** Where masking should start now (only ever moves forward). keep = tool outputs left unmasked once it kicks in. */
export function nextMaskBefore(transcript, { soft, lastPrompt, current = 0, keep = 2 }) {
  const pressure = soft ? lastPrompt / soft : 0;
  if (pressure <= 0.7) return current;
  const toolIdx = transcript.map((m, i) => (m.role === "tool" ? i : -1)).filter((i) => i >= 0);
  const k = pressure > 1 ? 1 : keep;
  return Math.max(current, toolIdx.length > k ? toolIdx[toolIdx.length - k] : 0);
}

/** The ledger: what the harness knows for sure. No step counter in it, so it only changes when something happens. */
export function ledgerText(state) {
  const parts = [`[aits] task: ${state.task.length > 300 ? state.task.slice(0, 300) + "..." : state.task}`];
  if (state.files.size) parts.push(`files changed: ${[...state.files].slice(-12).join(", ")}`);
  if (state.checks.length) parts.push(`check: ${state.checks.at(-1).ok ? "PASSED" : "FAILED"} (${state.checks.length} run${state.checks.length > 1 ? "s" : ""})`);
  return parts.join(" | ");
}
