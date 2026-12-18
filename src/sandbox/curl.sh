#!/bin/bash
# curl for the aits sandbox: the common GET flags, on top of the host's `fetch` (the one approved way out; every new host
# asks the person). The body comes back on stdout, so -o/-O are plain redirects inside the machine.
# Supported: -s -S -L -f -o FILE -O -I -H 'K: V' -A UA, and --silent --show-error --location --fail --output --remote-name
# --head --header --user-agent; options that don't matter here (-k, --compressed, -m N, --retry N, -w FMT, ...) are
# accepted and ignored. No uploads: -d/-F/-T/-X POST stop with a message.
set -o pipefail
silent=0 showerr=0 fail=0 out="" remote=0 head=0 url="" args=()
usage() { echo "curl (aits): GET only; supports -s -S -L -f -o FILE -O -I -H 'K: V' -A UA" >&2; exit 2; }
nopost() { echo "curl (aits): only GET and HEAD work here (no -d, -F, -T or -X POST: the sandbox can't send data out)" >&2; exit 2; }
while [ $# -gt 0 ]; do
  a=$1; shift
  case $a in
    --silent) silent=1 ;; --show-error) showerr=1 ;; --location|--compressed|--insecure|--globoff|--no-progress-meter|-#|--progress-bar) ;;
    --fail|--fail-with-body) fail=1 ;; --head) head=1 ;; --remote-name) remote=1 ;;
    --output) out=$1; shift ;; --output=*) out=${a#*=} ;;
    --header) args+=(-H "$1"); shift ;; --header=*) args+=(-H "${a#*=}") ;;
    --user-agent) args+=(-H "User-Agent: $1"); shift ;; --user-agent=*) args+=(-H "User-Agent: ${a#*=}") ;;
    --request) [ "$1" = GET ] || [ "$1" = HEAD ] || nopost; [ "$1" = HEAD ] && head=1; shift ;;
    --data*|--form*|--upload-file|--json) nopost ;;
    --max-time|--connect-timeout|--retry|--retry-delay|--retry-max-time|--write-out|--limit-rate|--max-redirs|--referer|--cookie|-e|-b) shift ;;
    --url) url=$1; shift ;;
    --help|-h) usage ;;
    --*) ;;   # other long options: ignored
    -?*)
      flags=${a#-}
      while [ -n "$flags" ]; do
        c=${flags:0:1}; flags=${flags:1}
        case $c in
          s) silent=1 ;; S) showerr=1 ;; L|k|v|N|g|q) ;; f) fail=1 ;; I) head=1 ;; O) remote=1 ;;
          o|H|A|X|m|w|e|b|r|d|F|T|u|x)   # options with a value: the rest of this word, or the next argument
            if [ -n "$flags" ]; then val=$flags; flags=""; else val=$1; shift; fi
            case $c in
              o) out=$val ;; H) args+=(-H "$val") ;; A) args+=(-H "User-Agent: $val") ;;
              X) [ "$val" = GET ] || [ "$val" = HEAD ] || nopost; [ "$val" = HEAD ] && head=1 ;;
              d|F|T) nopost ;; u|x) echo "curl (aits): -$c isn't supported" >&2; exit 2 ;;
            esac ;;
          *) ;;
        esac
      done ;;
    *) url=$a ;;
  esac
done
[ -n "$url" ] || usage
case $url in http://*|https://*) ;; *) url="http://$url" ;; esac   # like curl: no scheme means http
# a server inside this machine (localhost) is reached directly, not through the host
hostpart=${url#*://}; hostpart=${hostpart%%[/?#]*}; hostpart=${hostpart%:*}
case $hostpart in localhost|127.*|\[::1\]|0.0.0.0)
  # most local servers (python -m http.server, node) listen on IPv4 only, and localhost may resolve to ::1 first
  case $hostpart in localhost|0.0.0.0) url=${url/:\/\/$hostpart/://127.0.0.1} ;; esac
  [ $head = 1 ] && { echo "curl (aits): -I isn't supported for local servers" >&2; exit 2; }
  if [ -n "$out" ] && [ "$out" != "-" ]; then busybox wget -q -O "$out" "$url" 2>/dev/null; else busybox wget -q -O - "$url" 2>/dev/null; fi
  rc=$?; [ $rc = 0 ] || { [ $silent = 1 ] && [ $showerr = 0 ] || echo "curl (aits): couldn't get $url (nothing answered: is the server up yet? ps and its log will say)" >&2; rc=7; }
  exit $rc ;;
esac
[ $head = 1 ] && args+=(--head)
# -O: the last part of the URL's path, or index.html when there is none
name_of() { local p=${1%%[?#]*}; p=${p#*://}; case $p in */?*) p=${p##*/} ;; *) p="" ;; esac; echo "${p:-index.html}"; }
if [ $remote = 1 ] && [ -z "$out" ]; then out=$(name_of "$url"); fi
# -s hides fetch's status line, but never a refusal or an error: the model has to see why nothing came back
quiet() { if [ $silent = 1 ]; then grep -v '^fetch: HTTP' >&2; else cat >&2; fi; }
if [ -n "$out" ] && [ "$out" != "-" ]; then fetch "${args[@]}" "$url" > "$out" 2> >(quiet); rc=$?
else fetch "${args[@]}" "$url" 2> >(quiet); rc=$?; fi
wait
# fetch exits 22 on an HTTP error (like curl -f); plain curl still exits 0 there
if [ $rc = 22 ] && [ $fail = 0 ]; then rc=0; fi
exit $rc
