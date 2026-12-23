#!/usr/bin/env python3
"""Repackage an existing streetzim ZIM with small fixes, without a full rebuild.

Motivation: a full rebuild of Japan-size ZIMs runs ~1–2 hours of
planet-PBF extraction, wikidata fetches, tile downloads, xapian
indexing. A repackage just re-emits the ZIM with targeted tweaks:

  * `routing-data/graph.bin` stays raw (uncompressed) so the PWA's
    in-browser fzstd port doesn't choke on GB-scale ZSTD clusters.
  * Stale embedded viewer HTML (`index.html`, `places.html`) is
    swapped for the current version from `resources/viewer/`.
  * With --add-ocr, the sign reader (search with a photo, docs/ocr.md)
    is added to a map built without it: its worker, runtime and the
    models for the scripts of the map's names, and map-config's `ocr`.

Everything else — search chunks, tiles, satellite, terrain,
wikidata — is copied byte-for-byte from the source ZIM. Takes ~10–20
min for a 4 GB ZIM, vs ~1–2 h for a full rebuild. Tradeoff: any data
changes that require re-reading the planet PBF or re-running merges
(e.g. Overture places enrichment that wasn't in the source ZIM) are
NOT captured — use a real rebuild for those.

Usage:
  python3 cloud/repackage_zim.py \\
      osm-japan-2026-04-22.zim \\
      osm-japan-2026-04-22-fixed.zim
"""
import argparse
import json
import os
import shutil
import sys
import tempfile
from pathlib import Path

SCRIPT_DIR = Path(__file__).parent.parent.resolve()
VIEWER_DIR = SCRIPT_DIR / "resources" / "viewer"

# When this script is run as `python3 cloud/repackage_zim.py …`, sys.path[0]
# is the `cloud/` dir, not the repo root, so `from cloud.chip_rules import …`
# fails with ModuleNotFoundError. Put the repo root at the front so sibling
# package imports resolve.
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

# Eager import so a bad sys.path or missing chip_rules fails fast at
# startup, not 30 minutes into a chip-split run. The 2026-04-24 Japan
# "broken v1" regression was caused by this import living inside the
# split_find_chips branch — by the time it threw ModuleNotFoundError,
# the source manifest had already been skipped, leaving the output
# ZIM without ANY category-index/manifest.json.
from cloud.chip_rules import CHIP_RULES, record_matches_chip  # noqa: E402
from cloud.viewer_slots import check_viewer_fits, pad_to_slot as _pad_to_slot, viewer_page  # noqa: E402
from streetzim.tile_alias import TileAliaser, max_alias_bytes  # noqa: E402
from streetzim import viewer_assets  # noqa: E402
from cloud.chip_shards import (  # noqa: E402
    CHIP_SHARD_TARGET_BYTES, plan_chip, read_chip_records,
)


# Chip ids retired by a merge in cloud/chip_rules.py -> the chip that
# replaced them (Food & Drink, 2026-09-16). The viewers map the old ids onto
# the new button when a ZIM only has the old files.
LEGACY_CHIP_REPLACED_BY = {"restaurants": "food", "cafes": "food"}


def _chunk_bytes_inmem(buf: bytes, chunk_size: int,
                       prefix: str) -> tuple[list[tuple[str, bytes]], dict]:
    """Chunk an in-memory buffer, returning (entries, manifest) where
    entries is [(name, bytes), ...]. Same manifest schema as
    chunk_graph_file (streetzim/routing/build.py) so the reader needs no
    branching."""
    import hashlib
    if chunk_size <= 0:
        raise ValueError("chunk_size must be positive")
    entries: list[tuple[str, bytes]] = []
    manifest_chunks: list[dict] = []
    for i in range(0, len(buf), chunk_size):
        data = buf[i:i + chunk_size]
        name = f"{prefix}-{i // chunk_size:04d}.bin"
        entries.append((name, data))
        manifest_chunks.append({"path": name, "bytes": len(data)})
    manifest = {
        "schema": 1,
        "total_bytes": len(buf),
        "sha256": hashlib.sha256(buf).hexdigest(),
        "chunks": manifest_chunks,
    }
    return entries, manifest


# Moved to cloud/search_shards.py; the private names stay for callers.
from cloud.search_shards import (  # noqa: E402
    split_records_recursive as _split_records_recursive,
    sub_bucket_for_name as _sub_bucket_for_name,  # noqa: F401 -- tests import it from here
)




def _emit_split_search(creator, manifest: dict, hot_chunks: dict[str, bytes],
                       *, n_sub_buckets: int, threshold_mb: int,
                       passthrough_cls, src_arc) -> None:
    """Re-emit search-data with hot chunks sub-split until each leaf is
    under ``threshold_mb``.

    Recursive: ``_split_records_recursive`` keeps splitting until either
    every leaf is below threshold or max-depth (5) is exhausted. The
    flattened leaf list is written to ``sub_chunks[prefix]`` so the
    client's ``expandPrefix`` (which already walks ``sub_chunks``
    recursively) finds them. When FNV-1a bucketing is degenerate (an
    earlier failure mode: 1.5 M same-``n`` records collapsing to one
    bucket → ``→ 1 sub-chunks`` while the chunk stayed at 232 MB), the
    splitter falls back to size-based index slicing — guaranteeing
    forward progress.
    """
    threshold_bytes = threshold_mb * 1024 * 1024
    max_depth = 5  # 16^5 = 1M leaf buckets — enough for any continent
    new_manifest = {
        "chunks": dict(manifest.get("chunks", {})),
        "sub_chunks": dict(manifest.get("sub_chunks", {})),
    }
    for key, value in manifest.items():
        if key in ("chunks", "sub_chunks"):
            continue
        new_manifest[key] = value

    split_total_emitted = 0
    for prefix, raw in hot_chunks.items():
        try:
            records = json.loads(raw.decode("utf-8"))
        except Exception as ex:
            print(f"  warning: hot chunk {prefix} unparseable: {ex}; "
                  "keeping original")
            creator.add_item(passthrough_cls(
                f"search-data/{prefix}.json", f"search chunk {prefix}",
                "application/json", raw,
                compress=True,
            ))
            continue

        leaves = _split_records_recursive(
            records, prefix, threshold_bytes, n_sub_buckets, max_depth,
        )
        # If the recursion returned the input unchanged (single leaf with
        # the same prefix), the chunk was already below threshold — pass
        # through as a normal sub-chunk of itself.
        if len(leaves) == 1 and leaves[0][0] == prefix:
            creator.add_item(passthrough_cls(
                f"search-data/{prefix}.json", f"search chunk {prefix}",
                "application/json", leaves[0][1],
                compress=True,
            ))
            new_manifest["chunks"][prefix] = len(records)
            split_total_emitted += 1
            print(f"  pass-through {prefix!r} "
                  f"({len(records):,} records, {len(raw)/1e6:.0f} MB) "
                  f"— already under {threshold_mb} MB")
            continue

        sub_prefix_list: list[str] = []
        max_leaf_mb = 0.0
        for sub_prefix, sub_bytes, leaf_count in leaves:
            sub_prefix_list.append(sub_prefix)
            creator.add_item(passthrough_cls(
                f"search-data/{sub_prefix}.json",
                f"search chunk {sub_prefix}",
                "application/json", sub_bytes,
                compress=True,
            ))
            new_manifest["chunks"][sub_prefix] = leaf_count
            mb = len(sub_bytes) / 1e6
            if mb > max_leaf_mb:
                max_leaf_mb = mb
            split_total_emitted += 1
        new_manifest["chunks"].pop(prefix, None)
        new_manifest["sub_chunks"][prefix] = sub_prefix_list
        print(f"  split {prefix!r} ({len(records):,} records, "
              f"{len(raw)/1e6:.0f} MB) → {len(sub_prefix_list)} leaves "
              f"(largest {max_leaf_mb:.1f} MB)")

    # Emit updated manifest (now covers remaining passthroughs too). We
    # count on the passthrough loop having SKIPPED every hot chunk + the
    # manifest itself (so we re-emit here).
    creator.add_item(passthrough_cls(
        "search-data/manifest.json",
        "search manifest",
        "application/json",
        json.dumps(new_manifest, separators=(",", ":")).encode("utf-8"),
        compress=True,
    ))
    print(f"  search-data manifest rewritten; "
          f"{split_total_emitted} leaves emitted across "
          f"{len(hot_chunks)} hot prefixes; threshold {threshold_mb} MB")


