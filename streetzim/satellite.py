"""Sentinel-2 cloudless satellite tiles (moved from create_osm_zim.py, which
re-exports these names)."""
import glob
import os
import random
import threading
import time
import urllib.error
import urllib.request

# The builder's flushing, phase-timing print (see streetzim/common.py).
from streetzim.common import (
    print,
    CACHE_DIR,
    parse_bbox,
)
from streetzim import satellite_sources
from streetzim.cpus import build_cpus


# The encoder's quality where --satellite-quality does not say.
DEFAULT_QUALITY = {"avif": 40, "webp": 65}

# Has the source gone away? Asked when this many tiles in a row did not come,
# and this many seconds passed since the first of them. A tile has four tries
# over 7 s of pauses, and up to 32 threads fail together, so a count alone
# would end a build of hours for a blip; without the count, two unlucky tiles
# would. Behind a dead route every tile takes two minutes to fail, and a
# country has 100,000. The tiles may be missing for a reason of their own (a
# rerun asks only for those that never come), so the answer is z0/0/0, which
# every source has: only when that does not come either has it gone.
OUTAGE_TILES = 10
OUTAGE_S = 120.0
PROBE_PAUSE_S = 3.0


class SatelliteSourceError(RuntimeError):
    """The imagery could not be fetched; the message says how to build without."""


# Set to 1: a source that is gone leaves holes and a warning. For a cache that
# is complete but for tiles the source never had, and no network.
HOLES_ENV = "STREETZIM_ALLOW_SATELLITE_HOLES"


def _source_failure(what):
    return SatelliteSourceError(
        f"Satellite: {what}. The tiles fetched so far are kept: run the build "
        "again when the source can be reached, or build without --satellite "
        "(on Zimfarm, set \"satellite\" to \"off\"). To take the holes, set "
        f"{HOLES_ENV}=1")


class _SourceState:
    """How the source is answering, over all threads of one download."""

    def __init__(self, stop, probe):
        self.stop = stop                    # set: every thread gives up
        self.failed = set()                 # (z, x, y) that failed all their tries
        self.absent = set()                 # those the source says it does not have
        self._probe = probe                 # asks for z0/0/0: None, or what is wrong
        self._alive = 0                     # tiles, or probes, that came
        self._outage = ""                   # why this download stopped itself
        self._row = 0                       # tiles without one that came,
        self._since = 0.0                   # and when the first of them was
        self._probing = False
        self._holes_ok = os.environ.get(HOLES_ENV) == "1"
        self._lock = threading.Lock()

    def answered(self, tile):
        with self._lock:
            self._row = 0
            self._alive += 1
            self.failed.discard(tile)
            self.absent.discard(tile)

    def is_missing(self, tile):
        return tile in self.failed or tile in self.absent

    def missed(self, tile, why, *, absent=False):
        """`tile` did not come. Raises when the source is gone."""
        with self._lock:
            self.failed.discard(tile)
            self.absent.discard(tile)
            (self.absent if absent else self.failed).add(tile)
            now = time.monotonic()
            if not self._row:
                self._since = now
            self._row += 1
            silent = now - self._since
            if (self._row < OUTAGE_TILES or silent < OUTAGE_S or self._probing
                    or self._holes_ok or self.stop.is_set()):
                return
            self._probing = True
            alive = self._alive
        # Without the lock: the other threads go on meanwhile.
        wrong = self._probe()
        with self._lock:
            self._probing = False
            if wrong is None:
                self._alive += 1
            if self._alive != alive:
                self._row = 0                    # and OUTAGE_S before asking again
                return
            if self.stop.is_set():
                return
            self._outage = (f"no tile came in for {silent:.0f} s, {self._row} in a row "
                            f"(the last: {why}), and not even z0/0/0 comes ({wrong})")
            self.stop.set()
        raise _source_failure(self._outage)

    def finish(self):
        """All tiles were asked for. Raises when that ended within an outage
        too short for `missed`. True when the source was seen to be up."""
        if not self._row:
            return self._alive > 0
        wrong = self._probe()
        if wrong is not None and (self._row < OUTAGE_TILES or self._holes_ok):
            return False
        if wrong is not None:
            raise _source_failure("the last tiles asked for did not come, nor does "
                                  f"z0/0/0 ({wrong})")
        return True

    def check(self):
        # Whichever thread is heard first says why.
        if self.stop.is_set():
            raise _source_failure(self._outage or "the download was stopped")


