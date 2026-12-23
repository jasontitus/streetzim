"""validate_zim's checks visit the folder they are about, not every entry (a
country-size map has 35 million, and a dozen checks scanned them all), and
say what they said."""
from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

pytest.importorskip("libzim")
from libzim.reader import Archive  # noqa: E402
from libzim.writer import Creator, Hint, Item, StringProvider  # noqa: E402

from cloud import validate_zim as V  # noqa: E402

FILLER = 3000
CFG = {"hasSatellite": True, "hasTerrain": True, "hasRouting": True, "hasOverturePlaces": True,
       "satelliteMaxZoom": 2, "terrainMaxZoom": 2, "bounds": [-10, -10, 10, 10]}
# check name -> what it takes besides the archive
CHECKS = {"_chk_fonts": (), "_chk_terrain_edge_stripe": (CFG,), "_chk_satellite_coverage": (CFG,),
          "_chk_vector_coverage": (), "_chk_overture_fields": (CFG,), "_chk_vector_tiles": (),
          "_chk_satellite": (CFG,), "_chk_terrain": (CFG,), "_chk_routing_kiwix_compat": (CFG,),
          "_chk_tile_corners": (), "_audit_tiles": ()}


class _Item(Item):
    def __init__(self, path, data):
        super().__init__()
        self._a = (path, data)

    def get_path(self): return self._a[0]
    def get_title(self): return ""
    def get_mimetype(self): return "application/octet-stream"
    def get_contentprovider(self): return StringProvider(self._a[1])
    def get_hints(self): return {Hint.FRONT_ARTICLE: False, Hint.COMPRESS: True}


@pytest.fixture(scope="module")
def zim(tmp_path_factory) -> Archive:
    path = tmp_path_factory.mktemp("walk") / "m.zim"
    with Creator(str(path)) as c:
        # what a big map has most of, before and after the folders checked
        for i in range(FILLER):
            c.add_item(_Item(f"aa/{i:05d}", b"x"))
            c.add_item(_Item(f"wikidata/{i:05d}", b"x"))
        for k in range(256):
            c.add_item(_Item(f"fonts/Sans/{k * 256}-{k * 256 + 255}.pbf", b"g"))
        c.add_item(_Item("map-config.json", json.dumps({**CFG, "language": "en"})))
        c.add_item(_Item("routing-data/graph-cells-index.bin", b"SZCI\x03\0\0\0"))
        c.add_item(_Item("routing-data/graph-cell-00000.bin", b"y"))
        c.add_item(_Item("search-data/aa.json", b'[{"t":"poi","ws":"u"}]'))
        for z in (0, 1, 2, 10):
            for kind, ext, n in (("satellite", "avif", 300), ("terrain", "webp", 600), ("tiles", "pbf", 99)):
                c.add_item(_Item(f"{kind}/{z}/0/0.{ext}", bytes(n)))
        c.add_redirection("tiles/14/0/0.pbf", "", "tiles/2/0/0.pbf", {Hint.FRONT_ARTICLE: False})
        c.add_redirection("satellite/0/0/zz", "", "aa/00000", {Hint.FRONT_ARTICLE: False})
        c.add_item(_Item("zz/last", b"x"))
    return Archive(str(path))


class _Counting:
    def __init__(self, arc):
        self._arc, self.visited = arc, 0

    def __getattr__(self, name):
        return getattr(self._arc, name)

    def _get_entry_by_id(self, i):
        self.visited += 1
        return self._arc._get_entry_by_id(i)


@pytest.mark.parametrize("name", CHECKS)
def test_a_check_visits_its_folder_not_the_map(zim, name):
    arc = _Counting(zim)
    getattr(V, name)(arc, *CHECKS[name])
    # The largest folder a check reads here is fonts/ (256), and a binary
    # search over 6,000 entries takes 13 looks.
    assert arc.visited < 1000, f"{name} visited {arc.visited} of {zim.entry_count} entries"


@pytest.mark.parametrize("prefix", ["aa/", "aa/00000", "zz/", "zz/last", "fonts/", "tiles/", "tiles/1/",
                                    "tiles/14/", "satellite/", "", "0/", "ab/", "zzz/", "routing-data/"])
def test_the_walk_finds_what_a_full_scan_finds(zim, prefix):
    """The first folder, the last, absent ones before, between and after, one
    holding only a redirect, "tiles/1/" beside "tiles/10/"."""
    full = [zim._get_entry_by_id(i) for i in range(zim.entry_count)]
    want = [e.path for e in full if not e.is_redirect and e.path.startswith(prefix)]
    assert [e.path for e in V._items_with_prefix(zim, prefix)] == want


def test_the_deepest_zoom_is_the_deepest_with_a_tile(zim):
    """z14 has only a redirect; 10 sorts between 1 and 2."""
    assert "z=10 " in V._chk_tile_corners(zim)[1]


def test_validate_reads_a_monolithic_graph_once(zim, monkeypatch):
    from types import SimpleNamespace

    from streetzim.routing import astar, reader
    loads = []

    def load(path):
        loads.append(path)
        return SimpleNamespace(num_nodes=5000, version=4)
    monkeypatch.setattr(reader, "load_from_zim", load)
    monkeypatch.setattr(astar, "find_route", lambda *a, **k: object())
    monkeypatch.setenv("STREETZIM_SKIP_ZIMCHECK", "1")

    class NoSpatial(_Counting):
        def get_entry_by_path(self, path):
            if path == "routing-data/graph-cells-index.bin":
                raise KeyError(path)
            return self._arc.get_entry_by_path(path)
    results: list = []
    V._populate_results(results, NoSpatial(zim), "m.zim", False)
    got = {r.name: r.status for r in results}
    assert got["routing_sample"] == got["routing"] == "pass"
    assert loads == ["m.zim"]


def test_the_graph_is_let_go_before_zimcheck_runs(zim, monkeypatch):
    """zimcheck is a process of its own: gigabytes of graph kept beside it
    can get it killed for want of memory."""
    import gc
    import weakref

    from streetzim.routing import astar, reader

    class Graph:
        num_nodes, version = 5000, 4
    graphs, alive = [], []

    def load(path):
        g = Graph()
        graphs.append(weakref.ref(g))
        return g

    def zimcheck(path):
        gc.collect()
        alive.append(sum(r() is not None for r in graphs))
        return "pass", ""
    monkeypatch.setattr(reader, "load_from_zim", load)
    monkeypatch.setattr(astar, "find_route", lambda *a, **k: object())
    monkeypatch.setattr(V, "_chk_zimcheck_external", zimcheck)
    monkeypatch.delenv("STREETZIM_SKIP_ZIMCHECK", raising=False)

    class NoSpatial(_Counting):
        def get_entry_by_path(self, path):
            if path == "routing-data/graph-cells-index.bin":
                raise KeyError(path)
            return self._arc.get_entry_by_path(path)
    V._populate_results([], NoSpatial(zim), "m.zim", False)
    assert (len(graphs), alive) == (1, [0])
