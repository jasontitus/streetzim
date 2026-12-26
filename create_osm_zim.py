#!/usr/bin/env python3
"""
create_osm_zim.py - Create a ZIM file containing an offline OpenStreetMap viewer.

Downloads OSM data for a specified area, generates vector tiles using tilemaker,
and packages everything into a ZIM file that can be opened in the Kiwix app
(including iOS) for fully offline, client-side rendered maps.

Usage:
    python3 create_osm_zim.py --area "austin" --bbox "-97.95,30.10,-97.55,30.50"
    python3 create_osm_zim.py --area "district-of-columbia" --geofabrik "north-america/us/district-of-columbia"
    python3 create_osm_zim.py --pbf mydata.osm.pbf --name "My Area" --bbox "-97.9,30.1,-97.5,30.5"

The resulting .zim file contains:
  - MapLibre GL JS (client-side vector tile renderer)
  - Vector tiles in MVT/PBF format (OpenMapTiles schema)
  - SDF font glyphs for label rendering
  - A lightweight map style

Size comparison (typical city):
  - OSM PBF extract: ~20-50 MB
  - Vector tiles (z0-14): ~10-30 MB
  - Final ZIM file: ~15-40 MB
  - Equivalent raster tiles (z0-18): ~2-10 GB (50-200x larger!)
"""

# Some of these are unused here since the split into streetzim/; they stay
# because callers reach them through this module (tests patch
# create_osm_zim.urllib.request / create_osm_zim.time).
import argparse
import datetime
import glob
import gzip
import html as html_mod
import json
import itertools
import math
import os
import re
import shutil
import sqlite3
import struct
import subprocess
import sys
import tempfile
import time
import urllib.parse
import urllib.request
from pathlib import Path
# Viewer slots: pad the three viewer files to fixed UNCOMPRESSED slots so
# cloud/patch_viewer_inplace.py can replace them later without a re-pack.
# Single source of truth for the layout is cloud/viewer_slots.py, shared
# with cloud/swap_viewer_rust.py -- they previously built the header
# independently, which would have drifted.
from cloud.viewer_slots import check_viewer_fits, pad_to_slot as _pad_to_slot
from streetzim import cpus as _cpus
from streetzim.cpus import build_cpus
from streetzim import tilemaker_store as _tm_store
# Search-feature extraction lives in streetzim/search_extract.py so it can be
# used without the builder (openzim/maps integration, cloud/ tools). Names
# are re-exported here for existing callers.
from streetzim.search_extract import (  # noqa: F401
    _annotate_lines_batch,
    _assign_location_batch,
    _finish_features_streaming,
    _init_location_worker,
    _process_tile_for_search,
    _process_tile_partition,
    build_location_index,
    extract_searchable_features,
    tile_to_lnglat,
)

# The builder's pieces live in streetzim/ (see streetzim/common.py and
# friends); every top-level name that used to be defined here is
# re-exported so `import create_osm_zim` callers (cloud/, tests/) and
# the PHASE_TIMER lookup in cloud/manifest_writer.py keep working.
from streetzim.common import (  # noqa: F401
    CACHE_DIR,
    _builtin_print,
    _PhaseTimer,
    _fmt_phase_dur,
    _phase_row,
    PHASE_TIMER,
    _HTTP_OK_RE,
    _PHASE_RE,
    print,
    SCRIPT_DIR,
    RESOURCES_DIR,
    TILEMAKER_CONFIG,
    TILEMAKER_PROCESS,
    VIEWER_DIR,
    REPO_ROOT,
    log_viewer_freshness,
    GEOFABRIK_BASE,
    SATELLITE_TILE_URL,
    COPERNICUS_DEM_URL,
    COPERNICUS_DEM_URL_GLO90,
    download_file,
    _SEARCH_COORD_DP,
    parse_bbox,
    _re_phase,
)
from streetzim import area as _area
from streetzim import clip as _clip
from streetzim import polar as _polar
from streetzim.routing.build import (  # noqa: F401
    extract_routing_graph,
    chunk_graph_file,
)
from streetzim.isolate import run_in_child
from streetzim.tiles import (  # noqa: F401
    download_osm_extract,
    extract_bbox_from_pbf,
    generate_tiles,
    get_mbtiles_info,
    estimate_tile_total,
    iter_tiles_from_mbtiles,
    extract_tiles_from_mbtiles,
    generate_sdf_font_glyphs,
    fallback_scripts_in_tiles,
    vendored_maplibre,
)
from streetzim.satellite import (  # noqa: F401
    DEFAULT_QUALITY as SATELLITE_QUALITY,
    download_satellite_tiles,
    satellite_cache_dirs,
)
from streetzim import satellite_sources
from streetzim import terrain as _terrain
from streetzim.terrain import (  # noqa: F401
    _DEM_HANDLES,
    _generate_one_terrain_tile,
    _terrain_vrt_for_zoom,
    _DEM_MIN_TIF_BYTES,
    _TIFF_MAGICS,
    _TERRAIN_MIN_REUSE_BYTES,
    _TERRAIN_POISON_FROM,
    _TERRAIN_POISON_UNTIL,
    _build_dem_vrt,
    _dem_tif_is_usable,
    _bbox_tile_total,
    _terrain_tile_usable,
    generate_terrain_tiles,
)
from streetzim.addresses import (  # noqa: F401
    extract_addresses_pbf,
    _STREET_ABBREV,
    _normalize_street,
    _sql_string_literal,
    _haversine_m,
    _sample_overture_themes_in_cache,
    _load_url_cache,
    _url_dead_statuses,
    _is_url_dead,
    merge_overture_addresses,
    merge_overture_places,
    extract_name_tags_pbf,
    extract_wiki_tags_pbf,
)
from streetzim.overture import overture_release
from streetzim.admin_areas import append_admin_areas
from streetzim.zim_writer import (  # noqa: F401
    search_detail_html,
    _split_big_search_chunk,
    _resolve_xapianbuilder_binary,
    _build_xapian_via_xapianbuilder,
    create_zim,
    _sub_bucket_for_name,
)


def registry_anchor(bbox, registry_path=None):
    """The hand-picked city for the region with this exact bbox, if any.

    Preferred over the place median because a median is dragged to whatever
    is densest inside the bbox, which is not always the region: pacific-
    islands spans 130E-180 and so includes part of Australia, whose places
    outnumber the islands' -- its median landed in inland Queensland, 15 deg
    from the bbox centre and not on any Pacific island. cloud/regions.tsv
    column 5 is a real city inside the region, chosen by hand.

    Matched on the bbox, because create_zim() is given a bbox and a display
    name but not the region id.
    """
    registry_path = registry_path or os.path.join(
        os.path.dirname(os.path.abspath(__file__)), "cloud", "regions.tsv")
    if not bbox or not os.path.isfile(registry_path):
        return None
    try:
        with open(registry_path, encoding="utf-8") as fh:
            for line in fh:
                if line.startswith("#") or not line.strip():
                    continue
                c = line.rstrip("\n").split("\t")
                if len(c) < 5:
                    continue
                try:
                    rb = [float(x) for x in c[2].split(",")]
                    lat, lon = (float(x) for x in c[4].split(","))
                except ValueError:
                    continue
                if len(rb) == 4 and _area.crosses(bbox) and rb[0] > rb[2]:
                    # A row across the antimeridian is written minlon >
                    # maxlon; the build has it unwrapped (streetzim/area.py).
                    rb = list(_area.normalize(rb))
                if len(rb) != 4 or any(abs(a - b) > 1e-6 for a, b in zip(rb, bbox)):
                    continue
                if not (rb[1] <= lat <= rb[3] and _area.contains_lon(rb, lon)):
                    return None          # anchor outside its own bbox: ignore
                # c[1] is the region NAME. Do NOT label with c[6]: that is
                # the full-text search term, which for united-states is
                # "Chicago" while c[5] is San Francisco -- a label naming a
                # city the point is not at is how wrong evidence gets made.
                return [round(lon, 5), round(lat, 5)], (c[1] if len(c) > 1 else c[0])
    except OSError:
        return None
    return None


def center_from_places(search_features_path, bbox, sample_limit=400_000):
    """Opening centre = where this region's places actually are.

    get_center_and_zoom() returns the geometric centre of the bbox, which for
    several regions is nothing at all: hawaii's is open Pacific ~500 km west
    of Kauai, north-africa's is open Sahara, nordics' is the Gulf of Bothnia.
    Reported 2026-09-25 as ZIMs "opening to random fairly empty areas".

    Two viewer-side fixes were tried and reverted -- fitBounds is undone by
    maxBounds, and a rescue that hunts for a city cannot find one when no
    tiles containing places are loaded. Doing it at build time needs no
    runtime machinery and no per-region data: the search-feature dump is
    already on disk at this point, one JSON object per place.

    MEDIAN, not mean: a mean is dragged into the sea by a few outlying
    islands, which is the failure being fixed. The median lands where the
    mass of places is -- Oahu for hawaii. Falls back to the bbox centre if
    the dump is missing or unreadable, so a build never fails over this.
    """
    import json as _json
    if not search_features_path or not os.path.isfile(search_features_path):
        return None
    lats, lons = [], []
    try:
        with open(search_features_path, encoding="utf-8") as fh:
            for i, line in enumerate(fh):
                if i >= sample_limit:
                    break
                try:
                    rec = _json.loads(line)
                except ValueError:
                    continue
                lat, lon = rec.get("lat"), rec.get("lon")
                if isinstance(lat, (int, float)) and isinstance(lon, (int, float)):
                    if bbox and not _area.contains(bbox, lon, lat):
                        continue
                    lats.append(lat)
                    # In the bbox's frame, so the median of an area across
                    # the antimeridian is not pulled to the far side.
                    lons.append(_area.unwrap_lon(bbox, lon) if bbox else lon)
    except OSError:
        return None
    if len(lats) < 50:
        return None
    lats.sort()
    lons.sort()
    mid = len(lats) // 2
    return [round(_area.wrap_lon(lons[mid]), 5), round(lats[mid], 5)]


def get_center_and_zoom(bbox):
    """Calculate center point and initial zoom from a bounding box."""
    minlon, minlat, maxlon, maxlat = bbox
    center_lon = _area.wrap_lon((minlon + maxlon) / 2)   # past 180 across it
    center_lat = (minlat + maxlat) / 2

    # Rough zoom level based on extent
    lon_extent = maxlon - minlon
    lat_extent = maxlat - minlat
    extent = max(lon_extent, lat_extent)
    if extent > 50:
        zoom = 4
    elif extent > 10:
        zoom = 6
    elif extent > 5:
        zoom = 7
    elif extent > 2:
        zoom = 8
    elif extent > 1:
        zoom = 9
    elif extent > 0.5:
        zoom = 10
    elif extent > 0.2:
        zoom = 11
    elif extent > 0.1:
        zoom = 12
    else:
        zoom = 13

    return [center_lon, center_lat], zoom


# Well-known areas with their Geofabrik paths and bounding boxes
KNOWN_AREAS = {
    "dc": {
        "geofabrik": "north-america/us/district-of-columbia",
        "bbox": "-77.12,38.79,-76.91,38.99",
        "name": "Washington, D.C.",
    },
    "district-of-columbia": {
        "geofabrik": "north-america/us/district-of-columbia",
        "bbox": "-77.12,38.79,-76.91,38.99",
        "name": "Washington, D.C.",
    },
    "austin": {
        "geofabrik": "north-america/us/texas",
        "bbox": "-97.95,30.10,-97.55,30.50",
        "name": "Austin, TX",
    },
    "san-francisco": {
        "geofabrik": "north-america/us/california",
        "bbox": "-122.52,37.70,-122.36,37.82",
        "name": "San Francisco, CA",
    },
    "manhattan": {
        "geofabrik": "north-america/us/new-york",
        "bbox": "-74.03,40.70,-73.91,40.88",
        "name": "Manhattan, NY",
    },
    "portland": {
        "geofabrik": "north-america/us/oregon",
        "bbox": "-122.84,45.43,-122.47,45.60",
        "name": "Portland, OR",
    },
    "liechtenstein": {
        "geofabrik": "europe/liechtenstein",
        "bbox": "9.47,47.04,9.64,47.27",
        "name": "Liechtenstein",
    },
    # Monaco runs 7.409-7.440 E, 43.725-43.752 N. The old box
    # (7.40,43.72,7.44,43.76) ended on its eastern border and 500 m into
    # the sea, so the sea stopped in a straight line at Larvotto and off
    # Fontvieille, and a desktop window could not fit all of Monaco. This
    # one adds about 1.5 km of sea to the south and east and the edge of
    # the neighbouring towns. The Geofabrik extract stops near the border
    # (7.409-7.449, 43.723-43.752), so French land beyond it has only the
    # ways that cross it; the sea comes from the coastline shapefile.
    "monaco": {
        "geofabrik": "europe/monaco",
        "bbox": "7.39,43.715,7.46,43.765",
        "name": "Monaco",
    },
    "california": {
        "geofabrik": "north-america/us/california",
        "bbox": "-124.48,32.53,-114.13,42.01",
        "name": "California",
    },
    "colorado": {
        "geofabrik": "north-america/us/colorado",
        "bbox": "-109.06,36.99,-102.04,41.00",
        "name": "Colorado",
    },
    "virginia": {
        "geofabrik": "north-america/us/virginia",
        "bbox": "-83.68,36.54,-75.17,39.47",
        "name": "Virginia",
    },
    "iran": {
        "geofabrik": "asia/iran",
        "bbox": "44.0,25.0,63.5,39.8",
        "name": "Iran",
    },
    "united-states": {
        "geofabrik": "north-america/us",
        "bbox": "-125.0,24.4,-66.9,49.4",
        "name": "United States",
    },
    "us": {
        "geofabrik": "north-america/us",
        "bbox": "-125.0,24.4,-66.9,49.4",
        "name": "United States",
    },
}


def _existing_file(path):
    """argparse type: a path that is a file. --low-zoom-world-vrt must not
    silently fall back to the fresh-machine terrain layout when missing."""
    if not os.path.isfile(path):
        raise argparse.ArgumentTypeError(f"{path} is not a file")
    return path


