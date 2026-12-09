#!/usr/bin/env python3
"""
pdf-overlay.py  OLD_DIST_DIR  NEW_DIST_DIR  [--pdf FILE] [--out DIR]
                [--only FOLDER ...] [--threshold N] [--dpi N] [--jobs N]
                [--font TTF]

Compares every PDF found in both distribution trees (matched by relative path)
page by page. For each page that differs by more than --threshold pixels, it
writes an overlay PNG of the old and new renderings:

  red   = ink only in the OLD pdf
  blue  = ink only in the NEW pdf
  black = ink in both (same position)
  white = no ink in either

Each overlay has a header giving its number of differing pixels, the PDF's
path and the page number. Overlay files are named
overlay-<path with / replaced by _>-p<N>.png and are overwritten on re-runs.

With --pdf FILE, all overlays are also collected into ONE PDF, sorted from
most to least different. Pages at or below --threshold are left out entirely.

Options:
  --pdf FILE      write a single PDF of all overlays, most-different first
                  (individual PNGs are then kept only if --out is also given)
  --out DIR       write the individual overlay PNGs here (default, when --pdf
                  is not given: ./pdf-overlays)
  --only FOLDER   only compare PDFs inside a folder with this name, e.g.
                  --only solution-pages; may be repeated (default: all PDFs)
  --threshold N   ignore pages with N or fewer differing pixels (default: 0)
  --dpi N         rasterization resolution (default: 150)
  --jobs N, -j N  PDFs to process in parallel (default: number of CPUs)
  --font TTF      font file for the page headers (default: first of a few
                  common system fonts that exists)

Requires pdftoppm and pdfunite (poppler) and ImageMagick's `magick`.
Pages with no counterpart in the other tree, and comparisons that fail, are
reported but get no overlay.
"""

import argparse
import concurrent.futures
import os
import subprocess
import shutil
import tempfile
from pathlib import Path

FONT_CANDIDATES = [
    "/System/Library/Fonts/Helvetica.ttc",
    "/System/Library/Fonts/Supplemental/Arial.ttf",
    "/Library/Fonts/Arial.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    "/usr/share/fonts/dejavu/DejaVuSans.ttf",
    "/usr/share/fonts/TTF/DejaVuSans.ttf",
]


def find_font(requested):
    if requested:
        return requested
    for f in FONT_CANDIDATES:
        if os.path.exists(f):
            return f
    return None


def find_pdfs(root, only=None):
    root = Path(root)
    return {
        p.relative_to(root): p
        for p in root.rglob("*.pdf")
        if not only or set(only) & set(p.relative_to(root).parts[:-1])
    }


def run(cmd):
    subprocess.run(cmd, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)


def rasterize(pdf, dpi, out_dir):
    run(["pdftoppm", "-png", "-r", str(dpi), str(pdf), str(Path(out_dir) / "page")])
    return sorted(Path(out_dir).glob("page-*.png"))


def count_differing_pixels(img_a, img_b):
    """Number of differing pixels per ImageMagick's AE metric, or -1 on failure."""
    r = subprocess.run(["magick", "compare", "-metric", "AE", str(img_a), str(img_b), "null:"],
                       stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                       universal_newlines=True)
    try:
        # newer ImageMagick prints "60110 (0.257151)": take the leading count
        return int(float(r.stderr.split()[0]))
    except (ValueError, IndexError):
        return -1


def make_overlay(old_png, new_png, dest, tmp, dpi, font, line1, line2):
    """old-only ink -> red, new-only ink -> blue, both -> black, neither -> white."""
    og, ng, g = tmp / "og.png", tmp / "ng.png", tmp / "g.png"
    run(["magick", str(old_png), "-colorspace", "Gray", str(og)])
    run(["magick", str(new_png), "-colorspace", "Gray", str(ng)])
    # green = darker of the two, so ink in either image kills green
    run(["magick", str(og), str(ng), "-compose", "Darken", "-composite", str(g)])
    # R = new, G = darker-of-both, B = old
    run(["magick", str(ng), str(g), str(og), "-channel", "RGB", "-combine", str(dest)])
    # white header strip: pixel count on line 1, pdf path on line 2
    run(["magick", str(dest), "-font", font, "-gravity", "North", "-background", "white",
         "-splice", "0x%d" % int(dpi * 0.6), "-fill", "black",
         "-pointsize", str(int(dpi * 0.19)), "-annotate", "+0+%d" % int(dpi * 0.04), line1,
         "-pointsize", str(max(8, int(dpi * 0.095))), "-annotate", "+0+%d" % int(dpi * 0.33), line2,
         str(dest)])


