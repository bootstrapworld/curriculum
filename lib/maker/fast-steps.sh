#!/usr/bin/env bash
# Environment (TOPDIR, MAKE_DIR, SETUP_*, ADOC*_INPUT, ...) comes from Makefile.fast.
# $@ = lessons/**/langs/<natlang> directories whose pages changed.
# Exit 5 if the edit changed something other files are built from (a page title, the lesson's
# metadata): only a full make rebuilds those.
set -e
D=distribution/$NATLANG
lessons_txt=$(mktemp)

# a lesson and its per-proglang variants (lesson-codap, ...), which are built from the same source
lesson_dirs() {
  local bare pl
  bare=$(basename "${1%/langs/*}")
  echo "$bare"
  for pl in wescheme codap spreadsheets; do
    if test -d "$D/lessons/$bare-$pl"; then echo "$bare-$pl"; fi
  done
}

# Everything lib/maker/make-dependency-graph.lua and the lesson plan read about these lessons: all
# that is cached for the lesson and its pages, except generated html/asc and per-run page-primitive files.
# (Page titles are compared with trailing whitespace stripped: a full make and a page rebuild disagree on it.)
graph_inputs_digest() {
  local src bare f
  for src in "$@"; do
    for bare in $(lesson_dirs "$src"); do
    find "$D/lessons/$bare/.cached" "$D/lessons/$bare/pages/.cached" -type f ! -name '*.titletxt' \
         ! -name '*.asc' ! -name '*.html' ! -name '.pageprim-*' ! -name 'zlides.md' \
         ! -name '.page.starterfiles' ! -name '.page.optstarterfiles' -print0 2>/dev/null
    done
  done | xargs -0 cksum 2>/dev/null | sort
  for src in "$@"; do
    for bare in $(lesson_dirs "$src"); do
    find "$D/lessons/$bare/.cached" "$D/lessons/$bare/pages/.cached" -type f -name '*.titletxt' 2>/dev/null |
      while IFS= read -r f; do printf '%s %s\n' "$f" "$(sed -e 's/[[:space:]]*$//' "$f" | cksum)"; done
    done
  done | sort
}
digest_before=$(graph_inputs_digest "$@" | cksum)

# A full make and a page rebuild don't format cached titles identically (e.g. __italics__ markup is
# kept by one and not the other), which would read as a title change. So remember the cached titles,
# and put them back for every page whose "= Title" line is the same as when it was last built (the
# copy in distribution/ is the source as of then).
titledir=$(mktemp -d)
title_line() { grep -m1 '^= ' "$1" 2>/dev/null; }
for src in "$@"; do
  for bare in $(lesson_dirs "$src"); do
  for sub in pages solution-pages; do
    for f in "$D/lessons/$bare/$sub/.cached"/.*.titletxt; do
      test -f "$f" || continue
      page=${f##*/.}; page=${page%.titletxt}
      mkdir -p "$titledir/$bare/$sub"
      cp -p "$f" "$titledir/$bare/$sub/$page.titletxt"
      title_line "$D/lessons/$bare/pages/$page.adoc" > "$titledir/$bare/$sub/$page.line" || true
    done
  done
  done
done

# A lesson's prerequisite list picks up the prerequisites of whichever lessons were processed before it,
# so rebuilding one lesson later can lengthen it. Keep the old list unless the lesson plan changed.
prereqdir=$(mktemp -d)
for src in "$@"; do
  for bare in $(lesson_dirs "$src"); do
    if test -f "$D/lessons/$bare/.cached/.lesson-prereq.txt.kp"; then
      cp -p "$D/lessons/$bare/.cached/.lesson-prereq.txt.kp" "$prereqdir/$bare.list"
      cp "$D/lessons/$bare/index.adoc" "$prereqdir/$bare.plan"
    fi
  done
done

# The build replaces a lesson's images with renamed copies, so the originals are missing from
# distribution/ and the update below copies them in again. Note what is there now, to remove them after.
imagelists=$(mktemp -d)
for src in "$@"; do
  for bare in $(lesson_dirs "$src"); do
  (cd "$D/lessons/$bare" && find images -type f 2>/dev/null) > "$imagelists/$bare" || true
  done
done

# 1. update the lesson in distribution/ (what phase1 does per lesson), without wiping and re-copying it.
# The starter files each page uses are appended to a lesson-level file as pages are preprocessed, and
# setting the lesson up deletes it because a full build re-preprocesses every page. We only
# re-preprocess the edited one, so carry the file across (an edit that uses a new starter file makes
# collect-specials warn, which sends the edit to a full make).
keepdir=$(mktemp -d)
for src in "$@"; do
  bare=$(basename "${src%/langs/*}")
  # FRESH_LESSONS: wipe and re-copy, so every file in the lesson is stale and gets rebuilt
  case " $FRESH_LESSONS " in *" $bare "*)
    # keep the PDFs a `make book` already built (the edited page's gets refreshed below; the others are
    # unaffected by the edit, and the re-copy would otherwise delete them all)
    top=$PWD
    for dir in $(lesson_dirs "$src"); do
      (cd "$D/lessons/$dir" 2>/dev/null && find . -name '*.pdf' -print0 | while IFS= read -r -d '' f; do
         mkdir -p "$keepdir/pdfs/$dir/${f%/*}" && mv "$f" "$keepdir/pdfs/$dir/$f"; done) || true
      rm -rf "$D/lessons/$dir"
    done
    "$MAKE_DIR"massage-distribution-lesson.sh "$src" "$D/lessons/$bare"
    for dir in $(lesson_dirs "$src"); do
      (cd "$keepdir/pdfs/$dir" 2>/dev/null && find . -name '*.pdf' -print0 | while IFS= read -r -d '' f; do
         test -d "$top/$D/lessons/$dir/${f%/*}" && mv "$f" "$top/$D/lessons/$dir/$f"; done) || true
    done
    continue ;;
  esac
  for f in .page.starterfiles .page.optstarterfiles; do
    test -f "$D/lessons/$bare/.cached/$f" && cp -p "$D/lessons/$bare/.cached/$f" "$keepdir/$bare$f"
  done
  MASSAGE_KEEP=1 "$MAKE_DIR"massage-distribution-lesson.sh "$src" "$D/lessons/$bare"
  for f in .page.starterfiles .page.optstarterfiles; do
    test -f "$keepdir/$bare$f" && cp -p "$keepdir/$bare$f" "$D/lessons/$bare/.cached/$f"
  done