def _emit_spatial_graph(creator, graph_path: str | Path, *,
                        cell_scale: int,
                        passthrough_cls,
                        file_passthrough_cls,
                        spill_dir: str | Path) -> None:
    """Convert a spilled SZRG v4/v5 file into the spatial SZCI + SZRC layout
    and add all pieces as ZIM entries.

    Streaming throughout: ``graph_path`` is the on-disk routing graph
    captured during passthrough (avoids the 8.6 GB bytes object), and
    ``spill_dir`` receives the per-cell SZRC files as they're built.
    Cells are then added to the ZIM via ``file_passthrough_cls`` (libzim
    ``FileProvider``) so libzim streams the bytes off disk without ever
    materializing them in the producer queue.

    Memory profile on continent-scale (US): ~12 GB peak vs ~80 GB for
    the legacy in-memory path.
    """
    # Import lazily so this module stays usable in lightweight contexts
    # that don't need the spatial chunker (e.g., viewer-only repackage).
    import sys
    repo_root = Path(__file__).resolve().parent.parent
    if str(repo_root) not in sys.path:
        sys.path.insert(0, str(repo_root))
    from streetzim.routing.reader import load_from_file
    from streetzim.routing.spatial import build_spatial

    g = load_from_file(graph_path)
    # v5 in-memory parse yielded has_geoms=False; if the source was v5
    # split we'd need to attach the SZGM companion first. Not supported
    # in the repackage path yet — fail loud so the user knows.
    if g.version == 5 and not g.has_geoms:
        raise RuntimeError(
            "spatial chunking of a v5-split source requires the SZGM "
            "companion too; pass a v4 source graph instead"
        )

    spill_dir = Path(spill_dir)
    idx_bytes, cell_paths, meta = build_spatial(
        g, cell_scale=cell_scale, output_dir=spill_dir,
    )
    # Free the parsed graph eagerly — we still hold idx_bytes (small) and
    # the on-disk cell files. The numpy arrays under `g` reference the
    # source bytes via views; dropping `g` lets the source bytes go too.
    del g

    idx_mb = len(idx_bytes) / 1e6
    cell_sizes_mb = [os.path.getsize(p) / 1e6 for p in cell_paths.values()]
    total_cell_mb = sum(cell_sizes_mb)
    max_cell_mb = max(cell_sizes_mb) if cell_sizes_mb else 0.0
    node_shard_paths = meta.get("node_shard_paths", []) or []
    shard_sizes_mb = [os.path.getsize(p) / 1e6 for p in node_shard_paths]
    total_shard_mb = sum(shard_sizes_mb)
    print(f"  → spatial (cell_scale={cell_scale}): index {idx_mb:.1f} MB + "
          f"{len(node_shard_paths)} node shards "
          f"({total_shard_mb:.1f} MB) + "
          f"{meta['num_cells']} cells totalling {total_cell_mb:.1f} MB "
          f"(max cell {max_cell_mb:.1f} MB) — streamed via {spill_dir}")

    # Index — eager, compress when small enough for fzstd.
    compress_idx = idx_mb < 200
    creator.add_item(passthrough_cls(
        "routing-data/graph-cells-index.bin",
        "Routing Cells Index",
        "application/octet-stream",
        idx_bytes,
        compress=compress_idx,
    ))

    # nodes_scaled shards (SZCI v2). Each shard is ≤ 40 MB by default —
    # well under the 200 MB validator cap. Add via FileProvider.
    for shard_path in node_shard_paths:
        # File name format: ``nodes-scaled-NNN.bin`` — ZIM entry path is
        # ``routing-data/<basename>``. The 3-digit zero-pad matches the
        # writer in streetzim/routing/spatial.py and the reader in
        # ``load_spatial_from_zim``.
        basename = os.path.basename(shard_path)
        creator.add_item(file_passthrough_cls(
            f"routing-data/{basename}",
            f"Routing Nodes Shard {basename}",
            "application/octet-stream",
            shard_path,
            compress=True,
        ))

    # Each cell — compress individually; cells are smaller than the
    # monolithic graph so fzstd handles them comfortably. Add via
    # FileProvider so libzim reads from disk, not RAM.
    for cid in sorted(cell_paths.keys()):
        path = cell_paths[cid]
        size = os.path.getsize(path)
        compress_cell = size < 200 * 1024 * 1024
        creator.add_item(file_passthrough_cls(
            f"routing-data/graph-cell-{cid:05d}.bin",
            f"Routing Graph Cell {cid}",
            "application/octet-stream",
            path,
            compress=compress_cell,
        ))


def _emit_upgraded_graph(creator, graph_bytes: bytes, *,
                         chunk_graph_mb: int, passthrough_cls) -> None:
    """Write the (possibly chunked) routing graph entries to an open
    Creator. (The SZRG v5 split upgrade was retired; see docs/formats.md.)"""
    import json

    main_buf = graph_bytes
    # Sanity: the source needs to be a SZRG of any supported version
    if main_buf[:4] != b"SZRG":
        print("  warning: routing graph doesn't start with SZRG magic")

    chunk_size = chunk_graph_mb * 1024 * 1024 if chunk_graph_mb > 0 else 0

    def emit_blob(name: str, title: str, mime: str, data: bytes,
                  chunk_prefix: str, manifest_name: str,
                  manifest_title: str):
        # Always emit the monolithic blob — Kiwix iOS / Desktop /
        # mcpzim all read ``routing-data/graph.bin`` natively via
        # libzim's cluster decompression (no fzstd dependency, so
        # the 500 MB PWA cap doesn't apply). Skipping this entry
        # broke iOS routing on Egypt 2026-04-24 and Iran 2026-04-24.
        #
        # When the data exceeds the fzstd per-cluster ceiling we ALSO
        # emit chunks for the PWA. PWA prefers the manifest; Kiwix
        # ignores chunks. Both coexist cheaply (~30% ZIM-size cost
        # for the routing data, which itself is ~5% of a typical ZIM).
        compress = len(data) < 200 * 1024 * 1024
        creator.add_item(passthrough_cls(
            name, title, mime, data, compress=compress))
        print(f"    + {name} ({len(data)/1e6:.1f} MB, "
              f"{'compressed' if compress else 'raw'})")

        if chunk_size > 0 and len(data) > chunk_size:
            entries, manifest = _chunk_bytes_inmem(data, chunk_size, chunk_prefix)
            creator.add_item(passthrough_cls(
                manifest_name, manifest_title, "application/json",
                json.dumps(manifest, separators=(",", ":")).encode("utf-8"),
                compress=True))
            for ename, edata in entries:
                c2 = len(edata) < 200 * 1024 * 1024
                creator.add_item(passthrough_cls(
                    f"routing-data/{ename}",
                    f"{title} ({ename})",
                    "application/octet-stream", edata,
                    compress=c2))
            print(f"    + {name} ALSO chunked → {len(entries)} entries "
                  f"of ≤{chunk_graph_mb} MB each (for PWA fzstd cap)")

    emit_blob(
        "routing-data/graph.bin",
        "Routing Graph",
        "application/octet-stream",
        main_buf,
        chunk_prefix="graph-chunk",
        manifest_name="routing-data/graph-chunk-manifest.json",
        manifest_title="Routing Graph Manifest",
    )


# Entries whose identical copies are written as aliases (streetzim/tile_alias.py).
_TILE_PREFIXES = ("tiles/", "satellite/", "terrain/")


def _ocr_names(src, limit: int | None = None):
    """Up to ``limit`` of the map's own-script names (``nn``, else ``n``)
    from its search records (search-data/<prefix>.json), the prefixes
    taken in a fixed shuffled order so the sample is not one end of the
    alphabet."""
    import hashlib
    from streetzim.ocr import SAMPLE
    limit = SAMPLE if limit is None else limit
    try:
        man = json.loads(bytes(src.get_entry_by_path("search-data/manifest.json").get_item().content))
    except (KeyError, RuntimeError, ValueError):
        return
    n = 0
    for k in sorted(man.get("chunks") or {}, key=lambda k: hashlib.md5(k.encode()).hexdigest()):
        try:
            recs = json.loads(bytes(src.get_entry_by_path(f"search-data/{k}.json").get_item().content))
        except (KeyError, RuntimeError, ValueError):
            continue
        for rec in recs if isinstance(recs, list) else ():
            name = isinstance(rec, dict) and (rec.get("nn") or rec.get("n"))
            if isinstance(name, str) and name:
                yield name
                n += 1
                if n >= limit:
                    return


def _index_language(src, language: str) -> str:
    """The language the full-text index stems in: the map's (map-config
    "language", what the builder uses), else the first of the ZIM's Language
    metadata (ISO 639-3; libzim takes both), else English."""
    try:
        cfg = json.loads(bytes(src.get_entry_by_path("map-config.json").get_item().content))
        lang = cfg.get("language") if isinstance(cfg, dict) else None
    except (KeyError, RuntimeError, ValueError):
        lang = None
    return (lang if isinstance(lang, str) else "") or language.split(",")[0].strip() or "en"


def _ocr_plan(src, scripts: list[str] | None = None):
    """The sign reader's models for the map in ``src``: those for
    ``scripts`` (--ocr-scripts), else for the scripts of its names, as
    streetzim.ocr.plan_for chooses them for a build."""
    from streetzim import ocr as _ocr
    counts, total = _ocr.count_scripts(_ocr_names(src))
    try:
        cfg = json.loads(bytes(src.get_entry_by_path("map-config.json").get_item().content))
    except (KeyError, RuntimeError, ValueError):
        cfg = {}
    langs = cfg.get("regionLanguages") if isinstance(cfg, dict) else None
    plan = _ocr.choose_models(counts, total, scripts=scripts, languages=langs if isinstance(langs, list) else None)
    shares = ", ".join(f"{s} {100 * c / total:.0f}%" for s, c in counts.most_common(6)) if total else "none"
    print(f"  OCR: names' scripts: {shares}; recognizers: {', '.join(plan.recognizers)}")
    if plan.unread:
        print(f"  OCR: no recognizer for {', '.join(plan.unread)}; "
              f"signs in it are read only where they also carry Latin text")
    return plan


