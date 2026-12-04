#!/usr/bin/env bash
# fast-rebuild.sh <changed file>...
#
# Rebuilds just the edited workbook page(s) of a lesson, skipping make's whole-tree scans.
#   exit 0  rebuilt
#   exit 3  not eligible: nothing was touched, run a full `make`
#   exit 4  attempted and rolled back (an error, a warning, or a change to a title or other lesson
#           info): distribution/ is exactly as it was, so run a full `make`
cd "$(dirname "$0")/../.." || exit 3
export NATLANG=${NATLANG:-en-us}
D=distribution/$NATLANG
srcs=() bares=()
for f in "$@"; do
  rel=${f#"$PWD"/}
  case "$rel" in
    lessons/*/langs/$NATLANG/pages/*.adoc) ;;
    lessons/*/langs/$NATLANG/index.adoc) ;;
    *) exit 3 ;;
  esac
  test -f "$rel" || exit 3                      # deleted or renamed away
  case "$rel" in
    */index.adoc)                               # the lesson plan
      langsdir=${rel%/index.adoc}
      bare=$(basename "${langsdir%/langs/*}")
      test -f "$D/lessons/$bare/index.adoc" || exit 3 ;;
    *)
      langsdir=${rel%%/pages/*}                 # lessons/<..>/<lesson>/langs/<natlang>
      bare=$(basename "${langsdir%/langs/*}")
      inpages=${rel#*/pages/}
      case "$inpages" in */*) exit 3 ;; esac    # pages/<something>/x.adoc: let make handle it
      test -f "$D/lessons/$bare/pages/$inpages" || exit 3 ;;   # a new page
  esac
  # A lesson with per-proglang variants (-wescheme, -codap, ...) or per-proglang subdirectories relies on
  # the full build to keep its variants consistent.
  for pl in wescheme pyret codap spreadsheets none; do
    if test -d "$D/lessons/$bare-$pl" -o -d "$langsdir/pages/$pl" -o -d "$langsdir/images/$pl"; then exit 3; fi
  done
  # Any subdirectory of pages/ (fragments/, per-proglang folders, ...) means the lesson's solution pages
  # are assembled from more than the page itself: leave those lessons to the full build.
  for sub in "$langsdir"/pages/*/; do
    test -d "$sub" && exit 3
  done
  case " ${srcs[*]} " in *" $langsdir "*) ;; *) srcs+=("$langsdir"); bares+=("$bare") ;; esac
done
test ${#srcs[@]} -ge 1 -a ${#srcs[@]} -le 3 || exit 3

# Snapshot the lessons (an APFS clone: instant, and it keeps timestamps) so that any problem can be
# undone exactly -- a failed attempt must leave nothing behind for the next make to trust.
BK=distribution/.fast-backup
rm -rf "$BK"; mkdir -p "$BK"
for b in "${bares[@]}"; do
  /bin/cp -cpR "$D/lessons/$b" "$BK/$b" 2>/dev/null || cp -pR "$D/lessons/$b" "$BK/$b" || { rm -rf "$BK"; exit 3; }
done
rollback() {
  for b in "${bares[@]}"; do rm -rf "$D/lessons/$b"; mv "$BK/$b" "$D/lessons/$b"; done
  rm -rf "$BK"
}

out=$(make -s -f lib/maker/Makefile.fast LESSONSRC="${srcs[*]}" 2>&1); rc=$?
printf '%s\n' "$out"
if test $rc -ne 0 || printf '%s\n' "$out" | grep -qE '(WARNING|ERROR|rror:|rrors?\b)'; then
  rollback; exit 4
fi
rm -rf "$BK"
exit 0
