#!/bin/sh
# look PATH [--crop x,y,w,h] (also: view): show an image to the model itself, if it can see. The host says whether it
# can and how big an image it takes (aits-look --ask); the image is cropped and scaled here with ImageMagick, then
# handed to the host (aits-look --attach), which attaches it to this command's result. A model that can't see gets a
# note on how to inspect the image in code instead (exit 0: that's an answer, not a failure).
usage() {
  echo "usage: look PATH [--crop x,y,w,h]   show an image (png, jpg, gif, webp, svg, the first page of a pdf...) to the model"
  echo "  --crop x,y,w,h   just that rectangle, in the original's pixels (from the top left), before scaling"
}
path="" crop=""
while [ $# -gt 0 ]; do
  case $1 in
    --crop) crop=$2; shift 2 ;;
    --crop=*) crop=${1#--crop=}; shift ;;
    -h|--help) usage; exit 0 ;;
    *) path=$1; shift ;;
  esac
done
[ -n "$path" ] || { usage; exit 2; }
[ -f "$path" ] || { echo "look: $path: no such file" >&2; exit 1; }
case $crop in ""|[0-9]*,[0-9]*,[0-9]*,[0-9]*) ;; *) echo "look: --crop wants x,y,w,h in pixels, e.g. --crop 0,0,400,300" >&2; exit 2 ;; esac
limits=$(aits-look --ask "$path") || { printf '%s\n' "$limits"; exit 0; }   # a model that can't see: the host's note
set -- $limits
max=$1 area=$2
dims=$(magick identify -format '%w %h' "$path[0]" 2>/dev/null) || { echo "look: $path isn't an image ImageMagick can read" >&2; exit 1; }
mkdir -p /tmp/.aits
case $path in *.jpg|*.jpeg|*.JPG|*.JPEG|*.webp|*.WEBP) out=/tmp/.aits/look-$$.jpg; q="-quality 85" ;; *) out=/tmp/.aits/look-$$.png; q="" ;; esac
geom=""
if [ -n "$crop" ]; then
  IFS=, read -r x y w h <<EOF
$crop
EOF
  geom="-crop ${w}x${h}+${x}+${y} +repage"
fi
# shellcheck disable=SC2086
magick "$path[0]" $geom -resize "${max}x${max}>" -resize "${area}@>" -strip $q "$out" || { echo "look: couldn't convert $path" >&2; exit 1; }
sent=$(magick identify -format '%w %h' "$out")
aits-look --attach "$out" "$(realpath "$path")" "$dims" "$sent" "$crop"
code=$?
rm -f "$out"
exit $code
