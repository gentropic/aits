"""skill: the skills in /skills, from Python (the shell has the `skill` command too).
    import skill
    print(skill.list())                 # name: what it's for, one per line
    print(skill.read("house-report"))   # that skill's SKILL.md (skill.house_report works too)
"""
import os

ROOT = "/skills"


def _names():
    try:
        return sorted(n for n in os.listdir(ROOT) if os.path.isfile(os.path.join(ROOT, n, "SKILL.md")))
    except OSError:
        return []


def _desc(name):
    try:
        with open(os.path.join(ROOT, name, "SKILL.md"), encoding="utf-8") as f:
            text = f.read()
    except OSError:
        return ""
    if text.startswith("---"):
        for line in text.split("---", 2)[1].splitlines():
            if line.lower().startswith("description:"):
                return line.split(":", 1)[1].strip().strip("\"'")
    return ""


def list():
    names = _names()
    return "\n".join(f"{n}: {_desc(n)}" for n in names) if names else "no skills in this session"


def read(name):
    name = str(name).replace("_", "-") if not os.path.isdir(os.path.join(ROOT, str(name))) else str(name)
    p = os.path.join(ROOT, name, "SKILL.md")
    if not os.path.isfile(p):
        raise LookupError(f"no skill named {name!r}; skill.list() shows them")
    with open(p, encoding="utf-8") as f:
        text = f.read()
    others = sorted(os.path.relpath(os.path.join(d, x), os.path.join(ROOT, name))
                    for d, _, fs in os.walk(os.path.join(ROOT, name)) for x in fs if x != "SKILL.md")
    return text + (f"\n[files with this skill, in {ROOT}/{name}/: {' '.join(others)}]" if others else "")


help = show = get = read


def __getattr__(attr):   # skill.house_report -> read("house-report")
    if attr.startswith("__"):
        raise AttributeError(attr)
    for n in (attr, attr.replace("_", "-")):
        if os.path.isfile(os.path.join(ROOT, n, "SKILL.md")):
            return read(n)
    raise AttributeError(f"no skill named {attr!r}; skill.list() shows them")
