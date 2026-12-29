"""websearch: search the web from Python (a thin wrapper over the sandbox's `websearch` command).

    import websearch
    for r in websearch.search("query", n=5):   # [{"title", "url", "snippet", "source"}]
        print(r["title"], r["url"])
    url = websearch.first("query")             # the first result's URL
Results only: fetch a page with curl (or fetch) to read it.
"""
import json
import subprocess


def search(query, n=8):
    p = subprocess.run(["websearch", "--json", "-n", str(int(n)), str(query)], capture_output=True, text=True)
    if p.returncode:
        raise RuntimeError(p.stderr.strip() or f"websearch exited with {p.returncode}")
    return json.loads(p.stdout or "[]")


def first(query):
    r = search(query, n=1)
    return r[0]["url"] if r else None
