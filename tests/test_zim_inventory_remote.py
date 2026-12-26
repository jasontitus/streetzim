"""cloud/zim_inventory.py on a ZIM behind an HTTP server (`szim inspect
https://...`): the same figures as for the file, from its tables alone."""
from __future__ import annotations

import http.server
import os
import random
import re
import sys
import threading
from pathlib import Path

import pytest

pytest.importorskip("libzim")
pytest.importorskip("zstandard")
from libzim.writer import Creator, Hint, Item, StringProvider  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from cloud import zim_inventory  # noqa: E402

MIB = 1 << 20


class _Item(Item):
    def __init__(self, path, mime, data, compress):
        super().__init__()
        self._path, self._mime, self._data, self._compress = path, mime, data, compress

    def get_path(self): return self._path
    def get_title(self): return self._path
    def get_mimetype(self): return self._mime
    def get_contentprovider(self): return StringProvider(self._data)
    def get_hints(self): return {Hint.COMPRESS: self._compress}


@pytest.fixture(scope="module")
def zim(tmp_path_factory):
    """About 17 MiB in clusters of over 1 MiB each, compressed and raw."""
    path = tmp_path_factory.mktemp("zim") / "osm-test.zim"
    rng = random.Random(1)
    with Creator(str(path)).config_clustersize(1024) as c:
        for i in range(15):
            data = rng.randbytes(MIB // 2).hex()
            c.add_item(_Item(f"satellite/{i}.txt", "text/plain", data, False))
            if i < 4:                                     # slow to compress
                c.add_item(_Item(f"search-data/{i}.json", "application/json", data, True))
    return path


class _Ranges(http.server.BaseHTTPRequestHandler):
    """Byte ranges, one or several in a request, as archive.org serves them."""
    file: Path

    def do_HEAD(self):
        self.send_response(200)
        self.send_header("Content-Length", str(os.path.getsize(self.file)))
        self.end_headers()

    def do_GET(self):
        size, parts = os.path.getsize(self.file), []
        with open(self.file, "rb") as f:
            for a, b in re.findall(r"(\d+)-(\d+)", self.headers["Range"]):
                f.seek(int(a))
                data = f.read(int(b) - int(a) + 1)
                parts.append((f"bytes {a}-{int(a) + len(data) - 1}/{size}", data))
        self.send_response(206)
        if len(parts) == 1:
            self.send_header("Content-Range", parts[0][0])
            body = parts[0][1]
        else:
            self.send_header("Content-Type", "multipart/byteranges; boundary=SZ")
            body = b"".join(b"--SZ\r\nContent-Range: " + cr.encode() + b"\r\n\r\n" + data + b"\r\n"
                            for cr, data in parts) + b"--SZ--\r\n"
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


def test_a_remote_inventory_reads_the_tables_only(zim, monkeypatch):
    monkeypatch.setenv("no_proxy", "127.0.0.1")
    handler = type("H", (_Ranges,), {"file": zim})
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        remote = zim_inventory.inventory(f"http://127.0.0.1:{server.server_port}/osm-test.zim")
    finally:
        server.shutdown()
        server.server_close()
    size = zim.stat().st_size
    assert size > 15 * MIB
    # The header, the pointer tables and the directory, in blocks of 1 MiB;
    # and of each cluster a few bytes.
    assert remote["fetched_bytes"] < 5 * MIB, f"{remote['fetched_bytes']} of {size} bytes fetched"
    local = zim_inventory.inventory(str(zim), tables_only=True)
    assert remote["rows"] == local["rows"]
