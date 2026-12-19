// `aits plugin ...`: add (a git URL or a folder), list, remove, enable, disable, and approve-mcp / revoke-mcp.
import { createInterface } from "node:readline/promises";
import { addPlugin, listPlugins, removePlugin, setPlugin, components, describeServer } from "../core/plugins.js";

const USAGE = `aits plugin add <git URL | folder>[#path | #name] [--yes]   install (asks before its MCP servers may run here);
                                            #name picks a plugin of a marketplace repo, #path a folder inside it
aits plugin list                            installed plugins and what they bring
aits plugin remove <name>
aits plugin enable <name> | disable <name>
aits plugin approve-mcp <name> | revoke-mcp <name>   let its MCP servers run, or stop them`;

async function ask(q) {
  if (!process.stdin.isTTY) return false;
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try { return /^y(es)?$/i.test((await rl.question(q)).trim()); } finally { rl.close(); }
}

export async function pluginCli(args) {
  const [cmd, name, ...rest] = args;
  const yes = rest.includes("--yes") || args.includes("--yes");
  try {
    if (cmd === "add" && name) {
      const r = await addPlugin(name, {
        approveMcp: async (servers) => {
          console.error("This plugin brings MCP servers, which run on this machine (not in the sandbox):");
          for (const [n, s] of Object.entries(servers)) console.error(`  ${n}: ${describeServer(s)}`);
          if (yes) { console.error("  approved (--yes)"); return true; }
          return ask("Let them run? [y/N] ");
        },
      });
      const c = r.components;
      console.log(`installed ${r.name}: ${[c.skills && "skills", c.commands && "commands", Object.keys(c.mcp).length && `${Object.keys(c.mcp).length} MCP server(s)${r.mcpApproved ? "" : " (off: aits plugin approve-mcp " + r.name + ")"}`].filter(Boolean).join(", ")}`);
      return 0;
    }
    if (cmd === "list" || !cmd) {
      const l = listPlugins();
      if (!l.length) { console.log("no plugins (aits plugin add <git URL | folder>)"); return 0; }
      for (const p of l) {
        const c = components(p.dir), mcp = Object.keys(c.mcp);
        console.log(`${p.name}${p.version ? ` ${p.version}` : ""}${p.enabled ? "" : " (disabled)"}: ${p.description || ""}`);
        console.log(`  ${[c.skills && "skills", c.commands && "commands", mcp.length && `MCP: ${mcp.join(", ")}${p.mcpApproved ? "" : " (not approved)"}`].filter(Boolean).join(" · ") || "nothing"}   from ${p.source}`);
      }
      return 0;
    }
    if (cmd === "remove" && name) { console.log(removePlugin(name) ? `removed ${name}` : `no plugin ${name}`); return 0; }
    if ((cmd === "enable" || cmd === "disable") && name) { console.log(setPlugin(name, { enabled: cmd === "enable" }) ? `${name} ${cmd}d` : `no plugin ${name}`); return 0; }
    if ((cmd === "approve-mcp" || cmd === "revoke-mcp") && name) {
      const p = listPlugins().find((x) => x.name === name);
      if (!p) { console.log(`no plugin ${name}`); return 1; }
      if (cmd === "approve-mcp") for (const [n, s] of Object.entries(components(p.dir).mcp)) console.error(`  ${n}: ${describeServer(s)}`);
      setPlugin(name, { mcpApproved: cmd === "approve-mcp" });
      console.log(`${name}: MCP servers ${cmd === "approve-mcp" ? "approved" : "off"}`);
      return 0;
    }
    console.log(USAGE);
    return cmd ? 2 : 0;
  } catch (e) { console.error(`aits plugin: ${e.message}`); return 1; }
}