# What an unfinished output is called: DST plus this. It is beside DST, so
# publishing it is a rename, and always the same name, so a rerun replaces
# what a killed run left. (While it writes, libzim adds ".tmp" to that.)
STAGE_SUFFIX = ".repackaging"


def repackage(src_path: str, dst_path: str, *,
              spatial_chunk_scale: int = 0, **options) -> int:
    """Rewrite ``src_path`` as ``dst_path`` (``options``: _repackage's).

    ``dst_path`` appears, or is replaced, only once the new ZIM is complete.
    libzim finalizes the archive even when the body raises, so writing to
    ``dst_path`` itself left a truncated ZIM with a valid checksum there, in
    place of an earlier good one. The two may be the same file. The disk
    needed is what it was: libzim always wrote a second file beside DST.
    If only that last rename fails, the finished ZIM stays, and is named.
    """
    if os.path.isdir(dst_path):
        raise SystemExit(f"error: {dst_path} is a folder; name the ZIM file to write")
    staged = os.fspath(dst_path) + STAGE_SUFFIX
    finished = False
    # Continent-scale graphs (US: 8.6 GB) are converted from disk
    # (_repackage's needs_disk_spill), in the temp folder.
    spill_dir = (Path(tempfile.mkdtemp(prefix="repackage_spill_"))
                 if spatial_chunk_scale > 0 else None)
    try:
        rc = _repackage(src_path, staged, spatial_chunk_scale=spatial_chunk_scale,
                        spill_dir=spill_dir, **options)
        finished = True
        try:
            os.replace(staged, dst_path)
        except OSError as e:
            raise SystemExit(f"error: cannot put the finished ZIM at {dst_path} ({e.strerror}); "
                             f"it is at {staged}: move it (a rerun writes it again)") from e
        print(f"  output: {dst_path} ({os.path.getsize(dst_path) / (1024 * 1024):.1f} MB)")
        return rc
    finally:
        # libzim has consumed the spilled cells by now, or never will.
        if spill_dir is not None:
            shutil.rmtree(spill_dir, ignore_errors=True)
            print(f"  cleaned spill dir: {spill_dir}")
        for leftover in (staged + ".tmp",) if finished else (staged, staged + ".tmp"):
            Path(leftover).unlink(missing_ok=True)


