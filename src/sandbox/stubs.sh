#!/bin/bash
# apt, apt-get, apk and sudo for the aits sandbox (one script, linked under each name). There are no system package
# installs here (no network, no root), but Python packages install with pip: `apt install python3-requests` or
# `apk add py3-requests` become `pip install requests`; anything else says plainly that it can't be installed.
# sudo runs the command as the user (there is no root to become), with a one-line note.
me=$(basename "$0")
topip() {   # python3-foo / py3-foo -> foo; returns the pip names, or nothing if any package isn't a Python one
  local out=() p
  for p in "$@"; do
    case $p in -*) continue ;; python3-pip|py3-pip|python-pip) continue ;; python3-*) out+=("${p#python3-}") ;; py3-*) out+=("${p#py3-}") ;; *) return 1 ;; esac
  done
  printf '%s\n' "${out[@]}"
}
case $me in
  sudo)
    while [ $# -gt 0 ]; do case $1 in -u|-g|-C|-D|-h|-p|-r|-t|-U) shift 2 ;; --) shift; break ;; -*) shift ;; *) break ;; esac; done
    [ $# -gt 0 ] || { echo "sudo (aits): there is no root in this sandbox" >&2; exit 1; }
    echo "sudo (aits): no root here; running it as the user" >&2
    exec "$@" ;;
  apt|apt-get)
    sub=""; pkgs=()
    for a in "$@"; do case $a in -*) ;; *) if [ -z "$sub" ]; then sub=$a; else pkgs+=("$a"); fi ;; esac; done
    case $sub in
      update|upgrade) echo "$me (aits): nothing to update: this sandbox is Alpine and has no network" >&2; exit 0 ;;
      install)
        if names=$(topip "${pkgs[@]}") && [ -n "$names" ]; then
          echo "$me (aits): this is Alpine, not Debian; Python packages come from pip, so: pip install $(echo $names)" >&2
          exec pip install $names
        fi
        echo "$me (aits): system packages can't be installed in this sandbox (Alpine, no network). Python packages: pip install NAME" >&2
        exit 100 ;;
      *) echo "$me (aits): not available (Alpine sandbox, no network). Python packages: pip install NAME" >&2; exit 100 ;;
    esac ;;
  apk)
    sub=""; pkgs=()
    for a in "$@"; do case $a in -*) ;; *) if [ -z "$sub" ]; then sub=$a; else pkgs+=("$a"); fi ;; esac; done
    case $sub in
      add)
        if names=$(topip "${pkgs[@]}") && [ -n "$names" ]; then
          echo "apk (aits): Python packages come from pip here, so: pip install $(echo $names)" >&2
          exec pip install $names
        fi
        echo "apk (aits): system packages can't be installed in this sandbox (no network, no root). Python packages: pip install NAME" >&2
        exit 1 ;;
      info|list|search|policy) exec /sbin/apk "$@" ;;   # looking is fine
      *) echo "apk (aits): only looking works here (info, list, search). Python packages: pip install NAME" >&2; exit 1 ;;
    esac ;;
esac
