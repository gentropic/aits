"""pip for the aits sandbox (guest side). The sandbox has no network: `pip install` asks the host command `pipget`,
which resolves on the host (wheels for musllinux aarch64, CPython 3.14), downloads them (popular packages straight
away, others after the person approves) and puts them in /tmp/.aits/wheels. This installs them into the user site
(~/.local), which persists between calls and is on every Python's path, the warm one's included.
Commands: install (-r FILE, -U), uninstall, list, freeze, show, --version. Also `python -m pip` (/opt/aits/lib/pip).
"""
import importlib.metadata as md
import json
import os
import re
import shutil
import site
import subprocess
import sys
import zipfile

VERSION = "pip (aits) 1.0: installs wheels from PyPI through the host"
USER_SITE = site.getusersitepackages()
USER_BIN = os.path.join(site.getuserbase(), "bin")
norm = lambda n: re.sub(r"[-_.]+", "-", n).lower()


def say(*a):
    print(*a, flush=True)


def installed():
    out = {}
    for d in md.distributions(path=sys.path + [USER_SITE]):
        name = d.metadata.get("Name")
        if name:
            out.setdefault(norm(name), d.version)
    return out


def install_wheel(path):
    """Unpack a wheel into the user site; .data/scripts go to ~/.local/bin. Returns (name, version)."""
    base = os.path.basename(path)
    name, version = base.split("-")[0], base.split("-")[1]
    os.makedirs(USER_SITE, exist_ok=True)
    pys = []
    with zipfile.ZipFile(path) as z:
        for info in z.infolist():
            parts = info.filename.split("/")
            if parts[0].endswith(".data") and len(parts) > 2:
                kind, rest = parts[1], parts[2:]
                if kind in ("purelib", "platlib"):
                    dest = os.path.join(USER_SITE, *rest)
                elif kind == "scripts":
                    dest = os.path.join(USER_BIN, *rest)
                else:
                    continue   # headers, data: not needed here
            else:
                dest = os.path.join(USER_SITE, *parts)
            if info.is_dir():
                os.makedirs(dest, exist_ok=True)
                continue
            os.makedirs(os.path.dirname(dest), exist_ok=True)
            data = z.read(info)
            if dest.startswith(USER_BIN) and data.startswith(b"#!python"):
                data = b"#!/usr/bin/python3" + data[len(b"#!python"):]
            with open(dest, "wb") as f:
                f.write(data)
            if dest.endswith(".py") and dest.startswith(USER_SITE) and not re.search(r"/tests?/", dest):   # nobody imports a package's own tests
                pys.append(dest)
            if dest.startswith(USER_BIN) or (info.external_attr >> 16) & 0o111:
                os.chmod(dest, 0o755)
    # compile now: the sandbox runs with PYTHONDONTWRITEBYTECODE, so without these .pyc files every import of the package
    # would compile it from source again (networkx: ~15 s per import). Python reads them; it just doesn't write them.
    import py_compile
    for p in pys:
        try:
            py_compile.compile(p, doraise=False, quiet=2)
        except Exception:
            pass
    # console scripts from entry_points.txt
    for d in md.distributions(path=[USER_SITE]):
        if norm(d.metadata.get("Name", "")) == norm(name):
            for ep in d.entry_points:
                if ep.group == "console_scripts":
                    os.makedirs(USER_BIN, exist_ok=True)
                    mod, _, attr = ep.value.partition(":")
                    p = os.path.join(USER_BIN, ep.name)
                    with open(p, "w") as f:
                        f.write(f"#!/usr/bin/python3\nimport sys\nfrom {mod} import {attr.split('.')[0]}\n"
                                f"sys.exit({attr}())\n")
                    os.chmod(p, 0o755)
            name, version = d.metadata["Name"], d.version
    return name, version


