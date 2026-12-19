// A git identity in the sandbox, so `git commit` just works there (a clean Alpine has none, and models then stall on
// "Author identity unknown"). Commits made in the sandbox reach the person's repo through /apply, so they carry the
// identity of whoever runs aits (their host git config: user.name / user.email, read in the project folder so a
// repo-local identity wins), plus a "Co-Authored-By: aits" trailer, so the agent's commits stay recognisable. No host
// git or no identity there: the OS user name and <user>@localhost, so committing still works.
//
// The trailer comes from a prepare-commit-msg hook in the snapshot (core.hooksPath /opt/aits/git-hooks); every hook there hands over
// to the repo's own hook of the same name, so the project's hooks keep running.
import { execFileSync } from "node:child_process";
import { userInfo } from "node:os";

export const TRAILER = "Co-Authored-By: aits <noreply@aits.invalid>";
const HOOKS = ["applypatch-msg", "pre-applypatch", "post-applypatch", "pre-commit", "pre-merge-commit", "prepare-commit-msg",
               "commit-msg", "post-commit", "pre-rebase", "post-checkout", "post-merge", "pre-push", "post-rewrite"];

/** {name, email} from the host's git config (project folder first), or a fallback. */
export function hostIdentity(project) {
  const get = (k) => { try { return execFileSync("git", ["config", "--get", k], { cwd: project || undefined, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }).trim(); } catch { return ""; } };
  let name = get("user.name"), email = get("user.email");
  if (!name || !email) {
    let user = "user";
    try { user = userInfo().username || user; } catch { }
    name ||= user; email ||= `${user.toLowerCase().replace(/[^a-z0-9._-]+/g, "")}@localhost`;
  }
  return { name, email };
}

const q = (s) => `"${String(s).replace(/(["\\])/g, "\\$1")}"`;

/** The sandbox's ~/.gitconfig (written per session): the identity, and the hooks folder that's in the snapshot. */
export function sandboxGitconfig({ name, email }) {
  return `# written by aits: commits here carry your identity (your host git config) and an aits trailer\n` +
    `[user]\n\tname = ${q(name)}\n\temail = ${q(email)}\n[core]\n\thooksPath = /opt/aits/git-hooks\n[init]\n\tdefaultBranch = main\n` +
    `[safe]\n\tdirectory = *\n`;
}

/** The hooks, built into the snapshot at /opt/aits/git-hooks (executable): {hook name: script}. */
export function sandboxGitHooks() {
  const out = {};
  for (const h of HOOKS) {
    const own = h === "prepare-commit-msg"
      // add the trailer unless it's there (a merge or a message from a file may already have it)
      ? `grep -qF ${q(TRAILER)} "$1" 2>/dev/null || git interpret-trailers --in-place --if-exists doNothing --trailer ${q(TRAILER)} "$1" 2>/dev/null\n`
      : "";
    out[h] = `#!/bin/sh\n# aits: ${h === "prepare-commit-msg" ? "add the aits trailer, then " : ""}run the repo's own ${h} hook, if it has one\n${own}` +
      `hook="$(git rev-parse --git-dir 2>/dev/null)/hooks/${h}"\n[ -x "$hook" ] && exec "$hook" "$@"\nexit 0\n`;
  }
  return out;
}
