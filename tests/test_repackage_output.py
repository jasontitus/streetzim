"""repackage_zim.py's output: published only when complete, and keeping what
the source says of itself (its metadata, its full-text index)."""
from __future__ import annotations

import json
import sys
import tempfile
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

pytest.importorskip("libzim")
from libzim.reader import Archive  # noqa: E402
from libzim.search import Query, Searcher  # noqa: E402
from libzim.suggestion import SuggestionSearcher  # noqa: E402
from libzim.writer import Creator, Hint, Item, StringProvider  # noqa: E402

METADATA = {"Title": "t", "Description": "d", "Language": "eng", "Creator": "c", "Publisher": "p",
            "Date": "2026-01-01", "Name": "n"}
NOTICE = "Satellite: non-commercial use only"


class _Item(Item):
    def __init__(self, path, title, mime, data, front=False):
        super().__init__()
        self._a = (path, title, mime, data, front)

    def get_path(self): return self._a[0]
    def get_title(self): return self._a[1]
    def get_mimetype(self): return self._a[2]
    def get_contentprovider(self): return StringProvider(self._a[3])
    def get_hints(self): return {Hint.FRONT_ARTICLE: self._a[4], Hint.COMPRESS: True}


def _source(path: Path, *, indexed=True, language="en", iso="eng", page="<p>Hut</p>", config=None,
            **metadata) -> Path:
    with Creator(str(path)).config_indexing(indexed, language) as c:
        for k, v in {**METADATA, "Language": iso, **metadata}.items():
            c.add_metadata(k, v)
        c.add_item(_Item("index.html", "Map", "text/html", "<p>zebratoolbar</p>", front=True))
        c.add_item(_Item("places.html", "Find", "text/html", "<p>zebratoolbar</p>"))
        c.add_item(_Item("search/x.html", "Hut", "text/html", f"<html><body>{page}</body></html>", front=True))
        c.add_item(_Item("map-config.json", "", "application/json", json.dumps(config or {})))
        c.set_mainpath("index.html")
    return path


def _hits(zim: Path, word: str) -> list[str]:
    return list(Searcher(Archive(str(zim))).search(Query().set_query(word)).getResults(0, 9))


def _names(folder: Path) -> list[str]:
    return sorted(p.name for p in folder.iterdir())


@pytest.mark.parametrize("existing", [False, True])
def test_a_refused_repackage_leaves_the_destination_alone(tmp_path, monkeypatch, existing):
    """The source has no graph to convert: refused inside libzim's `with`,
    which finalizes the archive all the same."""
    from cloud.repackage_zim import repackage
    spill = tmp_path / "temp"
    spill.mkdir()
    monkeypatch.setattr(tempfile, "tempdir", str(spill))
    out = tmp_path / "out"
    out.mkdir()
    src, dst = _source(tmp_path / "src.zim"), out / "dst.zim"
    if existing:
        dst.write_bytes(b"an earlier good map")
    with pytest.raises(SystemExit, match=r"no routing-data/graph\.bin"):
        repackage(str(src), str(dst), spatial_chunk_scale=10)
    assert _names(out) == (["dst.zim"] if existing else [])
    if existing:
        assert dst.read_bytes() == b"an earlier good map"
    assert _names(spill) == []           # nor gigabytes of spilled graph


def test_a_repackage_may_replace_its_source(tmp_path):
    from cloud.repackage_zim import repackage
    src = _source(tmp_path / "map.zim")
    assert repackage(str(src), str(src), swap_viewer=False) == 0
    arc = Archive(str(src))
    assert arc.check() and arc.has_entry_by_path("search/x.html") and arc.has_main_entry
    assert _names(tmp_path) == ["map.zim"]


def test_every_metadata_key_is_kept(tmp_path):
    from cloud.repackage_zim import repackage
    src, dst = _source(tmp_path / "src.zim", LongDescription=NOTICE, Source="osm"), tmp_path / "dst.zim"
    repackage(str(src), str(dst), swap_viewer=False)
    a, b = Archive(str(src)), Archive(str(dst))
    assert set(b.metadata_keys) == set(a.metadata_keys)
    assert b.get_metadata("LongDescription").decode() == NOTICE
    differ = {k for k in a.metadata_keys if a.get_metadata(k) != b.get_metadata(k)}
    assert differ <= {"Date", "Counter"} and "Date" in differ


def _png(side: int) -> bytes:
    import struct
    import zlib

    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", side, side, 8, 0, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress((b"\0" * (side + 1)) * side)) + chunk(b"IEND", b""))


