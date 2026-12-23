"""cloud/verify_slot_integrity.py fails on all it reports, not only on added,
dropped or changed entries."""
from __future__ import annotations

import hashlib
import struct
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

pytest.importorskip("libzim")
from libzim.writer import Creator, Hint, Item, StringProvider  # noqa: E402

from cloud import verify_slot_integrity as V  # noqa: E402
from tools.langpack.zimfmt import ZimReader  # noqa: E402


class _Item(Item):
    def __init__(self, path, data, mime="text/html"):
        super().__init__()
        self._a = (path, data, mime)

    def get_path(self): return self._a[0]
    def get_title(self): return self._a[0]
    def get_mimetype(self): return self._a[2]
    def get_contentprovider(self): return StringProvider(self._a[1])
    def get_hints(self): return {Hint.FRONT_ARTICLE: True, Hint.COMPRESS: False}


@pytest.fixture
def src(tmp_path) -> Path:
    path = tmp_path / "src.zim"
    with Creator(str(path)) as c:
        c.set_mainpath("index.html")
        c.add_metadata("Title", "Map")
        c.add_item(_Item("index.html", "<p>old viewer</p>"))
        c.add_item(_Item("other.html", "<p>other words</p>"))
        c.add_item(_Item("ow.bin", "<p>a tile</p>", "application/octet-stream"))
    return path


def _bytes(old: bytes, new: bytes):
    def edit(data: bytearray, zim: ZimReader) -> None:
        assert data.count(old) == 1 and len(old) == len(new)
        at = data.index(old)
        data[at:at + len(old)] = new
    return edit


def _another_main_page(data: bytearray, zim: ZimReader) -> None:
    """The W/mainPage redirect leads to other.html."""
    entry = zim.dirent_at(zim.find(ord("W"), b"mainPage"))
    struct.pack_into("<I", data, entry.offset + 8, zim.find(ord("C"), b"other.html"))


def _another_type(data: bytearray, zim: ZimReader) -> None:
    html, blob = (zim.dirent_at(zim.find(ord("C"), p)) for p in (b"index.html", b"ow.bin"))
    struct.pack_into("<H", data, html.offset, blob.mime)


def _edited(src: Path, edit) -> Path:
    """``src`` edited in place, as patch_viewer_inplace.py does, its checksum
    made right again."""
    data = bytearray(src.read_bytes())
    edit(data, ZimReader(str(src)))
    dst = src.with_name("dst.zim")
    dst.write_bytes(data[:-16] + hashlib.md5(data[:-16]).digest())
    return dst


def _verdict(monkeypatch, capsys, src: Path, dst: Path) -> tuple[int, str]:
    monkeypatch.setattr(sys, "argv", ["verify_slot_integrity.py", str(src), str(dst)])
    rc = V.main()
    return rc, next(ln for ln in capsys.readouterr().out.splitlines() if "RESULT" in ln)


def test_a_new_viewer_alone_passes(src, monkeypatch, capsys):
    rc, said = _verdict(monkeypatch, capsys, src, _edited(src, _bytes(b"old viewer", b"new viewer")))
    assert rc == 0 and "PASS" in said, said


@pytest.mark.parametrize("edit, says", [
    (_another_main_page, "main page moved"),
    (_another_type, "index.html is served as another type"),
    (_bytes(b"a tile", b"b tile"), "changed unexpectedly"),
])
def test_a_reported_difference_fails(src, monkeypatch, capsys, edit, says):
    rc, said = _verdict(monkeypatch, capsys, src, _edited(src, edit))
    assert rc == 1 and says in said, said


def test_a_bad_checksum_fails(src, monkeypatch, capsys):
    dst = src.with_name("dst.zim")
    dst.write_bytes(src.read_bytes()[:-16] + bytes(16))
    rc, said = _verdict(monkeypatch, capsys, src, dst)
    assert rc == 1 and "checksum is wrong" in said, said


def test_no_arguments_is_a_usage_error(monkeypatch, capsys):
    monkeypatch.setattr(sys, "argv", ["verify_slot_integrity.py"])
    with pytest.raises(SystemExit) as e:
        V.main()
    assert e.value.code == 2 and "usage:" in capsys.readouterr().err
