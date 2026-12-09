#!/usr/bin/env bash
# fast-rebuild.sh <changed file>...
#
# Rebuilds just the edited workbook page(s) of a lesson, skipping make's whole-tree scans.
#   exit 0  rebuilt
#   exit 3  not eligible: nothing was touched, run a full `make`
#   exit 4  attempted and rolled back (an error, or a change to a title or other lesson
#           info): distribution/ is exactly as it was, so run a full `make`
cd "$(dirname "$0")/../.." || exit 3
export NATLANG=${NATLANG:-en-us}
D=distribution/$NATLANG
srcs=() bares=() fresh=()
# every reason for handing off to a full make is printed to stderr, which the author server shows
no() { echo "fast path: $1 -- running full make" >&2; exit 3; }
for f in "$@"; do
  rel=${f#"$PWD"/}
  case "$rel" in
    lessons/*/langs/$NATLANG/pages/*.adoc) ;;
    lessons/*/langs/$NATLANG/index.adoc) ;;
    *) no "$rel is not a lesson plan or workbook page" ;;
  esac
  test -f "$rel" || no "$rel was deleted or renamed"
  case "$rel" in
    */index.adoc)                               # the lesson plan
      langsdir=${rel%/index.adoc}
      bare=$(basename "${langsdir%/langs/*}")
      test -f "$D/lessons/$bare/index.adoc" || no "$bare has not been built yet" ;;
    *)
      langsdir=${rel%%/pages/*}                 # lessons/<..>/<lesson>/langs/<natlang>
      bare=$(basename "${langsdir%/langs/*}")
      inpages=${rel#*/pages/}
      case "$inpages" in */*) no "$rel is inside a subfolder of pages/ (shared by other pages)" ;; esac
      test -f "$D/lessons/$bare/pages/$inpages" || no "$rel is a new page" ;;
  esac
  # A lesson with per-proglang variants (lesson-codap, ...) or per-proglang subfolders is also rebuilt
  # from scratch: its variants are copies of the base lesson, so all of them are redone together.
  variants=()
  for pl in wescheme codap spreadsheets; do
    test -d "$D/lessons/$bare-$pl" && variants+=("$bare-$pl")
  done
  if test ${#variants[@]} -gt 0 -o -n "$(find "$langsdir/pages" "$langsdir/images" -maxdepth 1 -type d \( -name wescheme -o -name pyret -o -name codap -o -name spreadsheets -o -name none \) 2>/dev/null)"; then
    fresh+=("$bare")
  fi
  # A subdirectory of pages/ (fragments/, ...) means pages are assembled from more than themselves: for
  # those lessons rebuild the whole lesson from scratch, as make does (see FRESH_LESSONS in fast-steps.sh).
  for sub in "$langsdir"/pages/*/; do
    if test -d "$sub"; then fresh+=("$bare"); break; fi
  done
  case " ${srcs[*]} " in *" $langsdir "*) ;; *) srcs+=("$langsdir"); bares+=("$bare" "${variants[@]}") ;; esac
done
test ${#srcs[@]} -ge 1 -a ${#srcs[@]} -le 3 || no "more than 3 lessons changed"
export FRESH_LESSONS="${fresh[*]}"

# Only one fast rebuild at a time, and never alongside a `make` running in this checkout: either would
# be rewriting the same files. (A stale lock left by a killed run is detected by its pid.)
LOCK=distribution/.fast-lock
if ! mkdir "$LOCK" 2>/dev/null; then
  if kill -0 "$(cat "$LOCK/pid" 2>/dev/null)" 2>/dev/null; then no "another fast rebuild is running"; fi
  rm -rf "$LOCK"; mkdir "$LOCK" 2>/dev/null || no "could not take the lock"
fi
echo $$ > "$LOCK/pid"
trap 'rm -rf "$LOCK"' EXIT
for pid in $(pgrep -x make 2>/dev/null); do
  test "$(lsof -a -p "$pid" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p')" = "$PWD" && no "a make is already running"
done

# Snapshot the lessons (an APFS clone: instant, and it keeps timestamps) so that any problem can be
# undone exactly -- a failed attempt must leave nothing behind for the next make to trust.
BK=distribution/.fast-backup
rm -rf "$BK"; mkdir -p "$BK"
for b in "${bares[@]}"; do
  /bin/cp -cpR "$D/lessons/$b" "$BK/$b" 2>/dev/null || cp -pR "$D/lessons/$b" "$BK/$b" || { rm -rf "$BK"; no "could not snapshot $b"; }
done
rollback() {
  for b in "${bares[@]}"; do rm -rf "$D/lessons/$b"; mv "$BK/$b" "$D/lessons/$b"; done
  rm -rf "$BK"
}

out=$(make -s -f lib/maker/Makefile.fast LESSONSRC="${srcs[*]}" 2>&1); rc=$?
printf '%s\n' "$out"
# Warnings are printed above but do not stop the fast path: a full make would print the same ones and
# produce the same output. Only errors (and the title/lesson-info checks) send the build to a full make.
if test $rc -ne 0 || printf '%s\n' "$out" | grep -v '^WARNING' | grep -qE '(ERROR|rror:|rrors?\b)'; then
  why=$(printf '%s\n' "$out" | grep -v '^WARNING' | grep -m1 -E '^fast path:|ERROR|rror:|rrors?\b')
  echo "fast path: rolled back (${why:-build step failed}) -- running full make" >&2
  rollback; exit 4
fi
rm -rf "$BK"
exit 0