def build_parser():
    parser = argparse.ArgumentParser(
        # Short, for what parser.error prints above its one line.
        usage="%(prog)s [options] (--help lists them)",
        description="Create a ZIM file with offline OpenStreetMap viewer",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog="""
Examples:
  # Use a well-known area (downloads automatically)
  python3 create_osm_zim.py --area dc

  # Specify Geofabrik path for a state/country
  python3 create_osm_zim.py --geofabrik europe/liechtenstein --name "Liechtenstein"

  # Use custom bbox with a Geofabrik region
  python3 create_osm_zim.py --geofabrik north-america/us/texas \\
      --bbox "-97.95,30.10,-97.55,30.50" --name "Austin, TX"

  # Use a local PBF file
  python3 create_osm_zim.py --pbf mydata.osm.pbf --name "My Area" \\
      --bbox "-97.9,30.1,-97.5,30.5"

Known areas: """ + ", ".join(sorted(KNOWN_AREAS.keys())),
    )

    parser.add_argument(
        "--zim-builder",
        choices=["python", "manifest", "rust"],
        default="python",
        help=(
            "ZIM emit backend. 'python' (default) uses libzim/python-libzim "
            "as before. 'manifest' runs the Python streetzim-pack writer, which "
            "supports per-item compress flags so routing-graph chunks land "
            "in raw clusters even when tiles/HTML stay zstd. 'rust' runs a built "
            "Rust streetzim-pack on the same manifest (STREETZIM_PACK_BIN or "
            "rust/streetzim-pack/target/{release,debug}) and fails if there is none. "
            "'manifest' and 'rust' need --xapian builder or none; with none the "
            "ZIM has no Xapian indexes, so Kiwix offers no title suggestions."
        ),
    )
    parser.add_argument("--area", help="Well-known area name (see list above)")
    parser.add_argument("--geofabrik", help="Geofabrik download path (e.g., europe/liechtenstein)")
    parser.add_argument("--pbf", help="Path to local OSM PBF file")
    parser.add_argument("--bbox", help="Bounding box: minlon,minlat,maxlon,maxlat "
                        "(minlon > maxlon for an area across the antimeridian)")
    parser.add_argument("--clip-poly", metavar="FILE",
                        help="Osmosis .poly outline of the region (e.g. Geofabrik's). "
                             "Past --clip-min-zoom, tiles, satellite and terrain, "
                             "search records and the PBF cuts keep only what "
                             "touches it; the viewer greys out the rest of the "
                             "box. See streetzim/clip.py")
    parser.add_argument("--clip-buffer-km", type=float, default=10.0, metavar="KM",
                        help="Widen --clip-poly by this much (default 10)")
    parser.add_argument("--clip-min-zoom", type=int, default=10, metavar="Z",
                        help="Keep every tile up to this zoom over the whole box, "
                             "as context (default 10)")
    parser.add_argument("--projection", choices=[_polar.NAME], default=None,
                        help="The data is not in real longitude and latitude but "
                             "moved for a polar map (streetzim/polar.py); --bbox "
                             "and every input are in map positions. Recorded in "
                             "map-config.json so the viewer converts what it "
                             "shows of the real world")
    parser.add_argument("--map-center", metavar="LON,LAT",
                        help="Override initial map center. Default = bbox "
                             "centroid, which lands in empty water for "
                             "regions like Hawaii whose bbox includes the "
                             "uninhabited NW Hawaiian Islands. Format: "
                             "--map-center=-157.5,20.7 (with the =, or a "
                             "negative LON reads as an option).")
    parser.add_argument("--map-zoom", type=int, metavar="Z",
                        help="Override initial map zoom (default = derived "
                             "from bbox extent).")
    parser.add_argument("--name", help="Name for the map (shown in Kiwix)")
    parser.add_argument("--language", default="en", metavar="XX",
                        help="Language of the map (ISO 639-1, default en): map "
                             "labels, search names, Wikipedia articles and Wikidata "
                             "descriptions in it where OSM / Wikipedia have them, the "
                             "place's own name otherwise; the ZIM's Language "
                             "metadata. Tiles must carry name:XX: tilemaker builds "
                             "add it (streetzim/languages.py).")
    parser.add_argument("--tile-languages", metavar="XX,YY",
                        help="The name:XX languages the tiles carry besides English "
                             "(comma-separated ISO 639-1): with --mbtiles, tiles a "
                             "tilemaker run made with STREETZIM_TILE_LANGUAGES set to "
                             "them; without, this build's tilemaker run writes them. "
                             "Recorded in map-config.json (tileLanguages); the fallback "
                             "glyphs cover their scripts. Labels stay in --language "
                             "(docs/language-ready.md)")
    parser.add_argument("--region-languages", metavar="XX,YY",
                        help="The region's own languages, most used first (ISO 639 "
                             "codes), recorded in map-config.json (regionLanguages) "
                             "for the viewer; nothing else changes "
                             "(docs/language-ready.md)")
    parser.add_argument("--region-languages-source", metavar="TEXT",
                        help="Where --region-languages came from, when it is others' "
                             "data: credited in the ZIM's License metadata "
                             "('Region languages: TEXT')")
    parser.add_argument("--output", "-o", help="Output ZIM file path")
    parser.add_argument("--keep-temp", action="store_true", help="Keep temporary files")
    parser.add_argument("--max-zoom", type=int, default=14, help="Maximum zoom level (default: 14)")
    parser.add_argument("--fold-paths", action=argparse.BooleanOptionalAction, default=None,
                        help="With --max-zoom 13, copy footways, cycleways, bridleways, "
                             "steps and other paths (and their names), which the tiles "
                             "carry only from z14, into the z13 tiles, so a build capped "
                             "at z13 still draws them. Default: on with --max-zoom 13")
    parser.add_argument("--cluster-size", type=int, default=2048,
                        help="ZIM cluster size in KiB (default: 2048 = 2 MiB)")
    parser.add_argument("--fast", action="store_true",
                        help="Trade RAM for speed in tilemaker (needs 32+ GB RAM)")
    parser.add_argument("--store", metavar="PATH",
                        help="Path for tilemaker on-disk temp storage (reduces RAM usage). "
                             "Alone, always used; with --tilemaker-store, the folder "
                             "that uses (default: in the temporary folder)")
    parser.add_argument("--tilemaker-store", choices=_tm_store.MODES,
                        help="tilemaker's store: memory, disk (--store, checked for "
                             "free space) or auto (streetzim/tilemaker_store.py: disk "
                             "for more than 1 GiB to read or a tight memory limit), "
                             "decided on the file tilemaker reads")
    parser.add_argument("--mbtiles", metavar="PATH",
                        help="Skip tilemaker and use existing MBTiles file")
    parser.add_argument("--record-tile-source", action="store_true",
                        help="With --mbtiles: record the MBTiles' name, version and "
                             "OSM date in map-config.json (tileSource) and License")
    parser.add_argument("--tile-source-url", metavar="URL",
                        help="With --record-tile-source: the URL the MBTiles came from")
    parser.add_argument("--satellite", action="store_true",
                        help="Include Sentinel-2 Cloudless satellite imagery tiles")
    parser.add_argument("--satellite-source", choices=sorted(satellite_sources.SOURCES),
                        default=satellite_sources.BUILDER_DEFAULT,
                        help="Which EOX mosaic: s2cloudless-2016 is CC BY 4.0; "
                             "s2cloudless-2021 is CC BY-NC-SA 4.0, non-commercial "
                             "use only (default: %(default)s). The License metadata "
                             "and the viewer's credits follow the choice")
    parser.add_argument("--satellite-zoom", type=int, default=None,
                        help="Max zoom for satellite tiles (default: same as --max-zoom)")
    parser.add_argument("--satellite-download-zoom", type=int, default=None,
                        help="Max zoom to DOWNLOAD new satellite tiles (default: same as --satellite-zoom). "
                             "Cached tiles above this zoom are still included in the ZIM.")
    parser.add_argument("--satellite-format", choices=["webp", "avif"], default="avif",
                        help="Satellite tile image format (default: avif)")
    parser.add_argument("--satellite-quality", type=int, default=None,
                        help="Satellite tile compression quality (default: 40 for avif, 65 for webp)")
    parser.add_argument("--satellite-tile-size", type=int, choices=[256, 512], default=256,
                        help="Satellite tile pixel size (default: 256; 512 stitches 4 source tiles)")
    parser.add_argument("--terrain", action="store_true",
                        help="Include Copernicus GLO-30 terrain tiles for 3D/hillshade")
    parser.add_argument("--terrain-zoom", type=int, default=12,
                        help="Max zoom for terrain tiles (default: 12)")
    parser.add_argument("--satellite-dir", metavar="PATH", default=None,
                        help="With --projection: a folder of 256-pixel AVIF imagery "
                             "tiles made for the map (tools/polar_data.py satellite), "
                             "to --satellite-zoom")
    parser.add_argument("--terrain-dir", metavar="PATH", default=None,
                        help="Directory for terrain tile cache (default: terrain_cache/)")
    parser.add_argument("--workers", type=int, default=None,
                        help="Number of ZIM compression workers (default: --cpus, else "
                             "usable cores within the CPU quota, at most 20 for libzim; "
                             "RAYON_NUM_THREADS or automatic for the manifest writer)")
    parser.add_argument("--cpus", type=int, default=None, metavar="N",
                        help="CPU cores the build uses at once: tilemaker threads, "
                             "search and terrain processes, compression threads. "
                             "Default: usable cores, capped by the container's CPU "
                             "quota and memory limit at "
                             f"{_cpus.GIB_PER_CPU} GiB per core, rounded to whole GiB")
    parser.add_argument("--wikidata", action="store_true",
                        help="Include Wikidata info (population, description, etc.) for places/POIs")
    parser.add_argument("--wikidata-cache", metavar="PATH", default=None,
                        help="Wikidata cache directory (default: wikidata_cache/)")
    parser.add_argument("--wikidata-no-extracts", action="store_true",
                        help="Skip Wikipedia text extracts (smaller cache, faster)")
    parser.add_argument("--search-cache", metavar="PATH", default=None,
                        help="Use pre-built search features JSONL instead of extracting from tiles. "
                             "If bbox is set, features are filtered to the bounding box.")
    parser.add_argument("--skip-address-extract", action="store_true",
                        help="Skip extract_addresses_pbf and merge_overture_{addresses,places}. "
                             "Use when --search-cache already contains the address records and "
                             "overture enrichment from a prior run that crashed in a later phase.")
    parser.add_argument("--no-admin-areas", action="store_true",
                        help="Leave administrative areas (countries, states, counties, "
                             "cities, wards: OSM boundary relations) out of search. "
                             "They need the OSM extract (--pbf, --area or --geofabrik); "
                             "see docs/search-records.md.")
    parser.add_argument("--routing", action="store_true",
                        help="Include offline routing graph for turn-by-turn directions")
    # Retired: the SZRG v5 split writer (never used in production). Kept as
    # a flag only to fail clearly instead of "unrecognized arguments".
    parser.add_argument("--split-graph", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--chunk-graph-mb", type=int, default=0, metavar="N",
                        help="Split the routing graph file(s) into N-MB chunks "
                             "when packaging (each chunk becomes its own ZIM "
                             "entry). Intended for continent-scale ZIMs whose "
                             "graph.bin would land in a single libzim cluster "
                             "> 500 MB — the PWA's fzstd port chokes there. "
                             "Default 0 = no chunking. 200 is a safe starting "
                             "value; it keeps each cluster well under the limit.")
    parser.add_argument("--split-hot-search-chunks-mb", type=int, default=0,
                        metavar="N",
                        help="Fan out any search-data chunk whose JSON "
                             "exceeds N MB into 16 FNV-1a-hashed sub-"
                             "buckets (`{prefix}-{0..f}.json`). The "
                             "manifest gains `sub_chunks` so clients "
                             "know to spread queries across sub-files. "
                             "Essential for region-heavy prefixes like "
                             "Japan's u5927 (大) at 514 MB; 10 is the "
                             "target to keep each chunk fetch fast on "
                             "iOS Safari. Default 0 = off.")
    parser.add_argument("--low-zoom-world-vrt", metavar="PATH", default=None,
                        type=_existing_file,
                        help="Use a world-coverage DEM VRT (e.g. "
                             "terrain_cache/dem_sources/world_dem_32k.tif) "
                             "for z=0-7 terrain tiles instead of the "
                             "region-bbox VRT. Prevents the bbox-edge "
                             "stripe bug where z=0-7 tiles that extend "
                             "past the bbox get zero-fill outside the "
                             "region. z=8+ still use the regional VRT "
                             "(fine-grained, no stripe risk). Must be a "
                             "file. Default None = the fresh-machine layout "
                             "(streetzim/terrain.py: terrain from the lowest "
                             "zoom the viewer can show, low zooms from GLO-90).")
    parser.add_argument("--overture-addresses", metavar="PARQUET",
                        help="Merge Overture Maps address records from a parquet extract. "
                             "Use download_overture_data.py to produce the parquet first. "
                             "Dedups against the OSM address pass; see docs/overture-matching.md.")
    parser.add_argument("--overture-places", metavar="PARQUET",
                        help="Enrich OSM POIs (and add new ones) from Overture Maps "
                             "places theme: websites, phones, socials, brand, and normalized "
                             "categories (museum/hotel/…) instead of OMT's noisy class buckets. "
                             "Run download_overture_data.py places --out …parquet first.")
    parser.add_argument("--url-cache", metavar="PATH", default=None,
                        help="Path to url_validation_cache.json (produced by "
                             "cloud/validate_overture_urls.py). When set, the "
                             "Overture-places merge consults the cache: rows whose "
                             "`ws` URL is dead (4xx/5xx/DNS/timeout/parked) are "
                             "dropped under drop-record policy (Pass 2 add-new), "
                             "or have their `ws` scrubbed under scrub-only policy "
                             "(Pass 1 enrich path always scrubs — never drops an "
                             "OSM POI based on a dead Overture URL).")
    parser.add_argument("--url-cache-policy",
                        choices=("drop-record", "scrub-only"),
                        default="drop-record",
                        help="How to handle Overture rows with dead `ws` URLs. "
                             "'drop-record' (default) — skip the whole Overture-added "
                             "POI when its website is dead, on the theory that a "
                             "dead site usually means a dead business. "
                             "'scrub-only' — keep the record but strip the dead `ws` "
                             "field. Pass 1 enrich (OSM POI getting Overture extras) "
                             "always scrubs regardless of policy.")
    parser.add_argument("--split-find-chips", action="store_true",
                        help="Pre-slice category-index/{poi,park}.json by Find-page "
                             "chip at build time. Emits one `category-index/chip-{id}.json` "
                             "per chip plus chip entries in the manifest. places.html "
                             "loads only the chosen chip file (~MB) instead of the "
                             "full poi.json (up to 1 GB on Japan), which OOM'd Chrome "
                             "and iOS WebViews. Source of truth: cloud/chip_rules.py.")
    parser.add_argument("--xapian",
                        choices=("libzim", "builder", "none"),
                        default="libzim",
                        help="How to produce the X/fulltext/xapian and "
                             "X/title/xapian indexes. "
                             "'libzim' (default) — emit search/<slug>.html "
                             "stubs and let libzim's auto-indexer build the "
                             "Xapian DBs at finalize. The 2026-05 baseline "
                             "behaviour. "
                             "'builder' — write the same search pages and "
                             "redirects, and index them with the "
                             "external `xapianbuilder` helper "
                             "(../xapianbuilder/target/release/xapianbuilder) "
                             "instead of libzim's indexer: the glass DBs go "
                             "into the ZIM at namespace 'X' with "
                             "compress=false. Requires --zim-builder=manifest "
                             "(libzim's Creator can't accept items at the "
                             "X namespace). Saves 2-6h of indexing on "
                             "continent-scale ZIMs. "
                             "'none' — skip Xapian entirely; users search "
                             "via the in-ZIM places.html (which uses the "
                             "JSON search-data chunks). Saves another "
                             "1-2h of libzim finalize time. Kiwix's "
                             "native search bar degrades to title-prefix.")
    parser.add_argument("--kiwix-poi-pages", action="store_true",
                        help="Also give every named POI a Kiwix page, so "
                             "Kiwix's own search finds shops, stops and "
                             "sights, not "
                             "only places, parks, peaks, water and airports. "
                             "About 440 B per POI: +16%% on Luxembourg. Off by "
                             "default (docs/zimfarm.md).")
    parser.add_argument("--ocr", action="store_true",
                        help="Add the sign reader: a camera button in the "
                             "search box that reads the text of a photo (a "
                             "street sign, a shop front) offline and searches "
                             "the map for it. Adds 20-60 MB of PaddleOCR models "
                             "for the scripts the map's names use, fetched and "
                             "checked against the lock file (docs/ocr.md).")
    parser.add_argument("--ocr-scripts", metavar="LIST", default=None,
                        help="With --ocr: the scripts to read, as ISO 15924 codes "
                             "(e.g. Latn,Cyrl) instead of those the map's names "
                             "use. Known: Latn, Hani, Hira, Kana, Hang, Thai, "
                             "Arab, Cyrl, Grek, Deva, Taml, Telu.")
    parser.add_argument("--xapianbuilder-bin", metavar="PATH", default=None,
                        help="Path to the xapianbuilder binary. Defaults to "
                             "$XAPIANBUILDER_BIN, then "
                             "../xapianbuilder/target/release/xapianbuilder, "
                             "then ../xapianbuilder/target/debug/xapianbuilder.")
    parser.add_argument("--no-llm-bundle", action="store_true",
                        help="Skip writing category-index/{addr,poi,street}.json "
                             "(the LLM bundle). These files are hundreds of MB "
                             "to multi-GB on continent regions. StreetZim's "
                             "production builds set this flag, so shipped ZIMs "
                             "omit them; `cloud/repackage_zim.py` "
                             "also strips them by default from older ZIMs. "
                             "The chip-*.json files (Find page) are still "
                             "derived from poi+park records — they survive the "
                             "drop.")
    parser.add_argument("--resolve-wikidata-titles", action="store_true",
                        help="For search-index records that carry an OSM "
                             "`wikidata=` Q-ID but no `wikipedia=` tag, resolve "
                             "the Q-ID to its English Wikipedia title and fill "
                             "`w` so mcpzim can cross-link them to a Wikipedia "
                             "ZIM by title (no mcpzim change needed). Uses the "
                             "public Wikidata API by default; pass "
                             "--wikidata-title-map for an offline build. Lifts "
                             "the directly-linkable distinct-article count ~2.4x "
                             "on California. See docs/wikidata-title-resolution.md.")
    parser.add_argument("--wikidata-title-cache", metavar="JSON",
                        help="JSON cache for Q-ID->title resolutions; reused "
                             "across rebuilds so the Wikidata API is hit once.")
    parser.add_argument("--wikidata-title-map", metavar="TSV",
                        help="Offline `Q-ID<TAB>Title` map; when set, "
                             "--resolve-wikidata-titles uses it instead of the "
                             "network (air-gapped builds).")
    parser.add_argument("--bundle-wiki-articles", action="store_true",
                        help="Store full Wikipedia article pages at "
                             "wiki-article/<Title> for every linkable POI (the "
                             "`w` set + any --resolve-wikidata-titles backfill), "
                             "trimmed to a compact reader page. Lets offline "
                             "clients open + narrate articles without a separate "
                             "Wikipedia ZIM (kiwix can't deep-link across ZIMs). "
                             "~0.2-1%% size on California. Cached so rebuilds "
                             "don't re-crawl. See docs/wikidata-title-resolution.md.")
    parser.add_argument("--wiki-articles-cache", metavar="DIR", default=None,
                        help="Disk cache for fetched article HTML (default: "
                             "wiki_articles_cache/). Reused across rebuilds.")
    parser.add_argument("--wiki-images", choices=("none", "lead", "all"), default="none",
                        help="With --bundle-wiki-articles and an offline "
                             "--wiki-articles-source: also bundle each article's "
                             "images (Kiwix maxi thumbnails, stored once at "
                             "wiki-image/<sha1>.<ext>). 'lead' = the infobox/first "
                             "picture only (~12 KB/article on California), 'all' = "
                             "every non-icon image up to --wiki-images-per-article "
                             "(~107 KB/article on California, median 3; 884 MB, a "
                             "quarter of the ZIM, on German Switzerland). Default: none.")
    parser.add_argument("--wiki-image-max-kb", type=int, default=128,
                        help="Skip any single bundled image larger than this.")
    parser.add_argument("--wiki-images-per-article", type=int, default=12,
                        help="With --wiki-images all: cap per article (list "
                             "pages reach 80+; the median place has 3).")
    parser.add_argument("--wiki-articles-source", metavar="ZIM", default=None,
                        help="Local Wikipedia ZIM to read articles from "
                             "(offline, fast, no crawl). Omit to fetch from the "
                             "public Wikipedia API. Use a FULL enwiki ZIM for "
                             "coverage; a 'top'/subset misses long-tail POIs.")
    parser.add_argument("--spatial-chunk-scale", type=int, default=0, metavar="N",
                        help="Convert the monolithic routing graph into the "
                             "spatial SZCI/SZRC layout in-build (N = cells per "
                             "degree; 1 = 1° cells, 10 = 0.1° cells). When "
                             "set, the routing graph emits as "
                             "routing-data/graph-cells-index.bin + per-cell "
                             "graph-cell-NNNNN.bin files with cell-local node "
                             "coordinates. Replaces the post-"
                             "build `cloud/repackage_zim.py --spatial-chunk-scale N` "
                             "pass: same output bytes, but the work runs while "
                             "create_osm_zim already has the graph in memory, "
                             "saving a full unpack-repack of the ZIM. "
                             "Default 0 = monolithic graph.bin (legacy).")

    meta = parser.add_argument_group(
        "ZIM metadata (openZIM conventions)",
        "Each overrides the builder's default; lengths follow openZIM's rules "
        "and are checked before the build starts. `streetzim` (streetzim/cli.py) "
        "is the openZIM-style front end that sets these.")
    meta.add_argument("--zim-name", metavar="NAME",
                      help="ZIM Name metadata (book identity in Kiwix). "
                           "Default: osm_<name>")
    meta.add_argument("--title", help="Title metadata (max 30 characters). "
                                      "Default: 'OSM - <name>'")
    meta.add_argument("--description",
                      help="Description metadata (max 80 characters)")
    meta.add_argument("--long-description",
                      help="LongDescription metadata (max 4000 characters)")
    meta.add_argument("--creator", help="Creator metadata. "
                                        "Default: OpenStreetMap contributors")
    meta.add_argument("--publisher", help="Publisher metadata. Default: create_osm_zim")
    meta.add_argument("--tags", help="Extra tags, semicolon-delimited; added "
                                     "after the builder's own")
    meta.add_argument("--illustration", metavar="PATH_OR_URL",
                      help="Image for the 48x48 ZIM illustration (PNG, JPEG, "
                           "WebP, or SVG where zimscraperlib is installed; cropped "
                           "to fill). Default: a generated map icon")
    meta.add_argument("--scraper", help=argparse.SUPPRESS)
    meta.add_argument("--flavour", help="Flavour metadata. Default: maxi")
    meta.add_argument("--stats-filename", metavar="PATH",
                      help="Write Zimfarm progress JSON ({\"done\": N, "
                           "\"total\": M}) here as the build moves through "
                           "its phases")
    return parser


