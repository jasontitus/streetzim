#!/usr/bin/env python3
"""Prove a derived ZIM differs from its source only as the recipe intended.

    python3 cloud/verify_derived.py SRC.zim DST.zim [--expect-dropped PREFIX ...]

Checks, with python-libzim (an independent reader from cloud/zimfmt.py):
  * Archive.check() and the MD5 trailer
  * every source entry not under an expected-dropped prefix is present in DST
    with byte-identical content (except the files the derive rewrites)
  * every entry under an expected-dropped prefix is absent
  * main page resolves, fulltext + title indexes present, a search runs
"""
from __future__ import annotations

import argparse
import os
import shutil
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

REWRITTEN = {"map-config.json", "streetzim-meta.json", "wiki-geo-index.json"}


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("src"); ap.add_argument("dst")
    ap.add_argument("--expect-dropped", nargs="*", default=[], metavar="PREFIX")
    ap.add_argument("--query", default="bridge")
    ap.add_argument("--expect-stripped-addresses", action="store_true",
                    help="search-data leaves may differ, but only by losing address records")
    a = ap.parse_args()
    from libzim.reader import Archive
    from libzim.search import Query, Searcher
    from libzim.suggestion import SuggestionSearcher
    from cloud.zimfmt import verify_checksum
    src, dst = Archive(a.src), Archive(a.dst)
    ok = True
    def rep(name, cond, extra=""):
        nonlocal ok
        ok &= bool(cond)
        print(f"  {'OK  ' if cond else 'FAIL'} {name} {extra}")
    rep("Archive.check()", dst.check())
    rep("md5 trailer", verify_checksum(a.dst))
    rep("main page", dst.has_main_entry and (dst.main_entry.get_redirect_entry().path
        if dst.main_entry.is_redirect else dst.main_entry.path) == "index.html")
    rep("fulltext index", dst.has_fulltext_index)
    rep("title index", dst.has_title_index)
    same = diff = missing = dropped = present = 0
    for i in range(src.entry_count):
        e = src._get_entry_by_id(i)
        p = e.path
        if any(p.startswith(pre) for pre in a.expect_dropped):
            dropped += 1
            if dst.has_entry_by_path(p):
                present += 1
            continue
        if not dst.has_entry_by_path(p):
            missing += 1
            if missing <= 5: print("    missing:", p)
            continue
        if e.is_redirect:
            continue
        if p in REWRITTEN:
            continue
        if a.expect_stripped_addresses and p.startswith("search-data/"):
            if p == "search-data/manifest.json":
                continue
            import json
            try:
                sa = json.loads(bytes(e.get_item().content))
                da = json.loads(bytes(dst.get_entry_by_path(p).get_item().content))
            except Exception:  # noqa: BLE001
                diff += 1; print("    unparsable:", p); continue
            def _t(rec): return rec.get("t") or rec.get("type")
            want = [r_ for r_ in sa if _t(r_) != "addr"]
            if da == want:
                same += 1
            else:
                diff += 1
                if diff <= 5: print("    leaf not (source minus addresses):", p)
            continue
        if bytes(e.get_item().content) == bytes(dst.get_entry_by_path(p).get_item().content):
            same += 1
        else:
            diff += 1
            if diff <= 5: print("    differs:", p)
    rep("kept entries identical" + (" (search leaves: source minus addresses)" if a.expect_stripped_addresses else ""),
        diff == 0 and missing == 0, f"({same} identical, {diff} differ, {missing} missing)")
    rep("dropped entries absent", present == 0, f"({dropped} expected dropped, {present} still present)")
    for k in ("Title", "Name", "Counter"):
        try:
            print(f"       {k} = {dst.get_metadata(k)[:90]!r}")
        except RuntimeError:          # the source may not have it either
            print(f"       {k} = (none)")
    print(f"       uuid {'changed' if src.uuid != dst.uuid else 'PRESERVED'}: {dst.uuid}")
    try:
        s = Searcher(dst).search(Query().set_query(a.query))
        n = s.getEstimatedMatches()
        rep(f"fulltext search {a.query!r}", n >= 0, f"({n} matches)")
        g = SuggestionSearcher(dst).suggest(a.query[:3].title())
        rep("title suggestions", True, f"({g.getEstimatedMatches()} matches)")
    except Exception as ex:  # noqa: BLE001
        rep("search", False, str(ex))
    # Second, independent reader: a zimcheck (zimru's, preferred: ZIMCHECK_BIN,
    # then ../zimru, then PATH, where libzim's zim-tools may answer). Two
    # implementations agreeing on the file is the real defence against a
    # format detail this tool got subtly wrong. The source is checked too:
    # a derived file fails only on what the source does not (a streetzim
    # source fails libzim's zimcheck on its search pages' links, for one).
    zimcheck = os.environ.get("ZIMCHECK_BIN") or next(
        (p for p in (str(Path(__file__).resolve().parent.parent.parent / "zimru/target/release/zimcheck"),)
         if os.path.exists(p)), None) or shutil.which("zimcheck")
    if zimcheck:            # it prints links percent-decoded: not always UTF-8
        res = subprocess.run([zimcheck, "-A", a.dst], capture_output=True, encoding="utf-8", errors="replace", timeout=3600)
        last = (res.stdout.strip().splitlines() or [""])[-1][:100]
        if res.returncode == 0:
            rep(f"zimcheck -A ({zimcheck})", True, last)
        else:
            sres = subprocess.run([zimcheck, "-A", a.src], capture_output=True, encoding="utf-8", errors="replace", timeout=3600)
            new = _zimcheck_findings(res.stdout) - _zimcheck_findings(sres.stdout)
            rep(f"zimcheck -A ({zimcheck}): nothing the source does not have", sres.returncode != 0 and not new,
                f"source rc={sres.returncode}; new: {sorted(new)[:3]}" if new or sres.returncode == 0 else last)
    else:
        print("  skip zimcheck (no binary; set ZIMCHECK_BIN or build ../zimru)")
    print("PASS" if ok else "FAIL")
    return 0 if ok else 1


def _zimcheck_findings(out: str) -> set[str]:
    """The kinds of problem zimcheck reports: its "[ERROR] ..." and
    "[WARNING] ..." headlines, numbers and what follows a colon left out,
    so a derived file's findings compare with its source's (fewer entries,
    the same kinds of problem). The lines listing entries are skipped."""
    import re
    keep = set()
    for line in out.splitlines():
        line = line.strip()
        if not line.startswith("[") or line.startswith("[INFO]"):
            continue
        keep.add(re.sub(r"\d+", "N", re.split(r"[:'\"]", line, maxsplit=1)[0]).strip())
    return keep


if __name__ == "__main__":
    sys.exit(main())