done
rm -rf "$keepdir"
# a re-copied lesson also needs the exercise lists phase1 collects for every lesson
if test -n "$FRESH_LESSONS"; then
  only=
  for src in "$@"; do
    case " $FRESH_LESSONS " in *" $(basename "${src%/langs/*}") "*) only="$only $(lesson_dirs "$src" | tr '\n' ' ')" ;; esac
  done
  ONLY_LESSONS="$only" "$MAKE_DIR"collect-distribution-info.lua
fi

# 1b. pages of a pathway's resources/, front-matter/ or back-matter/: PATHWAY_PAGES is
# "<source>:<course>,<course>..." per page. Copy the source into each course's pages/ and solution-pages/
# the way massage-course.sh does (a solution-pages/ file in the source overrides the page there).
pwdist=()
for spec in $PATHWAY_PAGES; do
  rel=${spec%%:*}; rest=${rel#pathways/}; pw=${rest%%/*}
  langsdir=pathways/$pw/langs/$NATLANG; r2=${rel#"$langsdir"/}; sub=${r2%%/*}; page=${r2#*/pages/}
  solsrc=$langsdir/$sub/solution-pages/$page; test -f "$solsrc" || solsrc=$rel
  IFS=, read -r -a courses <<< "${spec#*:}"
  for t in "${courses[@]}"; do
    cp "$rel" "$D/courses/$t/$sub/pages/$page"
    cp "$solsrc" "$D/courses/$t/$sub/solution-pages/$page"
    pwdist+=("$D/courses/$t/$sub/pages/$page" "$D/courses/$t/$sub/solution-pages/$page")
  done
done

# 2. fresh batch-file lists, naming only the stale adocs of those lessons
for v in SETUP_PATHWAYINDEPENDENT SETUP_WORKBOOKPAGE SETUP_LESSONPLAN SETUP_PATHWAYRESOURCE \
         SETUP_PATHWAYNARRATIVE SETUP_PATHWAYINDEPENDENT_PDF SETUP_WORKBOOKPAGE_PDF \
         SETUP_LESSONPLAN_PDF SETUP_PATHWAYRESOURCE_PDF SETUP_CONTRACTS_PDF; do
  echo 'return {' > "${!v}"
done
rm -f "$MAKE_ERR_LOG" "$ADOC_INPUT" "$PUPPETEER_INPUT"

all_adocs=() lp_adocs=()
for src in "$@"; do
  for bare in $(lesson_dirs "$src"); do
  dir=$D/lessons/$bare
  echo "$bare" >> "$lessons_txt"
  for f in "$dir"/*/*/*/*.adoc "$dir"/*/*/*.adoc "$dir"/*/*.adoc; do
    test -f "$f" && all_adocs+=("$f")
  done
  test -f "$dir/index.adoc" && lp_adocs+=("$dir/index.adoc")
  done