def _openzim_options(*, args):
    """Retired flags, and the openZIM metadata flags validated before the build."""
    if args.split_graph:
        raise SystemExit("Error: --split-graph (SZRG v5) was retired; large "
                         "regions use --spatial-chunk-scale N instead. See "
                         "docs/formats.md, 'Version support and retirement'.")

    # Validate the openZIM metadata now, not after a multi-hour build.
    zim_metadata = zim_illustration = None
    try:
        satellite_sources.check_flavour(
            args.flavour,
            satellite_sources.get(args.satellite_source) if args.satellite else None)
    except ValueError as e:
        raise SystemExit(f"Error: {e}") from None
    if any(getattr(args, k) is not None for k in (
            "zim_name", "title", "description", "long_description", "creator",
            "publisher", "tags", "scraper", "flavour")):
        from streetzim.zim_metadata import build_overrides
        try:
            zim_metadata = build_overrides(
                name=args.zim_name, title=args.title,
                description=args.description,
                long_description=args.long_description, creator=args.creator,
                publisher=args.publisher, tags=args.tags, scraper=args.scraper,
                flavour=args.flavour)
        except ValueError as e:
            raise SystemExit(f"Error: {e}") from None
    if args.illustration:
        from streetzim.zim_metadata import load_illustration
        try:
            zim_illustration = load_illustration(args.illustration)
        except (OSError, ValueError) as e:
            raise SystemExit(f"Error: illustration {args.illustration!r}: {e}") from None
    stats = None
    if args.stats_filename:
        from streetzim.progress import StatsFile
        stats = StatsFile(args.stats_filename).attach()
    return stats, zim_illustration, zim_metadata


def _parse_map_center(value):
    """--map-center LON,LAT as [lon, lat]; ValueError when it is not."""
    parts = value.split(",")
    if len(parts) != 2:
        raise ValueError(f"{len(parts)} number(s), not two")
    lon, lat = (float(x) for x in parts)
    if not (-90 <= lat <= 90 and -360 <= lon <= 360):
        raise ValueError(f"latitude {lat:g}, longitude {lon:g} is no place"
                         + (" (LAT,LON the wrong way round?)" if -90 <= lon <= 90 else ""))
    return [lon, lat]


def _check_inputs(*, args, parser, bbox_str, output_path):
    """Refuse what would only fail after hours of building: exit 2, one line."""
    if args.map_center:
        try:
            _parse_map_center(args.map_center)
        except ValueError as e:
            parser.error(f"--map-center {args.map_center!r} must be 'LON,LAT': {e}")
    needed = [("--mbtiles", args.mbtiles), ("--search-cache", args.search_cache)]
    if not args.mbtiles or not args.skip_address_extract or args.routing or args.wikidata:
        needed.append(("--pbf", args.pbf))
    if args.bundle_wiki_articles:
        needed.append(("--wiki-articles-source", args.wiki_articles_source))
    for flag, path in needed:
        if path and not os.path.isfile(path):
            parser.error(f"{flag}: no file {path}")
    if not args.skip_address_extract:
        import glob
        for flag, path in (("--overture-addresses", args.overture_addresses),
                           ("--overture-places", args.overture_places)):
            # DuckDB reads them: a pattern or a URL will do too.
            if path and "://" not in path and not os.path.exists(path) and not glob.glob(path):
                parser.error(f"{flag}: no file {path}")
        if args.overture_places and args.url_cache and not os.path.isfile(args.url_cache):
            # Not an error: without it every site counts as alive.
            print(f"  WARNING: --url-cache {args.url_cache} does not exist: "
                  "places with a dead website are kept", flush=True)
    folder = os.path.dirname(os.path.abspath(output_path))
    if not os.path.isdir(folder):
        parser.error(f"--output: no folder {folder}")
    if not os.access(folder, os.W_OK | os.X_OK):
        parser.error(f"--output: cannot write in {folder}")
    if os.path.isdir(output_path):
        parser.error(f"--output: {output_path} is a folder; name the ZIM file")
    if not bbox_str:
        # A projected map's imagery is ready made and taken whole.
        for flag, asked in (("--satellite", args.satellite and not args.projection),
                            ("--terrain", args.terrain)):
            if asked:
                parser.error(f"{flag} needs --bbox (or an --area that has one): "
                             "its tiles are made for a box")


def _resolve_area(*, args, parser):
    """The area (preset, Geofabrik path, PBF, bbox), map name and output path."""
    # Resolve area configuration
    geofabrik_path = args.geofabrik
    bbox_str = args.bbox.strip() if args.bbox else args.bbox
    name = args.name
    pbf_path = args.pbf

    if args.area:
        area_key = args.area.lower().replace(" ", "-")
        if area_key not in KNOWN_AREAS:
            parser.error(f"--area: unknown area {args.area}; known areas: "
                         + ", ".join(sorted(KNOWN_AREAS)))
        area = KNOWN_AREAS[area_key]
        geofabrik_path = geofabrik_path or area["geofabrik"]
        bbox_str = bbox_str or area.get("bbox")
        name = name or area["name"]

    if bbox_str:
        # One spelling from here on for a box crossing the antimeridian:
        # unwrapped, east past 180 (streetzim/area.py). Others unchanged.
        try:
            _bb = parse_bbox(bbox_str)
            _area.normalize(_bb)             # four numbers that make a box
        except ValueError as e:
            parser.error(f"--bbox {bbox_str!r}: {e} (minlon,minlat,maxlon,maxlat; "
                         "minlon > maxlon for an area across the antimeridian)")
        if _area.crosses(_bb):
            bbox_str = _area.to_str(_bb)

    if not pbf_path and not geofabrik_path and not args.mbtiles:
        parser.error("one of --area, --geofabrik, --pbf and --mbtiles is needed")

    if not name:
        name = args.area or args.geofabrik or "OpenStreetMap"

    # Set output path — dated by default (e.g. osm-europe-2026-04.zim)
    import time as _time
    safe_name = name.lower().replace(" ", "-").replace(",", "").replace(".", "")
    date_suffix = _time.strftime("%Y-%m-%d")
    output_path = args.output or f"osm-{safe_name}-{date_suffix}.zim"
    return bbox_str, geofabrik_path, name, output_path, pbf_path


