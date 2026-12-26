"""cloud/validate_overture_urls.py: which websites the liveness crawl calls dead.

aiohttp is only on the build host, so a stand-in answers instead of the
network."""
import asyncio
import importlib.util
import sys
import types
from pathlib import Path

import pytest

SRC = Path(__file__).resolve().parent.parent / "cloud" / "validate_overture_urls.py"


def _fake_aiohttp():
    m = types.ModuleType("aiohttp")

    class ClientError(Exception): ...
    class ClientOSError(ClientError, OSError): ...
    class ServerDisconnectedError(ClientError): ...
    class ClientConnectorError(ClientOSError): ...
    class ClientConnectorDNSError(ClientConnectorError): ...
    class ClientSSLError(ClientConnectorError): ...
    for c in (ClientError, ClientOSError, ServerDisconnectedError, ClientConnectorError,
              ClientConnectorDNSError, ClientSSLError):
        setattr(m, c.__name__, c)
    m.ClientTimeout = lambda **_: None
    m.ClientSession = m.ClientResponse = object
    return m


class _Response:
    def __init__(self, status, url):
        self.status, self.url, self.history = status, url, []
        self.content = self

    async def read(self, _n):
        return b"<html>welcome</html>"

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_):
        return False


class _Session:
    """`head` and `get`: a status, (status, final URL) or an exception."""

    def __init__(self, head, get):
        self.answers = {"head": head, "get": get}
        self.asked = []

    def _ask(self, how, url):
        self.asked.append(how)
        a = self.answers[how]
        assert a is not None, f"{how} not expected"
        if isinstance(a, Exception):
            raise a
        return _Response(*(a if isinstance(a, tuple) else (a, url)))

    def head(self, url, **_):
        return self._ask("head", url)

    def get(self, url, **_):
        return self._ask("get", url)


@pytest.fixture
def v(monkeypatch):
    monkeypatch.setitem(sys.modules, "aiohttp", _fake_aiohttp())
    spec = importlib.util.spec_from_file_location("validate_overture_urls_under_test", SRC)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _check(v, head, get=None, url="https://shop.example/", **kw):
    s = _Session(head, get)
    return asyncio.run(v._check_one(s, url, 5, **kw)), s.asked


@pytest.mark.parametrize("status", [400, 403, 404, 405, 500, 501])
def test_a_site_that_refuses_head_is_judged_by_get(v, status):
    res, asked = _check(v, status, 200)
    assert (res["alive"], res["status"], asked) == (True, 200, ["head", "get"])
    res, asked = _check(v, status, 404)
    assert (res["alive"], res["status"], asked) == (False, 404, ["head", "get"])


def test_a_connection_dropped_on_head_is_tried_with_get(v):
    for exc in (v.aiohttp.ServerDisconnectedError(), v.aiohttp.ClientOSError(104, "reset")):
        res, asked = _check(v, exc, 200)
        assert (res["alive"], asked) == (True, ["head", "get"])
        res, asked = _check(v, exc, exc)
        assert (res["alive"], res["status"], asked) == (False, "error", ["head", "get"])


def test_no_second_request_where_get_would_fare_the_same(v):
    a = v.aiohttp
    for answer, status, alive in [
            (200, 200, True), (410, 410, False), (429, 429, False), (503, 503, False),
            (a.ClientConnectorDNSError(1, "x"), "dns", False), (a.ClientSSLError(1, "x"), "ssl", False),
            (a.ClientConnectorError(1, "x"), "conn", False), (asyncio.TimeoutError(), "timeout", False)]:
        res, asked = _check(v, answer)
        assert (res["status"], res["alive"], asked) == (status, alive, ["head"])


def test_the_body_check_after_a_get_asks_no_third_time(v):
    res, asked = _check(v, 405, 200, check_parking_body=True)
    assert (res["alive"], asked) == (True, ["head", "get"])


def test_a_parking_business_is_not_a_parked_domain(v):
    for url, final in [("https://cityparking.com/", "https://cityparking.com/"),
                       ("https://www.cityparking.com/", "https://cityparking.com/en"),
                       ("https://uni.example/parking", "https://parking.uni.example/"),
                       ("https://this-domain.example/", "https://this-domain.example/")]:
        res, _ = _check(v, (200, final), url=url)
        assert (res["alive"], res["status"]) == (True, 200), url
    for final in ("https://ww16.parkingcrew.com/x", "https://www.sedoparking.com/shop",
                  "https://parkingpage.namecheap.com/", "https://buy-this-domain.example/"):
        res, _ = _check(v, (200, final))
        assert (res["alive"], res["status"]) == (False, "parked"), final
