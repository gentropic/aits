"""mcp: call the host's MCP servers from Python (a thin wrapper over the sandbox's `mcp` command).

    import mcp
    print(mcp.tools())                       # every server.tool, one line each
    print(mcp.help("server.tool"))           # one tool's description and input schema
    r = mcp.call("server.tool", key=value)   # the result: parsed JSON when it is JSON, else text
Calls that can change things ask the person first; a refusal raises RuntimeError.
"""
import json
import subprocess


def _run(*args, input=None):
    p = subprocess.run(["mcp", *args], input=input, capture_output=True, text=True)
    if p.returncode:
        raise RuntimeError(p.stderr.strip() or f"mcp exited with {p.returncode}")
    return p.stdout


def tools():
    return _run("list")


def help(ref):
    return _run("help", ref)


def call(ref, args=None, **kwargs):
    out = _run("call", ref, input=json.dumps(dict(args or {}, **kwargs)))   # JSON on stdin: no quoting to get wrong
    try:
        return json.loads(out)
    except ValueError:
        return out.rstrip("\n")