def _layer_options(*, args, bbox_str):
    """Satellite, terrain, Wikidata and routing options."""
    # Satellite options
    include_satellite = args.satellite
    satellite_max_zoom = (args.satellite_zoom if args.satellite_zoom is not None
                          else args.max_zoom)
    # Latitude-aware satellite cap.
    #
    # The imagery is Sentinel-2 Cloudless, natively 10 m/pixel. A 256 px tile
    # at z14 is 156543*cos(lat)/2^14 m/pixel: 9.6 m at the equator (about the
    # source resolution), 7.8 m at Casablanca, 5.2 m at Riga. So above the
    # tropics z14 is not extra detail, it is interpolation -- and it costs
    # 63% of the satellite payload, which is 18-24% of a ZIM and does not
    # compress (AVIF already).
    #
    # Measured at Riga: a z14 tile against its z13 parent upscaled is
    # PSNR 29.4 dB, and part of that gap is AVIF noise rather than detail.
    # Clients overzoom the deepest level automatically, so capping at z13
    # softens the deepest view rather than removing the layer.
    #
    # Cut at 45 deg on the bbox CENTRE, not its nearest edge. Testing the
    # nearest edge capped only 5 small regions: russia (41-82N) and canada
    # both keep z14 off a southern edge at ~41 deg although nearly all their
    # area is far north. The centre is a fair proxy for where a region's
    # tiles actually are, and it selects europe, russia, canada, alaska,
    # ukraine, iceland, the baltics and switzerland -- 137 GB of the 424 GB
    # being rebuilt. An explicit --satellite-zoom always wins.
    # NB: `bbox` is not parsed until much later in main(); use bbox_str, which
    # is final by this point (args, then the area lookup above).
    if (include_satellite and args.satellite_zoom is None and bbox_str
            and satellite_max_zoom is not None and satellite_max_zoom > 13):
        try:
            _bb = parse_bbox(bbox_str)
            _lat_ctr = abs((float(_bb[1]) + float(_bb[3])) / 2.0)
            if _lat_ctr >= 45.0:
                print(f"    satellite: capping z{satellite_max_zoom} -> z13 "
                      f"(centred at {_lat_ctr:.0f} deg; Sentinel-2 is 10 m/px, "
                      f"so z14 there is upsampled)", flush=True)
                satellite_max_zoom = 13
        except Exception as _e:   # never fail a build over a progress nicety
            print(f"    satellite: latitude cap skipped ({_e})", flush=True)
    satellite_download_zoom = (args.satellite_download_zoom
                               if args.satellite_download_zoom is not None
                               else satellite_max_zoom)
    satellite_format = args.satellite_format
    satellite_quality = args.satellite_quality
    satellite_tile_size = args.satellite_tile_size
    if satellite_quality is None:
        satellite_quality = SATELLITE_QUALITY[satellite_format]

    # Terrain options
    include_terrain = args.terrain
    terrain_max_zoom = args.terrain_zoom

    # Wikidata options
    include_wikidata = args.wikidata
    wikidata_cache_dir = args.wikidata_cache

    # Routing options
    include_routing = args.routing

    total_steps = 6 + (1 if include_satellite else 0) + (1 if include_terrain else 0) + (1 if include_wikidata else 0) + (1 if include_routing else 0)
    return include_routing, include_satellite, include_terrain, include_wikidata, satellite_download_zoom, satellite_format, satellite_max_zoom, satellite_quality, satellite_tile_size, terrain_max_zoom, total_steps, wikidata_cache_dir


def _acquire_tiles(*, args, bbox_str, geofabrik_path, pbf_path, tmpdir, total_steps):
    """Steps 1-2: the OSM extract (downloaded, or cut to the bbox) and its vector tiles, or an existing MBTiles."""
    work_pbf = None
    # True when work_pbf is our own cut of the extract to bbox_str: the
    # address, wiki-tag and routing steps then skip cutting it again (each
    # osmium extract took 3.7 GB even for Luxembourg).
    work_pbf_cut = False
    if args.mbtiles:
        # Skip OSM download and tilemaker — reuse existing MBTiles
        print(f"[1/{total_steps}] Skipping OSM data (using existing MBTiles)...")
        print()
        print(f"[2/{total_steps}] Reusing existing MBTiles...")
        mbtiles_path = args.mbtiles
        print(f"  Using: {mbtiles_path} ({os.path.getsize(mbtiles_path) / 1e9:.1f} GB)")
    else:
        # Step 1: Get OSM data
        print(f"[1/{total_steps}] Acquiring OSM data...")
        if pbf_path:
            source_pbf = pbf_path
        else:
            source_pbf = os.path.join(tmpdir, "source.osm.pbf")
            download_osm_extract(geofabrik_path, source_pbf)

        # Step 2: Extract bbox if needed
        # With --clip-poly the cut is still the whole box: it is
        # tilemaker's input, and the map's low-zoom context covers the box.
        # The later steps then cut to the outline themselves (not "cut").
        if bbox_str and not args.area:
            work_pbf = os.path.join(tmpdir, "area.osm.pbf")
            extract_bbox_from_pbf(source_pbf, bbox_str, work_pbf, clip=False)
            work_pbf_cut = _clip.active() is None
        elif bbox_str and args.area and geofabrik_path != KNOWN_AREAS.get(args.area.lower().replace(" ", "-"), {}).get("geofabrik"):
            work_pbf = os.path.join(tmpdir, "area.osm.pbf")
            extract_bbox_from_pbf(source_pbf, bbox_str, work_pbf, clip=False)
            work_pbf_cut = _clip.active() is None
        else:
            work_pbf = source_pbf

        # Step 3: Generate vector tiles
        print()
        print(f"[2/{total_steps}] Generating vector tiles...")
        mbtiles_path = os.path.join(tmpdir, "tiles.mbtiles")
        store = args.store
        mode = getattr(args, "tilemaker_store", None)
        if mode:
            store = store or os.path.join(tmpdir, _tm_store.DIR_NAME)
            try:
                store = _tm_store.decide(mode, work_pbf, store,
                                         build_cpus(), _cpus.memory_limit())
            except _tm_store.StoreError as e:
                raise SystemExit(f"error: {e}") from e
        try:
            generate_tiles(work_pbf, mbtiles_path, bbox=bbox_str,
                           fast=args.fast, store=store)
        finally:
            if store and not args.store:            # ours, in tmpdir: as large as the cut
                shutil.rmtree(store, ignore_errors=True)
    return mbtiles_path, work_pbf, work_pbf_cut


def fold_paths_on(args):
    """Whether z14 paths go into the z13 tiles (--fold-paths; on by default
    with --max-zoom 13, the only cap it applies to)."""
    fold = getattr(args, "fold_paths", None)
    return args.max_zoom == 13 and (fold is None or bool(fold))


def _process_tiles(*, args, mbtiles_path, total_steps):
    """Step 3: read the tiles (streamed when the MBTiles is large) and fetch the font glyphs."""
    # Step 4: Extract tiles from MBTiles
    print()
    print(f"[3/{total_steps}] Processing tiles...")

    if getattr(args, "fold_paths", None) and args.max_zoom != 13:
        print(f"  Note: --fold-paths applies to --max-zoom 13 only (this build: "
              f"--max-zoom {args.max_zoom}); nothing is folded.")
    # For large mbtiles (>5 GB), use streaming to avoid OOM
    mbtiles_size_gb = os.path.getsize(mbtiles_path) / (1024**3)
    use_streaming = mbtiles_size_gb > 5.0
    if use_streaming:
        tile_metadata, total_tile_count = get_mbtiles_info(mbtiles_path)
        tiles = None  # Don't load into memory
        print(f"  Streaming mode: {total_tile_count:,} tiles ({mbtiles_size_gb:.1f} GB)")
        print(f"    Format: {tile_metadata.get('format', 'unknown')}")
        print(f"    Name: {tile_metadata.get('name', 'unknown')}")
    else:
        tiles, tile_metadata = extract_tiles_from_mbtiles(
            mbtiles_path, max_zoom=args.max_zoom, fold_paths=fold_paths_on(args))
        total_tile_count = len(tiles)

    # Generate font glyphs (with fallback glyphs for the scripts the labels use)
    fonts = generate_sdf_font_glyphs(scripts=fallback_scripts_in_tiles(tiles))
    return fonts, tile_metadata, tiles, total_tile_count, use_streaming


def _build_search(
        *, args, bbox_str, mbtiles_path, pbf_path, tiles, tmpdir, total_steps,
        use_streaming, work_pbf, work_pbf_cut):
    """Step 4: search features (from a cache or the tiles), addresses, Wikipedia cross-refs and Overture enrichment."""
    # Step 5: Extract search features from tiles (or use cached)
    print()
    print(f"[4/{total_steps}] Building search index...")
    if args.search_cache:
        search_cache_path = args.search_cache
        if not os.path.isfile(search_cache_path):
            print(f"    Error: search cache not found: {search_cache_path}")
            sys.exit(1)
        cache_size = os.path.getsize(search_cache_path) / (1024 * 1024)
        print(f"    Using cached search features: {search_cache_path} ({cache_size:.0f} MB)")
        from streetzim.search_extract import SEARCH_SCHEMA, cache_language_error, schema_of
        _err = cache_language_error(search_cache_path, getattr(args, "language", "en") or "en")
        if _err:
            print(f"    Error: {_err}", flush=True)
            sys.exit(1)
        if schema_of(search_cache_path) < SEARCH_SCHEMA:
            print("    WARNING: this search cache predates native-script names "
                  "(no <cache>.schema): places will not be found by their name "
                  "in their own script (e.g. 北京大学 for Peking University). "
                  "Re-extract the cache to fix.", flush=True)
        bbox = parse_bbox(bbox_str) if bbox_str else None
        if bbox:
            # Filter cached features to bbox
            minlon, minlat, maxlon, maxlat = bbox
            filtered_path = os.path.join(tmpdir, "search_features.jsonl")
            total = 0
            kept = 0
            with open(search_cache_path) as fin, open(filtered_path, "w") as fout:
                for line in fin:
                    total += 1
                    feat = json.loads(line)
                    lat, lon = feat["lat"], feat["lon"]
                    if minlat <= lat <= maxlat and _area.contains_lon(bbox, lon):
                        fout.write(line)
                        kept += 1
                    if total % 5_000_000 == 0:
                        print(f"\r    Filtered {total} features, kept {kept}...", end="", flush=True)
            print(f"\r    Filtered {kept}/{total} features within bbox          ", flush=True)
            search_features = filtered_path
        else:
            # No bbox — use the whole cache, copy to tmpdir.
            # NOTE: do NOT `import shutil` here. shutil is already
            # imported at module level (line 36); a local import binds
            # the name as a local for the WHOLE of main(), so when this
            # branch does not run, main()'s `finally: shutil.rmtree(...)`
            # raises UnboundLocalError and the process exits non-zero
            # AFTER a completely successful build. build-refresh-queue.sh
            # reads that rc as BUILD FAILED and discards the region
            # (caught 2026-09-18 on switzerland-nosat; the ZIM was valid).
            filtered_path = os.path.join(tmpdir, "search_features.jsonl")
            shutil.copy2(search_cache_path, filtered_path)
            print("    Using all features (no bbox filter)")
            search_features = filtered_path
    elif use_streaming:
        # The file may cover far more than the area (a planet with --bbox).
        search_features = extract_searchable_features(
            mbtiles_path=mbtiles_path, output_dir=tmpdir,
            bbox=parse_bbox(bbox_str) if bbox_str else None)
    else:
        search_features = extract_searchable_features(tiles=tiles, output_dir=tmpdir)

    # Append street addresses (addr:housenumber + addr:street) so users can
    # type "45 Brīvības gatve" in the routing UI. Requires a PBF — the MVT
    # tiles don't carry addr:* tags. Skipped silently when PBF is missing.
    address_count = 0
    wiki_cross_refs = None
    overture_sources = None
    overture_themes = None
    if isinstance(search_features, str) and os.path.isfile(search_features):
        addr_pbf = work_pbf or pbf_path or args.pbf
        if addr_pbf:
            addr_bbox = parse_bbox(bbox_str) if bbox_str else None
            addr_precut = bool(work_pbf_cut and addr_pbf == work_pbf)
            if args.skip_address_extract:
                print("    [--skip-address-extract] reusing cached addresses + overture enrichment")
            else:
                address_count = extract_addresses_pbf(
                    addr_pbf, search_features, bbox=addr_bbox, precut=addr_precut) or 0
            # Overture address enrichment — runs after OSM extraction so
            # the dedup index is populated. Only adds rows the OSM pass
            # didn't cover (the 1029-block gaps on Ramona St and friends).
            # Propagates the upstream-dataset list into overture_sources
            # (written into the ZIM + surfaced in the viewer's Sources
            # panel) so attribution credits every underlying feed. We
            # merge both address + places themes when provided, and
            # union their `datasets` so the ZIM credits every upstream
            # feed we touched.
            overture_themes = []
            overture_datasets = set()
            if args.overture_addresses and not args.skip_address_extract:
                try:
                    merge_result = merge_overture_addresses(
                        args.overture_addresses, search_features,
                        bbox=addr_bbox)
                    address_count += merge_result.get("added", 0) or 0
                    from streetzim.source_report import note
                    note("Overture addresses",
                         f"{merge_result.get('scanned', '?')} rows "
                         f"({merge_result.get('added', 0)} added)")
                    overture_datasets.update(merge_result.get("datasets") or [])
                    overture_themes.append("addresses")
                except Exception as _e:
                    # The theme was explicitly requested; shipping a
                    # ZIM without it (and with hasOvertureAddresses
                    # false, so the validator skips the check) is a
                    # silent regression. Fail the build.
                    raise SystemExit(
                        f"Overture addresses merge failed: {_e} — "
                        f"fix the input or drop --overture-addresses") from _e
            if args.overture_places and not args.skip_address_extract:
                try:
                    _url_cache = _load_url_cache(args.url_cache)
                    if args.url_cache:
                        print(f"  URL cache: {len(_url_cache)} entries from "
                              f"{args.url_cache} "
                              f"(policy={args.url_cache_policy})",
                              flush=True)
                    places_result = merge_overture_places(
                        args.overture_places, search_features,
                        bbox=addr_bbox,
                        url_cache=_url_cache,
                        url_cache_policy=args.url_cache_policy)
                    overture_datasets.update(places_result.get("datasets") or [])
                    overture_themes.append("places")
                    from streetzim.source_report import note
                    note("Overture places",
                         f"{places_result.get('enriched', 0)} enriched, "
                         f"{places_result.get('added', 0)} added")
                except Exception as _e:
                    raise SystemExit(
                        f"Overture places merge failed: {_e} — "
                        f"fix the input or drop --overture-places") from _e
            if overture_datasets:
                overture_sources = sorted(overture_datasets)
            elif args.skip_address_extract:
                # Salvage rebuild: ``merge_overture_*`` was skipped, so
                # neither overture_themes nor overture_sources got
                # populated. But the cached search jsonl was generated
                # by a prior build that DID merge overture, and those
                # records (tagged ``"source":"overture"``) are now in
                # the search index of this ZIM. Without an
                # overture-sources.json entry, the static link in
                # ``index.html`` points at a missing file — zimcheck
                # flags it as a broken internal link, validate_zim.py
                # rejects the ZIM, and uploads abort. The runtime
                # conditional in the viewer also stays off (because
                # streetzim-meta:hasOvertureAddresses is False), so
                # users searching for Overture POIs see them but the
                # viewer's Sources panel doesn't credit Overture —
                # an attribution bug as well as a validation bug.
                # Sample the cache for overture markers; if found,
                # emit a stub credits doc that points users at the
                # canonical Overture credits URL for the upstream
                # dataset list (which the salvage cache doesn't
                # retain).
                sampled_themes = _sample_overture_themes_in_cache(
                    search_features)
                if sampled_themes:
                    overture_themes = sampled_themes
                    overture_sources = ["__salvage_inherited__"]
                    print(f"    [--skip-address-extract] overture content "
                          f"detected in cache (themes={sampled_themes}); "
                          f"will emit stub overture-sources.json", flush=True)
            # Administrative areas, from the extract before any bbox cut
            # (so an area the cut clips still has its whole polygon). A
            # search cache reused with --skip-address-extract has them.
            # Their wikipedia/wikidata tags are collected on the way
            # (admin_refs); None: not extracted here, read from the JSONL.
            admin_refs = None
            if not args.skip_address_extract and not args.no_admin_areas:
                _src = os.path.join(tmpdir, "source.osm.pbf")
                admin_pbf = (pbf_path or args.pbf
                             or (_src if os.path.isfile(_src) else None) or addr_pbf)
                try:
                    _refs: dict = {}
                    n_admin = append_admin_areas(admin_pbf, search_features, bbox=addr_bbox,
                                                 wiki_refs=_refs, **_ln_kwargs(args))
                    # Nothing collected (osmium missing, or no area has a
                    # tag): the JSONL is read, as for a salvage build.
                    admin_refs = _refs or None
                    from streetzim.source_report import note
                    note("Administrative areas",
                         f"{n_admin} (OSM boundary relations; regions and clipped "
                         "areas' points from GeoNames, CC BY 4.0)")
                except Exception as _e:
                    print(f"    Warning: administrative-area extraction failed: {_e}")
            _clip_search_features(search_features)
            # Same PBF feeds the wiki-tag lookup so the chunker can enrich
            # POI records with wikipedia/wikidata for offline cross-ref.
            try:
                wiki_cross_refs = extract_wiki_tags_pbf(addr_pbf, bbox=addr_bbox,
                                                        precut=addr_precut,
                                                        **_ln_kwargs(args))
            except Exception as _e:
                print(f"    Warning: wiki cross-ref extraction failed: {_e}")
                wiki_cross_refs = None
            wiki_cross_refs = _finish_wiki_cross_refs(args, wiki_cross_refs,
                                                      search_features, admin_refs)
            # Names in the search languages of every OSM object that has
            # them (villages, peaks, lakes, stations without a wiki tag),
            # for the records' `ln`; create_zim gets it from args.
            args._ln_name_refs = None
            _ln = _ln_kwargs(args)
            if _ln and os.environ.get("STREETZIM_SEARCH_LN_NAMES", "1") != "0":
                try:
                    args._ln_name_refs = extract_name_tags_pbf(
                        addr_pbf, _ln["languages"], bbox=addr_bbox, precut=addr_precut)
                except Exception as _e:
                    print(f"    Warning: names-in-other-languages extraction failed: {_e}")
        else:
            _clip_search_features(search_features)
    return address_count, overture_sources, overture_themes, search_features, wiki_cross_refs


