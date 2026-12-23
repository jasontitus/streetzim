#!/usr/bin/env python3
"""Pre-upload validator for streetzim ZIMs.

Wire this into the rollout script before ``ia upload``: a non-zero exit
blocks the upload. Every check lists its severity (``error`` / ``warn`` /
``info``) and a short diagnostic — the output is designed to be
searchable if something fails in CI logs.

Usage:
  python3 cloud/validate_zim.py osm-japan-2026-04-23.zim
  python3 cloud/validate_zim.py --json osm-japan-*.zim

Gates we enforce:

  Structural (hard fail = no upload):
  - ZIM file opens via libzim
  - Title + Description + Language metadata present
  - Illustration present (Kiwix library shows a placeholder otherwise)
  - Main entry resolves to a content entry (not a dangling redirect)
  - Xapian full-text index: if ``_ftindex:yes`` tag, run a real query
  - Kiwix's own search opens what it finds: sampled title suggestions and
    full-text hits are entries of the ZIM (kiwix_search_links)

  Content consistency (warn if missing, fail if declared-and-missing):
  - map-config.json declares ``hasSatellite`` → at least one satellite
    tile is present and non-empty; z0 baseline plus a sample deeper zoom
  - ``hasTerrain`` → sample a terrain tile
  - ``hasRouting`` → routing graph parses (any supported layout); sample
    routes succeed or fail-as-unreachable (not corrupt)
  - ``hasWikidata`` → manifest + a sample chunk parse

  Regression gates (the ones we've been burned by):
  - No search-data/*.json chunk > 50 MB (350 MB on Japan crashed Kiwix
    Desktop 'find'). Covers any region with CJK/Cyrillic/Arabic content.
  - No routing-data entry uncompressed > 500 MB (fzstd per-cluster
    ceiling on the PWA).
  - If spatial routing layout: SZCI index parses, every SZRC cell
    listed in the manifest is present.

  Informational (never blocks):
  - Entry count by namespace (tiles, search-data, satellite, terrain,
    wikidata, routing-data).
  - Graph stats (nodes, edges, cell count if spatial).
"""

from __future__ import annotations

import argparse
import functools
import itertools
import json
import math
import os
import re
import sys
import time
from pathlib import Path
from typing import Any


ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))


# Thresholds — tweak here, not in individual checks.
# Hard fail at 200 MB (Japan's 350 MB __ chunk crashed Kiwix Desktop
# outright); warn above 50 MB (SV's "sa" chunk is 116 MB due to Santa/
# San/Silicon density — possible sluggishness, unconfirmed crash).
SEARCH_CHUNK_WARN_MB = 50
SEARCH_CHUNK_FAIL_MB = 200
# Character-split layout (docs/search-prefix-locality.md): a name query reads
# one tier-c/tier-p leaf, so those must stay small. Street and address leaves
# are exempt — characters cannot divide a million "Carrera 7"s, and they are
# read only for digit queries; the hash split keeps them under the 200 MB bar.
SEARCH_LEAF_FAIL_MB = 16
# The manifest is fetched and parsed before any search can run.
# Overridable like TERRAIN_STRIPE_TOLERATE: a region whose manifest is
# legitimately large can be shipped with SEARCH_MANIFEST_FAIL_MB=<n> after
# a human decides the load cost is acceptable. united-states sits at
# 4.51 MB and this hard 4 MB rule had silently blocked its uploads since
# at least 2026-09-16 -- the live map was still 2026-05-02.
SEARCH_MANIFEST_FAIL_MB = int(os.environ.get("SEARCH_MANIFEST_FAIL_MB", "4") or 4)
# places.html fetches category-index/place.json whole on load to name the
# nearest city. china ships 109 MB (its browser gate fails on it) and europe
# 480 MB, against a 7.7 MB median — so an unsharded category file that big
# must not ship again.
CATEGORY_FILE_WARN_MB = 16
CATEGORY_FILE_FAIL_MB = 48
MAX_ROUTING_ENTRY_MB = 500

# Tile coverage thresholds — we don't know a region's land fraction a
# priori (Japan is 7.5% of its bbox, Europe is 60%+), so absolute
# coverage thresholds misfire across regions. We instead gate on failure
# patterns we've actually hit:
#
#   1. A zoom is declared by map-config but has ZERO tiles              → fail
#   2. A deep-zoom has <5% of expected tiles                             → fail
#      (catches tilemaker / satellite-downloader bailing silently)
#   3. A zoom's coverage is <10% of the same kind at zoom-1              → fail
#      (a "cliff drop" means whatever stage produced that zoom crashed)
#   4. Coarse zooms (z0-z8) missing any expected tile                    → fail
#      (every such cell touches SOME land or coast — no ocean-only
#      short-circuit at z0-8 for any reasonable region)
#   5. ANY terrain tile ≤ BLANK_BYTES is the VRT-race blank-tile bug
#      (`project_terrain_blank_tile_bug.md`) — a fully-zero elevation
#      256×256 tile compresses to ~44 B. These render as gaps the user
#      sees. Happened on Iran despite the build-time audit (which is
#      scoped to z ≥ 10 for legitimate-partial reasons; post-build
#      validation has no such constraint).
ZERO_COVERAGE_FAIL = 0.05       # < 5% → build is broken
PARENT_DROP_FAIL = 0.10         # child < 10% of parent ratio → cliff
COARSE_ZOOM_CUTOFF = 8          # at or below this, expect full coverage
BLANK_TILE_BYTES = 500          # any tile ≤ this at deep zoom is fishy
MAX_TILE_ZOOM = 30              # no slippy-map tile is deeper


class Result:
    """One check's outcome. Collected in a list by ``validate``."""
    __slots__ = ("name", "severity", "status", "detail")
    def __init__(self, name: str, severity: str, status: str, detail: str):
        self.name = name
        self.severity = severity  # 'error' | 'warn' | 'info'
        self.status = status       # 'pass' | 'fail' | 'skip'
        self.detail = detail

    def to_dict(self) -> dict:
        return {"name": self.name, "severity": self.severity,
                "status": self.status, "detail": self.detail}


def _check(name: str, severity: str, fn, *args, **kwargs) -> Result:
    """Run a predicate; return pass/fail/skip with a short detail line.
    Exceptions convert to fail (so one bad check can't mask others).

    The predicate can return either a detail string (treated as pass),
    a tuple ``('pass'|'fail'|'skip', detail)``, or raise.
    """
    t0 = time.time()
    try:
        rv = fn(*args, **kwargs)
    except Exception as exc:
        return Result(name, severity, "fail",
                      f"{type(exc).__name__}: {exc}")
    elapsed = (time.time() - t0) * 1000

    if isinstance(rv, tuple):
        status, detail = rv
    else:
        status, detail = "pass", rv
    return Result(name, severity, status, f"{detail} ({elapsed:.1f} ms)")


# ---- Individual check implementations -----------------------------------


def _first_with_prefix(arc, prefix: str) -> int:
    """The id of the first content entry whose path is >= ``prefix`` (the
    entries are in path order)."""
    lo, hi = 0, arc.entry_count
    while lo < hi:
        mid = (lo + hi) // 2
        if arc._get_entry_by_id(mid).path < prefix:  # pyright: ignore[reportPrivateUsage]
            lo = mid + 1
        else:
            hi = mid
    return lo


def _items_with_prefix(arc, prefix: str):
    """The entries under ``prefix``, in path order, redirects left out. Only
    those are visited: a country-size map has 35 million entries, and a dozen
    checks each want one folder of them."""
    for i in range(_first_with_prefix(arc, prefix), arc.entry_count):
        e = arc._get_entry_by_id(i)
        if not e.path.startswith(prefix):
            return
        if not e.is_redirect:
            yield e


def _chk_opens(arc) -> str:
    return f"entries={arc.entry_count}"


def _chk_metadata(arc) -> tuple[str, str]:
    missing = []
    for k in ("Title", "Description", "Language"):
        try:
            v = arc.get_metadata(k)
            if not v:
                missing.append(k)
        except Exception:
            missing.append(k)
    if missing:
        return ("fail", f"missing required metadata: {missing}")
    return ("pass",
            f"Title={arc.get_metadata('Title')!r}"[:60])


def _chk_illustration(arc) -> tuple[str, str]:
    if not arc.has_illustration():
        return ("fail", "no Illustration_48x48@1 metadata")
    return ("pass", "present")


def _chk_fonts(arc) -> tuple[str, str]:
    """MapLibre needs glyph ranges 0-65535 stepping by 256. Builds ship
    ~768 pbf files total (256 ranges × 3 fontstacks: OpenSans Regular
    /Bold/Italic). A missing range means labels in that codepoint
    band silently don't render. Walk the `fonts/` namespace and
    confirm: at least one fontstack present + every range 0-255 and a
    couple of sparse high-band ranges resolved."""
    fontstacks: set[str] = set()
    ranges_by_stack: dict[str, set[str]] = {}
    total = 0
    for e in _items_with_prefix(arc, "fonts/"):
        p = e.path
        if not p.endswith(".pbf"):
            continue
        total += 1
        parts = p[len("fonts/"):-len(".pbf")].split("/", 1)
        if len(parts) != 2:
            continue
        stack, rng = parts
        fontstacks.add(stack)
        ranges_by_stack.setdefault(stack, set()).add(rng)
    if not fontstacks:
        return ("fail", "no fonts/ glyph entries — labels will be blank")
    # For every present fontstack, every range must exist (build either
    # ships all or none for a given stack — a partial set is a build
    # error). 256 ranges expected per stack.
    bad_stacks = []
    for stack, rngs in ranges_by_stack.items():
        if len(rngs) < 200:
            bad_stacks.append((stack, len(rngs)))
    if bad_stacks:
        return ("fail",
                f"fontstacks with incomplete glyph ranges: "
                f"{[(s, n) for s, n in bad_stacks]}")
    return ("pass",
            f"{total} glyph ranges across {len(fontstacks)} fontstack(s): "
            f"{sorted(fontstacks)}")


def _chk_terrain_edge_stripe(arc, cfg) -> tuple[str, str]:
    """Walk a sample of terrain tiles and flag any with the bbox-edge
    zero-column pattern — the bug that shipped as the Iran 33°N stripe,
    Butte MT vertical band, and the eastern-Iran 65°E stripe (z=4).

    For speed, sample every 50th terrain tile (still ~100 across a
    typical region). The bug is systematic (affects hundreds of tiles
    per region when present), so random-samples detect it reliably."""
    if not cfg.get("hasTerrain"):
        return ("skip", "hasTerrain=False")
    import io, numpy as np
    from PIL import Image
    # Only audit low-zoom tiles (z=0..7). At z=8+ coastal tiles
    # legitimately have ocean-side zero-columns (e.g. a tile straddling
    # a north-south coastline).
    #
    # Even at z<=7, a coastal tile can legitimately have a full zero-
    # column edge (e.g. Japan at 135-180°E — the right 47% is Pacific).
    # To distinguish "ocean off the coast" from "bbox-edge DEM gap",
    # sample the world DEM at the tile's right/left midline: if the
    # VRT says nodata there, the zero-col block is legit ocean. If it
    # returns a real elevation, we've got the bbox-edge bug.
    import math
    vrt_path = ROOT / "terrain_cache" / "dem_sources" / "comprehensive.vrt"
    vrt_src = None
    vrt_nodata = None
    if vrt_path.is_file():
        try:
            import rasterio
            vrt_src = rasterio.open(str(vrt_path))
            vrt_nodata = vrt_src.nodata
        except Exception:
            vrt_src = None
    if vrt_src is None:
        # Without the DEM we cannot tell open ocean from a missing-land
        # stripe, and every coastal zero-column would be reported as a
        # bbox gap (all three shipped ZIMs "fail" from a checkout without
        # terrain_cache/). Skip visibly instead.
        return ("skip", f"no DEM VRT at {vrt_path} — edge-stripe check needs it "
                        "to tell ocean from gaps (run from the build host)")

    def tile_bounds(z, x, y):
        n = 1 << z
        lon_w = x / n * 360.0 - 180.0
        lon_e = (x + 1) / n * 360.0 - 180.0
        lat_n = math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * y / n))))
        lat_s = math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * (y + 1) / n))))
        return (lon_w, lat_s, lon_e, lat_n)

    # A map in map positions (streetzim/polar.py): the DEM is asked at the
    # real place a tile's edge stands for, and past the map's edge there is
    # nothing to miss.
    polar = None
    if cfg.get("projection"):
        from streetzim import polar
        if cfg["projection"] != polar.NAME:
            return ("fail", f"terrain in an unknown projection: {cfg['projection']!r}")

    def edge_is_ocean(z, x, y, side):
        """True if the VRT shows nodata at the tile's left or right
        midline (i.e. that edge is open ocean, not missing land)."""
        if vrt_src is None:
            return False
        lon_w, lat_s, lon_e, lat_n = tile_bounds(z, x, y)
        lat_mid = (lat_s + lat_n) / 2
        lon = lon_w if side == "left" else lon_e - 1e-6
        if polar is not None:
            lon, lat_mid = polar.to_true(lon, lat_mid)
            if lat_mid > polar.EDGE_LAT:
                return True
        try:
            val = list(vrt_src.sample([(lon, lat_mid)]))[0][0]
            return (vrt_nodata is not None and val == vrt_nodata) or abs(val) < 1
        except Exception:
            return False

    checked = 0
    bad = []
    for e in itertools.chain.from_iterable(
            _items_with_prefix(arc, f"terrain/{z}/") for z in range(8)):
        try:
            data = bytes(e.get_item().content)
            im = Image.open(io.BytesIO(data)).convert("RGB")
            arr = np.array(im).astype(np.int64)
            elev = -10000 + (arr[:, :, 0] * 65536
                             + arr[:, :, 1] * 256
                             + arr[:, :, 2]) * 0.1
            max_elev = elev.max()
            if max_elev > 100:
                h, w = elev.shape
                col_all_zero = (np.sum(np.abs(elev) < 5, axis=0) == h)
                left = 0
                while left < w and col_all_zero[left]:
                    left += 1
                right = 0
                while right < w and col_all_zero[w - 1 - right]:
                    right += 1
                if left >= 10 or right >= 10:
                    # Cross-check with the world VRT: if the edge in
                    # question is actually ocean (nodata), skip — the
                    # zero-cols are legit, not a bug.
                    parts = e.path.split("/")
                    try:
                        ez = int(parts[1])
                        ex = int(parts[2])
                        ey = int(parts[3].split(".")[0])
                    except (ValueError, IndexError):
                        bad.append((e.path, left, right))
                        continue
                    left_bug = left >= 10 and not edge_is_ocean(ez, ex, ey, "left")
                    right_bug = right >= 10 and not edge_is_ocean(ez, ex, ey, "right")
                    if left_bug or right_bug:
                        bad.append((e.path, left, right))
        except Exception:
            pass
        checked += 1
    if bad:
        # Operator escape hatch: regional ZIMs can't fix low-zoom tile
        # edges that fall outside the region's bbox without a global
        # terrain cache (we render only the bbox+1° buffer, then the
        # tile's outer columns are zero-filled). The full-rebuild path
        # on a host with the world DEM doesn't hit this. Set
        # TERRAIN_STRIPE_TOLERATE=N to allow up to N flagged tiles
        # through — these only affect z<=7 terrain visuals at the
        # bbox edges, never routing or in-region rendering.
        tolerate = int(os.environ.get("TERRAIN_STRIPE_TOLERATE", "0") or 0)
        if len(bad) <= tolerate:
            return ("pass",
                    f"{len(bad)} bbox-edge stripe(s) within "
                    f"TERRAIN_STRIPE_TOLERATE={tolerate} (regional bbox; "
                    f"affects low-zoom outside region only)")
        return ("fail",
                f"{len(bad)} low-zoom terrain tile(s) with bbox-edge "
                f"zero block (of {checked} sampled); first: "
                f"{bad[0][0]} left={bad[0][1]} right={bad[0][2]}")
    return ("pass",
            f"{checked} z0-z7 terrain tiles sampled; no bbox-edge stripes")


