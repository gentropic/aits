// The four tools. Few, explicit, every argument required (small models fill optional ones badly).
const fn = (name, description, properties, required = Object.keys(properties)) =>
  ({ type: "function", function: { name, description, parameters: { type: "object", properties, required, additionalProperties: false } } });

export const TOOLS = [
  fn("run", "Run code in the Linux sandbox (Alpine; cwd /work; bash, python3, jq, GNU tools; pip and curl work). " +
    "Long output is cut; the full text is saved to the file named in the result, so you can grep or head it.", {
    lang: { type: "string", enum: ["sh", "py"], description: "sh = a bash script, py = a python3 script" },
    code: { type: "string", description: "the script to run" },
  }),
  fn("edit", "Replace one exact string in a file. old must appear exactly once; include enough context to make it unique.", {
    path: { type: "string", description: "file path (relative to /work, or absolute)" },
    old: { type: "string", description: "the exact text to replace" },
    new: { type: "string", description: "the replacement text" },
  }),
  fn("write", "Create or overwrite a file with the given content.", {
    path: { type: "string", description: "file path (relative to /work, or absolute)" },
    content: { type: "string", description: "the full file content" },
  }),
  fn("done", "Finish the task. Call it once, when the work is complete (or when you cannot go further).", {
    summary: { type: "string", description: "what you did and the answer or result, for the person" },
  }),
];

/** Execute one tool call against the sandbox. Returns { text (for the model), exit, spill?, full?, ms }. */
export async function execTool(box, name, args, { onOutput = null } = {}) {   // onOutput: a run's output as it comes
  const t = performance.now();
  switch (name) {
    case "run": {
      if (typeof args.code !== "string" || !args.code.trim()) return { text: "error: code is empty", exit: 2, ms: 0 };
      const r = await box.run(args.code, args.lang === "py" ? "py" : "sh", { onOutput });
      const head = r.timedOut ? "[timed out]\n" : "";
      return { text: `${head}${r.output || "(no output)"}\n[exit ${r.exitCode}]`, exit: r.exitCode, spill: r.spill, full: r.full, ms: r.ms };
    }
    case "edit": {
      const text = await box.read(args.path);
      const old = String(args.old ?? "");
      if (!old) return { text: "error: old is empty", exit: 2, ms: 0 };
      const hits = [];
      for (let i = text.indexOf(old); i >= 0; i = text.indexOf(old, i + 1)) hits.push(text.slice(0, i).split("\n").length);
      if (!hits.length) return { text: `error: old not found in ${args.path}`, exit: 1, ms: performance.now() - t };
      if (hits.length > 1) return { text: `error: old appears ${hits.length} times in ${args.path} (lines ${hits.join(", ")}); add context`, exit: 1, ms: performance.now() - t };
      const at = text.indexOf(old);
      const next = text.slice(0, at) + String(args.new ?? "") + text.slice(at + old.length);
      await box.write(args.path, next);
      const L = next.split("\n"), a = Math.max(0, hits[0] - 3), b = Math.min(L.length, hits[0] + String(args.new ?? "").split("\n").length + 2);
      return { text: `edited ${args.path}:\n${L.slice(a, b).map((l, i) => `${String(a + i + 1).padStart(5)}  ${l}`).join("\n")}`, exit: 0, ms: performance.now() - t };
    }
    case "write": {
      await box.write(args.path, String(args.content ?? ""));
      return { text: `wrote ${args.path} (${String(args.content ?? "").length} chars)`, exit: 0, ms: performance.now() - t };
    }
    default:
      return { text: `error: unknown tool ${name} (use run, edit, write or done)`, exit: 2, ms: 0 };
  }
}