def _search_languages(args):
    """The languages search records name places in (`ln`): a language-ready
    build's tile and region languages (streetzim.languages.search_languages);
    none otherwise, or with STREETZIM_SEARCH_LN=0."""
    from streetzim import languages as _languages
    if os.environ.get("STREETZIM_SEARCH_LN", "1") == "0":
        return []
    return _languages.search_languages(getattr(args, "tile_languages", None),
                                       getattr(args, "region_languages", None))


def _ln_kwargs(args):
    """``languages=`` for the admin-area and wiki-tag extraction of a
    language-ready build; nothing for any other, whose calls stay as they
    were."""
    langs = _search_languages(args)
    return {"languages": langs} if langs else {}


def _clip_search_features(path):
    """With --clip-poly, drop the search records outside the outline, from
    every source (tiles, OSM and Overture addresses, Overture places,
    administrative areas). Rewrites `path` in place."""
    clip = _clip.active()
    if clip is None:
        return
    import shapely
    import numpy as np
    tmp = path + ".clip"
    total = kept = 0
    with open(path, "rb") as fin, open(tmp, "wb") as fout:
        while True:
            lines = fin.readlines(64 << 20)
            if not lines:
                break
            pts = [json.loads(ln) for ln in lines]
            lon = np.array([p.get("lon", np.nan) for p in pts], dtype=float)
            lat = np.array([p.get("lat", np.nan) for p in pts], dtype=float)
            # A record without a point is kept: there is nothing to clip by.
            inside = shapely.contains_xy(clip.geom, lon, lat) | np.isnan(lon) | np.isnan(lat)
            for ln, keep in zip(lines, inside):
                if keep:
                    fout.write(ln)
            total += len(lines)
            kept += int(inside.sum())
    os.replace(tmp, path)
    print(f"    Clipped search records to the outline: kept {kept:,} of {total:,}",
          flush=True)


def _finish_wiki_cross_refs(args, wiki_cross_refs, search_features, admin_refs=None):
    """The wiki cross-ref lookup as the ZIM writer gets it: the
    administrative areas' tags added, then (--resolve-wikidata-titles)
    every entry's English title resolved from its Q-ID.

    admin_refs: the areas' tags as append_admin_areas collected them. None
    (a salvage build reusing a search cache, --no-admin-areas, nothing
    collected): they are read from the search JSONL instead, one pass over
    it (about 4.6 min for Europe's 26.6 GB)."""
    # The administrative areas' own wikipedia/wikidata tags join the lookup
    # (keyed by relation), so they are resolved below and their articles
    # bundled like any other. They used to be read straight off the records
    # at write time: never resolved, and bundled only when a place node
    # happened to carry the same tag (96 Dutch areas lost their article
    # when non-English tags stopped being looked up as they were).
    try:
        from streetzim.admin_areas import add_admin_wiki_refs
        refs = wiki_cross_refs or {}
        if admin_refs is not None:
            n_admin = 0
            for key, tags in admin_refs.items():
                if key not in refs:
                    refs[key] = tags
                    n_admin += 1
        else:
            n_admin = add_admin_wiki_refs(refs, search_features)
        if n_admin:
            wiki_cross_refs = refs
            print(f"    {n_admin} administrative areas with wikipedia/wikidata tags",
                  flush=True)
    except Exception as _e:
        print(f"    Warning: administrative-area wiki tags not read: {_e}")
    # Optionally backfill `wikipedia` from `wikidata` so records
    # that carry only a Q-ID become title-linkable to a Wikipedia
    # ZIM (the chunker writes the filled title into rec["w"]).
    if getattr(args, "resolve_wikidata_titles", False) and wiki_cross_refs:
        try:
            from cloud.wikidata_titles import augment_wiki_cross_refs
            _lang = getattr(args, "language", "en") or "en"
            _tcache = getattr(args, "wikidata_title_cache", None)
            if _tcache and _lang != "en":
                _tcache = f"{_tcache}.{_lang}"     # titles are per Wikipedia
            _tmap = getattr(args, "wikidata_title_map", None)
            if _tmap and _lang != "en":
                # A Q-ID -> title map is one Wikipedia's (English, as made
                # by its tools); its titles are not <lang> Wikipedia's.
                print(f"    Warning: --wikidata-title-map is ignored for --language {_lang}: "
                      "its titles are English Wikipedia's; resolving via Wikidata instead",
                      flush=True)
                _tmap = None
            _t = augment_wiki_cross_refs(
                wiki_cross_refs,
                cache_path=_tcache,
                offline_map=_tmap,
                lang=_lang,
            ) or {}
            from streetzim.source_report import note
            note("Wikipedia titles", f"{_t.get('resolved', '?')}/"
                 f"{_t.get('distinct_qids', '?')} Q-IDs resolved")
        except Exception as _e:
            print(f"    Warning: wikidata->title resolution failed: {_e}")
    return wiki_cross_refs


def _build_wikidata(
        *, args, include_wikidata, mbtiles_path, pbf_path, total_steps,
        wikidata_cache_dir, work_pbf):
    """Wikidata place details for the Q-IDs in the extract."""
    # Build Wikidata cache if requested
    wikidata_data = None
    wd_qids = None
    if include_wikidata:
        step_wd = 5
        print()
        print(f"[{step_wd}/{total_steps}] Building Wikidata info cache...")
        from wikidata_cache import build_cache as wd_build_cache, load_cache_for_zim

        # Determine PBF path for Q-ID extraction (PBF preferred — has wikidata tags)
        wd_pbf = work_pbf or pbf_path or args.pbf
        if not wd_pbf:
            wd_mbtiles = mbtiles_path
        else:
            wd_mbtiles = None

        wd_cache_path, wd_qids = wd_build_cache(
            pbf_path=wd_pbf,
            mbtiles_path=wd_mbtiles,
            cache_dir=wikidata_cache_dir,
            skip_extracts=args.wikidata_no_extracts,
            return_qids=True,
            lang=getattr(args, "language", "en") or "en",
        )
        wikidata_data = load_cache_for_zim(wd_cache_path, qids=wd_qids)
        if wikidata_data:
            print(f"    Loaded {len(wikidata_data)} Wikidata entries for ZIM")
        else:
            print("    No Wikidata entries available")
        from streetzim.source_report import note
        note("Wikidata", f"{len(wikidata_data or {})} entries")
    # The extract's own Q-IDs too: the ZIM step reads the tiles' others
    # (past the extract's edge) from the cache (_add_wikidata).
    return wikidata_data, wd_qids


def _build_routing(
        *, args, bbox_str, include_routing, include_wikidata, pbf_path, tmpdir,
        total_steps, work_pbf, work_pbf_cut):
    """The routing graph (SZRG v4) from the extract."""
    # Extract routing graph if requested
    routing_graph_path = None
    if include_routing:
        step_rt = 5 + (1 if include_wikidata else 0)
        print()
        print(f"[{step_rt}/{total_steps}] Extracting routing graph...")
        rt_pbf = work_pbf or pbf_path or args.pbf
        if not rt_pbf:
            print("    Warning: no PBF file available, skipping routing graph")
            print("    (routing requires a PBF file — not available with --mbtiles only)")
        else:
            rt_bbox = parse_bbox(bbox_str) if bbox_str else None
            # In a child process: the memory it used goes back to the
            # system afterwards (streetzim/isolate.py).
            routing_graph_path = run_in_child(
                extract_routing_graph, rt_pbf, tmpdir, bbox=rt_bbox,
                precut=bool(work_pbf_cut and rt_pbf == work_pbf),
                projection=getattr(args, "projection", None))
            active_clip = _clip.active()
            if routing_graph_path and active_clip is not None and active_clip.border is not None:
                # The road pieces the clip cut off, closed to cars
                # (streetzim/routing/margin.py); in a child of its own,
                # after the extraction's has given its memory back.
                from streetzim.routing.margin import close_cut_off_roads
                closed_nodes, closed_edges = run_in_child(
                    close_cut_off_roads, routing_graph_path, active_clip.border)
                print(f"    Clip: closed {closed_edges} edges at {closed_nodes} "
                      f"cut-off road nodes to cars")
            scale = int(getattr(args, "spatial_chunk_scale", 0) or 0)
            if routing_graph_path and scale > 0:
                # The ZIM step's spatial cells, built now, while the
                # build holds little (see prepare_spatial_cells).
                from streetzim.zim_writer import prepare_spatial_cells
                print(f"    Spatial routing cells (scale={scale})...", flush=True)
                run_in_child(prepare_spatial_cells, routing_graph_path, scale)
    return routing_graph_path


def _run_both(*, satellite, terrain):
    """Run the two steps side by side.

    Each gets an event that is set when the other fails, or on Ctrl-C: the
    failure is reported when it happens, not when hours of downloads end. Not
    one event for both: a failing step sets its own for its threads, and the
    other would be heard first, saying only that it was stopped."""
    import threading
    from concurrent.futures import ThreadPoolExecutor, as_completed
    stops = [threading.Event(), threading.Event()]
    with ThreadPoolExecutor(max_workers=2) as pool:
        steps = {pool.submit(satellite, stops[0]): "Satellite download",
                 pool.submit(terrain, stops[1]): "Terrain generation"}
        try:
            for step in as_completed(steps):
                error = step.exception()
                if error is not None:
                    print(f"\n    {steps[step]} failed: {error}\n"
                          "    Stopping the other step...", flush=True)
                    raise error
                print(f"    {steps[step]} complete")
        except BaseException:
            for stop in stops:
                stop.set()
            raise


