// The coach: a stronger model reads a condensed transcript and sends ONE line back.
// Evidence: lfm3 failed a desurvey bug three ways and passed in 8 calls after one line ("trig takes radians").
// Triggers (decided in session.js): the worker repeats a command 3x, a --check fails twice, the person asks.

const SYSTEM = `You coach a small AI model that is working on a task in a Linux sandbox. You see the task and what it has
done so far. Reply with ONE line (at most 40 words): the single most useful hint, fact or correction that would get it
unstuck. Name the concrete thing (a function, a unit, a file, a wrong assumption). No preamble, no lists, no code blocks.`;

export function condense(transcript, maxChars = 24_000) {
  const lines = [];
  for (const m of transcript) {
    if (m.role === "system") continue;
    if (m.role === "user") lines.push(`PERSON: ${m.content}`);
    else if (m.role === "assistant") {
      if (m.content) lines.push(`WORKER: ${m.content}`);
      for (const tc of m.tool_calls || []) lines.push(`WORKER CALLS ${tc.function.name}: ${tc.function.arguments.slice(0, 1500)}`);
    } else if (m.role === "tool") lines.push(`RESULT: ${(m.content || "").slice(0, 1500)}`);
  }
  let text = lines.join("\n");
  if (text.length > maxChars) text = text.slice(0, 4000) + "\n...\n" + text.slice(-(maxChars - 4000));
  return text;
}

export async function coachHint(coachModel, task, transcript, reason, signal) {
  const r = await coachModel.chat([
    { role: "system", content: SYSTEM },
    { role: "user", content: `TASK:\n${task}\n\nWHY YOU ARE CALLED: ${reason}\n\nTRANSCRIPT:\n${condense(transcript)}` },
  ], [], { maxTokens: 4000, signal });
  const line = (r.msg.content || "").trim().split("\n").find((l) => l.trim()) || "";
  return { hint: line.replace(/^["'`]+|["'`]+$/g, "").slice(0, 400), cost: r.usage.cost || 0 };
}
