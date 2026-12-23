#!/usr/bin/env python3
"""Download all Copernicus GLO-30 DEM tiles (~26K land tiles, ~30-35 GB).

Downloads 1-degree GeoTIFF tiles from the public AWS S3 bucket.
Ocean tiles return 404 and are skipped. Uses parallel threads for speed.
Exits 1 when a tile could not be fetched; run it again to fetch the rest.

Usage:
    python3 download_dem.py [--threads 32] [--dest terrain_cache/dem_sources]
"""
import argparse
import importlib.util
import os
import sys
import time
from concurrent.futures import ThreadPoolExecutor, as_completed

from streetzim import terrain
from streetzim.common import COPERNICUS_DEM_URL

# The last row of a cached file is read too, where one cut short shows: this
# script used to keep those. Only rasterio can.
_DEEP = importlib.util.find_spec("rasterio") is not None


def download_tile(args):
    """Download a single DEM tile, as the builder's terrain step does: tried
    three times, checked against its Content-Length, in place only when whole.

    Returns (status, lat, lon, size_bytes, reason of an error)."""
    lat, lon, dest_dir = args
    fpath = terrain._glo30_path(dest_dir, lat, lon)
    if terrain._dem_tif_is_usable(fpath, deep=_DEEP):
        return ("cached", lat, lon, os.path.getsize(fpath), "")
    ns, abs_lat, ew, abs_lon = terrain._cell_name(lat, lon)
    url = COPERNICUS_DEM_URL.format(ns=ns, lat=abs_lat, ew=ew, lon=abs_lon)
    said = []
    got = terrain._download_dem([(url, "GLO-30")], fpath, terrain._DemStats(), say=said.append)
    if got == "ok":
        return ("downloaded", lat, lon, os.path.getsize(fpath), "")
    if got == "sea":
        return ("ocean", lat, lon, 0, "")
    return ("error", lat, lon, 0, said[-1].strip())


def main():
    parser = argparse.ArgumentParser(description="Download Copernicus GLO-30 DEM tiles")
    parser.add_argument("--threads", type=int, default=32, help="Download threads (default: 32)")
    parser.add_argument("--dest", default="terrain_cache/dem_sources",
                        help="Destination directory (default: terrain_cache/dem_sources)")
    args = parser.parse_args()

    os.makedirs(args.dest, exist_ok=True)

    # Build task list: all 1-degree cells
    tasks = []
    for lat in range(-90, 90):
        for lon in range(-180, 180):
            tasks.append((lat, lon, args.dest))

    print("Downloading Copernicus GLO-30 DEM tiles")
    print(f"  Cells to check: {len(tasks):,}")
    print(f"  Threads: {args.threads}")
    print(f"  Destination: {args.dest}")
    print()

    cached = 0
    downloaded = 0
    ocean = 0
    failed = []
    total_bytes = 0
    start = time.time()

    with ThreadPoolExecutor(max_workers=args.threads) as pool:
        futures = {pool.submit(download_tile, t): t for t in tasks}
        done = 0
        for future in as_completed(futures):
            status, lat, lon, size, reason = future.result()
            done += 1
            if status == "cached":
                cached += 1
                total_bytes += size
            elif status == "downloaded":
                downloaded += 1
                total_bytes += size
            elif status == "ocean":
                ocean += 1
            else:
                failed.append((lat, lon, reason))

            if done % 500 == 0:
                elapsed = time.time() - start
                rate = done / elapsed if elapsed > 0 else 0
                remaining = (len(tasks) - done) / rate if rate > 0 else 0
                print(
                    f"\r  Progress: {done:,}/{len(tasks):,} "
                    f"({downloaded} new, {cached} cached, {ocean} ocean, {len(failed)} errors) "
                    f"[{total_bytes/1024/1024/1024:.1f} GB] "
                    f"~{remaining/60:.0f}m left",
                    end="", flush=True,
                )

    elapsed = time.time() - start
    print()
    print()
    print(f"Done in {elapsed/60:.1f} minutes")
    print(f"  Downloaded: {downloaded:,} tiles")
    print(f"  Cached:     {cached:,} tiles")
    print(f"  Ocean:      {ocean:,} tiles (404, no data)")
    print(f"  Errors:     {len(failed):,} tiles")
    print(f"  Total size: {total_bytes/1024/1024/1024:.1f} GB")
    if failed:
        print("Not downloaded (run this again to fetch only these):", file=sys.stderr)
        for lat, lon, reason in sorted(failed)[:10]:
            print(f"  {lat},{lon}: {reason}", file=sys.stderr)
        if len(failed) > 10:
            print(f"  ... and {len(failed) - 10:,} more", file=sys.stderr)
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