def cmd_install(args):
    specs, upgrade, i = [], False, 0
    while i < len(args):
        a = args[i]
        if a in ("-r", "--requirement"):
            i += 1
            for line in open(args[i]):
                line = line.split("#")[0].strip()
                if line and not line.startswith("-"):
                    specs.append(line)
        elif a.startswith("--requirement="):
            specs += [l.split("#")[0].strip() for l in open(a.split("=", 1)[1]) if l.split("#")[0].strip()]
        elif a in ("-U", "--upgrade"):
            upgrade = True
        elif a in ("-e", "--editable") or a in (".", "./") or a.startswith(("/", "./", "../", "git+", "file:")):
            say(f"pip (aits): local and git installs aren't supported here ({a}); run the code from its folder, or put it on PYTHONPATH")
            return 1
        elif a in ("-i", "--index-url", "--extra-index-url", "-c", "--constraint", "-t", "--target", "--prefix", "--root"):
            i += 1   # options with a value that don't apply here
        elif a.startswith("-"):
            pass     # -q, --user, --break-system-packages, --no-cache-dir, ...: accepted
        else:
            specs.append(a)
        i += 1
    if not specs:
        say("ERROR: You must give at least one requirement to install")
        return 1
    have = installed()
    if not upgrade:
        missing = [s for s in specs if norm(re.split(r"[<>=!~;\[\s]", s)[0]) not in have]
        for s in specs:
            if s not in missing:
                n = norm(re.split(r"[<>=!~;\[\s]", s)[0])
                say(f"Requirement already satisfied: {s} ({have[n]})")
        specs = missing
        if not specs:
            return 0
    os.makedirs("/tmp/.aits", exist_ok=True)
    with open("/tmp/.aits/pip-installed.json", "w") as f:
        json.dump(have, f)
    say(f"Collecting {', '.join(specs)}")
    r = subprocess.run(["pipget"] + (["--upgrade"] if upgrade else []) + specs, stdout=subprocess.PIPE)
    if r.returncode != 0:
        return r.returncode
    done = []
    for path in r.stdout.decode().split():
        try:
            done.append("%s-%s" % install_wheel(path))
        finally:
            try:
                os.remove(path)
            except OSError:
                pass
    if done:
        say("Successfully installed " + " ".join(done))
    else:
        say("Nothing new to install (the dependencies were already there)")
    return 0


def cmd_uninstall(args):
    names = [a for a in args if not a.startswith("-")]
    code = 0
    for n in names:
        found = [d for d in md.distributions(path=[USER_SITE]) if norm(d.metadata.get("Name", "")) == norm(n)]
        if not found:
            sys_has = norm(n) in installed()
            say(f"WARNING: {n} is part of the sandbox itself and can't be removed" if sys_has else f"WARNING: Skipping {n} as it is not installed.")
            continue
        d = found[0]
        for f in d.files or []:
            p = os.path.join(USER_SITE, str(f))
            try:
                os.remove(p)
            except OSError:
                pass
        shutil.rmtree(str(d._path), ignore_errors=True)
        say(f"Successfully uninstalled {d.metadata['Name']}-{d.version}")
    return code


def cmd_list(args, freeze=False):
    rows = sorted({(d.metadata.get("Name"), d.version) for d in md.distributions(path=sys.path + [USER_SITE]) if d.metadata.get("Name")},
                  key=lambda x: x[0].lower())
    if freeze:
        for n, v in rows:
            say(f"{n}=={v}")
        return 0
    w = max([len(n) for n, _ in rows] + [7])
    say(f"{'Package':<{w}} Version\n{'-' * w} {'-' * 7}")
    for n, v in rows:
        say(f"{n:<{w}} {v}")
    return 0


def cmd_show(args):
    code = 0
    for n in [a for a in args if not a.startswith("-")]:
        try:
            d = md.distribution(n)
        except md.PackageNotFoundError:
            say(f"WARNING: Package(s) not found: {n}")
            code = 1
            continue
        m = d.metadata
        say(f"Name: {m['Name']}\nVersion: {d.version}\nSummary: {m.get('Summary', '')}\nLocation: {os.path.dirname(str(d._path))}\n"
            f"Requires: {', '.join(sorted({re.split(r'[ ;<>=!~(]', r)[0] for r in (d.requires or []) if 'extra ==' not in r}))}")
    return code


def main(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    if not argv or argv[0] in ("-h", "--help", "help"):
        say(__doc__.strip())
        return 0
    if argv[0] in ("-V", "--version"):
        say(VERSION)
        return 0
    cmd, rest = argv[0], argv[1:]
    if cmd == "install":
        return cmd_install(rest)
    if cmd == "uninstall":
        return cmd_uninstall(rest)
    if cmd in ("list", "freeze"):
        return cmd_list(rest, freeze=cmd == "freeze")
    if cmd == "show":
        return cmd_show(rest)
    if cmd in ("download", "wheel", "index", "search", "cache", "config", "inspect", "check", "debug", "hash"):
        say(f"pip (aits): `pip {cmd}` isn't available here; install, uninstall, list, freeze and show are")
        return 1
    say(f'ERROR: unknown command "{cmd}"')
    return 1


if __name__ == "__main__":
    sys.exit(main())