def test_every_illustration_and_binary_metadata_is_kept(tmp_path):
    from cloud.repackage_zim import repackage
    src, dst = tmp_path / "src.zim", tmp_path / "dst.zim"
    binary = {"X-Thumb": (b"\xff\xd8\xff\xe0\x00jpeg", "image/jpeg"), "X-Text": ("Zürich".encode("latin-1"), "text/plain")}
    with Creator(str(src)).config_indexing(False, "en") as c:
        for k, v in METADATA.items():
            c.add_metadata(k, v)
        c.add_metadata("Illustration_48x48@1", _png(48), "text/plain")     # as an older rewrite stamped it
        c.add_metadata("Illustration_96x96@2", _png(96), "image/png")
        c.add_illustration(128, _png(128))
        for k, (v, mime) in binary.items():
            c.add_metadata(k, v, mime)
        c.add_item(_Item("index.html", "Map", "text/html", "<p>x</p>", front=True))
        c.add_item(_Item("map-config.json", "", "application/json", "{}"))
        c.set_mainpath("index.html")
    repackage(str(src), str(dst), swap_viewer=False)
    a, b = Archive(str(src)), Archive(str(dst))
    assert set(b.metadata_keys) == set(a.metadata_keys)
    for k in set(a.metadata_keys) - {"Date", "Counter"}:
        assert bytes(b.get_metadata(k)) == bytes(a.get_metadata(k)), k
    for side, key in ((48, "Illustration_48x48@1"), (96, "Illustration_96x96@2"), (128, "Illustration_128x128@1")):
        assert (b.get_metadata_item(key).mimetype, bytes(b.get_metadata(key))) == ("image/png", _png(side))
    assert b.get_metadata_item("X-Thumb").mimetype == "image/jpeg"
    assert b.has_illustration(48)


def test_a_folder_is_refused_before_any_work(tmp_path):
    from cloud.repackage_zim import repackage
    src, out = _source(tmp_path / "src.zim"), tmp_path / "out"
    out.mkdir()
    with pytest.raises(SystemExit, match="is a folder"):
        repackage(str(src), str(out), swap_viewer=False)
    assert _names(tmp_path) == ["out", "src.zim"]


def test_a_finished_zim_that_cannot_be_renamed_is_kept(tmp_path, monkeypatch):
    """Hours of work: only the rename failed (a read-only or busy DST)."""
    from cloud import repackage_zim as R
    src, dst = _source(tmp_path / "src.zim"), tmp_path / "dst.zim"
    dst.write_bytes(b"an earlier good map")
    real = R.os.replace

    def replace(a, b, **kw):
        if str(b) == str(dst):
            raise PermissionError(13, "Permission denied")
        return real(a, b, **kw)
    monkeypatch.setattr(R.os, "replace", replace)
    with pytest.raises(SystemExit) as e:
        R.repackage(str(src), str(dst), swap_viewer=False)
    kept = str(dst) + R.STAGE_SUFFIX
    assert kept in str(e.value) and "Permission denied" in str(e.value)
    assert Archive(kept).check() and dst.read_bytes() == b"an earlier good map"


@pytest.mark.parametrize("swap_viewer", [False, True])
def test_the_apps_pages_stay_out_of_full_text(tmp_path, swap_viewer):
    from cloud.repackage_zim import repackage
    src, dst = _source(tmp_path / "src.zim"), tmp_path / "dst.zim"
    repackage(str(src), str(dst), swap_viewer=swap_viewer)
    assert _hits(dst, "hut") == ["search/x.html"]
    for word in ("zebratoolbar", "map", "search"):       # the pages' own words
        assert not {"index.html", "places.html"} & set(_hits(dst, word)), word
    # and are still suggested by title
    assert "index.html" in list(SuggestionSearcher(Archive(str(dst))).suggest("map").getResults(0, 9))


@pytest.mark.parametrize("config", [{"language": "de"}, {}])
def test_the_index_stems_in_the_maps_language(tmp_path, config):
    """German stems Wanderung and Wanderungen alike; English does not. A map
    whose map-config names no language: its Language metadata does."""
    from cloud.repackage_zim import repackage
    src, dst = tmp_path / "src.zim", tmp_path / "dst.zim"
    _source(src, language="de", iso="deu,eng", page="<p>drei Wanderungen</p>", config=config)
    assert _hits(src, "Wanderung") == ["search/x.html"]
    repackage(str(src), str(dst), swap_viewer=False)
    assert _hits(dst, "Wanderung") == ["search/x.html"]


@pytest.mark.parametrize("tags, want", [("maps", False), ("maps;_ftindex:yes", True)])
def test_a_map_without_full_text_gets_none_unless_its_tags_promise_one(tmp_path, tags, want):
    from cloud.repackage_zim import repackage
    src, dst = _source(tmp_path / "src.zim", indexed=False, Tags=tags), tmp_path / "dst.zim"
    assert not Archive(str(src)).has_fulltext_index
    repackage(str(src), str(dst), swap_viewer=False)
    arc = Archive(str(dst))
    assert arc.has_fulltext_index == want
    assert arc.has_title_index           # suggestions either way