def _satellite_and_terrain(
        *, args, bbox_str, include_routing, include_satellite, include_terrain,
        include_wikidata, satellite_download_zoom, satellite_format, satellite_quality,
        satellite_tile_size, terrain_max_zoom, total_steps):
    """Satellite and terrain tiles, in parallel when both are requested."""
    # Download satellite tiles and generate terrain tiles
    # These are independent (satellite=I/O-bound, terrain=CPU-bound) so run in parallel
    satellite_dir = None
    terrain_dir = None

    if include_satellite and bbox_str:
        # A cache per source, format and size, so none of them is mixed.
        satellite_dir = satellite_cache_dirs(
            args.satellite_source, satellite_format, satellite_tile_size,
            satellite_quality)[1]
    if include_terrain and bbox_str:
        terrain_dir = args.terrain_dir or os.path.join(CACHE_DIR, "terrain_cache")
    if getattr(args, "projection", None):
        # The box is in map positions: the imagery and the DEM at those
        # coordinates are of another place. The tiles were made for this map
        # (streetzim/polar_satellite.py, polar_terrain.py) and are taken as
        # they are.
        satellite_dir = args.satellite_dir if include_satellite else None
        for what, flag, folder, zoom in (
                ("Satellite", "satellite", satellite_dir, satellite_download_zoom),
                ("Terrain", "terrain", terrain_dir, terrain_max_zoom)):
            if not folder:
                continue
            top = os.path.join(folder, str(zoom))
            if not (os.path.isdir(top) and os.listdir(top)):
                raise RuntimeError(f"--{flag}-dir {folder} has no tile at zoom "
                                   f"{zoom} (--{flag}-zoom)")
            print()
            print(f"    {what} tiles: {folder}, as made for this map")
        return satellite_dir, terrain_dir

    # Satellite and terrain come after the Wikidata and routing phases.
    step_sat = 5 + (1 if include_wikidata else 0) + (1 if include_routing else 0)
    if include_satellite and include_terrain and bbox_str:
        print()
        print(f"[{step_sat}/{total_steps}] Downloading satellite tiles + generating terrain tiles (parallel)...")
        _run_both(
            satellite=lambda stop: download_satellite_tiles(
                bbox_str, satellite_dir, satellite_download_zoom,
                sat_format=satellite_format, sat_quality=satellite_quality,
                tile_size=satellite_tile_size, source=args.satellite_source, stop=stop),
            terrain=lambda stop: generate_terrain_tiles(
                bbox_str, terrain_dir, terrain_max_zoom,
                low_zoom_world_vrt=getattr(args, "low_zoom_world_vrt", None), stop=stop))
    else:
        # Neither without a box: _check_inputs.
        if include_satellite:
            print()
            print(f"[{step_sat}/{total_steps}] Downloading satellite tiles...")
            download_satellite_tiles(
                bbox_str, satellite_dir, max_zoom=satellite_download_zoom,
                sat_format=satellite_format, sat_quality=satellite_quality,
                tile_size=satellite_tile_size, source=args.satellite_source)

        if include_terrain:
            step_terrain = step_sat + (1 if include_satellite else 0)
            print()
            print(f"[{step_terrain}/{total_steps}] Generating terrain tiles...")
            generate_terrain_tiles(
                bbox_str, terrain_dir, max_zoom=terrain_max_zoom,
                low_zoom_world_vrt=getattr(args, "low_zoom_world_vrt", None))
    return satellite_dir, terrain_dir


def _verify_terrain(*, args, bbox_str, include_terrain, terrain_dir, terrain_max_zoom,
                    terrain_min_zoom=None):
    """Terrain audit: regenerate missing and seam tiles, fail on remaining gaps."""
    # Verify terrain completeness — regen missing tiles AND fix boundary
    # seam tiles before packaging. Boundary tiles (straddling 1-degree DEM
    # cell edges) may have partial zero data if generated from a VRT that
    # didn't include all neighboring cells.
    world_vrt = getattr(args, "low_zoom_world_vrt", None)
    if getattr(args, "projection", None):
        # Nothing to check the tiles against: the DEM is in real positions.
        return
    if include_terrain and bbox_str and terrain_min_zoom is None:
        # From the whole area, as generate_terrain_tiles does.
        terrain_min_zoom = _terrain.terrain_min_zoom(
            parse_bbox(bbox_str), terrain_max_zoom, world_vrt)
    if include_terrain and bbox_str and terrain_dir and _area.crosses(parse_bbox(bbox_str)):
        # Across the antimeridian: each side, as it was generated.
        for part in _area.split(parse_bbox(bbox_str)):
            _verify_terrain(args=args, bbox_str=_area.to_str(part),
                            include_terrain=include_terrain, terrain_dir=terrain_dir,
                            terrain_max_zoom=terrain_max_zoom,
                            terrain_min_zoom=terrain_min_zoom)
        return
    if include_terrain and bbox_str and terrain_dir:
        plan = _terrain.TerrainPlan(parse_bbox(bbox_str), terrain_max_zoom,
                                    terrain_min_zoom, world_vrt)
        if plan.fresh:
            # No world DEM (every `streetzim` build): each tile is checked
            # against the mosaic it was made from (streetzim/terrain.py).
            _terrain.audit_terrain(plan, terrain_dir)
            return
        import mercantile
        import math as _math
        bbox_parsed = parse_bbox(bbox_str)
        # The DEM cells the generator read: bbox + 1 degree on each side and
        # the rest of the z8 tiles, from the cache every region shares (not
        # --terrain-dir, which holds tiles).
        dem_dir_v = _terrain.dem_sources_dir()
        cells = [_terrain._glo30_path(dem_dir_v, *c) for c in plan.glo30_cells]
        cells = [p for p in cells if _dem_tif_is_usable(p)]
        vrt_path = os.path.join(dem_dir_v, f"verify_{plan.vrt_key}.vrt")
        # Tiles can be in a cache whose DEM is not, or not all of it: copied
        # without it, or a tile folder of its own. From the cells that are
        # left, a tile is 0 m over the others: such a tile is neither made
        # again nor called good by them.
        dem_seen = {}

        def cells_missing(t):
            return [c for c in _terrain.missing_dem_cells(plan, dem_dir_v, t, t.z, dem_seen)
                    if c in own_cells]           # the generator read no others

        own_cells = set(plan.glo30_cells)
        blind = set()                            # tiles left alone for want of DEM
        if not cells or not _terrain._write_vrt(cells, vrt_path):
            print(f"    WARNING: no DEM cell of this area in {dem_dir_v}: the terrain "
                  "tiles are not checked (right for open sea only)")
        else:
            print("    Verifying terrain tiles (missing + boundary seams)...")
            # Tiles from before the generator read a halo of cells can hold a
            # seam where they cross a 1-degree cell edge. They are made again
            # once per area; the marker says it was done.
            seams_checked = os.path.join(terrain_dir, plan.seams_marker_name)
            check_seams = not os.path.isfile(seams_checked)
            repair_tiles = []
            to_fetch = set()
            for z in range(0, terrain_max_zoom + 1):
                for t in mercantile.tiles(*bbox_parsed, zooms=z):
                    tile_path = os.path.join(terrain_dir, str(z), str(t.x), f"{t.y}.webp")
                    bounds = mercantile.bounds(t)
                    needs_regen = False
                    if not _terrain_tile_usable(tile_path):
                        # Same rule as the generator. A bare size test here
                        # condemned every legitimate 44-byte ocean tile and
                        # so "repaired" all of Hawaii on every build.
                        needs_regen = True
                    elif z >= 10 and check_seams:
                        # Check if tile straddles a 1-degree boundary
                        crosses_lon = _math.floor(bounds.west) != _math.floor(bounds.east)
                        crosses_lat = _math.floor(bounds.south) != _math.floor(bounds.north)
                        if crosses_lon or crosses_lat:
                            needs_regen = True
                    if needs_regen:
                        # Low zooms must come from the world VRT when
                        # one was given: the bbox+1° verify VRT is
                        # zero outside its extent, which painted the
                        # "65°E stripe" onto z0-9 tiles that reach far
                        # beyond the region.
                        repair_src = _terrain_vrt_for_zoom(
                            z, vrt_path,
                            low_zoom_world_vrt=getattr(args, "low_zoom_world_vrt", None))
                        gone = cells_missing(t) if repair_src == vrt_path else []
                        if gone and _terrain_tile_usable(tile_path):
                            blind.add(t)         # perhaps a seam: better than 0 m
                            continue
                        to_fetch.update(gone)
                        repair_tiles.append(
                            (repair_src, t.x, t.y, z, terrain_dir,
                             bounds.west, bounds.south, bounds.east, bounds.north)
                        )
            if to_fetch:
                # A tile that is not there at all has to be made.
                cells += _terrain.fetch_glo30_cells(sorted(to_fetch), dem_dir_v)
                _terrain._write_vrt(sorted(set(cells)), vrt_path)
                dem_seen.clear()
            if repair_tiles:
                print(f"    Repairing {len(repair_tiles)} tiles (missing + boundary)...")
                _terrain.regenerate_tiles(repair_tiles)
                print(f"    Repaired {len(repair_tiles)} terrain tiles")
            else:
                print("    Terrain complete — no gaps or boundary issues")
            if check_seams and not blind:
                with open(seams_checked, "w") as f:
                    f.write("1\n")

            # Strict post-repair audit: any tile at z>=10 that is both (a)
            # under the blank-size threshold AND (b) decodes to near-zero
            # elevation AND (c) sits over a DEM cell that IS on land (not
            # a .nodata marker) is the VRT-race bug — we have real DEM
            # data for this area but the tile says "0 m". Fail loudly
            # rather than ship a ZIM with visible stripes of missing
            # terrain.
            #
            # The size filter alone isn't enough: a 44-byte tile can be a
            # legit flat Colorado plateau at 2300 m (10 m quantization
            # collapses a ±5 m variation into a single RGB). Elevation
            # filter alone isn't enough either: genuine ocean tiles are
            # also near-zero. The combination is the signal.
            from PIL import Image as _PILImage
            import numpy as _np
            def _center_elev(path):
                try:
                    im = _PILImage.open(path)
                    px = im.convert("RGB").load()
                    r, g, b = px[128, 128][:3]
                    return -10000.0 + ((r * 65536 + g * 256 + b) * 0.1)
                except Exception:
                    return None

            def _tile_nonzero_fraction(path):
                """Fraction of 256x256 pixels with elev != 0 m.
                Cheap signal: a uniform-zero tile (the VRT-race
                blank) is 0.0; a real terrain tile with a small
                sea/lake patch (e.g. Caspian shoreline at z=12,
                97 % at -10 m + 3 % at 0 m) is ≥ 0.97. Center-
                pixel sampling alone caught the wrong cases —
                Europe 2026-04-26 flagged 2 tiles whose center
                happened to land in the small 0 m patch."""
                try:
                    im = _np.array(_PILImage.open(path).convert("RGB"))
                    encoded = (im[:, :, 0].astype(_np.uint32) << 16) | \
                              (im[:, :, 1].astype(_np.uint32) << 8) | \
                              im[:, :, 2].astype(_np.uint32)
                    zero_code = int(10000.0 / 0.1)  # encoded value for 0 m
                    nonzero = (encoded != zero_code).sum()
                    return float(nonzero) / encoded.size
                except Exception:
                    return 1.0  # on read error, don't flag — fall through

            # The real bug we're guarding against: tile decodes to ~0 m
            # (all-zeros output from a VRT-race artifact) but the VRT
            # itself would report real elevation at that location. If
            # the TILE and the VRT agree (both 0, or both 20 m plateau,
            # etc.) the tile is correct no matter how small its file size
            # — 10 m elevation quantization can collapse any ±5 m region
            # into a single RGB byte that compresses to 44 bytes.
            import rasterio as _rio
            _vrt_handle = _rio.open(vrt_path)
            try:
                _vrt_sample = _vrt_handle.sample

                def _vrt_land_fraction(bnds):
                    """Fraction of 3x3 sample points with real elevation (>5 m).
                    Returns a value in [0, 1]. 1.0 means all 9 are land, 0.0 ocean."""
                    pts = []
                    for fl in (0.25, 0.5, 0.75):
                        for fla in (0.25, 0.5, 0.75):
                            pts.append((bnds.west + (bnds.east - bnds.west) * fl,
                                        bnds.south + (bnds.north - bnds.south) * fla))
                    hits = 0
                    total = 0
                    for v in _vrt_sample(pts, indexes=1):
                        total += 1
                        if v and len(v) and abs(float(v[0])) > 5:
                            hits += 1
                    return hits / total if total else 0.0

                # Previously: audited only z ≥ 10 (see
                # ``project_terrain_blank_tile_bug.md``) on the grounds
                # that z < 10 tiles extend outside the bbox+1° buffer
                # and "cannot be fully regenerated from the buffered
                # VRT". In practice that carve-out let interior z8-z9
                # blanks slip through — Iran 2026-04-23 shipped with
                # 9,433 blank tiles, of which ~80 at z8-z9 were
                # user-visible as a horizontal stripe. The land-
                # fraction check (≥ 6/9 of VRT sample points on
                # land) is zoom-independent — it already treats
                # genuinely-ocean low-zoom tiles as OK. So extend the
                # audit all the way to z=0. Legitimate-partial cases
                # stay exempt; VRT-race blanks over real land fail.
                still_broken = []
                for z in range(0, terrain_max_zoom + 1):
                    for t in mercantile.tiles(*bbox_parsed, zooms=z):
                        tile_path = os.path.join(terrain_dir, str(z), str(t.x),
                                                 f"{t.y}.webp")
                        if not os.path.isfile(tile_path):
                            continue
                        if os.path.getsize(tile_path) >= 500:
                            continue
                        tile_elev = _center_elev(tile_path)
                        if tile_elev is None:
                            continue
                        # Whole-tile sanity check first: if MOST of the
                        # 256x256 pixels are non-zero, the tile is fine
                        # regardless of what the center pixel says. The
                        # center-pixel-only check let two false positives
                        # through Europe 2026-04-26 (Caspian shoreline +
                        # Pechora lowland — both 70-97 % real terrain
                        # but the center pixel landed in a small 0 m
                        # patch). Threshold of 5 % nonzero matches the
                        # known-broken signature: VRT-race blanks are
                        # uniform 0 m (0 % nonzero), legit tiles even at
                        # the lowest land elevations have at least some
                        # spatial variation.
                        nonzero_frac = _tile_nonzero_fraction(tile_path)
                        if nonzero_frac > 0.05:
                            continue
                        bnds = mercantile.bounds(t)
                        # Broken iff tile says near-zero AND majority of VRT
                        # samples have real elevation. A single land sample
                        # among 9 (e.g. a tiny island in Bass Strait) isn't
                        # enough — the tile is >80% ocean and writing 0 m
                        # is correct. Threshold = 6/9 (~67% land).
                        if abs(tile_elev) < 10:
                            # A cell that is not there reads 0 m: it can hide
                            # land from this count, not add any.
                            if _vrt_land_fraction(bnds) >= 6/9:
                                still_broken.append((z, t.x, t.y, tile_path))
                            elif cells_missing(t):
                                blind.add(t)
            finally:
                _vrt_handle.close()
            if still_broken:
                # Narrow escape hatch: when Copernicus GLO-30 has
                # genuine gaps (e.g. high Arctic ≥75°N where DEM
                # tiles are sparse on Banks Island, Sverdrup
                # Islands), an operator can set
                # `TERRAIN_BLANK_TOLERATE=N` to allow up to N
                # still-blank tiles through. Default 0 keeps the
                # hard fail. This is intentionally NOT a flag —
                # we don't want it to leak into routine builds.
                tolerate = int(os.environ.get("TERRAIN_BLANK_TOLERATE", "0") or 0)
                sample = still_broken[:5]
                sample_str = "\n  ".join(
                    f"z={z} x={x} y={y} ({p})" for z, x, y, p in sample)
                if len(still_broken) <= tolerate:
                    print(f"    [WARN] {len(still_broken)} blank tile(s) past "
                          f"repair, within TERRAIN_BLANK_TOLERATE={tolerate}. "
                          f"Sample:\n  {sample_str}\n    Continuing.")
                else:
                    raise RuntimeError(
                        f"Terrain build unhealthy: {len(still_broken)} tiles still "
                        f"under 500 bytes after repair pass. Sample:\n  " +
                        sample_str +
                        "\nLikely missing DEM sources for these tiles' bbox. "
                        "Download the needed Copernicus DEMs, delete the broken "
                        "tiles and rerun, or set TERRAIN_BLANK_TOLERATE=N to "
                        f"accept up to N gaps (currently {tolerate}). Aborting."
                    )
            else:
                print("    Terrain audit passed — no blank tiles in bbox")
            if blind:
                print(f"    WARNING: {len(blind)} terrain tiles were left as they are, not "
                      f"checked: {dem_dir_v} lacks DEM cells under them "
                      "(fetch them with download_dem.py; a cell of open sea has none, "
                      "and is noted when the terrain is next made)")