done
# an adoc is stale when its generated .asc is missing or older (what collect-stale-adocs.lua checks)
add_stale() { # setup-file, adoc...
  local setup=$1 f a b; shift
  for f in "$@"; do
    b=${f##*/}; a="${f%/*}/.cached/.${b%.adoc}.asc"
    if test ! -f "$a" || test "$f" -nt "$a"; then printf '"%s",
' "$f" >> "$setup"; fi
  done
}
add_stale "$SETUP_WORKBOOKPAGE" "${all_adocs[@]}"
add_stale "$SETUP_LESSONPLAN" "${lp_adocs[@]}"
test ${#pwdist[@]} -gt 0 && add_stale "$SETUP_PATHWAYRESOURCE" "${pwdist[@]}"
# Pages whose PDF already exists (a `make book` built it) get it refreshed too, so it doesn't go stale
# behind the html; fast-rebuild.sh runs that after the html is done. Pages with no PDF are left alone.
add_stale_pdf() { # setup-file, adoc...
  local f; for f in "${@:2}"; do test -f "${f%.adoc}.pdf" && add_stale "$1" "$f"; done
  return 0
}
add_stale_pdf "$SETUP_WORKBOOKPAGE_PDF" "${all_adocs[@]}"
add_stale_pdf "$SETUP_LESSONPLAN_PDF" "${lp_adocs[@]}"
test ${#pwdist[@]} -gt 0 && add_stale_pdf "$SETUP_PATHWAYRESOURCE_PDF" "${pwdist[@]}"
for v in SETUP_PATHWAYINDEPENDENT SETUP_WORKBOOKPAGE SETUP_LESSONPLAN SETUP_PATHWAYRESOURCE \
         SETUP_PATHWAYNARRATIVE SETUP_PATHWAYINDEPENDENT_PDF SETUP_WORKBOOKPAGE_PDF \
         SETUP_LESSONPLAN_PDF SETUP_PATHWAYRESOURCE_PDF SETUP_CONTRACTS_PDF; do
  echo '}' >> "${!v}"
done

# 3. preprocess, convert, collect info, postprocess -- only what is stale
BOOK=yes "$MAKE_DIR"do-setup.lua  # BOOK only makes it also write the PDF job list ($PUPPETEER_INPUT)
if test -s "$ADOCABLES_INPUT"; then "$PROGDIR"/adocables-preproc.rkt "$ADOCABLES_INPUT"; fi
if test -s "$ADOC_INPUT"; then "$MAKE_DIR"run-asciidoctor.sh; fi
LESSONS_LIST_FILE="$lessons_txt" "$MAKE_DIR"collect-specials.lua 1/1
"$MAKE_DIR"do-postproc.lua 1/1
rm -f "$lessons_txt"

for src in "$@"; do
  for bare in $(lesson_dirs "$src"); do
  for sub in pages solution-pages; do
    for saved in "$titledir/$bare/$sub"/*.titletxt; do
      test -f "$saved" || continue
      page=${saved##*/}; page=${page%.titletxt}
      line=$(title_line "$D/lessons/$bare/pages/$page.adoc") || true
      if test -n "$line" && test "$line" = "$(cat "$titledir/$bare/$sub/$page.line")" &&
         test -f "$D/lessons/$bare/$sub/.cached/.$page.titletxt"; then
        cp "$saved" "$D/lessons/$bare/$sub/.cached/.$page.titletxt"
      fi
    done
  done
  done
done
rm -rf "$titledir"
for src in "$@"; do
  for bare in $(lesson_dirs "$src"); do
    if test -f "$prereqdir/$bare.list" && cmp -s "$prereqdir/$bare.plan" "$D/lessons/$bare/index.adoc"; then
      cp "$prereqdir/$bare.list" "$D/lessons/$bare/.cached/.lesson-prereq.txt.kp"
    fi
  done
done
rm -rf "$prereqdir"

# a page rebuild leaves trailing whitespace on cached titles that a full make strips; match make so a
# later full make (and the dependency graph it writes) sees the same titles
for src in "$@"; do
  for bare in $(lesson_dirs "$src"); do
  find "$D/lessons/$bare/.cached" "$D/lessons/$bare/pages/.cached" -type f -name '*.titletxt' -exec perl -pi -e 's/[ \t]+$//' {} + 2>/dev/null
  done
done

# remove the original images that the update copied back (see above)
for src in "$@"; do
  for bare in $(lesson_dirs "$src"); do
  case " $FRESH_LESSONS " in *" $bare "*) continue ;; esac
  (cd "$D/lessons/$bare" && find images -type f 2>/dev/null) | grep -vxFf "$imagelists/$bare" |
    while IFS= read -r img; do
      test -n "$(find "$src/images" -type f -name "${img##*/}" -print -quit 2>/dev/null)" && rm -f "$D/lessons/$bare/$img"
    done || true
  done
done
rm -rf "$imagelists"

# 4. a changed title or other lesson info means other files (the lesson plan, lib/dependency-graph.js)
# are stale too
if test "$digest_before" != "$(graph_inputs_digest "$@" | cksum)"; then
  echo "fast path: this edit changed a title or other lesson info" >&2
  exit 5
fi
