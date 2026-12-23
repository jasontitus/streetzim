"""The terrain steps of a build with a world DEM (--low-zoom-world-vrt), and
how the tiles and DEM cells are handed out. No network: synthetic cells."""
from __future__ import annotations

import argparse
import math
import os
import sys
import threading
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

rasterio = pytest.importorskip("rasterio")
mercantile = pytest.importorskip("mercantile")
np = pytest.importorskip("numpy")

import create_osm_zim as coz  # noqa: E402
from streetzim import terrain as T  # noqa: E402

BBOX = "5.97,50.1,6.03,50.13"         # a 1-degree cell edge (6E) runs through it
MAX_ZOOM = 10


def _raster(path, west, north, degrees, px, value):
    from rasterio.transform import from_origin
    with rasterio.open(path, "w", driver="GTiff", width=px, height=px * degrees[1] // degrees[0],
                       count=1, dtype="float32", crs="EPSG:4326",
                       transform=from_origin(west, north, degrees[0] / px, degrees[0] / px)) as ds:
        ds.write(np.full((px * degrees[1] // degrees[0], px), value, "float32"), 1)


@pytest.fixture
def production(tmp_path, monkeypatch):
    """The cells of BBOX + 1 degree on disk, a world DEM, and a tile folder
    that is not the default one (--terrain-dir, as the ops scripts pass it)."""
    monkeypatch.setattr(T, "CACHE_DIR", str(tmp_path / "cache"))
    monkeypatch.setattr(coz, "CACHE_DIR", str(tmp_path / "cache"))
    monkeypatch.setenv("GDAL_CACHEMAX", "64")
    world = tmp_path / "world.tif"
    _raster(world, -180, 90, (360, 180), 720, 200.0)
    plan = T.TerrainPlan(T.parse_bbox(BBOX), MAX_ZOOM, low_zoom_world_vrt=str(world))
    for lat, lon in plan.glo30_cells:
        _raster(T._glo30_path(T.dem_sources_dir(), lat, lon), lon, lat + 1, (1, 1), 60,
                400.0 + 100 * (lon % 2))
    dest = tmp_path / "tiles"

    def generate():
        T.generate_terrain_tiles(BBOX, str(dest), max_zoom=MAX_ZOOM,
                                 low_zoom_world_vrt=str(world))

    def verify():
        coz._verify_terrain(
            args=argparse.Namespace(low_zoom_world_vrt=str(world)), bbox_str=BBOX,
            include_terrain=True, terrain_dir=str(dest), terrain_max_zoom=MAX_ZOOM)

    return argparse.Namespace(plan=plan, dest=dest, generate=generate, verify=verify)


def _top(dest):
    """The top zoom's tile on the 6E cell edge."""
    for t in mercantile.tiles(*T.parse_bbox(BBOX), zooms=MAX_ZOOM):
        b = mercantile.bounds(t)
        if math.floor(b.west) != math.floor(b.east):
            return dest / str(MAX_ZOOM) / str(t.x) / f"{t.y}.webp"
    raise AssertionError("no tile on the cell edge")


def test_the_check_finds_its_dem_beside_another_tile_folder(production):
    # It looked for the cells under --terrain-dir, where they never are, and
    # left without a word: no repair, no blank-tile check.
    production.generate()
    tile = _top(production.dest)
    good = tile.read_bytes()
    tile.unlink()
    production.verify()
    assert tile.read_bytes() == good


def test_a_blank_tile_over_land_fails_beside_another_tile_folder(production):
    production.generate()
    tile = _top(production.dest)
    T.save_terrain_tile(np.zeros((256, 256)), str(production.dest), MAX_ZOOM,
                        int(tile.parent.name), int(tile.stem))
    with pytest.raises(RuntimeError, match="Terrain build unhealthy: 1 tiles"):
        production.verify()


def test_no_dem_to_check_against_is_said(production, capsys):
    production.generate()
    for p in Path(T.dem_sources_dir()).iterdir():
        p.unlink()
    capsys.readouterr()
    production.verify()
    assert "not checked" in capsys.readouterr().out


def test_cell_edge_tiles_are_made_again_once(production):
    # 462 of a region's 2,424 tiles were made again on every build.
    production.generate()
    tile = _top(production.dest)
    os.unlink(production.dest / production.plan.seams_marker_name)      # an old cache
    os.utime(tile, (1, 1))
    production.verify()
    assert tile.stat().st_mtime > 1                 # once, for an old seam
    os.utime(tile, (1, 1))
    production.verify()
    assert tile.stat().st_mtime == 1                # then never again
    tile.unlink()
    production.verify()                             # a missing one always is
    assert tile.is_file()


def _forget_dem(production, keep_lon=None):
    """The tiles are an old cache's; only the cells at `keep_lon` are here."""
    os.unlink(production.dest / production.plan.seams_marker_name)
    for lat, lon in production.plan.glo30_cells:
        if lon != keep_lon:
            os.unlink(T._glo30_path(T.dem_sources_dir(), lat, lon))


def test_a_good_tile_is_not_made_again_from_half_its_dem(production, capsys):
    # 93% of the tile became 0 m, the check read the same half and passed,
    # and the marker kept it so: in a cache that every region shares.
    production.generate()
    tile = _top(production.dest)
    good = tile.read_bytes()
    _forget_dem(production, keep_lon=5)
    capsys.readouterr()
    production.verify()
    assert tile.read_bytes() == good
    assert "lacks DEM cells" in capsys.readouterr().out
    assert not (production.dest / production.plan.seams_marker_name).exists()


def test_a_cell_known_to_be_sea_is_not_a_missing_one(production):
    production.generate()
    tile = _top(production.dest)
    _forget_dem(production, keep_lon=5)
    for lat, lon in production.plan.glo30_cells:
        if lon != 5:
            Path(T._glo30_path(T.dem_sources_dir(), lat, lon) + ".nodata").touch()
    os.utime(tile, (1, 1))
    production.verify()
    assert tile.stat().st_mtime > 1
    assert (production.dest / production.plan.seams_marker_name).exists()


def test_a_missing_tile_gets_the_dem_it_needs(production, monkeypatch):
    production.generate()
    tile = _top(production.dest)
    good = tile.read_bytes()
    _forget_dem(production, keep_lon=5)
    tile.unlink()
    asked = []

    def download(sources, path, stats, say=print):
        asked.append(os.path.basename(path))
        lat, lon = next(c for c in production.plan.glo30_cells
                        if T._glo30_path(T.dem_sources_dir(), *c) == path)
        _raster(path, lon, lat + 1, (1, 1), 60, 400.0 + 100 * (lon % 2))
        return "ok"

    monkeypatch.setattr(T, "_download_dem", download)
    production.verify()
    assert tile.read_bytes() == good and asked == ["dem_N50_E006.tif"]
    # And when it cannot be had, no tile of 0 m is left behind.
    tile.unlink()
    os.unlink(T._glo30_path(T.dem_sources_dir(), 50, 6))
    monkeypatch.setattr(T, "_download_dem", lambda *a, **kw: "failed")
    with pytest.raises(T.DemDownloadError, match="dem_N50_E006"):
        production.verify()
    assert not tile.exists()


def test_tiles_just_made_have_no_old_seams(production):
    production.generate()
    tile = _top(production.dest)
    os.utime(tile, (1, 1))
    production.verify()
    assert tile.stat().st_mtime == 1


def test_an_old_tile_in_the_cache_keeps_the_seam_check(production):
    t = _top(production.dest)
    t.parent.mkdir(parents=True)
    t.write_bytes(b"x" * 300)
    production.generate()
    assert not (production.dest / production.plan.seams_marker_name).exists()


def test_a_small_zoom_is_shared_out(production, monkeypatch):
    # z10 of a region, 208 tiles, was one chunk of 256: one worker of four.
    monkeypatch.setattr(T, "build_cpus", lambda: 4)
    chunks = {}

    class Pool:
        def __init__(self, workers):
            self.workers = workers

        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

        def imap_unordered(self, fn, items, chunksize=1):
            items = list(items)
            chunks[items[0][3]] = (self.workers, len(items), chunksize)
            return iter(items)

    monkeypatch.setattr(T, "WorkerPool", Pool)
    monkeypatch.setattr(T, "plan_vrts", lambda plan, dem_dir, stats=None: ("g", None))
    T.generate_terrain_tiles("4,49,8,52", str(production.dest), max_zoom=11, min_zoom=8)
    for z in (9, 10, 11):
        workers, tiles, chunk = chunks[z]
        assert workers == 4 and tiles > 40
        assert chunk <= 64 and math.ceil(tiles / chunk) >= 16 - 2, (z, tiles, chunk)


# ------------------------------------------------------- the DEM downloads


def _plan(cells):
    return argparse.Namespace(fresh=True, glo30_cells=cells, low_cells=[])


def test_dem_cells_come_in_together_and_keep_their_order(tmp_path, monkeypatch):
    # One at a time, 384 cells of France took its whole download budget.
    meet = threading.Barrier(3, timeout=10)

    def resolve(path, sources, stats):
        meet.wait()                       # three downloads must be running
        return None if "E003" in path else path

    monkeypatch.setattr(T, "_resolve_cell", resolve)
    cells = [(50, 5), (49, 2), (48, 3), (47, 9), (46, 1), (45, 0)]
    glo30, low = T.fetch_plan_dems(_plan(cells), str(tmp_path))
    assert glo30 == [T._glo30_path(str(tmp_path), *c) for c in cells if c != (48, 3)]
    assert low == []


def test_the_first_failed_cell_stops_the_other_downloads(tmp_path, monkeypatch):
    begun, told = [], []

    def resolve(path, sources, stats):
        begun.append(path)
        if path.endswith("E000.tif"):
            return "failed"
        told.append(stats.stop.wait(5))      # in a thread nobody asks for it
        return "failed"

    monkeypatch.setattr(T, "_resolve_cell", resolve)
    with pytest.raises(T.DemDownloadError, match=r"dem_N00_E000\.tif could not"):
        T.fetch_plan_dems(_plan([(0, lon) for lon in range(100)]), str(tmp_path))
    assert len(begun) <= T.DEM_DOWNLOADS + 1
    assert told and all(told), "the others were not told to stop"


def test_a_stopped_download_leaves_nothing(tmp_path, monkeypatch):
    stats = T._DemStats()

    class Body:
        def __init__(self):
            self.headers = {}

        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

        def read(self, n):
            stats.stop.set()              # another cell fails meanwhile
            return b"II*\x00" + b"x" * 100

    monkeypatch.setattr(T.urllib.request, "urlopen", lambda *a, **kw: Body())
    assert T._download_dem([("https://example.org/c", "GLO-30")],
                           str(tmp_path / "c.tif"), stats) == "failed"
    assert list(tmp_path.iterdir()) == []