def _verified_maplibre(*, total_steps):
    """MapLibre GL JS and CSS: the vendored copy, checked against the lock
    file (nothing is downloaded)."""
    step_maplibre = total_steps - 1
    print()
    print(f"[{step_maplibre}/{total_steps}] Checking MapLibre GL JS...")
    maplibre_js, maplibre_css = vendored_maplibre()
    return maplibre_css, maplibre_js


def _build_map_config(
        *, args, bbox_str, name, overture_sources, routing_graph_path, satellite_dir,
        satellite_format, satellite_max_zoom, satellite_tile_size, search_features,
        terrain_dir, terrain_max_zoom, total_steps, wiki_cross_refs, wikidata_data):
    """The ZIM-file step header and map-config.json: centre, zoom, bounds and layer flags."""
    # Create ZIM
    step_zim = total_steps
    print()
    print(f"[{step_zim}/{total_steps}] Building ZIM file...")

    # Build map config
    bbox = parse_bbox(bbox_str) if bbox_str else None
    if bbox:
        center, zoom = get_center_and_zoom(bbox)
        # Prefer the median place position over the bbox centre; see
        # center_from_places(). Zoom stays extent-based.
        _anchor = registry_anchor(bbox)
        _place_center = None if _anchor else center_from_places(
            search_features, bbox)
        if _anchor or _place_center:
            _new = _anchor[0] if _anchor else _place_center
            _src = f"registry anchor ({_anchor[1]})" if _anchor else "place median"
            _dist = math.hypot(_new[0] - center[0], _new[1] - center[1])
            print(f"    opening centre: {_new} from {_src} "
                  f"(bbox centre was {[round(c, 5) for c in center]}, "
                  f"{_dist:.1f} deg away)", flush=True)
            center = _new
    else:
        center = [0, 0]
        zoom = 2
    if getattr(args, "projection", None):
        center = [0, 0]                # the pole
    if args.map_center:
        center = _parse_map_center(args.map_center)
    if args.map_zoom is not None:
        zoom = args.map_zoom

    import time as _time
    map_config = {
        "name": name,
        "center": center,
        "zoom": zoom,
        "minZoom": 0,
        "maxZoom": args.max_zoom,
        "buildDate": _time.strftime("%Y/%m"),
    }
    lang = getattr(args, "language", "en") or "en"
    if lang != "en":
        # The viewer labels the map in it (name:<language>, else the
        # place's own name).
        map_config["language"] = lang
    # Language-ready builds (docs/language-ready.md): the name:xx the tiles
    # carry, and the region's own languages. Absent from other builds.
    if getattr(args, "tile_languages", None):
        map_config["tileLanguages"] = list(args.tile_languages)
    if getattr(args, "region_languages", None):
        map_config["regionLanguages"] = list(args.region_languages)
        if getattr(args, "region_languages_source", None):
            map_config["regionLanguagesSource"] = args.region_languages_source
    if bbox:
        map_config["bounds"] = bbox
        active_clip = _clip.active()
        if active_clip is not None:
            # What the viewer greys out (resources/viewer: the clip mask).
            map_config["clipMask"] = active_clip.mask_geojson(bbox)
            map_config["clipArea"] = active_clip.area_geojson()
            map_config["clipMinZoom"] = active_clip.min_zoom
            map_config["clipContext"] = "ctx"      # ctx/z/x/y redirects (zim_writer)
    if getattr(args, "projection", None):
        map_config["projection"] = args.projection
        if bbox and "clipMask" not in map_config:
            # Past 60 S there is no map: greyed, like the outside of a cut.
            map_config["clipMask"] = _polar.edge_mask(bbox)
            map_config["clipMinZoom"] = 0
    if satellite_dir and os.path.isdir(str(satellite_dir)):
        map_config["hasSatellite"] = True
        map_config["satelliteMaxZoom"] = satellite_max_zoom
        map_config["satelliteFormat"] = satellite_format
        map_config["satelliteTileSize"] = satellite_tile_size
        # Which mosaic, its licence and the credit EOX requires.
        map_config.update(satellite_sources.map_config(
            satellite_sources.get(args.satellite_source)))
    if terrain_dir and os.path.isdir(str(terrain_dir)):
        map_config["hasTerrain"] = True
        map_config["terrainMaxZoom"] = terrain_max_zoom
        if bbox:
            # Without a world DEM, terrain starts at the lowest zoom the
            # viewer can show (streetzim/terrain.py); the viewer's DEM source
            # and the packer start there too. 0 (the production layout) is
            # left out, so those map-configs are unchanged.
            _tmin = _terrain.terrain_min_zoom(
                bbox, terrain_max_zoom, getattr(args, "low_zoom_world_vrt", None))
            if _tmin:
                map_config["terrainMinZoom"] = _tmin
    if wikidata_data:
        map_config["hasWikidata"] = True
    # hasWikiArticles is set by create_zim, once it knows whether any
    # article was actually stored.
    if routing_graph_path:
        map_config["hasRouting"] = True
        # Which travel modes the graph carries (walk/bike need the
        # STREETZIM_ROUTING_WALKBIKE data); the viewer offers only these.
        from streetzim.routing.modes import graph_travel_modes
        map_config["routingModes"] = graph_travel_modes(routing_graph_path)
    if overture_sources:
        # Surface the flag so the viewer's Sources panel can show the
        # Overture attribution section. The concrete dataset list is
        # shipped as overture-sources.json at the ZIM root (below).
        map_config["hasOvertureAddresses"] = True
    return bbox, map_config


def _overture_releases(args, overture_themes):
    """{theme: release} of the Overture parquets merged, for
    overture-sources.json (read from the parquet, or its file name)."""
    paths = {"addresses": getattr(args, "overture_addresses", None),
             "places": getattr(args, "overture_places", None)}
    return {t: overture_release(paths.get(t)) for t in (overture_themes or [])}


def _wd_lang_dir(args):
    """The Wikidata cache directory a build reads entries from: the root,
    or its per-language folder (wikidata_cache.lang_cache_dir)."""
    from wikidata_cache import lang_cache_dir
    return str(lang_cache_dir(args.wikidata_cache or _wikidata_default_cache(),
                              getattr(args, "language", "en") or "en"))


def _wikidata_default_cache():
    from wikidata_cache import DEFAULT_CACHE_DIR
    return DEFAULT_CACHE_DIR


def _ocr_scripts(args) -> list[str] | None:
    """--ocr-scripts as a list of ISO 15924 codes, or None."""
    raw = getattr(args, "ocr_scripts", None)
    if not raw:
        return None
    return [s.strip().capitalize() for s in raw.split(",") if s.strip()]


def _write_zim(
        *, address_count, args, bbox_str, fonts, map_config, maplibre_css, maplibre_js,
        mbtiles_path, name, output_path, overture_sources, overture_themes,
        routing_graph_path, satellite_dir, satellite_format, satellite_max_zoom,
        search_features, terrain_dir, terrain_max_zoom, tile_metadata, tiles, tmpdir,
        total_tile_count, use_streaming, wiki_cross_refs, wikidata_data,
        zim_illustration, zim_metadata, wikidata_selection=None):
    """Merge street pieces, then atomically publish the completed ZIM."""
    if isinstance(search_features, str) and os.path.isfile(search_features):
        # After every filter and merge that rewrites the file (bbox cut of
        # a search cache, addresses, Overture), so a street is merged
        # from the pieces inside this region only.
        from streetzim.search_extract import localize_features_file, merge_streets_in_file
        merge_streets_in_file(search_features)
        # Names in the build's language (display_* fields; English builds:
        # untouched).
        localize_features_file(search_features, getattr(args, "language", "en") or "en")
    elif search_features and (getattr(args, "language", "en") or "en") != "en":
        from streetzim.search_extract import localize_feature
        for _f in search_features:
            localize_feature(_f, args.language)
    ocr_plan = None
    if getattr(args, "ocr", False):
        from streetzim import ocr as _ocr
        ocr_plan = _ocr.plan_for(search_features, scripts=_ocr_scripts(args),
                                 languages=getattr(args, "region_languages", None))
    create_zim(
        output_path=output_path,
        tiles=tiles,
        tile_metadata=tile_metadata,
        fonts=fonts,
        maplibre_js_path=maplibre_js,
        maplibre_css_path=maplibre_css,
        viewer_html_path=str(VIEWER_DIR / "index.html"),
        map_config=map_config,
        name=f"OSM - {name}",
        description=f"Offline OpenStreetMap for {name}. Vector tiles rendered client-side.",
        cluster_size=args.cluster_size * 1024,
        search_features_path=search_features if isinstance(search_features, str) else None,
        search_features=search_features if not isinstance(search_features, str) else None,
        satellite_dir=satellite_dir,
        satellite_max_zoom=satellite_max_zoom,
        satellite_format=satellite_format,
        terrain_dir=terrain_dir,
        terrain_max_zoom=terrain_max_zoom,
        # The low zooms of a large area are in a folder of their own. Tiles
        # made for a projected map (--projection) are all in terrain_dir.
        terrain_folders=(_terrain.tile_folders(
            parse_bbox(bbox_str), terrain_max_zoom, terrain_dir,
            getattr(args, "low_zoom_world_vrt", None))
            if terrain_dir and bbox_str and not getattr(args, "projection", None) else None),
        zim_workers=args.workers,
        mbtiles_path=mbtiles_path if use_streaming else None,
        tile_count=total_tile_count if use_streaming else None,
        bbox=parse_bbox(bbox_str) if bbox_str else None,
        wikidata_data=wikidata_data,
        # For the tiles' Q-IDs past the extract's edge (_add_wikidata).
        wikidata_cache=(_wd_lang_dir(args) if wikidata_data else None),
        wikidata_selection=wikidata_selection,
        routing_graph_path=routing_graph_path,
        routing_graph_chunk_mb=int(getattr(args, 'chunk_graph_mb', 0) or 0),
        split_hot_search_chunks_mb=int(getattr(args, 'split_hot_search_chunks_mb', 0) or 0),
        split_find_chips=bool(getattr(args, 'split_find_chips', False)),
        wiki_cross_refs=wiki_cross_refs,
        ln_name_refs=getattr(args, "_ln_name_refs", None),
        overture_sources=overture_sources,
        overture_themes=overture_themes,
        overture_release=_overture_releases(args, overture_themes),
        address_count=address_count,
        zim_builder=getattr(args, "zim_builder", "python"),
        max_zoom=args.max_zoom,
        fold_paths=fold_paths_on(args),
        xapian_mode=getattr(args, "xapian", "libzim"),
        kiwix_poi_pages=bool(getattr(args, "kiwix_poi_pages", False)),
        ocr=ocr_plan,
        xapianbuilder_bin=getattr(args, "xapianbuilder_bin", None),
        xapian_workdir=tmpdir,
        no_llm_bundle=bool(getattr(args, "no_llm_bundle", False)),
        spatial_chunk_scale=int(getattr(args, "spatial_chunk_scale", 0) or 0),
        bundle_wiki_articles=bool(getattr(args, "bundle_wiki_articles", False)),
        wiki_articles_cache=getattr(args, "wiki_articles_cache", None),
        wiki_articles_source=getattr(args, "wiki_articles_source", None),
        wiki_images=getattr(args, "wiki_images", "none"),
        wiki_image_max_kb=getattr(args, "wiki_image_max_kb", 128),
        wiki_images_per_article=getattr(args, "wiki_images_per_article", 12),
        metadata=zim_metadata,
        illustration=zim_illustration,
    )


