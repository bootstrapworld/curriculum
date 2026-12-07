#!/usr/bin/env python3
"""
pdf-diff.py  OLD_DIST_DIR  NEW_DIST_DIR  [--out DIFF_DIR] [--threshold N] [--dpi N] [--jobs N]
             [--only FOLDER ...]

Compares every PDF found in both trees (matched by relative path). Use --only
to restrict the comparison to PDFs inside a folder of a given name.
A page is "ok" only if no more than --threshold pixels differ (default 0:
any differing pixel is reported) at the chosen --dpi.
For each differing page, saves a red-highlighted diff image to DIFF_DIR.

Options:
  --out DIR       where to write diff images (default: ./pdf-diffs)
  --threshold N   ignore pages with N or fewer differing pixels (default: 0,
                  i.e. report any difference)
  --only FOLDER   only compare PDFs inside a folder with this name, e.g.
                  --only solution-pages or --only pages; may be repeated
                  (default: compare all PDFs)
  --dpi N         rasterization resolution (default: 150)
  --no-images     report only; don't save diff images
  --jobs N, -j N  PDFs to compare in parallel (default: number of CPUs)
"""

import argparse
import concurrent.futures
import os
import subprocess
import sys
import tempfile
from pathlib import Path


def find_pdfs(root, only=None):
    """Map relative path -> path for PDFs under root.

    If `only` is given, keep just the PDFs having one of those folder names
    somewhere in their path.
    """
    root = Path(root)
    return {
        p.relative_to(root): p
        for p in root.rglob("*.pdf")
        if not only or set(only) & set(p.relative_to(root).parts[:-1])
    }


def rasterize(pdf_path, dpi, out_dir):
    """Convert PDF to PNG pages via pdftoppm. Returns sorted list of image paths."""
    prefix = Path(out_dir) / "page"
    subprocess.run(
        ["pdftoppm", "-png", "-r", str(dpi), str(pdf_path), str(prefix)],
        check=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    return sorted(Path(out_dir).glob("page-*.png"))


def compare_images(img_a, img_b, diff_path):
    """
    Use ImageMagick compare to count differing pixels.
    Returns (n_pixels_different, metric_value).
    diff_path: where to write the highlighted diff image (or None).
    """
    cmd = ["magick", "compare", "-metric", "AE"]
    if diff_path:
        cmd += [str(img_a), str(img_b), str(diff_path)]
    else:
        cmd += [str(img_a), str(img_b), "null:"]

    result = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                            universal_newlines=True)
    # AE metric prints pixel count on stderr
    # newer ImageMagick prints "60110 (0.257151)": take the leading pixel count
    try:
        count = int(float(result.stderr.split()[0]))
    except (ValueError, IndexError):
        count = -1
    return count


def compare_pdfs(rel_path, old_pdf, new_pdf, dpi, out_dir, threshold, save_images):
    with tempfile.TemporaryDirectory() as old_tmp, \
         tempfile.TemporaryDirectory() as new_tmp:

        try:
            old_pages = rasterize(old_pdf, dpi, old_tmp)
            new_pages = rasterize(new_pdf, dpi, new_tmp)
        except subprocess.CalledProcessError as e:
            return [(0, -1, f"ERROR rasterizing: {e}")]

        n_pages = max(len(old_pages), len(new_pages))
        diffs = []

        for i in range(n_pages):
            if i >= len(old_pages):
                diffs.append((i + 1, -1, "page only in NEW"))
                continue
            if i >= len(new_pages):
                diffs.append((i + 1, -1, "page only in OLD"))
                continue

            diff_img = None
            if save_images:
                safe = str(rel_path).replace("/", "_").replace("\\", "_")
                diff_img = out_dir / f"{safe}-p{i+1}.png"

            count = compare_images(old_pages[i], new_pages[i], diff_img)

            if count < 0:
                diffs.append((i + 1, -1, "could not compare (different page size?)"))
            elif count > threshold:
                diffs.append((i + 1, count, str(diff_img) if diff_img else ""))

        return diffs


def _compare_job(job):
    # module-level so it can be pickled for the process pool
    return compare_pdfs(*job)


def main():
    parser = argparse.ArgumentParser(description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("old_dir")
    parser.add_argument("new_dir")
    parser.add_argument("--out", default="pdf-diffs")
    parser.add_argument("--threshold", type=int, default=0,
                        help="ignore pages with this many differing pixels or fewer (default: 0)")
    parser.add_argument("--only", action="append", metavar="FOLDER",
                        help="only compare PDFs inside a folder with this name "
                             "(repeatable; default: all PDFs)")
    parser.add_argument("--dpi", type=int, default=150)
    parser.add_argument("--jobs", "-j", type=int, default=os.cpu_count() or 1,
                        help="PDFs to compare in parallel (default: number of CPUs)")
    parser.add_argument("--no-images", action="store_true",
                        help="report only; don't write diff images")
    args = parser.parse_args()

    old_pdfs = find_pdfs(args.old_dir, args.only)
    new_pdfs = find_pdfs(args.new_dir, args.only)

    common = sorted(old_pdfs.keys() & new_pdfs.keys())
    only_old = sorted(old_pdfs.keys() - new_pdfs.keys())
    only_new = sorted(new_pdfs.keys() - old_pdfs.keys())

    out_dir = Path(args.out)
    if not args.no_images:
        out_dir.mkdir(parents=True, exist_ok=True)

    print(f"PDFs in both: {len(common)}  |  only in old: {len(only_old)}  |  only in new: {len(only_new)}")
    if only_old:
        for p in only_old:
            print(f"  REMOVED: {p}")
    if only_new:
        for p in only_new:
            print(f"  ADDED:   {p}")
    print()

    jobs = [(rel, old_pdfs[rel], new_pdfs[rel], args.dpi, out_dir, args.threshold, not args.no_images)
            for rel in common]
    changed = 0
    # Each PDF is rasterized and compared independently (pdftoppm / magick subprocesses), so run them
    # in parallel; map() yields results in order, so the report reads the same as a serial run.
    if args.jobs > 1 and len(jobs) > 1:
        executor = concurrent.futures.ProcessPoolExecutor(max_workers=args.jobs)
        results = executor.map(_compare_job, jobs)
    else:
        executor = None
        results = map(_compare_job, jobs)
    for rel, diffs in zip(common, results):
        if diffs:
            changed += 1
            print(f"CHANGED  {rel}")
            for page_num, count, diff_path in diffs:
                if count == -1:
                    print(f"  page {page_num}: {diff_path}" if page_num else f"  {diff_path}")
                else:
                    extra = f"  -> {diff_path}" if diff_path else ""
                    print(f"  page {page_num}: {count:,} pixels differ{extra}")
        else:
            print(f"ok       {rel}")

    print()
    print(f"{len(common)} PDFs compared - {changed} changed, {len(common)-changed} identical")
    if not args.no_images and changed:
        print(f"Diff images written to: {out_dir.resolve()}")
    if executor:
        executor.shutdown()


if __name__ == "__main__":
    main()
