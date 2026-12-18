#!/bin/bash
# wget for the aits sandbox: GET one URL through curl (and so the host's approved fetch). Saves to the URL's file name,
# or -O FILE (-O - = stdout). -q quiet; -c/-N/--no-check-certificate and the like are ignored.
out="" quiet=0 url=""
while [ $# -gt 0 ]; do
  a=$1; shift
  case $a in
    -O|--output-document) out=$1; shift ;; --output-document=*) out=${a#*=} ;; -O*) out=${a#-O} ;;
    -qO*) quiet=1; out=${a#-qO}; [ -n "$out" ] || { out=$1; shift; } ;;
    -q|--quiet) quiet=1 ;;
    --post-data*|--post-file*|--method*) echo "wget (aits): only GET works here" >&2; exit 2 ;;
    --header) hdr+=(-H "$1"); shift ;; --header=*) hdr+=(-H "${a#*=}") ;;
    --user-agent=*|-U) [ "$a" = -U ] && { hdr+=(-H "User-Agent: $1"); shift; } || hdr+=(-H "User-Agent: ${a#*=}") ;;
    -*) ;;
    *) url=$a ;;
  esac
done
[ -n "$url" ] || { echo "usage: wget [-q] [-O FILE] URL" >&2; exit 2; }
if [ -z "$out" ]; then p=${url%%[?#]*}; p=${p#*://}; case $p in */?*) out=${p##*/} ;; *) out=index.html ;; esac; fi
q=(); [ $quiet = 1 ] && q=(-s)
if [ "$out" = - ]; then exec curl -f "${q[@]}" "${hdr[@]}" "$url"; fi
curl -f "${q[@]}" "${hdr[@]}" -o "$out" "$url" && { [ $quiet = 1 ] || echo "saved $out" >&2; }
