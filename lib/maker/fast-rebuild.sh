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
srcs=() bares=() fresh=() pwspecs=() pwtargets=()
# every reason for handing off to a full make is printed to stderr, which the author server shows
no() { echo "fast path: $1 -- running full make" >&2; exit 3; }
title_line() { grep -m1 '^= ' "$1" 2>/dev/null; }

# A page in a pathway's resources/, front-matter/ or back-matter/ folder. massage-course.sh copies it
# into distribution/<natlang>/courses/<pathway>/<folder>/pages/ and solution-pages/ (a pathway with
# several proglangs has a copy per proglang: <pathway>-<proglang>); the build then runs it through the
# same preprocess/asciidoctor/postprocess steps as a lesson's pages. Records "<source>:<course>,<course>..."
# in pwspecs.
pathway_page() {
  local rel=$1 rest pw langsdir r2 sub inpages pl n t targets=() proglangs=pyret
  rest=${rel#pathways/}; pw=${rest%%/*}
  langsdir=pathways/$pw/langs/$NATLANG
  r2=${rel#"$langsdir"/}; sub=${r2%%/*}; inpages=${r2#*/pages/}
  test -f "$rel" || no "$rel was deleted or renamed"
  case "$inpages" in */*) no "$rel is inside a subfolder of pages/" ;; esac
  for pl in wescheme codap pyret none spreadsheets; do
    test -d "$langsdir/$pl" && no "$pw has per-proglang folders"
  done
  test -z "$(find "$langsdir/$sub" -maxdepth 2 -type d \( -name wescheme -o -name pyret -o -name codap -o -name spreadsheets -o -name none \) -print -quit 2>/dev/null)" ||
    no "$pw/$sub has per-proglang folders"
  n=1
  if test -f "$langsdir/proglang.txt"; then
    proglangs=$(cat "$langsdir/proglang.txt")
    n=$(wc -l < "$langsdir/proglang.txt" | tr -d ' '); test "$n" -eq 0 && n=1
  fi
  for pl in $proglangs; do
    if test "$pl" = pyret -o "$n" -eq 1; then t=$pw; else t=$pw-$pl; fi
    case " ${targets[*]} " in *" $t "*) continue ;; esac
    test -f "$D/courses/$t/$sub/pages/$inpages" || no "$rel is a new page"
    test "$(title_line "$rel")" = "$(title_line "$D/courses/$t/$sub/pages/$inpages")" || no "the title of $rel changed"
    targets+=("$t")
  done
  pwspecs+=("$rel:$(IFS=,; echo "${targets[*]}")")
  for t in "${targets[@]}"; do pwtargets+=("$t"); done
}

for f in "$@"; do
  rel=${f#"$PWD"/}
  case "$rel" in
    pathways/*/langs/$NATLANG/resources/pages/*.adoc|pathways/*/langs/$NATLANG/front-matter/pages/*.adoc|pathways/*/langs/$NATLANG/back-matter/pages/*.adoc)
      pathway_page "$rel"; continue ;;
  esac
  case "$rel" in
    lessons/*/langs/$NATLANG/pages/*.adoc) ;;
    lessons/*/langs/$NATLANG/index.adoc) ;;
    *) no "$rel is not a lesson plan, a workbook page, or a page of a pathway's resources/front-matter/back-matter" ;;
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
test $((${#srcs[@]} + ${#pwspecs[@]})) -ge 1 -a ${#srcs[@]} -le 3 -a ${#pwspecs[@]} -le 3 || no "more than 3 lessons changed"
export FRESH_LESSONS="${fresh[*]}"
export PATHWAY_PAGES="${pwspecs[*]}"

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
# what is rebuilt: lessons/<lesson> and courses/<pathway> directories of distribution/
items=()
for b in "${bares[@]}"; do items+=("lessons/$b"); done
for t in $(printf '%s\n' "${pwtargets[@]}" | sort -u); do items+=("courses/$t"); done
for b in "${items[@]}"; do
  mkdir -p "$BK/$(dirname "$b")"
  /bin/cp -cpR "$D/$b" "$BK/$b" 2>/dev/null || cp -pR "$D/$b" "$BK/$b" || { rm -rf "$BK"; no "could not snapshot $b"; }
done
rollback() {
  for b in "${items[@]}"; do rm -rf "$D/$b"; mv "$BK/$b" "$D/$b"; done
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

# Refresh the PDFs of pages that already had one, in the background so the browser can reload on the html
# right away. Its warnings (a page running over one page, ...) still go to stderr, i.e. the author server's
# terminal. A failure here never undoes the html above.
if grep -q '"input"' "distribution/$NATLANG/.cached/.do-puppeteer.json" 2>/dev/null; then
  n=$(grep -c '"input"' "distribution/$NATLANG/.cached/.do-puppeteer.json")
  echo "fast path: refreshing $n PDF(s) in the background" >&2
  ( t0=$SECONDS
    make -s -f lib/maker/Makefile.fast LESSONSRC= fast-pdf >/dev/null \
      && echo "fast path: PDFs refreshed in $((SECONDS - t0))s" >&2 \
      || echo "fast path: PDF refresh failed (the html is fine; run make book to retry)" >&2 ) &
  disown 2>/dev/null
fi
exit 0