def _repackage(src_path: str, dst_path: str,
              swap_viewer: bool = True,
              uncompress_graph: bool = True,
              chunk_graph_mb: int = 0,
              spatial_chunk_scale: int = 0,
              split_hot_search_chunks_mb: int = 0,
              refresh_terrain_dir: str | None = None,
              unchunk_graph: bool = False,
              split_find_chips: bool = False,
              rewrite_search_links: bool = True,
              drop_llm_bundle: bool = True,
              chip_shard_target_bytes: int = CHIP_SHARD_TARGET_BYTES,
              map_center: tuple[float, float] | None = None,
              map_zoom: int | None = None,
              add_ocr: bool = False,
              ocr_scripts: list[str] | None = None,
              spill_dir: Path | None = None) -> int:
    """repackage's body: writes ``dst_path`` (its staged file). ``spill_dir``
    is an empty folder for the graph, given with ``spatial_chunk_scale``."""
    from libzim.reader import Archive
    from libzim.writer import (
        Creator, Item, StringProvider, FileProvider, Hint, IndexData,
        ContentProvider, Blob,
    )

    src = Archive(src_path)
    print(f"  Source:   {src_path} ({os.path.getsize(src_path)/1024/1024:.1f} MB)")
    print(f"  Entries:  {src.entry_count}")
    print(f"  Target:   {dst_path.removesuffix(STAGE_SUFFIX)}")
    if split_find_chips:
        # Decide before the (hours-long) passthrough copy, which skips the
        # source's chip files and manifest: with nothing to rebuild them
        # from, the output would have no Find page.
        _has_src = any(src.has_entry_by_path(f"category-index/{cat}.json")
                       for cat in {chip.from_cat for chip in CHIP_RULES})
        try:
            _pre_chips = json.loads(bytes(src.get_entry_by_path(
                "category-index/manifest.json").get_item().content)).get("chips")
        except Exception:
            _pre_chips = None
        if not _has_src and not (isinstance(_pre_chips, dict) and _pre_chips):
            raise SystemExit(
                f"--split-find-chips: {src_path} has neither "
                f"poi.json/park.json nor chip files to re-shard")
    print(f"  swap viewer: {swap_viewer}")
    print(f"  uncompress routing-data/graph.bin: {uncompress_graph}")
    print(f"  chunk graph MB:   {chunk_graph_mb}")
    print(f"  spatial chunk scale: {spatial_chunk_scale} "
          f"(0=disabled; 10 = 0.1° cells, 1 = 1° cells)")
    if refresh_terrain_dir:
        print(f"  refresh terrain tiles from: {refresh_terrain_dir}")

    # The sign reader to add (--add-ocr): the models for the scripts of
    # the map's names, as a build with --ocr chooses them, from its search
    # records; its entries replace any the source has.
    ocr_items: list[tuple[str, str, str, bytes]] = []
    if add_ocr:
        from streetzim import ocr as _ocr
        ocr_items = _ocr.entries(_ocr_plan(src, ocr_scripts))

    # Collect viewer replacements (only for known paths — anything
    # else passes through from the source ZIM unchanged).
    replacements = {}
    if swap_viewer:
        # the UI tables of the base languages and the map's own (its map-config)
        try:
            src_cfg = json.loads(bytes(src.get_entry_by_path("map-config.json").get_item().content))
        except (KeyError, RuntimeError, ValueError):
            src_cfg = None
        for name in ("index.html", "places.html", "routing-worker.js"):
            p = VIEWER_DIR / name
            if p.exists():
                raw = viewer_page(name, VIEWER_DIR, src_cfg)
                # Pad into the fixed viewer slot, exactly as create_osm_zim.py
                # and swap_viewer_rust.py do. Without this, repackage silently
                # UNDID the slots the build had just written: build-region.sh
                # runs create_osm_zim (slotted) and then this repackage, which
                # replaced the padded files with raw ones. benelux and greece
                # each built for 3+ hours and failed the slot marker gate.
                replacements[name] = _pad_to_slot(name, raw)
                print(f"  will swap {name} ← {p} "
                      f"({len(raw)} B → {len(replacements[name])} B slotted)")
    # MapLibre's RTL text plugin and the map-config key that names it. ZIMs
    # built before it have neither, and the swapped viewer then leaves
    # Arabic/Hebrew labels unshaped; it loads the plugin only when the key
    # is set, so adding both is safe. A source entry is kept as it is. The
    # vendored copy is checked against the lock file, as in a build.
    rtl_plugin = viewer_assets.rtl_text_plugin_entry() if swap_viewer else None
    rtl_path = viewer_assets.RTL_TEXT_PLUGIN_ENTRY

    # Paths re-added as front articles. libzim builds its title index (Kiwix's
    # search suggestions) only from front articles, and the builder marks
    # the main page front; re-adding everything as non-front made libzim
    # write no title index at all. Filled once the main entry is resolved.
    front_paths: set[str] = set()

    def _front(path: str) -> bool:
        # The main page, and the Kiwix search pages, which the builder
        # writes as front articles so they are in the title index.
        return path in front_paths or (path.startswith("search/") and path.endswith(".html"))

    def _index_as_builder(item, path: str) -> None:
        # The app's two pages stay out of Kiwix's full-text results, as in a
        # build (zim_writer's MapItem): an empty IndexData excludes them.
        if path in ("index.html", "places.html"):
            item.get_indexdata = IndexData

    class PassthroughItem(Item):
        """An item copied from the source ZIM, preserving its bytes."""
        def __init__(self, path, title, mimetype, data, compress=True):
            super().__init__()
            _index_as_builder(self, path)
            self._path = path
            self._title = title
            self._mimetype = mimetype
            self._data = data
            self._compress = compress

        def get_path(self):      return self._path
        def get_title(self):     return self._title
        def get_mimetype(self):  return self._mimetype
        def get_contentprovider(self): return StringProvider(self._data)
        def get_hints(self):
            return {Hint.FRONT_ARTICLE: _front(self._path),
                    Hint.COMPRESS: self._compress}

    class FilePathItem(Item):
        """An item whose content lives on disk — libzim ``FileProvider``
        reads bytes lazily during cluster compression, so the producer
        side never holds the payload in memory. Used for the spatial
        cell files (~hundreds of MB each on continent-scale graphs)."""
        def __init__(self, path, title, mimetype, file_path, compress=True):
            super().__init__()
            self._path = path
            self._title = title
            self._mimetype = mimetype
            self._file_path = str(file_path)
            self._compress = compress

        def get_path(self):      return self._path
        def get_title(self):     return self._title
        def get_mimetype(self):  return self._mimetype
        def get_contentprovider(self): return FileProvider(self._file_path)
        def get_hints(self):
            return {Hint.FRONT_ARTICLE: _front(self._path),
                    Hint.COMPRESS: self._compress}

    class LazyZimEntryProvider(ContentProvider):
        """Reads an entry's bytes from the source archive only when libzim
        invokes ``gen_blob()`` during cluster compression. The producer-
        side queue therefore holds just (src, path, size) for each entry
        instead of the bytes — for a 49 GB US source with 30 M+ entries
        that drops queue RSS from ~80 GB to a few hundred MB.

        Source Archive must outlive the libzim Creator's __exit__ (it
        does — ``src`` is a function-scope local that stays alive until
        ``repackage`` returns).

        Note: implements ``gen_blob`` (generator), not ``feed``. The
        Cython binding's ``feed`` override doesn't dispatch to Python
        subclasses cleanly and segfaults on ``__exit__`` when called
        from compression worker threads."""
        def __init__(self, src_arc, entry_path, size):
            super().__init__()
            self._src = src_arc
            self._path = entry_path
            self._size = size

        def get_size(self):
            return self._size

        def gen_blob(self):
            entry = self._src.get_entry_by_path(self._path)
            yield Blob(bytes(entry.get_item().content))

    class LazyPassthroughItem(Item):
        """Passthrough item that defers reading the source bytes to
        ``feed()`` time via :class:`LazyZimEntryProvider`. Use for any
        entry whose content is being copied byte-for-byte; switch to
        :class:`PassthroughItem` only when the bytes have to be
        modified before emit (viewer swap, search-link rewrite,
        terrain-tile refresh)."""
        def __init__(self, src_arc, path, title, mimetype, size,
                     compress=True):
            super().__init__()
            _index_as_builder(self, path)
            self._src = src_arc
            self._path = path
            self._title = title
            self._mimetype = mimetype
            self._size = size
            self._compress = compress

        def get_path(self):      return self._path
        def get_title(self):     return self._title
        def get_mimetype(self):  return self._mimetype
        def get_contentprovider(self):
            return LazyZimEntryProvider(self._src, self._path, self._size)
        def get_hints(self):
            return {Hint.FRONT_ARTICLE: _front(self._path),
                    Hint.COMPRESS: self._compress}

    # Return the raw metadata bytes. The illustration entry is a PNG,
    # not UTF-8 — decoding would raise and my earlier version silently
    # dropped it, so Kiwix refused the rewrapped ZIM.
    def meta_bytes(key, default=None):
        try:
            v = src.get_metadata(key)
            if isinstance(v, (bytes, bytearray)):
                return bytes(v)
            if isinstance(v, str):
                return v.encode("utf-8")
            return default
        except Exception:
            return default

    def meta_str(key, default=""):
        b = meta_bytes(key, None)
        if b is None:
            return default
        try: return b.decode("utf-8")
        except UnicodeDecodeError: return default

    creator = Creator(dst_path)
    # Kiwix's full-text search as the source has it: its language's stemming,
    # and none where it has none (--xapian none). A ZIM whose Tags promise an
    # index it lost (an older rewrite dropped it) gets it back. The title
    # index does not depend on this.
    creator.config_indexing(
        src.has_fulltext_index or "_ftindex:yes" in meta_str("Tags"),
        _index_language(src, meta_str("Language")))
    # Match source cluster size (2 MiB). Individual items with
    # COMPRESS=0 get their own uncompressed cluster regardless.
    creator.config_clustersize(2 * 1024 * 1024)
    # Mirror the source's main page — Kiwix refuses to open ZIMs
    # without one. Most of our builds use ``mainPage`` as a redirect to
    # ``index.html``; but that redirect lives in the ZIM metadata
    # namespace and is unreachable after we passthrough only the content
    # namespace. Resolve the redirect chain up-front and set the main
    # path to the actual content target (``index.html`` for streetzim).
    # Fall back to ``index.html`` when the source has no declared main —
    # all streetzim ZIMs carry it, and Kiwix Desktop needs *something*
    # resolvable to open the book.
    main_path_to_set: str | None = None
    try:
        if src.has_main_entry:
            main = src.main_entry
            while main.is_redirect:
                main = main.get_redirect_entry()
            main_path_to_set = main.path
    except Exception as e:
        print(f"  warning: resolving source main entry: {e}")
    if main_path_to_set is None:
        # Heuristic fallback — confirm the entry exists in the source so
        # we don't set a path that won't resolve in the output either.
        try:
            src.get_entry_by_path("index.html")
            main_path_to_set = "index.html"
        except Exception:
            pass
    if main_path_to_set is not None:
        front_paths.add(main_path_to_set)
        try:
            creator.set_mainpath(main_path_to_set)
            print(f"  main path: {main_path_to_set!r}")
        except Exception as e:
            print(f"  warning: set_mainpath({main_path_to_set!r}): {e}")
    else:
        print("  warning: no suitable main path found — output ZIM may "
              "fail Kiwix Desktop's book-open check")

    # If we're upgrading the routing-data layout (byte-chunked or
    # spatial-chunked), skip the original graph.bin in the passthrough and
    # emit the new entries after. Capture its bytes first.
    upgrade_graph = (chunk_graph_mb > 0
                     or spatial_chunk_scale > 0
                     or unchunk_graph)
    captured_graph_bytes: bytes | None = None

    # Continent-scale graphs (US: 8.6 GB) blow past 100 GB RSS when held
    # as Python bytes through the libzim producer queue + spatial chunker.
    # Spill the captured graph to a tempfile and stream cells through
    # libzim FileProvider; only the spatial path needs this today (other
    # emit paths see <2 GB graphs in practice). repackage() makes and
    # removes spill_dir.
    needs_disk_spill = upgrade_graph and spatial_chunk_scale > 0
    graph_spill_path: Path | None = None
    graph_chunk_spill_paths: dict[str, Path] | None = None
    if needs_disk_spill:
        assert spill_dir is not None
        graph_spill_path = spill_dir / "graph.bin"
        graph_chunk_spill_paths = {}
        print(f"  spatial-chunk spill dir: {spill_dir}")

    # Hot-chunk splitting: if a search-data/*.json exceeds the threshold,
    # sub-split by hashing record's first-word-prefix into N buckets.
    # We capture the original chunks up-front, rewrite manifest, then
    # emit the new layout after the passthrough. The sub-chunk mapping
    # goes into the manifest as ``sub_chunks`` so clients can route
    # queries to the right sub-file.
    hot_split_mb = split_hot_search_chunks_mb
    hot_split_N = 16  # 16 sub-buckets per oversized chunk — ~32 MB each
                      # when splitting a 500 MB chunk, well under 50 MB cap
    split_search: bool = hot_split_mb > 0
    captured_search_manifest: dict | None = None
    captured_search_chunks: dict[str, bytes] = {}
    # The original manifest names we're replacing; skip them in the
    # passthrough below so we can emit the split layout at the end.
    replaced_search_paths: set[str] = set()

    kept = 0
    swapped = 0
    raw_clusters = 0
    skipped_routing = 0
    refreshed_terrain = 0
    rewritten_search = 0

    # Per-section timing — printed at the end so future runs can
    # eyeball where the wall-clock is going. Build pipeline is the
    # natural next target for parallelization; knowing whether
    # passthrough, chip emission, graph rewrite, or finalize
    # dominates determines what to optimize first.
    import time as _time
    _t_start = _time.time()
    _section_times: dict[str, float] = {}
    def _tick(name: str):
        now = _time.time()
        _section_times[name] = now - (_section_times.get("_last", _t_start))
        _section_times["_last"] = now
    captured_graph_bytes = None
    # Keyed by the source's chunk path ("routing-data/graph-chunk-0000.bin"
    # etc). Reassembled into a single buffer below when the source
    # shipped chunked but not monolithic.
    captured_graph_chunks: dict | None = None
    tile_aliasers: dict[str, TileAliaser] = {}
    with creator as c:
        tile_aliaser_on = TileAliaser(c).enabled
        _tick("setup")
        # Passthrough all entries. The bulk of entries (tiles, search-
        # data chunks, wikidata, terrain when not refreshing) pass
        # through byte-for-byte; we route those to LazyPassthroughItem
        # so libzim reads bytes from the source archive only at cluster-
        # compression time. Without this the producer queue holds the
        # bytes for every queued entry and continent-scale sources
        # (US: 30 M+ entries) push RSS past 80 GB.
        #
        # Eager PassthroughItem is still used for the small subset of
        # entries we actively rewrite (viewer swap, terrain refresh,
        # search-link fix) and for capture branches that read content
        # for spill / hot-chunk-split.
        for i in range(src.entry_count):
            entry = src._get_entry_by_id(i) if hasattr(src, "_get_entry_by_id") else src.get_entry_by_path_id(i)
            # Redirect entries carry no content; we recreate them via Creator.add_redirection
            if entry.is_redirect:
                target = entry.get_redirect_entry()
                try:
                    # libzim ≥ 3 requires the hints argument; the 3-arg
                    # call raised TypeError and the except below silently
                    # dropped every redirect in the source.
                    # An admin area's other titles (search/<slug>~<k>.html)
                    # stay front: they are what Kiwix suggests.
                    c.add_redirection(entry.path, entry.title or entry.path,
                                      target.path, {Hint.FRONT_ARTICLE: _front(entry.path)})
                except Exception as e:
                    print(f"    skip redirect {entry.path}: {e}")
                continue
            item = entry.get_item()
            path = entry.path
            if ocr_items and path.startswith("ocr/"):
                continue   # the reader's entries are added below
            mime = item.mimetype
            size = item.size  # cheap — no content read
            title = entry.title or ""
            compress = True
            # Bytes only when a modifier or capture branch needs them.
            # Set to a non-None value to switch this entry to the eager
            # PassthroughItem path at the end of the loop.
            modified_content: bytes | None = None

            # Swap viewer HTML for the current version.
            if swap_viewer and path in replacements:
                modified_content = replacements[path]
                swapped += 1
            # Override map-config.json center/zoom — fixes regions whose
            # bbox centroid lands in empty water (e.g. Hawaii's bbox
            # spans the uninhabited NW Hawaiian Islands so the centroid
            # is mid-Pacific between Midway and Kauai, rendering as
            # blank ocean on first open).
            if (map_center is not None or map_zoom is not None) \
                    and path == "map-config.json":
                src_bytes = bytes(item.content)
                cfg = json.loads(src_bytes.decode("utf-8"))
                if map_center is not None:
                    cfg["center"] = [map_center[0], map_center[1]]
                if map_zoom is not None:
                    cfg["zoom"] = map_zoom
                modified_content = json.dumps(cfg, indent=2).encode("utf-8")
                size = len(modified_content)
            if ocr_items and path == "map-config.json":
                from streetzim.ocr import MANIFEST_ENTRY
                cfg = json.loads((modified_content if modified_content is not None
                                  else bytes(item.content)).decode("utf-8"))
                cfg["ocr"] = MANIFEST_ENTRY
                modified_content = json.dumps(cfg, indent=2).encode("utf-8")
                size = len(modified_content)
            if rtl_plugin is not None and path == "map-config.json":
                cfg = json.loads((modified_content if modified_content is not None
                                  else bytes(item.content)).decode("utf-8"))
                if cfg.get("rtlTextPlugin") != rtl_path:
                    cfg["rtlTextPlugin"] = rtl_path
                    modified_content = json.dumps(cfg, indent=2).encode("utf-8")
                    size = len(modified_content)
            # Optionally swap terrain tiles for the filesystem version.
            # Used after ``cloud/fix_stale_terrain_tiles.py`` regenerates
            # cached tiles — ``--refresh-terrain-tiles terrain_cache``
            # lets the repackaged ZIM carry those fresh tiles without a
            # full rebuild. Strict byte-replace: only entries that exist
            # both in source and on disk are swapped; extras are ignored.
            if refresh_terrain_dir and path.startswith("terrain/") and path.endswith(".webp"):
                rel = path[len("terrain/"):]  # e.g. "5/20/12.webp"
                disk = os.path.join(refresh_terrain_dir, rel)
                try:
                    disk_mtime = os.path.getmtime(disk)
                    # Only swap if the filesystem copy is strictly newer
                    # than the source ZIM itself — otherwise we churn
                    # every terrain entry needlessly and inflate
                    # repackage time for no gain.
                    src_mtime = os.path.getmtime(src_path)
                    if disk_mtime > src_mtime:
                        with open(disk, "rb") as fh:
                            modified_content = fh.read()
                        size = len(modified_content)
                        refreshed_terrain += 1
                except (OSError, FileNotFoundError):
                    pass
            # Capture + defer the routing graph when we're upgrading
            # layout — we'll emit split / chunked entries after the
            # passthrough pass so they land contiguously. When spilling
            # to disk (needs_disk_spill), the bytes go straight to
            # tempfiles so they're not held in the producer's RSS.
            if upgrade_graph and path in (
                "routing-data/graph.bin",
                "routing-data/graph-geoms.bin",
                "routing-data/graph-chunk-manifest.json",
                "routing-data/graph-geoms-chunk-manifest.json",
            ):
                if path == "routing-data/graph.bin":
                    if needs_disk_spill:
                        # Stream-copy bytes from the source archive into
                        # the spill file without keeping the buffer alive.
                        with open(graph_spill_path, "wb") as gf:
                            gf.write(bytes(item.content))
                    else:
                        captured_graph_bytes = bytes(item.content)
                elif path.startswith("routing-data/graph-geoms"):
                    # A v5-split source: no graph-layout upgrade here can
                    # carry its geoms companion — --unchunk-graph emits
                    # only graph.bin (routes can't be drawn), and
                    # --spatial-chunk-scale fails hours later inside
                    # _emit_spatial_graph for lack of the SZGM buffer.
                    # Fail before the passthrough instead of after it.
                    raise SystemExit(
                        f"source carries {path} (SZRG v5 split layout); "
                        f"graph-layout upgrades of a v5-split source are not "
                        f"supported. Re-run without "
                        f"--chunk-graph-mb / --spatial-chunk-scale / "
                        f"--unchunk-graph (routing passes through unchanged), "
                        f"or regenerate from a v4 source.")
                skipped_routing += 1
                continue
            if upgrade_graph and (
                path.startswith("routing-data/graph-chunk-")
                or path.startswith("routing-data/graph-geoms-chunk-")
                or path.startswith("routing-data/graph-cell-")
                or path == "routing-data/graph-cells-index.bin"
            ):
                # Accumulate source chunks for later reassembly if the
                # source shipped chunked-only (no graph.bin entry). Each
                # chunk is a contiguous byte range of the original graph
                # so concatenation is byte-exact. Without this the later
                # spatial/upgrade path sees a None graph and SHIPS a ZIM
                # with no routing — caught by validator but only after
                # wasting a full repackage.
                if path.startswith("routing-data/graph-chunk-") and not \
                        path.startswith("routing-data/graph-chunk-manifest"):
                    if needs_disk_spill:
                        chunk_spill = spill_dir / f"src-{path.split('/')[-1]}"
                        with open(chunk_spill, "wb") as cf:
                            cf.write(bytes(item.content))
                        graph_chunk_spill_paths[path] = chunk_spill
                    else:
                        if captured_graph_chunks is None:
                            captured_graph_chunks = {}
                        captured_graph_chunks[path] = bytes(item.content)
                skipped_routing += 1
                continue
            # Hot-chunk splitting: capture the search-data manifest and
            # any oversized chunks, defer their re-emission. Skipped
            # chunks land as sub-files at the end.
            if split_search and path == "search-data/manifest.json":
                try:
                    captured_search_manifest = json.loads(
                        bytes(item.content).decode("utf-8"))
                except Exception as ex:
                    # Continuing here dropped the manifest AND every
                    # oversized chunk from the output (they're only
                    # re-emitted from the captured manifest) — a ZIM
                    # with no working search, flagged by one warning line.
                    raise SystemExit(
                        f"search-data/manifest.json in {src_path} is "
                        f"unparseable ({ex}); refusing to emit a ZIM "
                        f"without search chunks") from ex
                replaced_search_paths.add(path)
                continue
            # When we're emitting a new category-index/manifest.json
            # at the end (with the chip counts), skip the source one so
            # the new one doesn't collide.
            if split_find_chips and path == "category-index/manifest.json":
                continue
            if (split_search and path.startswith("search-data/")
                    and path.endswith(".json")
                    and path != "search-data/manifest.json"
                    and size > hot_split_mb * 1024 * 1024):
                prefix = path[len("search-data/"):-len(".json")]
                captured_search_chunks[prefix] = bytes(item.content)
                replaced_search_paths.add(path)
                continue
            # LLM-bundle drop: addr.json / poi.json / street.json hold
            # the raw category source records (not what the viewer
            # reads — that's chip-X.json). They're a few hundred MB
            # to ~5 GB per region and sit dormant in the ZIM, but
            # phones could OOM if anything ever fetched them
            # accidentally. Default DROP; opt back in with
            # `--include-llm-bundle` for bundle consumers.
            # Don't drop place.json — places.html's reverse-geocode
            # reads it on viewport-origin mode. On a big region the build
            # shards that category instead (place-g000.json…, recorded in
            # the manifest's category_shards); those entries are not in this
            # list, so they pass through untouched either way.
            if drop_llm_bundle and path in (
                "category-index/addr.json",
                "category-index/poi.json",
                "category-index/street.json",
            ):
                continue
            # When --split-find-chips is on we re-derive chips from
            # poi.json + park.json below; skip the source chip-*.json
            # passthrough so the new files don't collide with the old
            # at the same paths.
            if (split_find_chips
                    and path.startswith("category-index/chip-")
                    and path.endswith(".json")):
                continue
            # Search-detail link rewrite: every search/<slug>.html
            # baked before 2026-04-26 had bare `href="index.html#..."`
            # which from inside the search/ subdir resolves to
            # `search/index.html` (404). zimcheck flagged hundreds of
            # these as broken internal URLs and Kiwix's library validator
            # marks the whole ZIM as Fail. The fresh-build template now
            # uses `../index.html`; this pass retrofits the same fix
            # into already-shipped ZIMs without a full create_osm_zim
            # rebuild. Cheap: only touches the search/ namespace, all
            # other entries remain byte-for-byte passthrough.
            if (rewrite_search_links and path.startswith("search/")
                    and path.endswith(".html")):
                # Rewrite the two broken hrefs the template emits.
                # Use a literal-bytes match (no regex) so an attacker-
                # controlled name field can't break out of the
                # rewriter and so we don't accidentally touch
                # legitimate `index.html` strings inside <code> blocks.
                src_bytes = bytes(item.content)
                fixed = (src_bytes
                    .replace(b'href="index.html#dest=',
                             b'href="../index.html#dest=')
                    .replace(b'href="index.html#map=',
                             b'href="../index.html#map='))
                if fixed != src_bytes:
                    modified_content = fixed
                    size = len(modified_content)
                    rewritten_search += 1
            # Mark the routing graph uncompressed for PWA-fzstd compat
            # (skipped when we're rewriting the graph anyway, above).
            if uncompress_graph and path == "routing-data/graph.bin":
                compress = False
                raw_clusters += 1
            # Mirror the per-item compress thresholds that
            # `_emit_spatial_graph` applies at fresh-build time, so a
            # passthrough doesn't silently re-compress what was raw.
            # Specifically: graph-cells-index.bin >= 200 MB and any
            # individual graph-cell-*.bin >= 200 MB land in raw
            # clusters. Without this, repacking a Midwest-sized ZIM
            # (212 MB cells-index) produces a compressed cluster that
            # Kiwix Desktop's WebView can't decompress in bounded
            # time — Directions hangs on "loading routing data" and
            # eventually errors out. Source ZIMs that stored these
            # raw work fine; repacks that re-compressed them did not.
            if (path == "routing-data/graph-cells-index.bin"
                    or (path.startswith("routing-data/graph-cell-")
                        and path.endswith(".bin"))):
                if size >= 200 * 1024 * 1024:
                    compress = False
                    raw_clusters += 1
            # A --clip-poly build's context entries (ctx/z/x/y.pbf, written
            # by zim_writer as aliases of tiles/z/x/y.pbf where libzim has
            # them) read as ordinary items, and are too big for the alias
            # table: a redirect to their tile, as the Rust packer writes them.
            ctx_target = "tiles/" + path[len("ctx/"):] if path.startswith("ctx/") else None
            if ctx_target and src.has_entry_by_path(ctx_target):
                c.add_redirection(path, title or path, ctx_target, {Hint.FRONT_ARTICLE: False})
                kept += 1
                continue
            # Keep identical tiles stored once. An alias in the source reads
            # as an ordinary item (the reader API does not say which entries
            # share a blob), so re-find them by content. One table per
            # mimetype: an alias takes its target's mimetype. Entry order is
            # path order, so the output is deterministic.
            if (path.startswith(_TILE_PREFIXES) and size <= max_alias_bytes(path)
                    and tile_aliaser_on):
                aliaser = tile_aliasers.get(mime)
                if aliaser is None:
                    aliaser = tile_aliasers[mime] = TileAliaser(c, enabled=True)
                data = (modified_content if modified_content is not None
                        else bytes(item.content))
                alias_of = aliaser.target_for(path, data)
                if alias_of is not None:
                    aliaser.add_alias(path, title, alias_of, size)
                    kept += 1
                    continue
            if modified_content is not None:
                # A viewer slot MUST be stored uncompressed: bytes inside a
                # compressed cluster do not map to file offsets, so
                # patch_viewer_inplace.py would have nothing to overwrite.
                # Padding it without this leaves a ZIM that looks slotted
                # (marker present in the decompressed bytes) but cannot
                # actually be patched.
                if swap_viewer and path in replacements:
                    compress = False
                c.add_item(PassthroughItem(
                    path, title, mime, modified_content, compress=compress))
            else:
                c.add_item(LazyPassthroughItem(
                    src, path, title, mime, size, compress=compress))
            kept += 1
            if kept % 50_000 == 0:
                print(f"    copied {kept} entries...")

        # If source shipped chunked graph (no graph.bin), reassemble
        # the chunks into a single buffer/file so the re-emit path below
        # has something to work with. Source chunks are byte-ranges
        # of the original graph, so concatenation is byte-exact.
        if upgrade_graph and needs_disk_spill:
            if not graph_spill_path.exists() and graph_chunk_spill_paths:
                # Stream-concat the chunk files into graph_spill_path
                # without ever holding the full graph in memory.
                with open(graph_spill_path, "wb") as out:
                    for k in sorted(graph_chunk_spill_paths):
                        with open(graph_chunk_spill_paths[k], "rb") as src_chunk:
                            while True:
                                buf = src_chunk.read(64 * 1024 * 1024)
                                if not buf:
                                    break
                                out.write(buf)
                # Source-chunk spill files no longer needed.
                for chunk_path in graph_chunk_spill_paths.values():
                    try:
                        chunk_path.unlink()
                    except OSError:
                        pass
                print(f"  reassembled graph.bin (on disk) from "
                      f"{len(graph_chunk_spill_paths)} source chunks "
                      f"({os.path.getsize(graph_spill_path)/1024/1024:.1f} MB)")
        elif (upgrade_graph and captured_graph_bytes is None
                and captured_graph_chunks):
            parts = [captured_graph_chunks[k]
                     for k in sorted(captured_graph_chunks)]
            captured_graph_bytes = b"".join(parts)
            print(f"  reassembled graph.bin from {len(parts)} source "
                  f"chunks ({len(captured_graph_bytes)/1024/1024:.1f} MB)")

        _tick("passthrough")
        # Re-emit the routing graph in the requested layout.
        graph_missing = (
            (needs_disk_spill and (graph_spill_path is None
                                   or not graph_spill_path.exists()))
            or (not needs_disk_spill and captured_graph_bytes is None)
        )
        if upgrade_graph and graph_missing:
            # Was a warning followed by a full multi-hour finalize of a
            # ZIM with no routing (docs/zim-packaging-gotchas.md §"already
            # spatial"). Fail fast instead.
            raise SystemExit(
                "no routing-data/graph.bin in source — nothing to upgrade "
                "(source is already spatial or has no routing). Re-run "
                "without --spatial-chunk-scale / --chunk-graph-mb.")
        elif upgrade_graph and unchunk_graph \
                and chunk_graph_mb == 0 and spatial_chunk_scale == 0:
            # --unchunk-graph alone: emit monolithic graph.bin only.
            # Useful to retrofit Kiwix-compat into a chunked-only ZIM
            # whose graph size doesn't actually need chunking (<500MB).
            size_mb = len(captured_graph_bytes) / (1024 * 1024)
            compress = size_mb < 200
            c.add_item(PassthroughItem(
                "routing-data/graph.bin",
                "Routing Graph",
                "application/octet-stream",
                captured_graph_bytes,
                compress=compress,
            ))
            if not compress:
                raw_clusters += 1
            print(f"  emitted monolithic graph.bin ({size_mb:.1f} MB, "
                  f"{'compressed' if compress else 'raw'})")
        elif upgrade_graph and spatial_chunk_scale > 0:
            # Streaming spatial path — graph is on disk, cells are written
            # to disk as they're built, libzim FileProvider reads them
            # lazily during cluster compression. Peak RSS bounded ~12 GB
            # for US-scale (was ~80 GB with the legacy in-memory path).
            cells_dir = spill_dir / "cells"
            _emit_spatial_graph(
                c, graph_spill_path,
                cell_scale=spatial_chunk_scale,
                passthrough_cls=PassthroughItem,
                file_passthrough_cls=FilePathItem,
                spill_dir=cells_dir,
            )
        elif upgrade_graph:
            _emit_upgraded_graph(
                c, captured_graph_bytes,
                chunk_graph_mb=chunk_graph_mb,
                passthrough_cls=PassthroughItem,
            )

        # Re-emit search-data with hot chunks split into sub-buckets.
        # Any chunk > split_hot_search_chunks_mb becomes prefix-0.json
        # … prefix-f.json (hot_split_N buckets, default 16). The manifest
        # gains ``sub_chunks: {prefix: [sub_prefix, ...]}`` so clients
        # know which prefixes were split. Splitting is deterministic
        # per-record via a hash of (record name) so all clients pick the
        # same sub-bucket.
        if split_search and captured_search_manifest is not None:
            _emit_split_search(
                c, captured_search_manifest, captured_search_chunks,
                n_sub_buckets=hot_split_N,
                threshold_mb=hot_split_mb,
                passthrough_cls=PassthroughItem,
                src_arc=src,
            )

        _tick("graph_rewrite")
        # Preserve ZIM-level metadata, as bytes with their type: the
        # illustrations are PNG (any size and scale), and a key may hold other
        # binary. Every key the source has: a fixed list dropped
        # LongDescription, which carries the non-commercial notice of some
        # satellite sources. Counter is libzim's.
        for k in sorted({"Date", *src.metadata_keys} - {"Counter"}):
            v = meta_bytes(k)
            mime = "text/plain;charset=UTF-8"
            if k.startswith("Illustration_"):
                mime = "image/png"        # whatever an older rewrite stamped
            elif v:
                mime = src.get_metadata_item(k).mimetype
            if k == "Date":
                # The re-rolled file is dated in its name; copying the
                # source's Date made a May reroll report April in the
                # Kiwix library.
                import time as _time
                v = _time.strftime("%Y-%m-%d").encode()
            if v:
                try: c.add_metadata(k, v, mime)
                except Exception as e: print(f"  warning: metadata {k}: {e}")

        _tick("metadata")
        # Chip-split retrofit: if requested, read the source's
        # category-index/poi.json + park.json, split by Find-page chip
        # via cloud/chip_rules, and emit one chip-{id}.json per chip.
        # places.html fetches chip-* instead of the full poi.json (which
        # is 1 GB on Japan and OOM'd Chrome). Runs AFTER the passthrough
        # so the new entries always get into the output.
        # CHIP_RULES / record_matches_chip are imported at module top
        # so failures surface before any copy work starts.
        if split_find_chips:
            try:
                old_mani = json.loads(bytes(
                    src.get_entry_by_path("category-index/manifest.json"
                                          ).get_item().content))
            except Exception:
                old_mani = {}
            # Load the per-cat bundles the chips pull from.
            records_by_cat: dict[str, list] = {}
            for cat in {chip.from_cat for chip in CHIP_RULES}:
                path = f"category-index/{cat}.json"
                try:
                    raw = bytes(src.get_entry_by_path(path).get_item().content)
                    records_by_cat[cat] = json.loads(raw)
                except Exception:
                    records_by_cat[cat] = []
            # A chip the source already has is re-sharded from its own chip
            # files: they are the build's rule output, and --no-llm-bundle
            # builds (every build since 2026-05) ship no poi.json at all.
            # Deciding this for the whole ZIM from "any category file
            # present" wiped every poi chip on korea-mongolia, which still
            # carries park.json. Categories are only used for chips the
            # source lacks. Reads one chip at a time.
            src_chips = old_mani.get("chips") if isinstance(old_mani.get("chips"), dict) else {}
            # Ids the source declares but CHIP_RULES no longer defines, e.g.
            # restaurants + cafes on ZIMs built before the 2026-09-16 food
            # merge. Dropping them left such a ZIM with no food chip at all
            # when it also ships no poi.json to rebuild "food" from; the
            # viewers map the old pair onto the merged button, so keep them.
            legacy_chip_ids = sorted(set(src_chips) - {chip.id for chip in CHIP_RULES})
            if src_chips:
                print(f"  chips: re-sharding {len(src_chips)} existing chip(s) "
                      f"from the source's chip files")
                if legacy_chip_ids:
                    print(f"  chips no longer in CHIP_RULES are carried over "
                          f"unchanged: {', '.join(legacy_chip_ids)}")
            elif not any(records_by_cat.values()):
                # Skipping the source chip files and manifest with nothing
                # to replace them would ship a ZIM with no Find page.
                raise SystemExit(
                    f"--split-find-chips: {src_path} has neither "
                    f"poi.json/park.json nor chip files to re-shard")

            def _src_bytes(path):
                return bytes(src.get_entry_by_path(path).get_item().content)

            new_chips_meta: dict[str, dict] = {}
            for chip in CHIP_RULES:
                if chip.id in src_chips:
                    # Already filtered by the rules in force when the
                    # source was built; re-filtering could only drop.
                    dst_records = read_chip_records(_src_bytes, chip.id, src_chips[chip.id])
                else:
                    src_records = records_by_cat.get(chip.from_cat, [])
                    if not src_records:
                        continue
                    dst_records = [r for r in src_records
                                   if record_matches_chip(r, chip)]
                    if not dst_records:
                        continue
                plan = plan_chip(dst_records, chip_shard_target_bytes)
                del dst_records
                n_files = 0
                for path, title, blob in plan.files(chip.id, chip.label):
                    c.add_item(PassthroughItem(path, title, "application/json",
                                               blob, compress=True))
                    n_files += 1
                new_chips_meta[chip.id] = plan.manifest_entry(chip.label)
                print(f"  chip-{chip.id}: {plan.count:,} records "
                      f"({plan.bytes/1024/1024:.1f} MB) → {n_files} file(s)")
                del plan
            for chip_id in legacy_chip_ids:
                if LEGACY_CHIP_REPLACED_BY.get(chip_id) in new_chips_meta:
                    # The merged chip was rebuilt (source ships poi.json):
                    # the old pair would only store the same records twice.
                    print(f"  chip-{chip_id} (legacy): dropped, "
                          f"{LEGACY_CHIP_REPLACED_BY[chip_id]} rebuilt")
                    continue
                meta = src_chips[chip_id]
                label = meta.get("label") if isinstance(meta, dict) else None
                label = label or chip_id
                plan = plan_chip(read_chip_records(_src_bytes, chip_id, meta),
                                 chip_shard_target_bytes)
                n_files = 0
                for path, title, blob in plan.files(chip_id, label):
                    c.add_item(PassthroughItem(path, title, "application/json",
                                               blob, compress=True))
                    n_files += 1
                new_chips_meta[chip_id] = plan.manifest_entry(label)
                print(f"  chip-{chip_id} (legacy): {plan.count:,} records "
                      f"({plan.bytes/1024/1024:.1f} MB) → {n_files} file(s)")
                del plan
            # Re-emit category-index/manifest.json with the new chips
            # section so places.html can enumerate them.
            old_mani["chips"] = new_chips_meta
            c.add_item(PassthroughItem(
                "category-index/manifest.json",
                "Category Index Manifest",
                "application/json",
                json.dumps(old_mani, separators=(",", ":")).encode("utf-8"),
                compress=True,
            ))

        _tick("chips")
        # Add viewer assets that existed in `replacements` but weren't
        # present in the source ZIM. Several 2026-04-22 regional builds
        # (east-coast-us, australia-nz, west-coast-us) shipped without
        # `places.html`, so clicking "Find" in Kiwix showed "Unable to
        # load the article requested." Adding-on-absence is the same
        # intent as the swap — make the output carry the current viewer
        # set — just generalised to new entries.
        added_missing = 0
        for name, data in replacements.items():
            # `data` is already slot-padded (see the collection block above);
            # the item below must also be emitted uncompressed.
            if name in replaced_search_paths:  # paranoia: never collide
                continue
            try:
                src.get_entry_by_path(name)
                continue  # Already swapped above
            except Exception:
                pass
            mime = ("application/javascript"
                    if name.endswith(".js") else "text/html")
            title = ("Map" if name == "index.html"
                     else "Routing Worker" if name.endswith(".js")
                     else "Find places")
            is_front = (name == "index.html")
            class NewViewerItem(Item):
                def __init__(self, path, data, title, mime, is_front):
                    super().__init__()
                    _index_as_builder(self, path)
                    self._p = path; self._d = data; self._t = title
                    self._m = mime; self._front = is_front
                def get_path(self): return self._p
                def get_title(self): return self._t
                def get_mimetype(self): return self._m
                def get_contentprovider(self):
                    return StringProvider(self._d)
                def get_hints(self):
                    # Uncompressed: `data` is slot-padded, and a slot in a
                    # compressed cluster cannot be patched in place.
                    return {Hint.FRONT_ARTICLE: self._front, Hint.COMPRESS: False}
            c.add_item(NewViewerItem(name, data, title, mime, is_front))
            added_missing += 1
            print(f"  added missing {name} from viewer set ({len(data)} B)")
        for path, title, mime, data in ocr_items:
            c.add_item(PassthroughItem(path, title, mime, data))
            added_missing += 1
        if ocr_items:
            print(f"  added the sign reader: {len(ocr_items)} entries "
                  f"({sum(len(x[3]) for x in ocr_items) / 1e6:.1f} MB)")
        if rtl_plugin is not None and not src.has_entry_by_path(rtl_path):
            c.add_item(PassthroughItem(rtl_path, "MapLibre RTL text plugin",
                                       "application/javascript", rtl_plugin))
            added_missing += 1
            print(f"  added missing {rtl_path} ({len(rtl_plugin)} B)")

    _tick("finalize")
    extra = f"; {refreshed_terrain} terrain tiles refreshed" if refreshed_terrain else ""
    if rewritten_search:
        extra += f"; {rewritten_search} search detail page(s) link-fixed"
    n_aliases = sum(a.aliases for a in tile_aliasers.values())
    if n_aliases:
        extra += f"; {n_aliases} duplicate tiles aliased"
    print(f"\n  kept {kept} entries; {swapped} viewer swaps; "
          f"{added_missing} added; {raw_clusters} raw cluster(s){extra}")
    # Per-section timing — useful when planning what to optimize
    # next. The libzim cluster compressor (run during finalize when
    # the Creator __exit__ flushes pending clusters) usually
    # dominates; passthrough is mostly I/O-bound; chip emission and
    # graph rewrite are CPU/memory-bound but bounded by file size.
    total = sum(v for k, v in _section_times.items() if not k.startswith("_"))
    print("\n  per-section wall time:")
    for sect in ("setup", "passthrough", "graph_rewrite", "metadata",
                 "chips", "finalize"):
        secs = _section_times.get(sect, 0.0)
        pct = (100.0 * secs / total) if total > 0 else 0.0
        print(f"    {sect:<14} {secs:>7.1f} s  ({pct:>5.1f}%)")
    print(f"    {'total':<14} {total:>7.1f} s  (100.0%)")
    return 0