def _print_summary(*, bbox, name, output_path, stats, total_tile_count):
    """Progress file, phase timing table and the closing summary."""
    if stats:
        stats.finish()
    # Stop the phase timer (no further phases will be printed
    # after this) and emit the summary table for post-mortem.
    PHASE_TIMER.stop()
    summary = PHASE_TIMER.summary()
    if summary:
        print()
        print("=== Phase timing ===")
        print(summary)

    print()
    print("=" * 60)
    print(f"SUCCESS! Created: {output_path}")
    print(f"  Size: {os.path.getsize(output_path) / (1024 * 1024):.1f} MB")
    print(f"  Tiles: {total_tile_count}")
    print(f"  Area: {name}")
    from wikidata_cache import units_left_out
    if units_left_out:
        print(f"  WARNING: {len(units_left_out)} places have no area or elevation in this map: Wikidata "
              "did not answer. Build it again before publishing it.")
    print()
    print("To use:")
    print("  1. Transfer the .zim file to your device")
    print("  2. Open it in the Kiwix app (iOS, Android, desktop)")
    print("  3. The map renders vector tiles client-side in MapLibre GL JS")
    print()
    print("Size savings vs raster tiles:")
    if bbox:
        # Rough estimate: raster tiles at z0-18 for this bbox
        lon_extent = bbox[2] - bbox[0]
        lat_extent = bbox[3] - bbox[1]
        # Very rough: ~500 tiles per sq degree at z14, 16x more per zoom after
        area_deg = lon_extent * lat_extent
        raster_est = area_deg * 500 * 16 * 16 * 20 / 1024  # rough KB estimate for z14-18
        zim_size = os.path.getsize(output_path) / 1024
        if raster_est > 0:
            ratio = raster_est / zim_size
            print(f"  This ZIM: {zim_size / 1024:.1f} MB")
            print(f"  Estimated raster z0-18: ~{raster_est / 1024:.0f} MB")
            print(f"  Savings: ~{ratio:.0f}x smaller")
    print("=" * 60)


def _activate_clip(args, bbox_str, parser):
    """The build's clip from --clip-poly: the outline widened by
    --clip-buffer-km and cut to the box. A clip needs a box that does not
    cross the antimeridian."""
    if not bbox_str:
        parser.error("--clip-poly needs --bbox")
    bbox = parse_bbox(bbox_str)
    if not (-180.0 <= bbox[0] < bbox[2] <= 180.0):
        parser.error("--clip-poly: a box across the antimeridian is not supported")
    try:
        return _clip.Clip.from_poly_file(args.clip_poly, buffer=args.clip_buffer_km,
                                         min_zoom=args.clip_min_zoom, bbox=bbox)
    except (OSError, ValueError) as e:
        parser.error(f"--clip-poly: {e}")


def _apply_languages(args):
    """Check --language, --tile-languages and --region-languages (ValueError)
    and normalise them in ``args``; then set STREETZIM_TILE_LANGUAGES, which
    makes the tile profile write name:<lang> (search extraction keeps them,
    the fallback glyphs cover them): the tile languages and the build's own
    language. Unset for an English build without --tile-languages, also when
    a shell or an earlier build in this process set it."""
    from streetzim import languages as _languages
    args.language = _languages.check(args.language)
    if getattr(args, "tile_languages", None) is not None:
        args.tile_languages = _languages.tile_languages(args.tile_languages)
    if getattr(args, "region_languages", None) is not None:
        args.region_languages = _languages.region_languages(args.region_languages)
    tile_env = list(getattr(args, "tile_languages", None) or [])
    if args.language != "en" and args.language not in tile_env:
        tile_env.append(args.language)
    if tile_env:
        os.environ["STREETZIM_TILE_LANGUAGES"] = ",".join(tile_env)
    else:
        os.environ.pop("STREETZIM_TILE_LANGUAGES", None)


def main(argv=None):
    parser = build_parser()
    args = parser.parse_args(argv)
    # A viewer that has outgrown its slot fails now, not after the data
    # phases (cloud/viewer_slots.py).
    check_viewer_fits(VIEWER_DIR)
    if getattr(args, "ocr_scripts", None) and not args.ocr:
        parser.error("--ocr-scripts goes with --ocr")
    if args.ocr:
        # Seconds now rather than at the end of a long build: the pins are
        # there and the runtime and detector download (or are cached).
        from streetzim import ocr as _ocr
        from streetzim import viewer_assets as _va
        try:
            _scripts = _ocr_scripts(args)
            if _scripts is not None:
                _ocr.check_scripts(_scripts)
            _ocr.prefetch()
        except ValueError as e:
            parser.error(str(e))
        except (_va.IntegrityError, _va.DownloadError) as e:
            parser.error(f"--ocr: {e}")
    from streetzim import languages as _languages
    try:
        _apply_languages(args)
    except ValueError as e:
        parser.error(str(e))
    _src = getattr(args, "wiki_articles_source", None)
    if _src and os.path.isfile(_src) and _src.endswith(".zim"):
        try:
            from libzim.reader import Archive as _Archive
            _zl = bytes(_Archive(_src).get_metadata("Language")).decode()
        except Exception:
            _zl = None
        if _zl and not _languages.zim_matches(args.language, _zl):
            parser.error(f"--wiki-articles-source {_src} is a {_zl} Wikipedia; this build "
                         f"is --language {args.language} ({_languages.iso639_3(args.language)})")
    if args.cpus is not None and args.cpus < 1:
        parser.error("--cpus must be at least 1")
    if args.projection and args.terrain and not args.terrain_dir:
        parser.error("--projection: --terrain needs --terrain-dir, a folder of tiles "
                     "made for this map (tools/polar_data.py terrain)")
    if args.satellite_dir and not args.projection:
        parser.error("--satellite-dir is for a map with --projection; any other "
                     "map's imagery is downloaded")
    if args.projection and args.satellite:
        if not args.satellite_dir or args.satellite_zoom is None:
            parser.error("--projection: --satellite needs --satellite-dir, a folder of "
                         "tiles made for this map (tools/polar_data.py satellite), and "
                         "--satellite-zoom, its deepest zoom")
        if args.satellite_format != "avif" or args.satellite_tile_size != 256:
            parser.error("--projection: the tiles of --satellite-dir are 256-pixel AVIF")
        # Not a choice: the Web Mercator mosaics are of other places.
        args.satellite_source = satellite_sources.POLAR.key
    _cpus.set_build_cpus(args.cpus)
    if args.workers is not None and args.workers < 1:
        parser.error("--workers must be greater than zero")
    manifest_family = args.zim_builder in ("manifest", "rust")
    if manifest_family and args.xapian == "libzim":
        parser.error(f"--zim-builder={args.zim_builder} requires --xapian=builder or --xapian=none; "
                     "the manifest writer cannot run libzim's search indexer")
    if args.xapian == "builder" and not manifest_family:
        parser.error("--xapian=builder requires --zim-builder=manifest (or rust)")
    try:
        if args.zim_builder == "manifest":
            from cloud.manifest_writer import resolve_pack_command
            resolve_pack_command()
        elif args.zim_builder == "rust":
            # A missing Rust binary is an error, not a switch to Python.
            from cloud.manifest_writer import resolve_pack_command
            resolve_pack_command("rust")
        if args.xapian == "builder":
            _resolve_xapianbuilder_binary(args.xapianbuilder_bin)
    except (RuntimeError, OSError) as exc:
        parser.error(str(exc))
    if manifest_family and args.cpus is not None and args.workers is None:
        args.workers = min(args.cpus, 20)
    stats, zim_illustration, zim_metadata = _openzim_options(args=args)

    bbox_str, geofabrik_path, name, output_path, pbf_path = _resolve_area(
        args=args, parser=parser)
    _check_inputs(args=args, parser=parser, bbox_str=bbox_str, output_path=output_path)

    (include_routing, include_satellite, include_terrain, include_wikidata,
     satellite_download_zoom, satellite_format, satellite_max_zoom, satellite_quality,
     satellite_tile_size, terrain_max_zoom, total_steps, wikidata_cache_dir) = _layer_options(
        args=args, bbox_str=bbox_str)

    if stats:
        stats.write(0, total_steps)
    print(f"=== Creating Offline OSM ZIM: {name} ===")
    _detected = _cpus.detect()
    print(f"  CPU cores: {build_cpus()} ("
          + (f"--cpus; detected {_detected[0]}: " if args.cpus is not None else "")
          + _detected[1] + ")")
    if include_satellite:
        sat_desc = f"{satellite_format} q{satellite_quality} {satellite_tile_size}px"
        _src = satellite_sources.get(args.satellite_source)
        _whose = "Blue Marble" if args.projection else "Sentinel-2"
        print(f"  Including {_whose} satellite imagery (z0-{satellite_max_zoom}, {sat_desc}); "
              f"{_src.key}, {_src.license}")
        if _src.noncommercial:
            print("  " + "!" * 72)
            print(f"  !! NON-COMMERCIAL: {_src.key} imagery is {_src.license}. This ZIM may")
            print("  !! only be used and redistributed for non-commercial purposes.")
            print("  " + "!" * 72)
    if include_terrain:
        _tmin = (_terrain.terrain_min_zoom(parse_bbox(bbox_str), terrain_max_zoom,
                                           getattr(args, "low_zoom_world_vrt", None))
                 if bbox_str else 0)
        print(f"  Including Copernicus DEM terrain (z{_tmin}-{terrain_max_zoom})")
    if include_wikidata:
        print("  Including Wikidata info for places and POIs")
    if include_routing:
        print("  Including offline routing graph")
    print()
    log_viewer_freshness()

    # Create temp directory
    tmpdir = tempfile.mkdtemp(prefix="osm_zim_")
    # No clip from an earlier build in this process or from the shell
    # (STREETZIM_CLIP_POLY): only --clip-poly sets one.
    _clip.set_active(None)
    try:
        if args.clip_poly:
            _c = _activate_clip(args, bbox_str, parser)
            _clip.set_active(_c, workdir=tmpdir)
            print(f"  Clipping to {args.clip_poly} (+{args.clip_buffer_km:g} km) "
                  f"from z{args.clip_min_zoom + 1}", flush=True)
        mbtiles_path, work_pbf, work_pbf_cut = _acquire_tiles(
            args=args, bbox_str=bbox_str, geofabrik_path=geofabrik_path,
            pbf_path=pbf_path, tmpdir=tmpdir, total_steps=total_steps)

        (fonts, tile_metadata, tiles, total_tile_count, use_streaming) = _process_tiles(
            args=args, mbtiles_path=mbtiles_path, total_steps=total_steps)

        (address_count, overture_sources, overture_themes, search_features,
         wiki_cross_refs) = _build_search(
            args=args, bbox_str=bbox_str, mbtiles_path=mbtiles_path, pbf_path=pbf_path,
            tiles=tiles, tmpdir=tmpdir, total_steps=total_steps,
            use_streaming=use_streaming, work_pbf=work_pbf, work_pbf_cut=work_pbf_cut)

        wikidata_data, wikidata_selection = _build_wikidata(
            args=args, include_wikidata=include_wikidata, mbtiles_path=mbtiles_path,
            pbf_path=pbf_path, total_steps=total_steps,
            wikidata_cache_dir=wikidata_cache_dir, work_pbf=work_pbf)

        routing_graph_path = _build_routing(
            args=args, bbox_str=bbox_str, include_routing=include_routing,
            include_wikidata=include_wikidata, pbf_path=pbf_path, tmpdir=tmpdir,
            total_steps=total_steps, work_pbf=work_pbf, work_pbf_cut=work_pbf_cut)

        satellite_dir, terrain_dir = _satellite_and_terrain(
            args=args, bbox_str=bbox_str, include_routing=include_routing,
            include_satellite=include_satellite, include_terrain=include_terrain,
            include_wikidata=include_wikidata,
            satellite_download_zoom=satellite_download_zoom,
            satellite_format=satellite_format, satellite_quality=satellite_quality,
            satellite_tile_size=satellite_tile_size, terrain_max_zoom=terrain_max_zoom,
            total_steps=total_steps)

        _verify_terrain(
            args=args, bbox_str=bbox_str, include_terrain=include_terrain,
            terrain_dir=terrain_dir, terrain_max_zoom=terrain_max_zoom)

        # NOTE: No size-threshold satellite audit — legitimate deep-ocean
        # Sentinel-2 imagery compresses to ~300-500 bytes (dark near-black RGB).
        # A stricter content-based check (pure uniform RGB → broken) could be
        # added later, but tile-size alone is not a valid signal for satellite.

        maplibre_css, maplibre_js = _verified_maplibre(
            total_steps=total_steps)

        bbox, map_config = _build_map_config(
            args=args, bbox_str=bbox_str, name=name, overture_sources=overture_sources,
            routing_graph_path=routing_graph_path, satellite_dir=satellite_dir,
            satellite_format=satellite_format, satellite_max_zoom=satellite_max_zoom,
            satellite_tile_size=satellite_tile_size, search_features=search_features,
            terrain_dir=terrain_dir, terrain_max_zoom=terrain_max_zoom,
            total_steps=total_steps, wiki_cross_refs=wiki_cross_refs,
            wikidata_data=wikidata_data)
        if args.mbtiles and args.record_tile_source:
            from streetzim import mbtiles as _mbt
            map_config["tileSource"] = _mbt.source_record(
                tile_metadata, args.tile_source_url)

        _write_zim(
            address_count=address_count, args=args, bbox_str=bbox_str, fonts=fonts,
            map_config=map_config, maplibre_css=maplibre_css, maplibre_js=maplibre_js,
            mbtiles_path=mbtiles_path, name=name, output_path=output_path,
            overture_sources=overture_sources, overture_themes=overture_themes,
            routing_graph_path=routing_graph_path, satellite_dir=satellite_dir,
            satellite_format=satellite_format, satellite_max_zoom=satellite_max_zoom,
            search_features=search_features, terrain_dir=terrain_dir,
            terrain_max_zoom=terrain_max_zoom, tile_metadata=tile_metadata,
            tiles=tiles, tmpdir=tmpdir, total_tile_count=total_tile_count,
            use_streaming=use_streaming, wiki_cross_refs=wiki_cross_refs,
            wikidata_data=wikidata_data, wikidata_selection=wikidata_selection,
            zim_illustration=zim_illustration,
            zim_metadata=zim_metadata)

        _print_summary(
            bbox=bbox, name=name, output_path=output_path, stats=stats,
            total_tile_count=total_tile_count)

    finally:
        _clip.set_active(None)
        if stats:
            stats.detach()
        if not args.keep_temp:
            shutil.rmtree(tmpdir, ignore_errors=True)
        else:
            print(f"\nTemp files kept at: {tmpdir}")


if __name__ == "__main__":
    main()
