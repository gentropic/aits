// Plugins: install from a folder (Claude Code layout), what they bring, MCP off until approved, enable/disable/remove.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, mkdtempSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import "../helpers.mjs";   // AITS_CONFIG -> a scratch folder
import { addPlugin, listPlugins, setPlugin, removePlugin, pluginServers } from "../../src/core/plugins.js";
import { findSkills } from "../../src/core/skills.js";
import { findCommands } from "../../src/core/commands.js";
import { mcpConfig } from "../../src/core/mcp.js";

function makePlugin() {
  const d = mkdtempSync(join(tmpdir(), "aits-plugin-"));
  mkdirSync(join(d, ".claude-plugin")); writeFileSync(join(d, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "demo", version: "0.1.0" }));
  mkdirSync(join(d, "skills", "poem"), { recursive: true }); writeFileSync(join(d, "skills", "poem", "SKILL.md"), "---\nname: poem\ndescription: Poems.\n---\nx");
  mkdirSync(join(d, "commands")); writeFileSync(join(d, "commands", "hello.md"), "Say hello to $1");
  writeFileSync(join(d, ".mcp.json"), JSON.stringify({ mcpServers: { "demo-srv": { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/s.js"] } } }));
  return d;
}

test("a plugin's skills and commands show up; its MCP servers only once approved", async () => {
  let asked = null;
  const r = await addPlugin(makePlugin(), { approveMcp: async (s) => { asked = Object.keys(s); return false; } });
  assert.equal(r.name, "demo"); assert.deepEqual(asked, ["demo-srv"]); assert.equal(r.mcpApproved, false);
  assert.ok(findSkills(null).some((s) => s.name === "poem" && s.source === "plugin demo"));
  assert.ok(findCommands(null).some((c) => c.name === "hello" && c.source === "plugin demo"));
  assert.deepEqual(pluginServers(), {}); assert.ok(!("demo-srv" in mcpConfig(null)));
  setPlugin("demo", { mcpApproved: true });
  const srv = mcpConfig(null)["demo-srv"];
  assert.ok(srv && /plugins[\\/]demo[\\/]s\.js$/.test(srv.args[0]) && !srv.args[0].includes("${"), "CLAUDE_PLUGIN_ROOT filled in");
  setPlugin("demo", { enabled: false });
  assert.ok(!findSkills(null).some((s) => s.name === "poem")); assert.ok(!("demo-srv" in mcpConfig(null)));
  assert.equal(removePlugin("demo"), true); assert.equal(listPlugins().length, 0);
});

test("a folder with nothing in it isn't a plugin", async () => {
  await assert.rejects(addPlugin(mkdtempSync(join(tmpdir(), "aits-empty-"))), /not a plugin/);
});