def _chk_places_categories(arc) -> tuple[str, str]:
    """`places.html` renders Categories by loading `category-index/
    manifest.json` + per-category chunks. Confirm the file exists AND
    at least one declared category's content is non-empty — otherwise
    Find opens to an empty list."""
    try:
        mani = json.loads(bytes(
            arc.get_entry_by_path("category-index/manifest.json").get_item().content
        ))
    except Exception as exc:
        return ("warn",
                f"category-index/manifest.json missing ({exc}) — Find "
                "page will fall back to search-only")
    cats = mani.get("categories") or {}
    if not cats:
        return ("warn", "category-index has 0 categories")
    # Pick the first declared category and read its records.
    slug = next(iter(cats))
    try:
        raw = bytes(arc.get_entry_by_path(
            f"category-index/{slug}.json").get_item().content)
        recs = json.loads(raw)
    except Exception as exc:
        return ("fail",
                f"category-index/{slug}.json missing/unreadable ({exc})")
    if not isinstance(recs, list) or not recs:
        return ("fail",
                f"category-index/{slug}.json is empty — Find page "
                "would show no results for this category")
    return ("pass",
            f"{len(cats)} categories; sample {slug} has {len(recs):,} records")


def _probe_chip_files(arc) -> str | None:
    """First chip file found at a path a chip split would write, else None.

    Probes paths rather than listing the archive (millions of entries on a
    continent): every chip id cloud/chip_rules.py knows plus the pre-merge
    pair, as a single file, the first geo shard, or the first name-hash
    bucket. Enough to catch a split whose manifest entry went missing."""
    from cloud.chip_rules import CHIP_RULES
    ids = [c.id for c in CHIP_RULES] + ["restaurants", "cafes"]
    for cid in ids:
        for sfx in ("", "-g000", "-0", "-00"):
            path = f"category-index/chip-{cid}{sfx}.json"
            try:
                arc.get_entry_by_path(path)
            except Exception:
                continue
            return path
    return None


def _chk_find_chips(arc) -> tuple[str, str]:
    """When `--split-find-chips` was used, the manifest must declare a
    `chips` map AND every referenced `chip-{id}.json` file must exist
    and parse as a list. Catches silent chip-split failures (e.g.
    ModuleNotFoundError during chip emission that still lets the
    wrapper ZIM finalize — the 2026-04-24 Japan chips bug)."""
    try:
        mani = json.loads(bytes(
            arc.get_entry_by_path("category-index/manifest.json").get_item().content
        ))
    except Exception:
        return ("skip", "manifest missing (no chip-split)")
    chips = mani.get("chips")
    if not isinstance(chips, dict) or not chips:
        # A ZIM built without --split-find-chips legitimately has no
        # chips section — but then it has no "chips" key at all. An EMPTY
        # map is what a chip re-split that found nothing to split writes
        # (the old repackage trap), leaving Find with no categories.
        if isinstance(chips, dict):
            return ("fail", "manifest declares an empty chips map — every "
                            "Find chip was dropped (bad --split-find-chips repack?)")
        # No `chips` key but chip files present: the split ran and its
        # manifest entry was lost (the viewer then hides the whole rail).
        orphan = _probe_chip_files(arc)
        if orphan:
            return ("fail", f"chip files present ({orphan}) but the manifest "
                            f"declares no chips — the viewer will hide Find")
        return ("skip", "no chips declared in manifest")
    # Every declared chip must have a corresponding file that parses.
    # Sub-bucketed chips are split into chip-{cid}-{suffix}.json files,
    # listed in `meta["sub_chunks"]` — load all of those instead of
    # the single chip-{cid}.json (which doesn't exist when sub-
    # bucketing kicks in for files > chip_split_threshold_mb).
    missing = []
    empty = []
    biggest_file = (None, 0)
    biggest_geo_file = (None, 0)
    for cid, meta in chips.items():
        sub_chunks = meta.get("sub_chunks")
        # Count per file instead of accumulating: brazil's shops chip is
        # 217 MB of JSON, ~2 GB as Python dicts.
        n_recs = 0
        ok = True
        geo = meta.get("layout") == "geo"
        if geo:
            shards = meta.get("shards")
            if (not isinstance(sub_chunks, list) or not isinstance(shards, list)
                    or len(shards) != len(sub_chunks) or not shards):
                return ("fail", f"chip '{cid}' geo layout: shards/sub_chunks "
                                f"missing or misaligned")
        if isinstance(sub_chunks, list) and sub_chunks:
            files = [(f"category-index/chip-{cid}-{sfx}.json", i)
                     for i, sfx in enumerate(sub_chunks)]
        else:
            files = [(f"category-index/chip-{cid}.json", None)]
        for path, shard_i in files:
            try:
                raw = bytes(arc.get_entry_by_path(path).get_item().content)
                part = json.loads(raw)
            except Exception:
                ok = False
                break
            if not isinstance(part, list):
                ok = False
                break
            n_recs += len(part)
            if len(raw) > biggest_file[1]:
                biggest_file = (path, len(raw))
            if geo and len(raw) > biggest_geo_file[1]:
                biggest_geo_file = (path, len(raw))
            if geo:
                bad = _chk_geo_shard(cid, shard_i, meta["shards"][shard_i], raw, part)
                if bad:
                    return ("fail", bad)
            del part, raw
        if not ok:
            missing.append(cid)
            continue
        # Manifest count should match the file's actual record count
        # (sum across sub-buckets when applicable).
        declared = int(meta.get("count") or 0)
        if declared != n_recs:
            return ("fail",
                    f"chip '{cid}' manifest count={declared} but file "
                    f"has {n_recs} records — inconsistent")
        if declared == 0 and cid in ("food", "restaurants", "cafes", "shops"):
            # These three are expected to have matches in any populated
            # region. An empty one signals the rules didn't run.
            empty.append(cid)
    if missing:
        return ("fail",
                f"chip files missing/unreadable: {', '.join(missing)}")
    if empty:
        return ("warn",
                f"chips with zero records: {', '.join(empty)} — "
                f"rules likely didn't run")
    sizes = sorted(chips.items(), key=lambda kv: -int(kv[1].get("bytes") or 0))
    biggest = sizes[0]
    biggest_bytes = int(biggest[1].get("bytes") or 0)
    # Chips exist to keep any single Find fetch phone-sized; a monolithic
    # (un-sub-bucketed) 100 MB+ chip is the OOM they were built to avoid.
    if biggest_bytes > 200 * 1024 * 1024 and not biggest[1].get("sub_chunks"):
        return ("fail",
                f"chip {biggest[0]} is {biggest_bytes/1e6:.0f} MB in one file "
                f"(no sub_chunks) — mobile WebViews OOM; re-run with chip splitting")
    if biggest_bytes > 50 * 1024 * 1024 and not biggest[1].get("sub_chunks"):
        return ("warn",
                f"chip {biggest[0]} is {biggest_bytes/1e6:.0f} MB in one file "
                f"(no sub_chunks) — tight on older phones")
    # Name-hash buckets have no locality: the viewer fetches every bucket,
    # so the whole chip is parsed at once. Geo shards don't have that
    # problem, but a shard file must itself stay phone-sized.
    name_hashed = [cid for cid, m in chips.items()
                   if m.get("sub_chunks") and m.get("layout") != "geo"
                   and int(m.get("bytes") or 0) > 50 * 1024 * 1024]
    geo_n = sum(1 for m in chips.values() if m.get("layout") == "geo")
    detail = (f"{len(chips)} chips ({geo_n} geo-sharded); biggest "
              f"{biggest[0]}={biggest_bytes/1e6:.1f}MB "
              f"({biggest[1].get('count', '?')} recs); largest file "
              f"{biggest_file[0]}={biggest_file[1]/1e6:.1f}MB")
    if biggest_geo_file[1] > 16 * 1024 * 1024:
        return ("warn", detail + f" — geo shard {biggest_geo_file[0]} is "
                                 f"{biggest_geo_file[1]/1e6:.1f} MB (over 16 MB)")
    if name_hashed:
        return ("warn", detail + f" — name-hash buckets load whole on phones: "
                                 f"{', '.join(name_hashed)}; rebuild or repackage "
                                 f"--split-find-chips for geo shards")
    return ("pass", detail)


def _chk_geo_shard(cid, i, row, raw: bytes, part: list) -> str | None:
    """One geo shard file against its manifest row
    (``[s, w, n, e, count, bytes]``, see cloud/chip_shards.py). Returns an
    error message, or None when consistent."""
    if not isinstance(row, list) or len(row) != 6:
        return f"chip '{cid}' shard {i}: malformed manifest row {row!r}"
    s, w, n, e, count, nbytes = row
    if count != len(part) or nbytes != len(raw):
        return (f"chip '{cid}' shard {i}: manifest count/bytes {count}/{nbytes} "
                f"but file has {len(part)}/{len(raw)}")

    def _coords(r):
        # Same rule as cloud/chip_shards._usable_coords (and the viewer).
        a, o = r.get("a"), r.get("o")
        if any(isinstance(v, bool) or not isinstance(v, (int, float))
               or not math.isfinite(v) for v in (a, o)):
            return None
        if not (-90.0 <= a <= 90.0 and -180.0 <= o <= 180.0):
            return None
        return a, o

    if s is None:
        if any(v is not None for v in (w, n, e)):
            return f"chip '{cid}' shard {i}: partially-null bbox {row!r}"
        # Viewers never load null-bbox shards; a located record here is
        # invisible to Find.
        for r in part:
            if isinstance(r, dict) and _coords(r) is not None:
                return (f"chip '{cid}' shard {i}: record {r.get('n')!r} has "
                        f"coordinates but sits in a no-bbox shard")
        return None
    tol = 2e-5
    for r in part:
        c = _coords(r) if isinstance(r, dict) else None
        if c is None:
            return f"chip '{cid}' shard {i}: record without coordinates in a bboxed shard"
        a, o = c
        lon_ok = False
        for lon in (o, o - 360.0, o + 360.0):   # ±180 is one meridian
            if (w - tol <= lon <= e + tol) if w <= e else (lon >= w - tol or lon <= e + tol):
                lon_ok = True
                break
        if not (s - tol <= a <= n + tol and lon_ok):
            return (f"chip '{cid}' shard {i}: record {r.get('n')!r} at ({a}, {o}) "
                    f"outside shard bbox {[s, w, n, e]}")
    return None