def process_pdf(rel, old_pdf, new_pdf, dpi, threshold, out_dir, font):
    """Returns a list of (page_number, count_or_-1, message_or_overlay_path)
    for pages that differ."""
    results = []
    with tempfile.TemporaryDirectory() as t_old, \
         tempfile.TemporaryDirectory() as t_new, \
         tempfile.TemporaryDirectory() as t_tmp:
        try:
            old_pages = rasterize(old_pdf, dpi, t_old)
            new_pages = rasterize(new_pdf, dpi, t_new)
        except subprocess.CalledProcessError as e:
            return [(0, -1, "ERROR rasterizing: %s" % e)]

        for i in range(max(len(old_pages), len(new_pages))):
            if i >= len(old_pages):
                results.append((i + 1, -1, "page only in NEW"))
                continue
            if i >= len(new_pages):
                results.append((i + 1, -1, "page only in OLD"))
                continue
            count = count_differing_pixels(old_pages[i], new_pages[i])
            if count < 0:
                results.append((i + 1, -1, "could not compare (different page size?)"))
            elif count > threshold:
                dest = out_dir / ("overlay-%s-p%d.png" % (str(rel).replace("/", "_"), i + 1))
                try:
                    make_overlay(old_pages[i], new_pages[i], dest, Path(t_tmp), dpi, font,
                                 "{:,} pixels differ   (page {} of {})".format(
                                     count, i + 1, max(len(old_pages), len(new_pages))),
                                 str(rel))
                except subprocess.CalledProcessError as e:
                    results.append((i + 1, -1, "ERROR making overlay: %s" % e))
                    continue
                results.append((i + 1, count, str(dest)))
    return results


def _job(args):
    return process_pdf(*args)


def build_pdf(entries, dpi, dest_pdf, jobs, tmp_dir):
    """entries: list of (count, rel, page, png_path). One page per entry,
    most-different first. Built in chunks (to bound memory), then joined."""
    entries = sorted(entries, key=lambda e: (-e[0], str(e[1]), e[2]))
    CHUNK = 40
    chunks = [entries[i:i + CHUNK] for i in range(0, len(entries), CHUNK)]
    chunk_pdfs = [tmp_dir / ("chunk-%05d.pdf" % k) for k in range(len(chunks))]

    def make_chunk(k):
        run(["magick"] + [str(e[3]) for e in chunks[k]] +
            ["-units", "PixelsPerInch", "-density", str(dpi), str(chunk_pdfs[k])])

    with concurrent.futures.ThreadPoolExecutor(max_workers=jobs) as ex:
        list(ex.map(make_chunk, range(len(chunks))))
    dest_pdf = Path(dest_pdf)
    dest_pdf.parent.mkdir(parents=True, exist_ok=True)
    if len(chunk_pdfs) == 1:
        shutil.copyfile(str(chunk_pdfs[0]), str(dest_pdf))
    else:
        run(["pdfunite"] + [str(c) for c in chunk_pdfs] + [str(dest_pdf)])


def main():
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("old_dir")
    ap.add_argument("new_dir")
    ap.add_argument("--pdf", metavar="FILE")
    ap.add_argument("--out")
    ap.add_argument("--font", metavar="TTF")
    ap.add_argument("--only", action="append", metavar="FOLDER")
    ap.add_argument("--threshold", type=int, default=0)
    ap.add_argument("--dpi", type=int, default=150)
    ap.add_argument("--jobs", "-j", type=int, default=os.cpu_count() or 1)
    args = ap.parse_args()

    font = find_font(args.font)
    if not font:
        ap.error("no font found for the page headers; pass --font /path/to/font.ttf")

    old_pdfs = find_pdfs(args.old_dir, args.only)
    new_pdfs = find_pdfs(args.new_dir, args.only)
    common = sorted(old_pdfs.keys() & new_pdfs.keys())
    only_old = sorted(old_pdfs.keys() - new_pdfs.keys())
    only_new = sorted(new_pdfs.keys() - old_pdfs.keys())

    # Individual PNGs are kept in --out; with --pdf and no --out they live in a
    # temp dir that is removed at the end.
    scratch = Path(tempfile.mkdtemp(prefix="pdf-overlay-"))
    try:
        keep_pngs = bool(args.out) or not args.pdf
        out_dir = Path(args.out or "pdf-overlays") if keep_pngs else scratch / "png"
        out_dir.mkdir(parents=True, exist_ok=True)

        print("PDFs in both: %d  |  only in old: %d  |  only in new: %d"
              % (len(common), len(only_old), len(only_new)))
        for p in only_old:
            print("  REMOVED: %s" % p)
        for p in only_new:
            print("  ADDED:   %s" % p)
        print()

        jobs = [(rel, old_pdfs[rel], new_pdfs[rel], args.dpi, args.threshold, out_dir, font)
                for rel in common]
        changed = 0
        entries = []
        with concurrent.futures.ThreadPoolExecutor(max_workers=args.jobs) as ex:
            for rel, diffs in zip(common, ex.map(_job, jobs)):
                if not diffs:
                    print("ok       %s" % rel)
                    continue
                changed += 1
                print("CHANGED  %s" % rel)
                for page, count, msg in diffs:
                    if count < 0:
                        print("  page %d: %s" % (page, msg))
                    else:
                        where = "  -> %s" % msg if keep_pngs else ""
                        print("  page %d: {:,} pixels differ%s".format(count) % (page, where))
                        entries.append((count, rel, page, msg))

        print()
        print("%d PDFs compared - %d changed, %d identical"
              % (len(common), changed, len(common) - changed))
        if keep_pngs and entries:
            print("Overlays written to: %s" % out_dir.resolve())
        if args.pdf:
            if entries:
                build_pdf(entries, args.dpi, args.pdf, args.jobs, scratch)
                print("%d pages (most different first) written to: %s"
                      % (len(entries), Path(args.pdf).resolve()))
            else:
                print("No pages above the threshold; no PDF written.")
    finally:
        shutil.rmtree(str(scratch), ignore_errors=True)


if __name__ == "__main__":
    main()