def satellite_cache_dirs(source=satellite_sources.BUILDER_DEFAULT,
                         sat_format="avif", tile_size=256, quality=None):
    """(JPEG source cache, encoded-tile cache) for a satellite source.

    The 2021 mosaic keeps the cache names every existing cache uses
    (satellite_cache_sources/, satellite_cache_<fmt>_<size>/). Any other
    source gets its own satellite_<source>/ folder, so one year's tiles are
    never reused for another. So does a `quality` other than the format's
    default (…_q60): a cached tile does not say how it was encoded."""
    encoded = f"{sat_format}_{tile_size}"
    if quality is not None and quality != DEFAULT_QUALITY.get(sat_format):
        encoded += f"_q{quality}"
    if source == satellite_sources.BUILDER_DEFAULT:
        return (os.path.join(CACHE_DIR, "satellite_cache_sources"),
                os.path.join(CACHE_DIR, f"satellite_cache_{encoded}"))
    satellite_sources.get(source)
    root = os.path.join(CACHE_DIR, f"satellite_{source}")
    return (os.path.join(root, "sources"),
            os.path.join(root, encoded))


def _bounded_tile_results(pool, process_fn, coordinates, max_pending):
    """Consume coordinates lazily, holding at most max_pending futures.

    A continent has millions of tiles. Eagerly submitting them retains
    their coordinate tuples and Future objects until the zoom finishes.
    Refill only as results are consumed, including when a worker fails.
    """
    from concurrent.futures import FIRST_COMPLETED, wait
    from itertools import islice

    coordinates = iter(coordinates)
    pending = set()
    try:
        pending.update(pool.submit(process_fn, *coords)
                       for coords in islice(coordinates, max_pending))
        while pending:
            done, pending = wait(pending, return_when=FIRST_COMPLETED)
            for future in done:
                yield future.result()
            pending.update(pool.submit(process_fn, *coords)
                           for coords in islice(coordinates, len(done)))
    finally:
        for future in pending:
            future.cancel()


