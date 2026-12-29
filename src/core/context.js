// Context policy: the transcript is kept whole; what the model sees is a view of it, and the view is APPEND-ONLY.
// Every provider caches prompt prefixes (Anthropic's prompt cache, FastFlowLM's KV cache, OpenRouter's upstreams), and
// FastFlowLM only reuses a cache when the new prompt starts with an earlier prompt verbatim. So nothing already sent
// may change on a later call:
// - masking is sticky and rare: when the context passes 70% of the soft budget, every tool output except the last
//   few is masked at once (full text stays in the sandbox at its spill path), and stays masked; and only when that
//   frees a real share of the budget (minFree), since each change costs a full re-read of the prompt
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
    const { _step, _full, _exit, _spill, _ledger, _bang, _images, ...rest } = m;
    // images from `look`: sent while the output is; masked with it, they leave a line saying what was there
    if (_images?.length) {
      if (m.role === "tool" && i < maskBefore) content = `${content}\n${_images.map((im) => `[image ${im.path}, looked at in step ${im.step}]`).join("\n")}`;
      else return { ...rest, content, _images: _images.filter((im) => im.data) };
    }
    return { ...rest, content };
  });
}

/** A rough token count for images (`look`): ~w*h/750 (Anthropic's rule; OpenAI's 32-px patches come out close). */
export const imageTokens = (images) => (images || []).reduce((n, im) => n + Math.ceil(((im.w || 1000) * (im.h || 1000)) / 750), 0);

/** Where masking should start now (only ever moves forward). keep = tool outputs left unmasked once it kicks in.
 *  minFree: move only if it frees at least that share of the soft budget (~4 chars a token). Any change to what was
 *  sent throws away FastFlowLM's whole KV cache, so masking that frees little costs more than it saves: in the long
 *  study (2026-12-19) LFM3's context was ~90% its own text, masking moved on every call past 70% and freed almost
 *  nothing, and the masked arm ran 2x slower per call (111 s vs 54 s at 30-40K). */
export function nextMaskBefore(transcript, { soft, lastPrompt, current = 0, keep = 2, minFree = 0.15 }) {
  const pressure = soft ? lastPrompt / soft : 0;
  if (pressure <= 0.7) return current;
  const toolIdx = transcript.map((m, i) => (m.role === "tool" ? i : -1)).filter((i) => i >= 0);
  const k = pressure > 1 ? 1 : keep;
  const next = Math.max(current, toolIdx.length > k ? toolIdx[toolIdx.length - k] : 0);
  if (next === current || !minFree) return next;
  let freed = 0;
  for (let i = current; i < next; i++) {
    const m = transcript[i];
    if (m.role === "tool" && m._step) freed += Math.max(0, String(m.content ?? "").length - 100) / 4 + imageTokens(m._images);
  }
  return freed >= minFree * soft ? next : current;
}

/** The ledger: what the harness knows for sure. No step counter in it, so it only changes when something happens. */
export function ledgerText(state) {
  const parts = [`[aits] task: ${state.task.length > 300 ? state.task.slice(0, 300) + "..." : state.task}`];
  if (state.files.size) parts.push(`files changed: ${[...state.files].slice(-12).join(", ")}`);
  if (state.checks.length) parts.push(`check: ${state.checks.at(-1).ok ? "PASSED" : "FAILED"} (${state.checks.length} run${state.checks.length > 1 ? "s" : ""})`);
  return parts.join(" | ");
}
