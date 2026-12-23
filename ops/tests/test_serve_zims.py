"""serve_zims.py: a download the phone lost goes on where it stopped."""
from __future__ import annotations

import http.client
import http.server
import sys
import threading
from pathlib import Path

import pytest


def _find_repo() -> Path:
    d = Path(__file__).resolve().parent
    while not (d / "create_osm_zim.py").is_file():
        d = d.parent
    return d


sys.path.insert(0, str(_find_repo() / "ops" / "cloud"))
import serve_zims  # noqa: E402

DATA = bytes(range(256)) * 12_000                     # several blocks of copyfile's


@pytest.fixture
def ask(tmp_path, monkeypatch):
    (tmp_path / "osm-t.zim").write_bytes(DATA)
    (tmp_path / "build.log").write_text("secret")
    monkeypatch.setattr(serve_zims, "ROOT", tmp_path.resolve())
    monkeypatch.setattr(serve_zims.ZimOnlyHandler, "log_message", lambda *a: None)
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), serve_zims.ZimOnlyHandler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()

    def ask(path="/osm-t.zim", method="GET", **headers):
        c = http.client.HTTPConnection("127.0.0.1", srv.server_port, timeout=10)
        c.request(method, path, headers={k.replace("_", "-"): v for k, v in headers.items()})
        r = c.getresponse()
        body = r.read()
        c.close()
        return r.status, r.headers, body
    yield ask
    srv.shutdown()
    srv.server_close()


@pytest.mark.parametrize("rng,first,last", [
    ("bytes=1000-", 1000, len(DATA) - 1), ("bytes=0-0", 0, 0), ("bytes=5-1500000", 5, 1_500_000),
    ("bytes=10-99999999", 10, len(DATA) - 1), ("bytes=-7", len(DATA) - 7, len(DATA) - 1),
    ("bytes=-99999999", 0, len(DATA) - 1),
])
def test_a_range_of_a_zim(ask, rng, first, last):
    status, headers, body = ask(Range=rng)
    assert status == 206 and body == DATA[first:last + 1]
    assert headers["Content-Range"] == f"bytes {first}-{last}/{len(DATA)}"
    assert headers["Content-Length"] == str(last - first + 1)


@pytest.mark.parametrize("rng", ["bytes=9-2", "bytes=-", "bytes=1-2,5-6", "items=1-2", "bytes=a-b",
                                 "bytes=" + "9" * 5000 + "-", "bytes=0-" + "9" * 5000, "bytes=-" + "9" * 5000])
def test_any_other_range_is_the_whole_file(ask, rng):
    status, headers, body = ask(Range=rng)
    assert (status, body, headers["Accept-Ranges"]) == (200, DATA, "bytes")


def test_a_range_past_the_end(ask):
    status, headers, body = ask(Range=f"bytes={len(DATA)}-")
    assert (status, headers["Content-Range"], body) == (416, f"bytes */{len(DATA)}", b"")


def test_a_zim_replaced_since_is_sent_whole(ask):
    modified = ask()[1]["Last-Modified"]
    assert ask(Range="bytes=1000-", If_Range=modified)[0] == 206
    status, _, body = ask(Range="bytes=1000-", If_Range="Thu, 01 Jan 2026 00:00:00 GMT")
    assert (status, body) == (200, DATA)


@pytest.mark.parametrize("method", ["GET", "HEAD"])
def test_only_zims_are_served(ask, method):
    for path in ("/build.log", "/osm-none.zim", "/%2e%2e/osm-t.zim"):
        assert ask(path, method, Range="bytes=0-3")[0] == 404
        assert ask(path, method)[0] == 404
    status, headers, body = ask(method="HEAD")
    assert (status, headers["Content-Length"], headers["Accept-Ranges"], body) == (200, str(len(DATA)), "bytes", b"")
    assert ask("/")[0] == 200


def test_a_range_counts_for_a_get_only(ask):
    status, headers, _ = ask(method="HEAD", Range="bytes=5-9")
    assert (status, headers["Content-Length"], headers["Content-Range"]) == (200, str(len(DATA)), None)