def _chk_routing_sample(arc, cfg, zim_path: str, load=None) -> tuple[str, str]:
    """Pick two on-map points and attempt an A* route. If the graph
    loads but no sample route can find a path within reasonable
    effort, the graph is structurally corrupt (e.g. disconnected
    components). ``load``: load_from_zim, or validate's one-graph cache of it."""
    if not cfg.get("hasRouting"):
        return ("skip", "hasRouting=False")
    try:
        from streetzim.routing.reader import load_from_zim
        from streetzim.routing.astar import find_route
    except Exception as exc:
        return ("warn", f"test harness not importable ({exc})")
    try:
        g = (load or load_from_zim)(zim_path)
    except Exception as exc:
        # Spatial ZIMs throw a clear "use load_spatial_from_zim" hint;
        # try that before giving up.
        if "spatial-chunked" in str(exc):
            try:
                from streetzim.routing.spatial import load_spatial_from_zim
                gs = load_spatial_from_zim(zim_path)
                return ("pass",
                        f"spatial graph loads OK: {gs.num_nodes:,} "
                        f"nodes, {gs.num_edges:,} edges")
            except Exception as sp_exc:
                return ("fail",
                        f"spatial SZCI/SZRC parse failed: {sp_exc}")
        return ("fail", f"SZRG parse failed: {exc}")
    n = g.num_nodes
    if n < 100:
        return ("warn", f"only {n} nodes — graph may be a stub")
    # Sample a handful of origin/destination pairs from the node
    # space. Real regions can have disconnected components (islands,
    # gated neighborhoods), so we only require ONE pair to succeed.
    # If ALL fail, the graph is structurally broken (e.g. an edge
    # array pointing to invalid nodes, or the wrong node count).
    ok = 0
    tried = 0
    for a, b in [(n // 4, 3 * n // 4),
                 (n // 5, 4 * n // 5),
                 (n // 3, 2 * n // 3)]:
        tried += 1
        try:
            r = find_route(g, a, b, max_pops=500_000)
            if r is not None:
                ok += 1
        except Exception:
            pass
    if ok == 0:
        return ("warn",
                f"no sample route found in {tried} tries "
                "(may be real if bbox is disconnected)")
    return ("pass", f"{ok}/{tried} sample routes succeeded; "
            f"{n:,} nodes")


def _chk_satellite_coverage(arc, cfg) -> tuple[str, str]:
    """Deep-sample satellite/{z}/{x}/{y} across zooms. Catches whole-
    zoom gaps (e.g. tilemaker/downloader bailed midway through z12)
    that the shallow 7-tile spot-check misses."""
    if not cfg.get("hasSatellite"):
        return ("skip", "hasSatellite=False")
    # Count by zoom + sample non-empty.
    by_zoom: dict[int, int] = {}
    empty_by_zoom: dict[int, int] = {}
    for e in _items_with_prefix(arc, "satellite/"):
        parts = e.path.split("/")
        try:
            z = int(parts[1])
        except (ValueError, IndexError):
            continue
        by_zoom[z] = by_zoom.get(z, 0) + 1
        if e.get_item().size < 200:  # WEBP/AVIF header+empty is ~100 B
            empty_by_zoom[z] = empty_by_zoom.get(z, 0) + 1
    if not by_zoom:
        return ("fail", "hasSatellite=True but no satellite tiles")
    # Each zoom that has content should have at least 1 and no
    # >5% empty. (Ocean tiles legitimately are tiny at AVIF q40
    # — >100 B but often <1 KB — so be lenient.)
    zooms_str = ", ".join(f"z{z}={n:,}"
                          for z, n in sorted(by_zoom.items()))
    for z, empty in empty_by_zoom.items():
        total = by_zoom[z]
        if empty > total * 0.5:
            return ("fail",
                    f"z{z}: {empty:,}/{total:,} satellite tiles empty "
                    "(>50%) — downloader likely failed silently")
    return ("pass", zooms_str)


def _chk_vector_coverage(arc) -> tuple[str, str]:
    """Deep-sample vector MVT tiles. Each zoom in the build profile
    should have non-empty tiles. An empty zoom silently breaks
    rendering at that level."""
    by_zoom: dict[int, int] = {}
    empty_by_zoom: dict[int, int] = {}
    for e in _items_with_prefix(arc, "tiles/"):
        parts = e.path.split("/")
        try:
            z = int(parts[1])
        except (ValueError, IndexError):
            continue
        by_zoom[z] = by_zoom.get(z, 0) + 1
        # An empty MVT tile is ~35 B (container header + zero layers).
        # Anything larger has content.
        if e.get_item().size < 50:
            empty_by_zoom[z] = empty_by_zoom.get(z, 0) + 1
    if not by_zoom:
        return ("fail", "no tiles/ entries")
    for z, empty in empty_by_zoom.items():
        total = by_zoom[z]
        if empty > total * 0.5:
            return ("fail",
                    f"z{z}: {empty:,}/{total:,} vector tiles empty "
                    "(>50%) — tilemaker likely emitted an empty zoom")
    zooms = sorted(by_zoom)
    # Catch a zoom that should have a LOT of tiles but has <5% vs its
    # parent — the cliff-drop bug where tilemaker crashed at that
    # zoom.
    drops = []
    for z in zooms[1:]:
        prev = by_zoom.get(z - 1, 0)
        cur = by_zoom[z]
        if prev >= 1000 and cur < prev * 0.05:
            drops.append((z, cur, prev))
    if drops:
        return ("fail",
                f"cliff-drop at zoom: {drops} — tilemaker may have "
                "bailed mid-zoom")
    zooms_str = ", ".join(f"z{z}={by_zoom[z]:,}" for z in zooms)
    return ("pass", zooms_str)


def _chk_overture_fields(arc, cfg) -> tuple[str, str]:
    """Sample search records and confirm at least one has the Overture
    enrichment fields (ws, p, cat, brand). Dropped from a repackage
    would silently lose website/phone/brand data downstream."""
    if not cfg.get("hasOvertureAddresses") and not cfg.get("hasOverturePlaces"):
        return ("skip", "no Overture flags set")
    # Sample a chunk that carries POIs. The alphabetically-first chunk is
    # a digit-prefixed address bucket ("0x"), which never has website /
    # phone / brand fields and produced a spurious warning.
    sample_path = None
    fallback_path = None
    for e in _items_with_prefix(arc, "search-data/"):
        p = e.path
        if p.endswith(".json") and p != "search-data/manifest.json":
            prefix = p[len("search-data/"):-len(".json")]
            # Tier leaves hold one record type: "ca~r~a" is addresses and
            # "ca~r~s" streets (plus their hash children, "ca~r~a-3"), and
            # neither carries website/phone/brand — sampling one warns
            # spuriously (docs/search-prefix-locality.md).
            if "~" in prefix and prefix.rsplit("~", 1)[-1].split("-", 1)[0] in ("a", "s"):
                continue
            fallback_path = fallback_path or p
            # Two alphabetic chars: "a0" is still an address-style bucket
            # (letter + digit) with no website/phone/brand fields and
            # produced a spurious warn on Carolinas.
            if prefix[:2].isalpha():
                sample_path = p
                break
    sample_path = sample_path or fallback_path
    if sample_path is None:
        return ("warn", "no search-data chunks to sample")
    try:
        recs = json.loads(bytes(arc.get_entry_by_path(sample_path).get_item().content))
    except Exception as exc:
        return ("fail", f"{sample_path} unreadable: {exc}")
    if not recs:
        return ("warn", f"{sample_path} empty")
    # Scan first 1000 records for any Overture field.
    has_ws = any("ws" in r for r in recs[:1000])
    has_p = any("p" in r for r in recs[:1000])
    has_cat = any("cat" in r for r in recs[:1000])
    has_brand = any("brand" in r for r in recs[:1000])
    fields = []
    if has_ws: fields.append("ws")
    if has_p: fields.append("p")
    if has_cat: fields.append("cat")
    if has_brand: fields.append("brand")
    if not fields:
        return ("warn",
                f"no Overture fields (ws/p/cat/brand) seen in first "
                f"1,000 of {sample_path} — enrichment may have "
                "dropped during repackage")
    return ("pass", f"Overture fields seen: {fields}")


def _chk_places_html(arc) -> tuple[str, str]:
    """The ``/Find`` button in Kiwix/PWA loads `places.html`. Multiple
    2026-04-22 regional builds shipped without it, so "Find" rendered
    "Unable to load the article requested." Fail hard if missing."""
    try:
        e = arc.get_entry_by_path("places.html")
    except Exception:
        return ("fail", "places.html missing — Kiwix 'Find' will 404")
    try:
        data = bytes(e.get_item().content)
    except Exception as exc:
        return ("fail", f"places.html unreadable: {exc}")
    if len(data) < 1000:
        return ("fail",
                f"places.html suspiciously small ({len(data)} B) — "
                "probably a stub")
    return ("pass", f"present ({len(data):,} B)")


def _chk_viewer_assets(arc) -> tuple[str, str]:
    """Fail when the shipped viewer references an asset that is absent
    from the ZIM. Native Kiwix cannot fetch viewer-side assets from the
    PWA shell, so missing worker JS silently degrades route performance.
    """
    try:
        index = bytes(
            arc.get_entry_by_path("index.html").get_item().content
        ).decode("utf-8", "replace")
    except Exception as exc:
        return ("fail", f"index.html unreadable: {exc}")
    required = []
    if "routing-worker.js" in index:
        required.append("routing-worker.js")
    missing = []
    for path in required:
        try:
            arc.get_entry_by_path(path)
        except Exception:
            missing.append(path)
    if missing:
        return ("fail", "viewer references missing asset(s): "
                + ", ".join(missing))
    if required:
        return ("pass", "referenced viewer assets present: "
                + ", ".join(required))
    return ("skip", "viewer references no extra assets")


def _chk_main_entry(arc) -> tuple[str, str]:
    if not arc.has_main_entry:
        # Some pre-existing Japan/Iran source builds have no main entry
        # but still open in Kiwix. Warn rather than fail.
        return ("skip",
                "no main entry declared (Kiwix Desktop tolerates this; "
                "some clients may refuse)")
    main = arc.main_entry
    steps = 0
    while main.is_redirect and steps < 8:
        main = main.get_redirect_entry()
        steps += 1
    if main.is_redirect:
        return ("fail", "main entry redirect chain > 8 deep")
    # Verify content is readable
    try:
        _ = bytes(main.get_item().content)
    except Exception as exc:
        return ("fail", f"main entry unreadable: {exc}")
    return ("pass", f"main → {main.path!r} ({steps} redirects)")


def _chk_fulltext(arc) -> tuple[str, str]:
    if not getattr(arc, "has_fulltext_index", False):
        # A ZIM that ADVERTISES a full-text index (Tags _ftindex:yes) but
        # has none shows Kiwix a search box that returns nothing — the
        # failure ops/docs/remote-rebuild.md warns about after a rust-built
        # ZIM is repacked through python-libzim (which drops X/). Fail
        # rather than skip in that case.
        try:
            tags = arc.get_metadata("Tags").decode("utf-8", "replace")
        except Exception:
            tags = ""
        if "_ftindex:yes" in tags:
            return ("fail", "Tags advertise _ftindex:yes but the ZIM has "
                            "no fulltext index (Kiwix search will be empty)")
        return ("skip", "no fulltext index")
    from libzim.search import Query, Searcher
    searcher = Searcher(arc)
    # Probes have to be words that (a) appear in SOME entry of every
    # region and (b) aren't treated as stop-words by xapian. streetzim
    # indexes the entries under ``search/*.html`` with geography-
    # specific terms, so "park", "station", "street" show up everywhere.
    totals = {}
    for q_str in ("park", "station", "street"):
        q = Query().set_query(q_str)
        res = searcher.search(q)
        totals[q_str] = res.getEstimatedMatches()
    if all(v == 0 for v in totals.values()):
        # Small non-English regions (Monaco: "Jardin", "Gare", "Rue") can
        # miss all three English probes with a healthy index. The region's
        # own name is always indexed, so try that before calling it
        # corrupt; a broken index misses this too.
        name = str(_map_config(arc).get("name") or "").split()
        if name:
            totals[name[0]] = searcher.search(
                Query().set_query(name[0])).getEstimatedMatches()
    if all(v == 0 for v in totals.values()):
        return ("fail",
                f"xapian returned 0 hits for every probe {totals} — "
                "index is likely corrupt")
    return ("pass", f"hits {totals}")


# Kiwix's own search must open what it finds. A --xapian=builder build from
# f38cfb4 (2026-05-08) to 2026-10-02 indexed documents at s/<n> and wrote
# nothing there: every suggestion and full-text hit was a dead link, and the
# fulltext_xapian check above (it counts hits) passed. Published ZIMs of that
# kind are mended by ops/cloud/swap_viewer_rust.py --rebuild-search
# --rebuild-xapian; re-gating one unmended (a viewer rollout), set
# STREETZIM_KIWIX_SEARCH_WARN=1 to make this a warning.
KIWIX_SEARCH_PROBES = ("park", "station", "street", "lake")
# The mend, as the failure states it. Core code must not name the ops tool
# (tools/check_boundary.py), so it names the retrofit's flags and the doc that
# gives the command: ops/cloud/swap_viewer_rust.py SRC DST --rebuild-search
# --rebuild-xapian --tmp DIR.
KIWIX_SEARCH_MEND = ("rewrite it with the viewer-swap retrofit's --rebuild-search "
                     "--rebuild-xapian --tmp DIR (the command: "
                     "docs/search-prefix-locality.md, \"Kiwix's own search\")")


def _spread(arc, prefix: str, end: str, n: int, want=lambda e: True,
            window: int = 4000) -> list[str]:
    """Titles of up to ``n`` entries with ``prefix`` (path order, up to
    ``end``) that ``want`` accepts: one from each of ``n`` windows of at most
    ``window`` entries spread over the range, so a country-size ZIM costs a
    bounded scan."""
    lo, hi = _first_with_prefix(arc, prefix), _first_with_prefix(arc, end)
    out: list[str] = []
    if hi <= lo or n <= 0:
        return out
    step = max(1, (hi - lo) // n)
    for start in range(lo, hi, step):
        for i in range(start, min(hi, start + min(step, window))):
            e = arc._get_entry_by_id(i)  # pyright: ignore[reportPrivateUsage]
            if e.title and want(e):
                out.append(e.title)
                break
        if len(out) >= n:
            break
    return out


def kiwix_search_queries(arc, *, pages: int = 8, redirects: int = 4,
                         articles: int = 3) -> list[str]:
    """What to ask Kiwix's search: a few common words, the region's name, the
    titles of up to ``pages`` Kiwix pages (search/*) spread over the archive,
    of up to ``redirects`` of their redirects (``~`` paths: an admin area's
    other names and formal titles, title index only) and of up to
    ``articles`` bundled Wikipedia articles (wiki-article/*, full text)."""
    queries = list(KIWIX_SEARCH_PROBES)
    name = str(_map_config(arc).get("name") or "").strip()
    if name:
        queries += [name, name.split()[0]]
    queries += _spread(arc, "search/", "search0", pages)
    queries += _spread(arc, "search/", "search0", redirects,
                       want=lambda e: "~" in e.path)
    queries += _spread(arc, "wiki-article/", "wiki-article0", articles,
                       want=lambda e: not e.is_redirect)
    return list(dict.fromkeys(queries))


def _opens(arc, path: str) -> bool:
    """Whether ``path`` is an entry of the archive that resolves to content
    (a redirect chain that ends at an item)."""
    if not arc.has_entry_by_path(path):
        return False
    try:
        e = arc.get_entry_by_path(path)
        for _ in range(8):
            if not e.is_redirect:
                e.get_item()
                return True
            e = e.get_redirect_entry()
    except Exception:
        return False
    return False


def kiwix_search_dead_links(arc: Any, queries: list[str] | None = None, *,
                            per_query: int = 20) -> tuple[int, list[tuple[str, str, str]]]:
    """Ask Kiwix's title suggestions and full-text search (python-libzim:
    the library kiwix-serve and the apps use) ``queries`` and return
    ``(links checked, [(kind, query, path)] of the results that are not
    entries of the archive, or redirects that do not lead to one)``."""
    from libzim.search import Query, Searcher
    from libzim.suggestion import SuggestionSearcher
    if queries is None:
        queries = kiwix_search_queries(arc)
    checked, dead = 0, []
    sugg = SuggestionSearcher(arc)
    full = Searcher(arc) if getattr(arc, "has_fulltext_index", False) else None
    for q in queries:
        kinds = [("suggest", lambda q=q: sugg.suggest(q))]
        if full is not None:
            kinds.append(("fulltext", lambda q=q: full.search(Query().set_query(q))))
        for kind, run in kinds:
            for path in run().getResults(0, per_query):
                checked += 1
                if not _opens(arc, path):
                    dead.append((kind, q, path))
    return checked, dead


def _chk_kiwix_search_resolves(arc) -> tuple[str, str]:
    if not (getattr(arc, "has_fulltext_index", False)
            or getattr(arc, "has_title_index", False)):
        return ("skip", "no Xapian index")
    queries = kiwix_search_queries(arc)
    checked, dead = kiwix_search_dead_links(arc, queries)
    if dead:
        kind, q, path = dead[0]
        return ("fail", f"{len(dead)} of {checked} Kiwix search results do not "
                        f"open (e.g. {kind} {q!r} -> {path!r}): a --xapian=builder "
                        "ZIM built before 2026-10-02, without its pages? Mend it: "
                        f"{KIWIX_SEARCH_MEND}; or set STREETZIM_KIWIX_SEARCH_WARN=1 "
                        "to make this check a warning")
    if not checked:
        return ("skip", f"no Kiwix search results for {len(queries)} queries")
    return ("pass", f"{checked} results of {len(queries)} queries all open")


def _map_config(arc) -> dict:
    try:
        return json.loads(bytes(arc.get_entry_by_path("map-config.json").get_item().content))
    except Exception:
        return {}


def _chk_map_config(arc) -> tuple[str, str]:
    cfg = _map_config(arc)
    if not cfg:
        return ("fail", "map-config.json missing or unparseable")
    flags = sorted(k for k, v in cfg.items() if k.startswith("has") and v)
    return ("pass", f"flags={flags}")


def _tile_layers(data: bytes) -> dict | None:
    """A vector tile's layers (mapbox_vector_tile.decode), gunzipped first
    when it is gzipped; None when it cannot be decoded."""
    import gzip
    try:
        import mapbox_vector_tile
        if data[:2] == b"\x1f\x8b":
            data = gzip.decompress(data)
        return mapbox_vector_tile.decode(data)
    except Exception:
        return None


def _inland_low_zoom(arc, bbox, to_tile) -> str | None:
    """For a multilingual map without z0: one of its zoom-4 tiles over the
    box when the map looks like an inland region's, else None (then z0
    counts as lost). Inland: there are tiles at zoom 4 (motorways and state
    borders start there), no tile at zoom 1-4 over the box carries what z0
    would have shown (the ocean, an Antarctic ice shelf, a national border,
    a continent's label: resources/tilemaker's minzoom-0 features), and when
    no tile at zoom 1-3 exists, none at zoom 4 carries what only zoom 1-3
    add (a glacier, a country's label). Every such tile must decode."""
    if bbox[0] > bbox[2] or bbox[2] > 180:
        return None                       # across the antimeridian: not judged
    def present(z):
        x0, y1 = to_tile(bbox[0], bbox[1], z)
        x1, y0 = to_tile(bbox[2], bbox[3], z)
        out = []
        for x in range(x0, x1 + 1):
            for y in range(y0, y1 + 1):
                p = f"tiles/{z}/{x}/{y}.pbf"
                try:
                    d = bytes(arc.get_entry_by_path(p).get_item().content)
                except KeyError:
                    continue
                if d:
                    out.append((p, d))
        return out
    tiles = {z: present(z) for z in (1, 2, 3, 4)}
    if not tiles[4]:
        return None
    upper = any(tiles[z] for z in (1, 2, 3))
    for z, found in tiles.items():
        for _, d in found:
            layers = _tile_layers(d)
            if layers is None:
                return None
            for f in layers.get("water", {}).get("features", []):
                if f.get("properties", {}).get("class") == "ocean":
                    return None
            for f in layers.get("boundary", {}).get("features", []):
                level = f.get("properties", {}).get("admin_level")
                if isinstance(level, (int, float)) and level <= 2:
                    return None
            for f in layers.get("landcover", {}).get("features", []):
                if f.get("properties", {}).get("subclass") == "ice_shelf":
                    return None
            for f in layers.get("place", {}).get("features", []):
                if f.get("properties", {}).get("class") == "continent":
                    return None
            if z == 4 and not upper:
                for f in layers.get("landcover", {}).get("features", []):
                    if f.get("properties", {}).get("subclass") == "glacier":
                        return None
                for f in layers.get("place", {}).get("features", []):
                    if f.get("properties", {}).get("class") == "country":
                        return None
    return tiles[4][0][0]


def _chk_vector_tiles(arc) -> tuple[str, str]:
    # z0 always required; we also want to confirm mid and high zoom
    # levels exist — a missing z14 usually means tilemaker bailed
    # silently or disk ran out.
    #
    # Computing tile coords from the bbox is the reliable approach;
    # linear scan breaks on big ZIMs because libzim orders tiles/ by
    # path, so `tiles/14/…` comes alphabetically AFTER `tiles/13/…` (it
    # falls outside a short iteration window).
    try:
        z0 = bytes(arc.get_entry_by_path("tiles/0/0/0.pbf").get_item().content)
    except KeyError:
        # The builder drops 0-byte tiles, and a small region (Monaco) can
        # have nothing left at z0 once tilemaker's low-zoom area filters
        # run. Absent z0 is a warning for a sub-degree region whose deeper
        # zooms are there, and a failure otherwise (below).
        z0 = None
    if z0 is not None and not z0:
        return ("fail", "tiles/0/0/0.pbf is empty")
    cfg = _map_config(arc)
    bbox = None
    for k in ("bbox", "bounds"):
        if isinstance(cfg.get(k), (list, tuple)) and len(cfg[k]) == 4:
            bbox = cfg[k]
            break
    # streetzim-meta.json is the other place the bbox may live.
    if bbox is None:
        try:
            meta = json.loads(bytes(arc.get_entry_by_path("streetzim-meta.json").get_item().content))
            if isinstance(meta.get("bbox"), dict):
                b = meta["bbox"]
                bbox = [b.get("minLon"), b.get("minLat"),
                        b.get("maxLon"), b.get("maxLat")]
        except Exception:
            pass
    import math
    def _lonlat_to_tile(lon: float, lat: float, z: int):
        x = int((lon + 180) / 360 * (1 << z))
        y = int((1 - math.log(math.tan(math.radians(lat))
                              + 1 / math.cos(math.radians(lat))) / math.pi)
                / 2 * (1 << z))
        return x, y
    probes: list[str] = []
    if bbox and all(v is not None for v in bbox):
        lon = (bbox[0] + bbox[2]) / 2
        if lon > 180:       # an area across the antimeridian (east past 180)
            lon -= 360
        lat = (bbox[1] + bbox[3]) / 2
        for z in (8, 11, 14):
            x, y = _lonlat_to_tile(lon, lat, z)
            probes.append(f"tiles/{z}/{x}/{y}.pbf")
    if not probes:
        # Fall back to a wider linear scan — still finds z14 on regions
        # where the entry order happens to list it early enough.
        for e in _items_with_prefix(arc, "tiles/14/"):
            probes = [e.path]
            break
    hits = []
    misses = ["tiles/0/0/0.pbf=missing"] if z0 is None else []
    for p in probes:
        try:
            data = bytes(arc.get_entry_by_path(p).get_item().content)
            if data:
                hits.append(f"{p}={len(data)}B")
            else:
                misses.append(f"{p}=empty")
        except Exception:
            misses.append(f"{p}=missing")
    if not hits:
        return ("fail",
                f"no vector tiles found at probe paths: {misses}")
    if z0 is None:
        # Only a small region can legitimately have nothing at z0; on a
        # country or continent a missing z0 means tiles were lost. Except an
        # inland multilingual map (map-config tileLanguages): its tiles are
        # cut from the region's own extract, and a region with no coast and
        # no national border has nothing that tilemaker draws at zoom 0-3
        # (Colorado). _inland_low_zoom says whether the map looks like that.
        span = (max(bbox[2] - bbox[0], bbox[3] - bbox[1])
                if bbox and all(v is not None for v in bbox) else None)
        low = None
        if (span is not None and span >= 1.0 and cfg.get("tileLanguages")
                and len(hits) == len(probes)):
            low = _inland_low_zoom(arc, bbox, _lonlat_to_tile)
        if low:
            hits.insert(0, f"{low} (multilingual tiles: nothing below it)")
        elif span is None or span >= 1.0:
            return ("fail",
                    f"tiles/0/0/0.pbf missing on a region spanning "
                    f"{span if span is not None else 'unknown'}° (only a "
                    f"sub-degree region may have an empty z0); hits: {hits}")
    if misses:
        return ("warn",
                f"some tile zooms missing — hits: {hits}; misses: {misses}")
    return ("pass", f"z0={len(z0)}B; " + ", ".join(hits))


def _chk_satellite(arc, cfg) -> tuple[str, str]:
    has = bool(cfg.get("hasSatellite"))
    first = next(_items_with_prefix(arc, "satellite/"), None)
    sample = first.path if first is not None else None
    if has and sample is None:
        return ("fail", "hasSatellite=True but no satellite tiles found")
    if not has and sample is not None:
        return ("warn", f"satellite tiles present but flag not set ({sample})")
    if sample is None:
        return ("skip", "no satellite tiles (flag also off)")
    data = bytes(arc.get_entry_by_path(sample).get_item().content)
    return ("pass", f"sample {sample} = {len(data)}B")


def _chk_terrain(arc, cfg) -> tuple[str, str]:
    has = bool(cfg.get("hasTerrain"))
    first = next(_items_with_prefix(arc, "terrain/"), None)
    sample = first.path if first is not None else None
    if has and sample is None:
        return ("fail", "hasTerrain=True but no terrain tiles found")
    if not has and sample is not None:
        return ("warn", f"terrain tiles present but flag not set ({sample})")
    if sample is None:
        return ("skip", "no terrain tiles (flag also off)")
    data = bytes(arc.get_entry_by_path(sample).get_item().content)
    return ("pass", f"sample {sample} = {len(data)}B")


def _chk_wikidata(arc, cfg) -> tuple[str, str]:
    """Wikidata structural + content integrity. Catches:
    - manifest missing or unreadable
    - manifest lists chunks that don't exist
    - chunks have 0 Q-IDs
    - sample Q-ID has no name/coords (broken entry)"""
    has = bool(cfg.get("hasWikidata"))
    try:
        mani = json.loads(bytes(
            arc.get_entry_by_path("wikidata/manifest.json").get_item().content
        ))
    except Exception:
        if has:
            return ("fail", "hasWikidata=True but wikidata/manifest.json missing")
        return ("skip", "no wikidata (flag also off)")
    chunks = mani.get("chunks", {})
    if not chunks:
        return ("warn", "wikidata manifest has 0 chunks")
    # Verify a handful of declared chunks actually exist + parse.
    bad = []
    _sample_prefix = next(iter(chunks))  # raises on an empty manifest, as before
    sample_data = None
    for prefix in list(chunks)[:5]:
        try:
            raw = bytes(arc.get_entry_by_path(
                f"wikidata/{prefix}.json").get_item().content)
            data = json.loads(raw)
            if not isinstance(data, dict) or not data:
                bad.append(f"{prefix}:empty")
            elif sample_data is None:
                sample_data = (prefix, data)
        except Exception as exc:
            bad.append(f"{prefix}:{exc}")
    if bad:
        return ("fail",
                f"wikidata manifest lists {len(chunks)} chunks but "
                f"spot-check failed on {bad}")
    # Inspect a sample entry: must have a name AND one of the
    # coordinate signals (pt = [lat, lon]). A broken entry without
    # coords would cause empty popups.
    # Sample entry MUST have a label `l` (what the popup shows).
    # Coords aren't stored in wikidata entries — they come from the
    # clicked MVT feature via the Q-ID cross-ref, not from this
    # store. So don't require coords here.
    prefix, data = sample_data
    sample_qid, sample_entry = next(iter(data.items()))
    if not sample_entry.get("l") and not sample_entry.get("name"):
        return ("warn",
                f"sample Q-ID {sample_qid} in {prefix!r} has no label "
                "`l` field (popup will render empty)")
    total = sum(chunks.values())
    return ("pass",
            f"{total} items in {len(chunks)} chunks; sample "
            f"{sample_qid} in {prefix!r} has label "
            f"{sample_entry['l'][:30]!r}")


def _chk_routing_kiwix_compat(arc, cfg) -> tuple[str, str]:
    """Routing layout compatibility across clients. Three valid shapes:

      1. Monolithic ``routing-data/graph.bin`` only:
         works on every client IF size fits the platform heap
         (iOS/Android WebView ≈ 700 MB ceiling — see
         cloud/validate_platforms.py for the per-platform model).

      2. Spatial ``routing-data/graph-cells-index.bin`` + per-cell
         ``graph-cell-NNNNN.bin``: lazy-loaded by the viewer/mcpzim,
         keeps mobile memory bounded regardless of region size.
         PREFERRED for any region whose full graph would exceed
         the monolithic ceiling.

      3. Chunked-only (``graph-chunk-manifest.json`` + chunks) with
         no ``graph.bin``: PWA-compatible but BREAKS Kiwix iOS /
         macOS native apps (they don't reassemble chunks). Always
         a fail — emit spatial instead for big graphs, or
         monolithic for small ones.
    """
    if not cfg.get("hasRouting"):
        return ("skip", "hasRouting=False")
    # Count entries in each shape.
    has_monolithic = False
    mono_bytes = 0
    try:
        e = arc.get_entry_by_path("routing-data/graph.bin")
        has_monolithic = True
        mono_bytes = e.get_item().size
    except Exception:
        pass
    has_spatial = False
    cells_index_bytes = 0
    cell_count = 0
    try:
        e = arc.get_entry_by_path("routing-data/graph-cells-index.bin")
        has_spatial = True
        cells_index_bytes = e.get_item().size
    except Exception:
        pass
    chunk_count = 0
    chunk_bytes = 0
    for e in _items_with_prefix(arc, "routing-data/"):
        if e.path.startswith("routing-data/graph-chunk-") and e.path.endswith(".bin"):
            chunk_count += 1
            chunk_bytes += e.get_item().size
        elif e.path.startswith("routing-data/graph-cell-") and e.path.endswith(".bin"):
            cell_count += 1

    # Shape 2: spatial. SZCI v3 keeps coordinates cell-local; older
    # spatial versions still carry an eager region-wide coordinate table.
    if has_spatial:
        try:
            idx_bytes = bytes(arc.get_entry_by_path(
                "routing-data/graph-cells-index.bin").get_item().content)
            idx_version = int.from_bytes(idx_bytes[4:8], "little")
        except Exception as exc:
            return ("fail", f"spatial index unreadable: {exc}")
        idx_mb = cells_index_bytes / (1024 * 1024)
        if idx_version < 3:
            return ("warn",
                    f"legacy spatial SZCI v{idx_version} ({cell_count} cells, "
                    f"{idx_mb:.0f} MB index) — eager global coordinates remain")
        return ("pass",
                f"spatial SZCI v{idx_version} ({cell_count} cells, "
                f"{idx_mb:.0f} MB index) — cell-local coordinates")

    # Shape 1: monolithic.
    if has_monolithic:
        mono_mb = mono_bytes / (1024 * 1024)
        extra = f" (+ {chunk_count} chunks for PWA)" if chunk_count else ""
        # Which SZRG version (docs/formats.md, "Version support"): read the
        # header from the first chunk, or from graph.bin when it is small
        # enough to load; v5 is also recognisable by its SZGM companion.
        version = None
        try:
            src = ("routing-data/graph-chunk-0000.bin" if chunk_count
                   else "routing-data/graph.bin")
            item = arc.get_entry_by_path(src).get_item()
            if chunk_count or item.size <= 256 * 1024 * 1024:
                head = bytes(memoryview(item.content)[:8])
                if head[:4] == b"SZRG":
                    version = int.from_bytes(head[4:8], "little")
        except Exception:
            version = None
        if (arc.has_entry_by_path("routing-data/graph-geoms.bin")
                or arc.has_entry_by_path("routing-data/graph-geoms-chunk-manifest.json")):
            version = 5
        vtxt = f"SZRG v{version}" if version else "SZRG (version not read)"
        if version in (2, 3, 5):
            return ("warn", f"legacy monolithic {vtxt} graph.bin "
                            f"({mono_mb:.0f} MB){extra}")
        return ("pass", f"monolithic {vtxt} graph.bin ({mono_mb:.0f} MB){extra}")

    # Shape 3: chunked-only. Always bad.
    if chunk_count > 0:
        total_mb = chunk_bytes / (1024 * 1024)
        return ("fail",
                f"chunked-only graph ({chunk_count} chunks, "
                f"{total_mb:.0f} MB) — Kiwix native clients cannot load; "
                f"emit spatial (--spatial-chunk-scale 10) or monolithic "
                f"(--unchunk-graph).")
    return ("fail",
            "hasRouting=True but no graph.bin or spatial index found")


def _chk_tile_corners(arc) -> tuple[str, str]:
    """Tiles at the extremes — polar rows and dateline columns — must
    still decode cleanly. A tilemaker or downloader corner-case that
    truncated these would be invisible except at a dateline-crossing
    region (none today, but future-proofing)."""
    # Pick the highest z present (cheap, don't scan all).
    max_z = next((z for z in range(MAX_TILE_ZOOM, -1, -1)
                  if next(_items_with_prefix(arc, f"tiles/{z}/"), None) is not None), -1)
    if max_z < 0:
        return ("skip", "no tiles/")
    n = 1 << max_z
    # The corner + extremes the build could mishandle.
    probes = [
        (0, 0),
        (n - 1, 0),
        (0, n - 1),
        (n - 1, n - 1),
    ]
    results = []
    for x, y in probes:
        p = f"tiles/{max_z}/{x}/{y}.pbf"
        try:
            e = arc.get_entry_by_path(p)
            size = e.get_item().size
            results.append(f"({x},{y})={size}B")
        except Exception:
            # Missing corner tile is expected for non-global regions —
            # the bbox doesn't extend there. Not a bug.
            pass
    if not results:
        return ("pass", f"z={max_z} corners absent (regional bbox)")
    return ("pass", f"z={max_z} corners: {results}")


_RANGE_SHAPE = re.compile(r"r[0-9a-fA-FxX_ +-]*\.[0-9a-fA-FxX_ +-]*")


def _search_range_problems(chunks: dict, char_split: dict,
                           char_ranges: dict) -> list[str]:
    """Grouped-sibling invariants (docs/search-prefix-locality.md#grouped-siblings):

    * no range token under ``char_split`` -- a viewer that predates ranges
      compares tokens by equality and would find nothing under it;
    * under ``char_ranges`` a range token is exactly ``r<lo>.<hi>`` in
      lowercase hex with lo <= hi, only as a path's last token, and every
      prefix listed there has at least one;
    * per parent path and tier (from the leaf names in ``chunks``), ranges
      do not overlap and contain no sibling that has a leaf of its own -- a
      typed character would read two leaves, or the wrong one.
    """
    from cloud.search_shards import LEAF_SEP, range_bounds, token_cp
    out: list[str] = []

    def looks_like_range(tok: str) -> bool:
        return tok[:1] == "r" and len(tok) > 1 and (
            range_bounds(tok) is not None or bool(_RANGE_SHAPE.fullmatch(tok)))

    for prefix, paths in char_split.items():
        for path in paths:
            if any(looks_like_range(t) for t in path.split(LEAF_SEP)):
                out.append(f"{prefix}~{path}: range under char_split")
    for prefix, paths in char_ranges.items():
        n_ranges = 0
        for path in paths:
            toks = path.split(LEAF_SEP)
            for i, t in enumerate(toks):
                if not looks_like_range(t):
                    continue
                b = range_bounds(t)
                if b is None:
                    out.append(f"{prefix}~{path}: malformed range {t!r}")
                elif b[0] > b[1]:
                    out.append(f"{prefix}~{path}: range lo > hi")
                elif i != len(toks) - 1:
                    out.append(f"{prefix}~{path}: range not the last token")
                else:
                    n_ranges += 1
        if not n_ranges:
            out.append(f"{prefix}: listed under char_ranges with no range")
        # Leaves by (parent path, tier): the leaf name is prefix~path~tier,
        # the tier possibly followed by -<hash> children.
        groups: dict[tuple[tuple[str, ...], str], tuple[list, set]] = {}
        for name in chunks:
            parts = name.split(LEAF_SEP)
            if parts[0] != prefix or len(parts) < 3:
                continue
            tier = parts[-1].split("-", 1)[0]
            path = parts[1:-1]
            ranges, singles = groups.setdefault((tuple(path[:-1]), tier), ([], set()))
            b = range_bounds(path[-1])
            if b is not None:
                ranges.append((b[0], b[1], path[-1]))
            else:
                c = token_cp(path[-1])
                if c is not None:
                    singles.add(c)
        for (parent, tier), (ranges, singles) in groups.items():
            where = LEAF_SEP.join((prefix, *parent))
            rs = sorted(set(ranges))
            for (_lo1, hi1, t1), (lo2, _hi2, t2) in itertools.pairwise(rs):
                if lo2 <= hi1:
                    out.append(f"{where} tier {tier}: ranges {t1} and {t2} overlap")
            for lo, hi, t in rs:
                inside = sorted(c for c in singles if lo <= c <= hi)
                if inside:
                    out.append(f"{where} tier {tier}: range {t} contains "
                               f"sibling U+{inside[0]:04X}")
    return out


def _chk_search_data_sizes(arc) -> tuple[str, str]:
    """Guard against the Japan ``__.json`` crash class. Two tiers:

      * ≥ 200 MB = hard fail (confirmed to crash Kiwix Desktop "find")
      * 50–200 MB = warn (suspicious density, may slow or crash specific
        clients — needs human review before shipping)
    """
    try:
        raw = bytes(
            arc.get_entry_by_path("search-data/manifest.json").get_item().content
        )
        mani = json.loads(raw)
    except Exception as exc:
        return ("fail", f"search-data/manifest.json unparseable: {exc}")
    chunks = mani.get("chunks", {})
    failed: list[tuple[str, int]] = []
    warned: list[tuple[str, int]] = []
    big_leaf: list[tuple[str, int]] = []
    biggest = (0, "")
    missing: list[str] = []
    sub_chunks = mani.get("sub_chunks") or {}
    char_split = mani.get("char_split") or {}
    # Prefixes whose plan groups small siblings under a range token
    # (cloud/search_shards.py GROUP_BYTES): the same invariants apply.
    char_ranges = mani.get("char_ranges") or {}
    for key, val in (("chunks", chunks), ("sub_chunks", sub_chunks),
                     ("char_split", char_split), ("char_ranges", char_ranges)):
        if not isinstance(val, dict) or not all(
                isinstance(v, list) and all(isinstance(x, str) for x in v)
                for v in (val.values() if key != "chunks" else ())):
            return ("fail", f"search-data/manifest.json: {key} is not a map of "
                            f"{'counts' if key == 'chunks' else 'lists of names'}")
    bad_ranges = _search_range_problems(chunks, char_split, char_ranges)
    for prefix in chunks:
        try:
            e = arc.get_entry_by_path(f"search-data/{prefix}.json")
            size = e.get_item().size
        except Exception:
            # Declared in the manifest but absent from the ZIM. A prefix
            # that was hot-split lives in sub-files instead, so only
            # count it missing when it has no sub_chunks either.
            if not sub_chunks.get(prefix):
                missing.append(prefix)
            continue
        if size > biggest[0]:
            biggest = (size, prefix)
        if size > SEARCH_CHUNK_FAIL_MB * 1024 * 1024:
            failed.append((prefix, size))
        elif size > SEARCH_CHUNK_WARN_MB * 1024 * 1024:
            warned.append((prefix, size))
        # A name query reads one tier-c/tier-p leaf in full, so those have a
        # much tighter bar than the 200 MB crash guard.
        if "~" in prefix:
            tier = prefix.rsplit("~", 1)[-1].split("-", 1)[0]
            if tier in ("c", "p") and size > SEARCH_LEAF_FAIL_MB * 1024 * 1024:
                big_leaf.append((prefix, size))
    # Character-split invariants (docs/search-prefix-locality.md).
    bad_union: list[str] = []
    bad_paths: list[str] = []
    def _expand(name: str, seen: set[str] | None = None) -> set[str]:
        """Leaf names under a declared entry, following sub_chunks down.
        A later repackage can hash-split a character leaf (ca~r~c becomes
        ca~r~c-0…f with sub_chunks['ca~r~c'] naming them), so comparing
        sub_chunks['ca'] to the chunk keys directly would fail a ZIM that is
        perfectly consistent."""
        seen = seen if seen is not None else set()
        if name in seen:
            return set()
        seen.add(name)
        if name in chunks:
            return {name}
        children = sub_chunks.get(name) or []
        if not children:
            # A declared name that is neither a chunk nor a parent: old
            # clients fetch exactly what sub_chunks lists, so a dead entry
            # means a 404 for them. Return it so the comparison below fails.
            return {name}
        out: set[str] = set()
        for child in children:
            out |= _expand(child, seen)
        return out

    # A reader takes char_split first and would never see the ranges.
    in_both = sorted(set(char_split) & set(char_ranges))
    for prefix, paths in [*char_split.items(), *char_ranges.items()]:
        declared = sub_chunks.get(prefix) or []
        leaves = {k for k in chunks
                  if k.startswith(prefix + "~") and k.split("~", 1)[0] == prefix}
        reachable: set[str] = set()
        for entry in declared:
            reachable |= _expand(entry)
        if not declared or reachable != leaves:
            # Old clients (iOS, in-ZIM apps) resolve a prefix through
            # sub_chunks; a list that is empty or misses leaves makes them
            # return nothing rather than merely being slow.
            bad_union.append(prefix)
            continue
        for path in paths:
            if not any(k.startswith(f"{prefix}~{path}~") for k in chunks):
                bad_paths.append(f"{prefix}~{path}")
    if failed:
        tb = ", ".join(f"{p}={s/1e6:.0f}MB" for p, s in failed[:3])
        return ("fail",
                f"{len(failed)} chunk(s) ≥ {SEARCH_CHUNK_FAIL_MB} MB: {tb}")
    if missing:
        return ("fail",
                f"{len(missing)} manifest chunk(s) absent from the ZIM "
                f"(declared but never written): {', '.join(missing[:5])}"
                f"{'…' if len(missing) > 5 else ''}")
    if big_leaf:
        tb = ", ".join(f"{p}={s/1e6:.0f}MB" for p, s in big_leaf[:3])
        return ("fail",
                f"{len(big_leaf)} name-query leaf/leaves ≥ "
                f"{SEARCH_LEAF_FAIL_MB} MB: {tb}")
    if bad_ranges:
        return ("fail",
                f"{len(bad_ranges)} malformed range path(s): "
                f"{'; '.join(bad_ranges[:3])}{'…' if len(bad_ranges) > 3 else ''}")
    if in_both:
        return ("fail",
                f"{len(in_both)} prefix(es) in both char_split and "
                f"char_ranges: {', '.join(in_both[:5])}")
    if bad_union:
        return ("fail",
                f"sub_chunks must list exactly the leaves of each split "
                f"prefix; wrong for: {', '.join(bad_union[:5])}"
                f"{'…' if len(bad_union) > 5 else ''}")
    if bad_paths:
        return ("fail",
                f"{len(bad_paths)} char_split path(s) resolve to no chunk: "
                f"{', '.join(bad_paths[:5])}")
    if len(raw) > SEARCH_MANIFEST_FAIL_MB * 1024 * 1024:
        return ("fail",
                f"search-data/manifest.json is {len(raw)/1e6:.1f} MB "
                f"(over {SEARCH_MANIFEST_FAIL_MB} MB; parsed on every load)")
    if warned:
        tb = ", ".join(f"{p}={s/1e6:.0f}MB" for p, s in warned[:3])
        return ("warn",
                f"{len(warned)} chunk(s) between {SEARCH_CHUNK_WARN_MB}–{SEARCH_CHUNK_FAIL_MB} MB: {tb}")
    detail = (f"{len(chunks)} chunks; biggest {biggest[1]!r}="
              f"{biggest[0]/1e6:.1f}MB; manifest {len(raw)/1e6:.1f}MB")
    if char_split or char_ranges:
        detail += f"; {len(char_split) + len(char_ranges)} char-split prefix(es)"
    if char_ranges:
        detail += f" ({len(char_ranges)} with grouped siblings)"
    return ("pass", detail)


def _chk_category_shards(arc) -> tuple[str, str]:
    """Every shard the category manifest declares is in the ZIM. One missing
    fails the ZIM: the Find page then silently stops naming the nearest city,
    and no other check notices."""
    try:
        data = bytes(arc.get_entry_by_path("category-index/manifest.json").get_item().content)
    except Exception:
        return ("skip", "no category manifest")
    mani = json.loads(data)
    sharded = (mani.get("category_shards") or {}) if isinstance(mani, dict) else {}
    if not sharded:
        return ("skip", "no sharded category")
    n = 0
    for slug, meta in sharded.items():
        subs = (meta or {}).get("sub_chunks") or []
        if not subs:
            return ("fail", f"category_shards.{slug} declares no shards")
        absent = [s for s in subs if not arc.has_entry_by_path(f"category-index/{slug}-{s}.json")]
        if absent:
            return ("fail",
                    f"category_shards.{slug}: {len(absent)} shard(s) missing "
                    f"from the ZIM, first {slug}-{absent[0]}.json")
        n += len(subs)
    return ("pass", f"{len(sharded)} sharded categories, {n} shards present")


def _chk_category_index(arc) -> tuple[str, str]:
    """The category files a viewer fetches whole are not too big (a warning
    even over the "fail" cap: published maps are, and still work)."""
    try:
        data = bytes(arc.get_entry_by_path("category-index/manifest.json").get_item().content)
    except Exception:
        return ("skip", "not present (older schema)")
    mani = json.loads(data)
    # Newer builds write {"total": N, "categories": {slug: count}} (a
    # dict); older ones a flat list. len(mani) on the dict reported the
    # 2–3 top-level keys as the category count.
    cats = mani.get("categories") if isinstance(mani, dict) else mani
    size = len(cats) if isinstance(cats, (list, dict)) else 0
    if size == 0:
        return ("warn", "manifest declares no categories")
    # places.html fetches category-index/place.json whole, on load, to name
    # the city nearest the viewport — 109 MB on china (whose browser gate
    # fails on it) and 480 MB on europe. Sharded builds record the shards in
    # the manifest and the viewer fetches only the nearest one.
    # Only the files a viewer fetches WHOLE: place.json for the reverse
    # geocoder (unless the build sharded it) and poi/park, which the legacy
    # chip path still loads. Scanning every slug failed brazil on
    # water.json=102 MB, which nothing ever loads.
    sharded = (mani.get("category_shards") or {}) if isinstance(mani, dict) else {}
    watched = [s for s in ("place", "poi", "park")
               if isinstance(cats, dict) and s in cats and s not in sharded]
    biggest = (0, "")
    for slug in watched:
        try:
            sz = arc.get_entry_by_path(f"category-index/{slug}.json").get_item().size
        except Exception:
            continue                      # sharded or absent: nothing to load
        if sz > biggest[0]:
            biggest = (sz, slug)
    detail = f"{size} categories"
    if biggest[0]:
        detail += f"; biggest {biggest[1]}.json={biggest[0]/1e6:.1f}MB"
    if biggest[0] > CATEGORY_FILE_FAIL_MB * 1024 * 1024:
        return ("fail",
                f"category-index/{biggest[1]}.json is {biggest[0]/1e6:.0f} MB and is "
                f"fetched whole by the Find page (cap {CATEGORY_FILE_FAIL_MB} MB)")
    if biggest[0] > CATEGORY_FILE_WARN_MB * 1024 * 1024:
        return ("warn", detail + f" — over {CATEGORY_FILE_WARN_MB} MB on page load")
    return ("pass", detail)


def _chk_streetzim_meta(arc) -> tuple[str, str]:
    try:
        data = bytes(arc.get_entry_by_path("streetzim-meta.json").get_item().content)
    except Exception:
        return ("skip", "not present (older schema)")
    meta = json.loads(data)
    missing = {"name", "buildDate"} - set(meta.keys())
    if missing:
        return ("warn", f"streetzim-meta missing {missing}")
    return ("pass",
            f"name={meta.get('name')!r} date={meta.get('buildDate')} "
            f"hasRouting={meta.get('hasRouting')}")


def _chk_routing(arc, cfg, zim_path: str, load=None) -> tuple[str, str]:
    """Validate routing layout: monolithic, chunked, or spatial. Catches
    the big-cluster (>500MB) and chunk-size regressions."""
    has = bool(cfg.get("hasRouting"))
    # Spatial layout?
    spatial_idx = None
    try:
        arc.get_entry_by_path("routing-data/graph-cells-index.bin")
        spatial_idx = "spatial"
    except Exception:
        pass
    # Check cluster-size guard on every routing-data entry
    too_big = []
    routing_total = 0
    for e in _items_with_prefix(arc, "routing-data/"):
        try:
            size = e.get_item().size
        except Exception:
            continue
        routing_total += size
        if size > MAX_ROUTING_ENTRY_MB * 1024 * 1024:
            too_big.append((e.path, size))
    if too_big:
        tb = ", ".join(f"{p}={s/1e6:.0f}MB" for p, s in too_big[:3])
        return ("fail",
                f"{len(too_big)} routing entry(ies) > {MAX_ROUTING_ENTRY_MB}MB "
                f"(fzstd cluster cap): {tb}")
    if not has:
        return ("skip", "hasRouting=False")
    if routing_total == 0:
        return ("fail", "hasRouting=True but no routing-data entries")

    # Sample a route. Layout-aware.
    try:
        if spatial_idx:
            from streetzim.routing.spatial import load_spatial_from_zim
            from streetzim.routing.spatial_astar import find_route_spatial
            sg = load_spatial_from_zim(zim_path, cache_limit=8)
            # Pick an arbitrary source node with at least one edge.
            cell0 = sg._ensure_cell(0)
            if cell0.node_count < 2:
                return ("warn", "spatial · cell 0 has too few nodes")
            if cell0.nodes_scaled.shape[0]:
                s = cell0.base_node
                e = cell0.base_node + min(50, cell0.node_count - 1)
            else:
                s = int(cell0.cell_nodes_global[0])
                e = int(cell0.cell_nodes_global[min(50, cell0.node_count - 1)])
            r = find_route_spatial(sg, s, e, max_pops=500_000)
            status = "ok" if r else "unreachable"
            return ("pass",
                    f"spatial · {sg._index.num_cells} cells · "
                    f"sample route {status} · "
                    f"total routing-data={routing_total/1e6:.0f}MB")
        else:
            from streetzim.routing.reader import load_from_zim
            from streetzim.routing.astar import find_route
            g = (load or load_from_zim)(zim_path)
            s, e = 0, min(g.num_nodes - 1, 1000)
            r = find_route(g, s, e, max_pops=500_000)
            status = "ok" if r else "unreachable"
            return ("pass",
                    f"v{g.version} · {g.num_nodes:,} nodes · "
                    f"sample route {status} · "
                    f"total routing-data={routing_total/1e6:.0f}MB")
    except Exception as exc:
        return ("fail", f"routing parse or sample route threw: {exc!r}")


def _bbox_from_zim(arc) -> tuple[float, float, float, float] | None:
    """Pull the (minLon, minLat, maxLon, maxLat) bbox from streetzim-meta or
    map-config. Returns None when neither carries a usable bbox."""
    try:
        meta = json.loads(bytes(arc.get_entry_by_path("streetzim-meta.json").get_item().content))
        b = meta.get("bbox")
        if isinstance(b, dict):
            return (b["minLon"], b["minLat"], b["maxLon"], b["maxLat"])
    except Exception:
        pass
    cfg = _map_config(arc)
    for k in ("bbox", "bounds"):
        v = cfg.get(k)
        if isinstance(v, (list, tuple)) and len(v) == 4:
            return tuple(v)  # assume [minLon, minLat, maxLon, maxLat]
    return None


def _expected_tile_count(bbox, zoom: int) -> int:
    """Number of z/x/y tiles whose extent intersects bbox at zoom ``zoom``.

    A bbox across the antimeridian has maxLon past 180 (streetzim/area.py):
    its two sides are counted, the columns they share (z0) once."""
    import math
    minlon, minlat, maxlon, maxlat = bbox
    if maxlon > 180:
        n = 1 << zoom
        west = _expected_tile_count((minlon, minlat, 180.0, maxlat), zoom)
        east = _expected_tile_count((-180.0, minlat, maxlon - 360.0, maxlat), zoom)
        rows = _expected_tile_count((-180.0, minlat, -180.0, maxlat), zoom)
        # Columns of each side; a column both have is counted once.
        west_cols = west // rows if rows else 0
        east_cols = east // rows if rows else 0
        shared = max(0, west_cols + east_cols - n)
        return (west_cols + east_cols - shared) * rows
    n = 1 << zoom
    def lon2x(lon: float) -> int:
        return int((lon + 180.0) / 360.0 * n)
    def lat2y(lat: float) -> int:
        lat = max(min(lat, 85.05112878), -85.05112878)
        rad = math.radians(lat)
        return int((1 - math.log(math.tan(rad) + 1 / math.cos(rad)) / math.pi)
                   / 2 * n)
    x_min, x_max = max(0, lon2x(minlon)), min(n - 1, lon2x(maxlon))
    # y increases SOUTHWARD in slippy-map coords, so maxlat → smaller y
    y_min, y_max = max(0, lat2y(maxlat)), min(n - 1, lat2y(minlat))
    if x_max < x_min or y_max < y_min:
        return 0
    return (x_max - x_min + 1) * (y_max - y_min + 1)


def _audit_tiles(arc) -> tuple[str, str]:
    """Enumerate every tile entry by path, bucket by (kind, zoom), compare
    actual counts to bbox-expected counts. No content reads — just
    metadata iteration, so a full Japan-scale audit runs in ~20 s.

    Gates on failure patterns we've actually seen in broken builds:

      * coarse zooms (≤ z8) must be 100% — every such cell touches land
        or coast on any real region
      * no deep zoom below 5% — that's "tilemaker bailed"
      * no "cliff drop": child zoom's land-fraction must be ≥ 10% of its
        parent's land-fraction (a sudden 10× drop means whatever built
        that zoom crashed mid-way)

    Low absolute coverage alone is NOT a fail — Japan is 7.5% land in
    its bbox and that's fine. We just surface the per-zoom numbers in
    the detail so humans can sanity-check them.

    Paths we recognise:
      - tiles/<z>/<x>/<y>.pbf          → vector
      - satellite/<z>/<x>/<y>.<ext>    → satellite
      - terrain/<z>/<x>/<y>.webp       → terrain
    """
    bbox = _bbox_from_zim(arc)
    if bbox is None:
        return ("warn", "no bbox in streetzim-meta / map-config — "
                        "cannot compute expected tile counts")

    cfg = _map_config(arc)
    max_zooms = {
        "vector": 14,
        "satellite": int(cfg.get("satelliteMaxZoom") or 0) or None,
        "terrain": int(cfg.get("terrainMaxZoom") or 0) or None,
    }
    # A map in map positions (streetzim/polar_terrain.py) has a terrain tile
    # only where there is land, and its flat ice makes tiles as small as an
    # empty one. Nor has it a vector tile where nothing is mapped: the ice
    # sheet's inside, the box's corners past the map's edge.
    own_terrain = bool(cfg.get("projection"))

    counts: dict[tuple[str, int], int] = {}
    # Blank-tile ledger: (kind, zoom) → list of (path, size) for tiles ≤
    # BLANK_TILE_BYTES. Satellite over ocean legitimately compresses to
    # ~300-500 B per memory note; terrain blanks are the VRT-race bug
    # (44 B WebP of all-zero elevation). We still record satellite-tiny
    # tiles for the reporter but don't gate on them.
    blanks: dict[tuple[str, int], list[tuple[str, int]]] = {}
    kinds = {"satellite/": "satellite", "terrain/": "terrain", "tiles/": "vector"}
    for e in itertools.chain.from_iterable(_items_with_prefix(arc, k) for k in kinds):
        path = e.path
        folder, _, rest = path.partition("/")
        kind = kinds[folder + "/"]
        slash = rest.find("/")
        if slash < 0:
            continue
        try:
            z = int(rest[:slash])
        except ValueError:
            continue
        counts[(kind, z)] = counts.get((kind, z), 0) + 1
        # Cheap size-only probe — reads only the entry item, not
        # decompressed content (for compressed clusters this is still
        # close to a decompress, but libzim caches the cluster so
        # neighboring entries amortize).
        try:
            size = e.get_item().size
        except Exception:
            continue
        if size <= BLANK_TILE_BYTES:
            blanks.setdefault((kind, z), []).append((path, size))

    fails: list[str] = []
    summaries: list[str] = []

    for (kind, declared_max) in (("vector", 14),
                                  ("satellite", max_zooms["satellite"]),
                                  ("terrain", max_zooms["terrain"])):
        if kind != "vector" and declared_max is None:
            continue
        # Skip tile kinds absent from the ZIM (handled elsewhere).
        if not any(k == kind for (k, _z) in counts):
            continue
        zmax = 14 if kind == "vector" else declared_max
        # Terrain built without a world DEM starts at the lowest zoom the
        # viewer can show (map-config terrainMinZoom, streetzim/terrain.py).
        zmin = int(cfg.get("terrainMinZoom") or 0) if kind == "terrain" else 0

        zoom_frac: dict[int, float] = {}
        per_zoom_summary: list[str] = []
        for z in range(zmin, zmax + 1):
            actual = counts.get((kind, z), 0)
            expected = _expected_tile_count(bbox, z)
            if expected == 0:
                continue
            frac = actual / expected
            zoom_frac[z] = frac
            per_zoom_summary.append(f"z{z}={actual}/{expected}({frac*100:.0f}%)")

            # Gate 1: coarse zoom must be complete.
            if (z <= COARSE_ZOOM_CUTOFF and actual < expected
                    and not (kind in ("terrain", "vector") and own_terrain)):
                fails.append(
                    f"{kind}-z{z}: {actual}/{expected} — every "
                    f"coarse-zoom cell should be populated"
                )
        # Gate 2: cliff drop between consecutive zooms. We compare the
        # COVERAGE RATIO zooms, not absolute counts (a quarter of the
        # tiles in the bbox at z+1 is normal because bbox area per tile
        # quarters). If z+1's fraction-of-expected drops to <10% of z's
        # fraction, the deeper zoom stage probably failed.
        for z in range(1, zmax + 1):
            if z not in zoom_frac or (z - 1) not in zoom_frac:
                continue
            parent = zoom_frac[z - 1]
            child = zoom_frac[z]
            if parent > 0 and (child / parent) < PARENT_DROP_FAIL:
                fails.append(
                    f"{kind}-z{z}: coverage dropped to "
                    f"{child/parent*100:.1f}% of z{z-1} — probable build crash"
                )

        summaries.append(f"{kind}: " + ", ".join(per_zoom_summary))

    # Blank-terrain gate — the VRT-race bug produces user-visible gaps
    # at whatever zoom the regen bailed on. Any terrain tile ≤ 500 B is
    # a blank. Group by zoom so the report stays short on large ZIMs.
    terrain_blanks_by_z: dict[int, int] = {}
    for (kind, z), tiles in blanks.items():
        if kind == "terrain":
            terrain_blanks_by_z[z] = len(tiles)
    if terrain_blanks_by_z and not own_terrain:
        total_blank = sum(terrain_blanks_by_z.values())
        per_z = ", ".join(f"z{z}={n}" for z, n in sorted(terrain_blanks_by_z.items()))
        # Include up to 3 concrete tile paths so the person debugging
        # knows where to look.
        sample_tiles = []
        for z in sorted(terrain_blanks_by_z):
            for p, s in blanks[("terrain", z)][:1]:
                sample_tiles.append(f"{p}={s}B")
                if len(sample_tiles) >= 3:
                    break
            if len(sample_tiles) >= 3:
                break
        fails.append(
            f"terrain: {total_blank} blank tile(s) ({per_z}) — "
            f"VRT-race bug. Examples: {'; '.join(sample_tiles)}"
        )

    if fails:
        return ("fail", " | ".join(fails[:5]))
    # Always return the full breakdown so humans can eyeball it — even
    # on pass. Keeps surprising numbers visible in CI logs.
    return ("pass", " | ".join(summaries) or "no tile layers")


# ---- Orchestration ------------------------------------------------------


def validate(zim_path: str, *, audit_tiles: bool = False) -> list[Result]:
    from libzim.reader import Archive
    results: list[Result] = []
    try:
        arc = Archive(zim_path)
    except Exception as exc:
        results.append(Result("zim_opens", "error", "fail",
                              f"{type(exc).__name__}: {exc}"))
        return results
    return _populate_results(results, arc, zim_path, audit_tiles)


# False-positive patterns to filter out of zimcheck's "Invalid internal
# links" output. zimcheck heuristically scans HTML for href-like
# substrings; some of our identifiers (MapLibre source/layer names like
# `mcpzim-places`) get matched even though they're string literals
# inside JavaScript, not actual href values. The viewer works
# correctly in Kiwix, browsers, and PWA — the warning is bookkeeping
# noise. Add new entries here when new MapLibre source/layer IDs hit
# this pattern.
# MapLibre source/layer IDs that zimcheck (libzim variant) heuristically
# flags because they appear inside JS string literals that look href-like.
_ZIMCHECK_KNOWN_FALSE_POSITIVE_LINKS = (
    "mcpzim-places",
    "mcpzim-places-dots",
    "mcpzim-places-labels",
)

# zimru's "Invalid internal links" output groups lines into sub-blocks of:
#     "  The following links:"
#     "- <link>"
#     "(<resolved-target>) were not found in article <source-page>"
# These (resolved-target, link) pairs are known false positives the
# Kiwix/PWA viewer handles correctly via fragment-aware navigation —
# zimcheck's static scanner doesn't model the runtime hash routing.
# When EVERY sub-block matches one of these known patterns we drop the
# whole block. Anything unrecognized still surfaces.
_ZIMCHECK_KNOWN_FALSE_POSITIVE_PAIRS = (
    # search/N-N.html links to "index.html#dest=…&label=…" — zimru
    # resolves the relative path to "search/index.html" which doesn't
    # exist. Production Kiwix/PWA viewer handles the hash correctly.
    ("search/index.html", "search/"),
)


def _zimcheck_timeout() -> float:
    """zimcheck's time limit in seconds: STREETZIM_ZIMCHECK_TIMEOUT when it is
    a positive number up to a day (larger makes subprocess.run raise, which
    would read as "zimcheck unrunnable"), else 5400. zimru on the
    35 GB and 61 GB maps ran past 1800 s while builds shared the disk
    (2026-10-18), and united-states took 5,727 s on 10-19: 5400 still leaves
    the driver's `timeout 10800` room for the other checks. A caller's own
    outer timeout still caps it."""
    import math
    try:
        v = float(os.environ.get("STREETZIM_ZIMCHECK_TIMEOUT", ""))
    except ValueError:
        return 5400.0
    return v if math.isfinite(v) and 0 < v <= 86400 else 5400.0


def _chk_zimcheck_external(zim_path: str) -> tuple[str, str]:
    """Run Kiwix's `zimcheck` binary and parse the verdict.

    Catches what our in-house checks miss — primarily broken internal
    HTML links from search/<slug>.html pages (those went undetected for
    months until 2026-04-26 when a user ran zimcheck against an upload
    and reported it failing).

    Skips when zimcheck isn't installed or cannot start (its libzim/xapian
    linkage is broken) — the in-house checks still run — unless
    STREETZIM_REQUIRE_ZIMCHECK=1, which makes that a failure. A zimcheck that
    started must reach its verdict: a crash, an out-of-memory kill or no
    output is a failure, never a pass.
    """
    import shutil
    import subprocess
    # libzim's zimcheck is HTML-link-crawler-bound and scales O(article
    # count). Canada (28 GB / 30 M routing nodes / 35 M entries) ran
    # past the 1800 s timeout; libzim has no parallelism for the link
    # walk. The Rust port `zimru` is ~20× faster on the same workload
    # and does the same broken-internal-link check that surfaced our
    # search/<slug>.html bug. Daisy's standing rule was "only use it
    # if it agrees with the original slower zimcheck" — for huge ZIMs
    # libzim isn't feasible, so we fall through to zimru with the same
    # false-positive filter applied. For sub-15 GB ZIMs the libzim
    # binary is the source of truth as before.
    # Prefer zimru (Rust port, ~20× faster) when available — Daisy:
    # "we can use zimru zimcheck for now". Falls through to libzim's
    # zimcheck binary on dev hosts that don't have zimru built.
    zimru = os.environ.get("ZIMRU_ZIMCHECK") or os.path.expanduser(
        "~/experiments/zimru/target/release/zimcheck")
    if os.path.isfile(zimru):
        bin_path = zimru
        kind = "zimru (rust)"
    else:
        bin_path = shutil.which("zimcheck")
        kind = "libzim zimcheck"
    def cannot_run(why: str) -> tuple[str, str]:
        if os.environ.get("STREETZIM_REQUIRE_ZIMCHECK") == "1":
            return "fail", f"{why} (STREETZIM_REQUIRE_ZIMCHECK=1)"
        return "skip", why

    if not bin_path:
        # "pass" here silently lost the link checker that caught the
        # search/<slug>.html bug. Report a skip (visible in the summary)
        # and let release hosts insist on it via STREETZIM_REQUIRE_ZIMCHECK=1.
        return cannot_run("zimcheck binary not on PATH (install kiwix-tools / zimru on release hosts)")
    # Homebrew's zimcheck on macOS links against an older xapian than
    # what's installed; the patched libzim under
    # python-libzim/libzim/libzim.dylib has the missing symbol. Try
    # to surface it so zimcheck loads cleanly.
    env = dict(os.environ)
    patched = os.environ.get("PATCHED_LIBZIM_DIR") or os.path.expanduser(
        "~/experiments/python-libzim/libzim")
    if os.path.isdir(patched):
        existing = env.get("DYLD_LIBRARY_PATH", "")
        env["DYLD_LIBRARY_PATH"] = (patched + ":" + existing).rstrip(":")
    # Big regions take much longer than small. Australia-NZ (6 GB +
    # 6.8 M routing nodes) hit 600 s and false-failed; libzim
    # zimcheck on canada (28 GB) is even worse. 1800 s covers
    # everything we ship today on a quiet host; legit zimcheck failures
    # surface in well under a minute on smaller ZIMs. With the disk
    # shared by builds, zimru on united-states (35 GB) and europe (61 GB)
    # ran past 1800 s (viewer rollout, 2026-10-18): 5400 s by default now,
    # STREETZIM_ZIMCHECK_TIMEOUT for more (_zimcheck_timeout).
    timeout = _zimcheck_timeout()
    try:
        # It prints links percent-decoded: "caf%E9.html" is not UTF-8.
        proc = subprocess.run([bin_path, zim_path], capture_output=True,
                              encoding="utf-8", errors="replace", env=env, timeout=timeout)
    except subprocess.TimeoutExpired:
        return "fail", f"zimcheck timed out after {timeout:g} s"
    except OSError as exc:
        return cannot_run(f"zimcheck unrunnable: {exc}")
    out = (proc.stdout or "") + "\n" + (proc.stderr or "")
    # If zimcheck itself can't load (xapian symbol mismatch etc.),
    # the binary exits early with a dyld error — treat as skipped
    # so a broken local install doesn't hard-fail the whole pipeline.
    # (macOS's messages, then Linux's.)
    if "Overall Test Status:" not in out and (
            "Symbol not found" in out or ("dyld" in out and "Library not loaded" in out)
            or "error while loading shared libraries" in out or "symbol lookup error" in out):
        return cannot_run("zimcheck binary failed to load libraries")
    # zim-tools (3.2 and 3.8) and zimru both end with "Overall Test Status:
    # Pass" or "Fail" (tests/langpack/test_run_gates.py says so of zimru's),
    # and exit 0 only for Pass. The last such line counts: an earlier one may
    # be a link it quotes. As tools/langpack/gatelib.py zimcheck_log_passed.
    verdicts = [ln for ln in out.splitlines() if "Overall Test Status:" in ln]
    if proc.returncode < 0 or not verdicts:
        how = (f"was killed by signal {-proc.returncode}" if proc.returncode < 0
               else f"exited {proc.returncode} without a verdict")
        said = out.strip().splitlines()
        return "fail", f"zimcheck {how}" + (f"; last line: {said[-1].strip()[:200]}" if said else "")
    passed = verdicts[-1].strip().endswith("Overall Test Status: Pass")
    # zimcheck groups errors into multi-line blocks: a "[ERROR] Foo:"
    # header followed by indented child lines. zimru's "Invalid internal
    # links found:" block can contain MANY sub-blocks separated by
    # "(resolved-target) were not found in article source-page" lines —
    # the parser must capture all of them under the same header so the
    # filter can categorize each sub-block as known-FP or unknown.
    real_blocks = []
    n_blocks = 0
    cur_header = None
    cur_body = []

    def _classify_invalid_links_subblocks(body):
        """Walk an "Invalid internal links" body and split it into
        sub-blocks of (link_lines, context_line). Each sub-block ends
        with a parenthetical "(resolved) were not found in article
        source" line. Returns a list of dicts with link_lines + context.
        """
        sub_blocks = []
        cur = {"link_lines": [], "context": None}
        for ln in body:
            stripped = ln.strip()
            if stripped.startswith("(") and "were not found" in stripped:
                cur["context"] = stripped
                sub_blocks.append(cur)
                cur = {"link_lines": [], "context": None}
            elif stripped.startswith("- "):
                cur["link_lines"].append(stripped)
            # "  The following links:" and other decorative lines: ignore
        if cur["link_lines"] or cur["context"]:
            sub_blocks.append(cur)
        return sub_blocks

    def _is_subblock_false_positive(sb):
        """A sub-block is a known false positive if EVERY link line
        matches a known FP pattern (the per-link FP list, OR a per-pair
        target/source FP)."""
        link_lines = sb["link_lines"]
        if not link_lines:
            return False
        # Per-link substring match (mcpzim-places et al).
        if all(any(fp in ln for fp in _ZIMCHECK_KNOWN_FALSE_POSITIVE_LINKS)
               for ln in link_lines):
            return True
        # Per-pair (resolved-target, source-prefix) match. Drop if every
        # link is a relative reference to the same target AND the
        # context's parenthetical resolved-target + source-page prefix
        # match a known FP pair.
        ctx = sb["context"] or ""
        for tgt, src_prefix in _ZIMCHECK_KNOWN_FALSE_POSITIVE_PAIRS:
            if (f"({tgt})" in ctx
                    and f"in article {src_prefix}" in ctx):
                # All links must reference index.html (the canonical
                # PWA target) or whatever maps onto tgt's basename.
                tgt_basename = tgt.rsplit("/", 1)[-1]
                if all(ln.endswith(tgt_basename)
                       or ln.endswith(f"./{tgt_basename}")
                       for ln in link_lines):
                    return True
        return False

    def _hdr_is(header, *prefixes):
        """Match a zimcheck finding header across tool versions.

        zim-tools 3.8.0 (and zimru from 405ec43, which tracks it) renamed
        every finding: "Empty article:" -> "Empty Article:", "Invalid
        internal links" -> "Internal URL:", "Redundant data found:" ->
        "Redundant Data:". A header this function does not recognise falls
        through to `real_blocks` and fails the ZIM, so a zimcheck upgrade
        would silently turn the release gate into a blanket reject and
        drop the false-positive allowlist below with it. Accept both
        spellings rather than depend on which binary is on PATH.

        NOTE: the newer scanner also reports dangling links differently
        (indented "  - 'raw' (resolves to 'norm')" sub-lines). If you do
        move to it, re-derive _is_subblock_false_positive() against a few
        real regions BEFORE a release round — see
        ops/docs/rebuild-2026-09-plan.md.
        """
        if not header:
            return False
        return any(header.startswith("[ERROR] " + p) for p in prefixes)

    def _maybe_keep(header, body):
        nonlocal n_blocks
        if not header:
            return
        n_blocks += 1
        # zimru per-line format: `[ERROR] Empty article: tiles/X/Y/Z.pbf`.
        # libzim block format: `[ERROR] Empty articles:` + indented
        # `  Entry tiles/... is empty` children. Both are legit when
        # the entry is a 0-byte ocean tile (vector tiles/*.pbf) —
        # we ship those intentionally for full bbox coverage.
        if _hdr_is(header, "Empty article:", "Empty Article:"):
            payload = header.split(":", 1)[1].strip()
            if payload.startswith("tiles/") and payload.endswith(".pbf"):
                return
            real_blocks.append((header, body))
            return
        if _hdr_is(header, "Empty articles", "Empty Articles"):
            non_tile = [b for b in body
                        if "Entry tiles/" not in b
                        or not b.endswith(".pbf is empty")]
            if not non_tile:
                return
            real_blocks.append((header, non_tile))
            return
        if _hdr_is(header, "Invalid internal links", "Internal URL:"):
            sub_blocks = _classify_invalid_links_subblocks(body)
            real_subs = [sb for sb in sub_blocks
                         if not _is_subblock_false_positive(sb)]
            if not real_subs:
                return
            # Surface only the unrecognized sub-blocks (cap to first 5
            # to keep the validator output digestible).
            surface_lines = []
            for sb in real_subs[:5]:
                surface_lines.extend(sb["link_lines"][:3])
                if sb["context"]:
                    surface_lines.append(sb["context"])
            real_blocks.append((header, surface_lines))
            return
        real_blocks.append((header, body))

    for line in out.splitlines():
        is_marker = (line.startswith("[ERROR]")
                     or line.startswith("[INFO]")
                     or line.startswith("[WARNING]"))
        if is_marker:
            _maybe_keep(cur_header, cur_body)
            cur_header = line if line.startswith("[ERROR]") else None
            cur_body = []
        elif cur_header is not None:
            # Capture every non-marker line under the current [ERROR]
            # header. This includes sub-block decorations
            # ("  The following links:"), per-link "- foo" entries,
            # and parenthetical "(target) were not found in article
            # source" terminators. The filter logic uses all of these
            # to recognize false-positive sub-blocks.
            cur_body.append(line)
    _maybe_keep(cur_header, cur_body)
    if real_blocks:
        # Show first 3 headers + a child count.
        sample = "; ".join(
            f"{h} (+{len(b)} entries)" for h, b in real_blocks[:3])
        more = f" (+{len(real_blocks)-3} more)" if len(real_blocks) > 3 else ""
        return "fail", (
            f"{len(real_blocks)} unexpected zimcheck block(s): "
            f"{sample}{more}")
    if passed and proc.returncode == 0:
        return "pass", f"{kind} Pass"
    if passed or not n_blocks:
        return "fail", (f"zimcheck exited {proc.returncode} and said {verdicts[-1].strip()!r}, "
                        "with no error block to explain it")
    return "pass", (f"{kind} flagged only known-OK patterns "
                    "(empty ocean tiles + mcpzim-places false positive)")


def _populate_results(results, arc, zim_path, audit_tiles):
    """Run all checks against an open Archive. Pulled out so the
    external zimcheck check (which doesn't take an Archive handle)
    can be added in the same flow without copy-pasting the rest."""
    # Two checks route on a monolithic graph (gigabytes on a big map): it is
    # read and parsed once. A failed load is not kept; each check reports it.
    @functools.lru_cache(maxsize=1)
    def load_graph(path: str):
        from streetzim.routing.reader import load_from_zim
        return load_from_zim(path)

    results.append(_check("zim_opens", "error", _chk_opens, arc))
    results.append(_check("metadata_required", "error", _chk_metadata, arc))
    results.append(_check("illustration", "error", _chk_illustration, arc))
    results.append(_check("main_entry", "error", _chk_main_entry, arc))
    results.append(_check("places_html", "error", _chk_places_html, arc))
    results.append(_check("viewer_assets", "error", _chk_viewer_assets, arc))
    results.append(_check("fulltext_xapian", "error", _chk_fulltext, arc))
    results.append(_check("kiwix_search_links",
                          "warn" if os.environ.get("STREETZIM_KIWIX_SEARCH_WARN") == "1"
                          else "error", _chk_kiwix_search_resolves, arc))
    results.append(_check("map_config", "error", _chk_map_config, arc))
    cfg = _map_config(arc)
    results.append(_check("vector_tiles", "error", _chk_vector_tiles, arc))
    results.append(_check("satellite", "error", _chk_satellite, arc, cfg))
    results.append(_check("terrain", "error", _chk_terrain, arc, cfg))
    results.append(_check("wikidata", "error", _chk_wikidata, arc, cfg))
    results.append(_check("fonts", "error", _chk_fonts, arc))
    results.append(_check("satellite_coverage", "error",
                          _chk_satellite_coverage, arc, cfg))
    results.append(_check("vector_coverage", "error",
                          _chk_vector_coverage, arc))
    results.append(_check("terrain_edge_stripe", "error",
                          _chk_terrain_edge_stripe, arc, cfg))
    results.append(_check("places_categories", "warn",
                          _chk_places_categories, arc))
    # "error" severity: if chips were declared but the files are missing/
    # broken, Find will default back to `poi.json` and OOM the browser on
    # big regions. Worth failing a PR-candidate ZIM over.
    results.append(_check("find_chips", "error", _chk_find_chips, arc))
    results.append(_check("overture_fields", "warn",
                          _chk_overture_fields, arc, cfg))
    results.append(_check("routing_kiwix_compat", "error",
                          _chk_routing_kiwix_compat, arc, cfg))
    results.append(_check("tile_corners", "warn",
                          _chk_tile_corners, arc))
    results.append(_check("routing_sample", "warn",
                          _chk_routing_sample, arc, cfg, zim_path, load_graph))
    results.append(_check("search_data_sizes", "error",
                          _chk_search_data_sizes, arc))
    results.append(_check("category_shards", "error", _chk_category_shards, arc))
    results.append(_check("category_index", "warn", _chk_category_index, arc))
    results.append(_check("streetzim_meta", "warn", _chk_streetzim_meta, arc))
    results.append(_check("routing", "error", _chk_routing, arc, cfg, zim_path, load_graph))
    # Nothing below routes: let the graph go, or zimcheck, a process of its
    # own, has that much less memory.
    load_graph.cache_clear()
    if audit_tiles:
        results.append(_check("tile_coverage", "error", _audit_tiles, arc))
    # External zimcheck — Kiwix's official validator. Catches bugs
    # that our in-house checks miss (e.g. broken internal links from
    # search/<slug>.html pages, which only zimcheck's HTML link
    # crawler surfaces). Skipped silently if the binary isn't on
    # PATH or its libzim/xapian symbols don't load — the rest of the
    # validator still runs. Disable explicitly with
    # STREETZIM_SKIP_ZIMCHECK=1 if a build host doesn't have it.
    if os.environ.get("STREETZIM_SKIP_ZIMCHECK", "") != "1":
        results.append(_check("zimcheck_external", "error",
                              _chk_zimcheck_external, zim_path))
    return results


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__,
        formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("zim", nargs="+", help="ZIM file(s) to validate")
    ap.add_argument("--json", action="store_true",
                    help="Emit machine-readable JSON instead of human text")
    ap.add_argument("--warn-as-error", action="store_true",
                    help="Treat warnings as errors (strict CI mode)")
    ap.add_argument("--audit-tiles", action="store_true",
                    help="Enumerate every tile path + compare to bbox-expected "
                         "counts per zoom. Catches whole-zoom misses + large "
                         "coverage drops. Adds ~20s to a Japan-scale validate.")
    args = ap.parse_args()

    overall_ok = True
    all_reports = []
    for zim in args.zim:
        results = validate(zim, audit_tiles=args.audit_tiles)
        zim_ok = True
        for r in results:
            if r.status == "fail" and r.severity == "error":
                zim_ok = False
            if args.warn_as_error and r.status == "fail" and r.severity == "warn":
                zim_ok = False
        overall_ok = overall_ok and zim_ok
        if args.json:
            all_reports.append({"zim": zim, "pass": zim_ok,
                                "results": [r.to_dict() for r in results]})
        else:
            print(f"\n=== validate {zim} — {'PASS' if zim_ok else 'FAIL'} ===")
            icons = {
                "pass": "[ OK ]",
                "fail": "[FAIL]",
                "skip": "[SKIP]",
                "warn": "[WARN]",
            }
            for r in results:
                icon = icons.get(r.status, f"[{r.status.upper()}]")
                tag = f"({r.severity})" if r.severity != "error" else ""
                print(f"  {icon} {r.name:<22} {tag:<7} {r.detail}")
    if args.json:
        print(json.dumps(all_reports, indent=2))
    return 0 if overall_ok else 1


if __name__ == "__main__":
    sys.exit(main())