def download_satellite_tiles(bbox_str, dest_dir, max_zoom=14, webp_quality=65,
                              sat_format="webp", sat_quality=None, tile_size=256,
                              source=satellite_sources.BUILDER_DEFAULT, stop=None):
    """Download Sentinel-2 Cloudless satellite tiles for a bounding box.

    ``source`` is a key of streetzim.satellite_sources.SOURCES (which EOX
    mosaic, hence which licence); dest_dir should be that source's cache
    (satellite_cache_dirs).

    Downloads JPEG tiles from the EOX Sentinel-2 Cloudless WMTS service,
    converts them to the specified format, and stores them as
    {dest_dir}/{z}/{x}/{y}.{ext}.

    When tile_size=512, four 256px source tiles are stitched into one 512px
    tile, halving the tile count and improving compression.

    Supported formats: "webp", "avif".

    Returns the number of output tiles produced. A tile the source does not
    have (404), or that fails four tries, now and again at the end, is left out.
    Raises SatelliteSourceError when the source has gone (OUTAGE_TILES), when
    there is no tile at all (every source has z0/0/0), and soon after `stop`
    (a threading.Event) is set.

    An area across the antimeridian is downloaded one side at a time.
    """
    from streetzim import area
    if area.crosses(parse_bbox(bbox_str)):
        return sum(download_satellite_tiles(
            area.to_str(part), dest_dir, max_zoom=max_zoom, webp_quality=webp_quality,
            sat_format=sat_format, sat_quality=sat_quality, tile_size=tile_size,
            source=source, stop=stop) or 0
            for part in area.split(parse_bbox(bbox_str)))
    import io
    import math
    from concurrent.futures import ThreadPoolExecutor

    from PIL import Image

    if sat_format == "avif":
        # Use the requested codec or fail before creating/downloading tiles.
        from PIL import features
        if not features.check("avif"):
            try:
                import pillow_avif  # noqa: F401 — registers AVIF codec with Pillow
            except ImportError:
                raise RuntimeError(
                    "AVIF satellite encoding is unavailable. Install Pillow with AVIF "
                    "support or pillow-avif-plugin; with create_osm_zim.py you can "
                    "select --satellite-format webp.") from None

    quality = sat_quality if sat_quality is not None else webp_quality
    ext = sat_format  # "webp" or "avif"

    bbox = parse_bbox(bbox_str)
    minlon, minlat, maxlon, maxlat = bbox

    os.makedirs(dest_dir, exist_ok=True)
    # Shared source cache for original JPEG tiles (download once, encode to
    # any format), one per satellite source.
    tile_url = satellite_sources.get(source).tile_url
    source_cache_dir = satellite_cache_dirs(source)[0]
    cache_trouble = []                      # the first OSError of a write to it
    os.makedirs(source_cache_dir, exist_ok=True)
    total_downloaded = 0
    total_skipped = 0
    total_missing = 0
    stop = stop if stop is not None else threading.Event()

    def _probe_source():
        """None when the source gives z0/0/0, else what is wrong."""
        for attempt in range(3):
            if attempt and stop.wait(PROBE_PAUSE_S * attempt):
                break
            try:
                _decode_source_image(io.BytesIO(_request(0, 0, 0)))
                return None
            except Exception as e:
                wrong = e
        return wrong

    state = _SourceState(stop, _probe_source)
    known = set()                       # absent now as in an earlier build
    again = []                          # output tiles to ask for once more
    total_bytes_jpeg = 0
    total_bytes_out = 0

    # Collect existing format caches of the same source for transcoding
    # fallback. Only caches holding 256 px tiles qualify: the source tiles
    # stitched below are 256 px, and a 512 px cache tile
    # (satellite_cache_avif_512) pasted at (dx*256, dy*256) overflowed the
    # canvas and overwrote its neighbouring quadrants.
    _format_caches = []
    if source == satellite_sources.BUILDER_DEFAULT:
        for d in sorted(glob.glob(os.path.join(CACHE_DIR, "satellite_cache_*_*"))):
            if os.path.isdir(d) and d != dest_dir and d != source_cache_dir:
                # Dir name: satellite_cache_<ext>_<size>
                parts = os.path.basename(d).replace("satellite_cache_", "").split("_")
                if len(parts) == 2 and parts[1] == "256":
                    _format_caches.append((d, parts[0]))
        # Also check the legacy satellite_cache/ (256 px WebP tiles)
        legacy_cache = os.path.join(CACHE_DIR, "satellite_cache")
        if os.path.isdir(legacy_cache) and legacy_cache != dest_dir:
            _format_caches.append((legacy_cache, "webp"))
    else:
        root = os.path.dirname(source_cache_dir)
        for d in sorted(glob.glob(os.path.join(root, "*_256"))):
            if os.path.isdir(d) and d != dest_dir:
                _format_caches.append((d, os.path.basename(d).split("_")[0]))
    if quality != DEFAULT_QUALITY[sat_format]:
        # Asked for by name: not from a tile already encoded at the default.
        _format_caches = []

    def _decode_source_image(data):
        # Image.open only parses the header. Loading inside the context
        # detects truncated JPEGs now and returns pixels detached from the
        # file, so encoding cannot fail later on a closed/corrupt source.
        with Image.open(data) as image:
            if image.size != (256, 256):
                raise OSError(f"satellite source has unexpected size {image.size}")
            image.load()
            return image.copy()

    def _request(z, x, y):
        req = urllib.request.Request(tile_url.format(z=z, x=x, y=y),
                                     headers={"User-Agent": "streetzim/1.0"})
        with urllib.request.urlopen(req, timeout=30) as resp:
            return resp.read()

    def _fetch_source_tile(z, x, y):
        """Get a single 256px tile, using source cache if available.
        Returns (PIL.Image or None, jpeg_bytes_len). Checks: JPEG source
        cache → existing format caches (transcode) → network download.
        A transcoded tile reports 0 bytes (nothing was downloaded); the
        caller must test the image, not the byte count, for presence."""
        # Check JPEG source cache first
        cache_path = os.path.join(source_cache_dir, str(z), str(x), f"{y}.jpg")
        if os.path.exists(cache_path) and os.path.getsize(cache_path) > 0:
            try:
                image = _decode_source_image(cache_path)
                return image, os.path.getsize(cache_path)
            except (OSError, ValueError):
                # A bad source must be refetched, rather than fail later in
                # _save_image while repeatedly masquerading as a cache hit.
                try:
                    os.unlink(cache_path)
                except OSError:
                    pass

        # Check existing format caches (transcode from WebP/AVIF rather than re-download)
        for cache_dir, cache_ext in _format_caches:
            cached = os.path.join(cache_dir, str(z), str(x), f"{y}.{cache_ext}")
            if os.path.exists(cached) and os.path.getsize(cached) > 0:
                try:
                    return _decode_source_image(cached), 0
                except (OSError, ValueError):
                    pass

        # Download from network
        tile = (z, x, y)
        absent_path = os.path.join(source_cache_dir, str(z), str(x), f"{y}.absent")
        known_absent = os.path.exists(absent_path)
        for attempt in range(4):
            state.check()
            try:
                jpg_data = _request(z, x, y)
                if not jpg_data:
                    state.missed(tile, "an empty answer", absent=True)
                    return None, 0
                image = _decode_source_image(io.BytesIO(jpg_data))
                # Only after decoding the complete body.
                _keep_source(jpg_data, cache_path)
                if known_absent:
                    try:
                        os.unlink(absent_path)
                    except OSError:
                        pass
                state.answered(tile)
                return image, len(jpg_data)
            except SatelliteSourceError:
                raise
            except Exception as e:
                if known_absent:
                    # As in the build that found it so: nothing is lost, and a
                    # build without network need not wait for it.
                    known.add(tile)
                    return None, 0
                if isinstance(e, urllib.error.HTTPError) and e.code in (404, 410):
                    state.missed(tile, e, absent=True)
                    return None, 0
                # Any other status too: a 403 can be a rate limiter's, and
                # the pauses are what lets it pass.
                if attempt < 3:
                    time.sleep(2 ** attempt)
                else:
                    print(f"\n    Warning: failed to download z{z}/{x}/{y}: {e}")
                    state.missed(tile, e)
        return None, 0

    def _keep_source(jpg_data, cache_path):
        """Save a downloaded tile in the source cache. One that cannot be
        written (full, read-only) is no failed download: the tile is used."""
        # Atomic: a killed write must not leave a truncated .jpg that
        # every later build reuses (same rule as terrain and DEM).
        tmp = f"{cache_path}.{os.getpid()}-{threading.get_ident()}.tmp"
        try:
            os.makedirs(os.path.dirname(cache_path), exist_ok=True)
            try:
                with open(tmp, 'wb') as f:
                    f.write(jpg_data)
                os.replace(tmp, cache_path)
            finally:
                if os.path.exists(tmp):
                    os.unlink(tmp)
        except OSError as e:
            if not cache_trouble:
                cache_trouble.append(e)
                print(f"\n    Warning: cannot keep source tiles in {source_cache_dir} ({e}): "
                      "the next build downloads them again", flush=True)

    def _remember_absent():
        """Mark the tiles the source does not have, once they were asked for
        again and it was seen to be up."""
        for z, x, y in state.absent:
            path = os.path.join(source_cache_dir, str(z), str(x), f"{y}.absent")
            try:
                os.makedirs(os.path.dirname(path), exist_ok=True)
                with open(path, "wb"):
                    pass
            except OSError as e:
                print(f"    Warning: cannot note the tiles the source does not have: {e}")
                return

    def _save_image(img, path):
        """Save image in the configured format. Returns output file size.

        Written to a temp file and renamed into place. Pillow opens the target
        path before encoding and only removes it if the encoder raises, so a
        build killed mid-encode left a 0-byte tile at the final path. The
        downloader retries 0-byte files only up to --satellite-download-zoom, so
        anything above that stayed broken for good — australia-nz's two empty
        z14 tiles from 2026-04-13 failed the validator five months later.
        """
        tmp = f"{path}.{os.getpid()}-{threading.get_ident()}.tmp"
        try:
            if sat_format == "avif":
                img.save(tmp, "AVIF", quality=quality, speed=6)
            else:
                img.save(tmp, "WEBP", quality=quality)
            os.replace(tmp, path)
        finally:
            if os.path.exists(tmp):
                os.unlink(tmp)
        return os.path.getsize(path)

    def _process_tile_256(z, x, y):
        """Download and convert a single 256px tile. Returns (downloaded, jpeg_bytes, out_bytes)."""
        state.check()
        tile_dir = os.path.join(dest_dir, str(z), str(x))
        tile_path = os.path.join(tile_dir, f"{y}.{ext}")

        if os.path.exists(tile_path) and os.path.getsize(tile_path) > 0:
            return (False, 0, 0)

        os.makedirs(tile_dir, exist_ok=True)
        img, jpeg_size = _fetch_source_tile(z, x, y)
        if img is None:
            if state.is_missing((z, x, y)):
                again.append((_process_tile_256, z, x, y))
            return (None, 0, 0)
        out_size = _save_image(img, tile_path)
        return (True, jpeg_size, out_size)

    def _process_tile_512(z, x0, y0):
        """Download four 256px source tiles at z+1 and stitch into one 512px tile.

        The output tile is stored at coordinates (z, x0, y0) but contains the
        pixel data of source tiles (z+1, x0*2..x0*2+1, y0*2..y0*2+1).

        Returns (downloaded, jpeg_bytes, out_bytes).
        """
        state.check()
        tile_dir = os.path.join(dest_dir, str(z), str(x0))
        tile_path = os.path.join(tile_dir, f"{y0}.{ext}")

        if os.path.exists(tile_path) and os.path.getsize(tile_path) > 0:
            return (False, 0, 0)

        os.makedirs(tile_dir, exist_ok=True)

        # Fetch 4 source tiles from one zoom level deeper
        sz = z + 1
        sx0, sy0 = x0 * 2, y0 * 2
        stitched = Image.new("RGB", (512, 512))
        total_jpeg = 0
        found = 0
        for dy in range(2):
            for dx in range(2):
                img, jpeg_size = _fetch_source_tile(sz, sx0 + dx, sy0 + dy)
                total_jpeg += jpeg_size
                if img is not None:
                    stitched.paste(img, (dx * 256, dy * 256))
                    found += 1

        # Presence, not byte count: four transcoded quadrants report 0
        # bytes and used to make this tile "not written". And a tile
        # with any missing quadrant must not be written either — it was
        # cached permanently with black squares.
        if found < 4:
            if any(state.is_missing((sz, sx0 + dx, sy0 + dy)) for dy in range(2) for dx in range(2)):
                again.append((_process_tile_512, z, x0, y0))
            return (None, 0, 0)   # None = incomplete (not cached, not written)

        out_size = _save_image(stitched, tile_path)
        return (True, total_jpeg, out_size)

    # The threads mostly wait on the network: several per core of the
    # build's budget (not the machine's: a container sees every core).
    max_workers = min(32, build_cpus() * 4)

    if tile_size == 512:
        print(f"    Mode: 512px tiles ({sat_format} q{quality})")
        print("    Stitching 4x source 256px tiles per output tile")
    else:
        print(f"    Mode: 256px tiles ({sat_format} q{quality})")

    for z in range(0, max_zoom + 1):
        # Calculate tile range at this zoom level
        if tile_size == 512:
            # For 512px tiles, we need source tiles at z+1 but store at z.
            # The output tile grid at zoom z covers the same area as the
            # 256px grid at zoom z, but each tile has 4x the source pixels.
            src_z = z + 1
            n = 2 ** src_z
        else:
            n = 2 ** z

        x_min = int(n * (minlon + 180) / 360)
        x_max = int(n * (maxlon + 180) / 360)
        # Web Mercator ends at +-85.0511: past it the formula has no answer.
        lat_rad_min = math.radians(max(-85.0511, min(85.0511, minlat)))
        lat_rad_max = math.radians(max(-85.0511, min(85.0511, maxlat)))
        y_max = int(n * (1 - math.log(math.tan(lat_rad_min) + 1 / math.cos(lat_rad_min)) / math.pi) / 2)
        y_min = int(n * (1 - math.log(math.tan(lat_rad_max) + 1 / math.cos(lat_rad_max)) / math.pi) / 2)

        x_min = max(0, x_min)
        x_max = min(n - 1, x_max)
        y_min = max(0, y_min)
        y_max = min(n - 1, y_max)

        if tile_size == 512:
            # Convert source tile range to output tile range (halve coordinates)
            out_x_min = x_min // 2
            out_x_max = x_max // 2
            out_y_min = y_min // 2
            out_y_max = y_max // 2
            tile_count = (out_x_max - out_x_min + 1) * (out_y_max - out_y_min + 1)
            print(f"    z{z}: {tile_count} tiles ({out_x_max - out_x_min + 1}x{out_y_max - out_y_min + 1}) [512px, src z{src_z}]")
            process_fn = _process_tile_512
            tile_coords = ((z, x, y) for x in range(out_x_min, out_x_max + 1)
                           for y in range(out_y_min, out_y_max + 1))
        else:
            tile_count = (x_max - x_min + 1) * (y_max - y_min + 1)
            print(f"    z{z}: {tile_count} tiles ({x_max - x_min + 1}x{y_max - y_min + 1})")
            process_fn = _process_tile_256
            tile_coords = ((z, x, y) for x in range(x_min, x_max + 1)
                           for y in range(y_min, y_max + 1))

        completed = 0
        with ThreadPoolExecutor(max_workers=max_workers) as pool:
            for downloaded, jpeg_bytes, out_bytes in _bounded_tile_results(
                    pool, process_fn, tile_coords, max_workers * 2):
                if downloaded:
                    total_downloaded += 1
                    total_bytes_jpeg += jpeg_bytes
                    total_bytes_out += out_bytes
                elif downloaded is None:
                    total_missing += 1
                else:
                    total_skipped += 1
                completed += 1
                if completed % 500 == 0:
                    print(f"\r    Processed {total_downloaded} tiles ({total_skipped} cached)...", end="", flush=True)

    if again:
        # What a rate limit or a short outage cost (a server can say 404 to
        # everything for a minute). In random order: those that never come lie
        # together, and a batch of them ends this and stands for the rest.
        todo, batch = list(again), max_workers * 2
        random.Random(0).shuffle(todo)
        print(f"\n    Asking once more for {len(todo)} tiles that did not come...")
        for i in range(0, len(todo), batch):
            with ThreadPoolExecutor(max_workers=max_workers) as pool:
                got = [res for res in pool.map(lambda job: job[0](*job[1:]), todo[i:i + batch]) if res[0]]
            if not got:
                break
            total_downloaded += len(got)
            total_missing -= len(got)
            total_bytes_jpeg += sum(res[1] for res in got)
            total_bytes_out += sum(res[2] for res in got)

    print(f"\r    Produced {total_downloaded} satellite tiles ({total_skipped} cached)")
    if total_missing:
        # A tile with a missing source is neither written nor cached, so
        # it is a hole in the imagery (re-fetched next run). Say so instead
        # of folding it into "cached".
        print(f"    WARNING: {total_missing} satellite tiles skipped (holes in imagery): "
              f"{len(state.failed)} source tiles failed to download, "
              f"{len(state.absent) + len(known)} are not at the source", flush=True)
        if not total_downloaded + total_skipped:
            raise _source_failure("no tile could be fetched, not even z0/0/0, which every "
                                  "source has")
        if state.finish():
            _remember_absent()
    if total_bytes_jpeg > 0:
        saved_mb = (total_bytes_jpeg - total_bytes_out) / (1024 * 1024)
        ratio = (1 - total_bytes_out / total_bytes_jpeg) * 100
        print(f"    {sat_format.upper()} compression saved {saved_mb:.1f} MB ({ratio:.0f}% vs JPEG source)")
    return total_downloaded + total_skipped
