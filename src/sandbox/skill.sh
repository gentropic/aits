#!/bin/bash
# skill: the skills mounted at /skills (src/core/skills.js). `skill` lists them with their descriptions; `skill NAME`
# prints that skill's SKILL.md and lists the other files it comes with.
root=/skills
if [ ! -d "$root" ] || [ -z "$(ls -A "$root" 2>/dev/null)" ]; then echo "skill: no skills in this session"; exit 0; fi
desc() {   # the description from SKILL.md's frontmatter
  awk 'NR==1 && $0!="---"{exit} NR>1 && $0=="---"{exit} NR>1 && /^description:/{sub(/^description:[ \t]*/,""); gsub(/^["'"'"']|["'"'"']$/,""); print; exit}' "$1"
}
if [ $# -eq 0 ]; then
  for d in "$root"/*/; do
    n=$(basename "$d"); [ -f "$d/SKILL.md" ] || continue
    printf '%s: %s\n' "$n" "$(desc "$d/SKILL.md")"
  done
  echo "(skill NAME prints one)"
  exit 0
fi
d="$root/$1"
[ -f "$d/SKILL.md" ] || { echo "skill: no skill named $1 (run skill to list them)" >&2; exit 1; }
cat "$d/SKILL.md"
others=$(cd "$d" && find . -type f ! -name SKILL.md | sed 's#^\./##' | sort)
[ -n "$others" ] && printf '\n[files with this skill, in %s/: %s]\n' "$d" "$(echo $others)"
exit 0