def main() -> int:
    p = argparse.ArgumentParser(description=__doc__,
                                formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("src",  help="Source .zim file")
    p.add_argument("dst",  help="Output .zim file")
    p.add_argument("--no-swap-viewer",     action="store_true",
                   help="Don't swap index.html / places.html")
    p.add_argument("--no-uncompress-graph", action="store_true",
                   help="Don't mark routing-data/graph.bin as COMPRESS=0")
    # Retired (SZRG v5 is no longer written); kept to fail clearly.
    p.add_argument("--split-graph", action="store_true", help=argparse.SUPPRESS)
    p.add_argument("--chunk-graph-mb", type=int, default=0, metavar="N",
                   help="Also chunk the routing graph into N-MB ZIM entries so each "
                        "lands in its own cluster — avoids fzstd's per-"
                        "cluster cap for continental ZIMs.")
    p.add_argument("--spatial-chunk-scale", type=int, default=0, metavar="N",
                   help="Split the routing graph by N×(1/10)° spatial cells "
                        "(10 = 0.1° cells, 1 = 1° cells). Each cell becomes "
                        "its own ZIM entry — routing loads only the cells "
                        "touched by the frontier, capping peak memory at the "
                        "route's bbox. Supersedes --split-graph / "
                        "--chunk-graph-mb on the main graph when set. "
                        "Source ZIM must carry SZRG v4 (monolithic).")
    p.add_argument("--split-hot-search-chunks-mb", type=int, default=0, metavar="N",
                   help="Sub-split any search-data/*.json > N MB into 16 "
                        "hash-bucketed sub-chunks. Fixes Kiwix Desktop "
                        "crashes on regions with super-dense Latin prefixes "
                        "(av/ro/st on US regions) or single CJK codepoints "
                        "(e.g. Japan's 大 = 500 MB). Updates the manifest's "
                        "``sub_chunks`` section so clients know to fan out "
                        "queries to the right sub-file. Typical threshold: 50.")
    p.add_argument("--refresh-terrain-tiles", metavar="DIR", default=None,
                   help="Swap every terrain/z/x/y.webp entry whose "
                        "filesystem counterpart in DIR is strictly newer "
                        "than the source ZIM. Use after regenerating "
                        "cached terrain tiles, to roll them into the ZIM without "
                        "a full rebuild. Typical DIR: terrain_cache")
    p.add_argument("--unchunk-graph", action="store_true",
                   help="Reassemble a chunked routing-data/graph-chunk-*.bin "
                        "into a single graph.bin. Use when graph total is "
                        "under 500 MB (Kiwix iOS app can't parse chunked-"
                        "only layout but handles monolithic fine). Under "
                        "500 MB the chunk split is unnecessary anyway.")
    p.add_argument("--split-find-chips", action="store_true",
                   help="Read category-index/poi.json + park.json and "
                        "emit per-chip category-index/chip-{id}.json "
                        "files (food, bars, museums, …). "
                        "places.html fetches the chip file directly "
                        "instead of the full 1 GB poi.json which OOMs "
                        "Chrome on Japan.")
    p.add_argument("--no-rewrite-search-links", action="store_true",
                   help="Disable the search/<slug>.html href fix. By "
                        "default the script rewrites bare "
                        "`href=\"index.html#...\"` to `href=\"../index.html#...\"` "
                        "so the link reaches the viewer at the ZIM root "
                        "rather than 404'ing on `search/index.html`. "
                        "Disable only when re-emitting an old ZIM that "
                        "needs to stay byte-identical for diffing.")
    p.add_argument("--include-llm-bundle", action="store_true",
                   help="Keep category-index/{addr,poi,street}.json in the "
                        "output ZIM. By default these are DROPPED — the "
                        "viewer doesn't read them, they're hundreds of MB "
                        "each (5 GB+ on US regions), and a phone fetching "
                        "one would OOM. Enable only when emitting a ZIM "
                        "for an offline LLM consumer that ingests the raw "
                        "category bundles directly.")
    p.add_argument("--chip-shard-mb", type=float, default=None,
                   metavar="N",
                   help="Cut category-index/chip-{id}.json files larger "
                        "than N MiB into geographic shards "
                        "(cloud/chip_shards.py) so the viewer fetches only "
                        "the shards near the map. Default 2. 0 = never split.")
    p.add_argument("--chip-split-threshold-mb", type=int, default=None,
                   metavar="N",
                   help="Deprecated (was the FNV name-bucket threshold). "
                        "0 still disables splitting; any other value is "
                        "ignored in favour of --chip-shard-mb.")
    p.add_argument("--map-center", metavar="LON,LAT", default=None,
                   help="Override map-config.json 'center'. Fixes regions "
                        "whose bbox centroid lands on empty water "
                        "(e.g. Hawaii). Format: --map-center=-157.5,21.0 "
                        "(with the =, or a negative LON reads as an option).")
    p.add_argument("--add-ocr", action="store_true",
                   help="Add the sign reader (search with a photo, docs/ocr.md) with the "
                        "models for the scripts of the map's names, as a build with --ocr")
    p.add_argument("--ocr-scripts", metavar="LIST", default=None,
                   help="With --add-ocr: the scripts to read, as ISO 15924 codes "
                        "(comma-separated), instead of the names'")
    p.add_argument("--map-zoom", type=int, default=None, metavar="Z",
                   help="Override map-config.json 'zoom' to pair with "
                        "--map-center.")
    args = p.parse_args()
    if args.ocr_scripts and not args.add_ocr:
        p.error("--ocr-scripts goes with --add-ocr")
    ocr_scripts = [x.strip() for x in args.ocr_scripts.split(",") if x.strip()] if args.ocr_scripts else None
    if args.add_ocr:
        from streetzim import ocr as _ocr
        if ocr_scripts:
            try:
                _ocr.check_scripts(ocr_scripts)
            except ValueError as e:
                p.error(str(e))
        _ocr.prefetch()   # the runtime and detector before the source is read
    if not args.no_swap_viewer:
        # Before the source is opened: a viewer past its slot fails in
        # seconds (cloud/viewer_slots.py).
        check_viewer_fits(VIEWER_DIR)
    if args.split_graph:
        raise SystemExit("--split-graph (SZRG v5) was retired; use "
                         "--spatial-chunk-scale N. See docs/formats.md.")
    map_center = None
    if args.map_center:
        lon, lat = (float(x) for x in args.map_center.split(","))
        map_center = (lon, lat)
    chip_shard_target_bytes = CHIP_SHARD_TARGET_BYTES
    if args.chip_split_threshold_mb is not None:
        if args.chip_split_threshold_mb == 0:
            chip_shard_target_bytes = 0
        else:
            print("  note: --chip-split-threshold-mb is deprecated and ignored; "
                  "chips are now geographic shards sized by --chip-shard-mb",
                  file=sys.stderr)
    if args.chip_shard_mb is not None:
        chip_shard_target_bytes = int(args.chip_shard_mb * 1024 * 1024)
    return repackage(args.src, args.dst,
                     swap_viewer=not args.no_swap_viewer,
                     uncompress_graph=not args.no_uncompress_graph,
                     chunk_graph_mb=args.chunk_graph_mb,
                     spatial_chunk_scale=args.spatial_chunk_scale,
                     split_hot_search_chunks_mb=args.split_hot_search_chunks_mb,
                     refresh_terrain_dir=args.refresh_terrain_tiles,
                     unchunk_graph=args.unchunk_graph,
                     split_find_chips=args.split_find_chips,
                     rewrite_search_links=not args.no_rewrite_search_links,
                     drop_llm_bundle=not args.include_llm_bundle,
                     chip_shard_target_bytes=chip_shard_target_bytes,
                     map_center=map_center,
                     map_zoom=args.map_zoom,
                     add_ocr=args.add_ocr,
                     ocr_scripts=ocr_scripts)


if __name__ == "__main__":
    sys.exit(main())
