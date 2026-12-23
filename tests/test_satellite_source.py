"""The satellite step when its source fails: an outage ends the build with a
reason instead of an empty layer, and a tile the source does not have is not
an outage. Also the cache per quality, the poles, and the two steps that run
side by side."""
from __future__ import annotations

import argparse
import io
import sys
import threading
import time
import urllib.error
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

Image = pytest.importorskip("PIL.Image")

import create_osm_zim as coz  # noqa: E402
from streetzim import satellite as S  # noqa: E402


def _jpeg():
    buffer = io.BytesIO()
    Image.new("RGB", (256, 256), "red").save(buffer, "JPEG")
    return buffer.getvalue()


JPEG = _jpeg()


@pytest.fixture
def source(tmp_path, monkeypatch):
    """The source: source.answer(url) gives the body, or raises."""
    monkeypatch.setattr(S, "CACHE_DIR", str(tmp_path))
    monkeypatch.setattr(S, "build_cpus", lambda: 2)
    monkeypatch.setattr(time, "sleep", lambda s: None)
    monkeypatch.setattr(S, "PROBE_PAUSE_S", 0.0, raising=False)
    src = argparse.Namespace(answer=lambda url: JPEG, asked=[])

    def urlopen(req, timeout):
        src.asked.append(req.full_url)
        return io.BytesIO(src.answer(req.full_url))

    monkeypatch.setattr(S.urllib.request, "urlopen", urlopen)
    return src


def _download(tmp_path, bbox="-170,-80,170,80", max_zoom=4, **kw):
    return S.download_satellite_tiles(bbox, str(tmp_path / "out"), max_zoom=max_zoom,
                                      sat_format="webp", **kw)


def _raise(e):
    raise e


def test_an_outage_ends_the_step(source, tmp_path, monkeypatch):
    # It asked for every tile, four times each, and gave an empty layer.
    monkeypatch.setattr(S, "OUTAGE_S", 0.0)
    source.answer = lambda url: _raise(ConnectionRefusedError("refused"))
    with pytest.raises(S.SatelliteSourceError,
                       match=r"in a row .*refused.*not even z0/0/0.*--satellite"):
        _download(tmp_path, max_zoom=9)
    # The tiles in a row, plus those the other threads were at.
    assert len(set(source.asked)) <= S.OUTAGE_TILES + 3 * 8


def test_a_short_outage_is_ridden_out(source, tmp_path):
    # Ten failures within moments (32 threads fail together) are not yet one.
    source.answer = lambda url: (JPEG if len(source.asked) > 4 * 3 * S.OUTAGE_TILES
                                 else _raise(ConnectionResetError("reset")))
    assert _download(tmp_path) > 0


def test_an_answer_in_between_starts_the_count_again(source, tmp_path, monkeypatch):
    monkeypatch.setattr(S, "OUTAGE_S", 0.0)
    monkeypatch.setattr(S, "build_cpus", lambda: 1)
    # Every other tile fails for good: holes and a warning, as before.
    order = {}
    source.answer = lambda url: (JPEG if order.setdefault(url, len(order)) % 2 == 0
                                 else _raise(TimeoutError("slow")))
    assert _download(tmp_path, max_zoom=3) > 0


@pytest.mark.parametrize("gone", [
    lambda url: _raise(urllib.error.HTTPError(url, 404, "no such tile", {}, None)),
    lambda url: b""])
def test_a_tile_the_source_does_not_have_is_no_outage(source, tmp_path, monkeypatch, capsys, gone):
    monkeypatch.setattr(S, "OUTAGE_S", 0.0)
    source.answer = lambda url: JPEG if _z(url) == 0 else gone(url)
    assert _download(tmp_path) == 1                 # z0, and nothing below it
    below = [url for url in source.asked if _z(url)]
    assert len(below) - 2 * 8 <= len(set(below)) > 100      # once, and one batch again
    out = capsys.readouterr().out
    assert "0 source tiles failed" in out and "Warning: failed" not in out


def _z(url):
    return int(url.split("?")[0].rstrip("/").split("/")[-3])


@pytest.mark.parametrize("never", [
    lambda url: _raise(urllib.error.HTTPError(url, 400, "TileOutOfRange", {}, None)),
    lambda url: _raise(urllib.error.HTTPError(url, 403, "Forbidden", {}, None)),
    lambda url: _raise(urllib.error.HTTPError(url, 500, "Internal", {}, None)),
    lambda url: b"<html>no such tile</html>"])
def test_tiles_that_never_come_do_not_stop_a_rerun(source, tmp_path, monkeypatch, capsys, never):
    # The first run had others in between; the second asks for these alone,
    # and was ended as an outage, every time.
    monkeypatch.setattr(S, "OUTAGE_S", 0.0)
    source.answer = lambda url: JPEG if _z(url) < 4 or _every_other(url) else never(url)
    first = _download(tmp_path)
    source.asked.clear()
    assert _download(tmp_path) == first > 50
    missing = {url for url in source.asked if _z(url)}
    assert len(missing) > 2 * S.OUTAGE_TILES
    assert "holes in imagery" in capsys.readouterr().out


def _every_other(url):
    """Every other tile, the same ones in each run."""
    y, x = url.split("?")[0].rstrip("/").split("/")[-2:]
    return (int(y) + int(x.split(".")[0])) % 2 == 0


@pytest.mark.parametrize("code", [403, 404])
def test_a_short_ban_costs_no_tile(source, tmp_path, code):
    """A rate limiter's 403 was taken for the source's answer: one request a
    tile, without a pause, and the map was nine tenths empty in a minute."""
    source.answer = lambda url: (_raise(urllib.error.HTTPError(url, code, "no", {}, None))
                                 if 60 < len(source.asked) <= (460 if code == 403 else 160) else JPEG)
    whole = sum(4 ** z for z in range(5)) - 1
    assert whole - 90 < _download(tmp_path) <= whole + 1
    assert not list((tmp_path / "satellite_cache_sources").rglob("*.absent"))
    n = len(source.asked)
    _download(tmp_path)
    assert len(source.asked) == n                                    # no hole left


def test_an_outage_at_the_end_is_an_error(source, tmp_path):
    # A small area is done within the two minutes, with holes and exit 0.
    source.answer = lambda url: JPEG if len(source.asked) <= 200 else _raise(
        urllib.error.HTTPError(url, 503, "down", {}, None))
    with pytest.raises(S.SatelliteSourceError, match="nor does z0/0/0"):
        _download(tmp_path)


def test_tiles_that_always_fail_are_not_all_asked_for_twice(source, tmp_path):
    source.answer = lambda url: JPEG if _z(url) < 4 or _every_other(url) else _raise(
        urllib.error.HTTPError(url, 400, "TileOutOfRange", {}, None))
    _download(tmp_path, max_zoom=5)
    tries = [source.asked.count(url) for url in {u for u in source.asked if _z(u) == 5}]
    assert set(tries) == {1, 4, 8} and tries.count(8) <= 2 * 8 < tries.count(4)


def test_a_build_without_network_knows_the_old_holes(source, tmp_path, capsys):
    source.answer = lambda url: JPEG if _z(url) < 4 or _every_other(url) else _raise(
        urllib.error.HTTPError(url, 404, "no such tile", {}, None))
    first = _download(tmp_path)
    source.asked.clear()
    source.answer = lambda url: _raise(ConnectionRefusedError("no route to host"))
    assert _download(tmp_path) == first
    assert len(source.asked) == len(set(source.asked)) > 2 * 2 * 8       # more than a batch
    assert "holes in imagery" in capsys.readouterr().out
    # They are asked for again, and one that has come since is taken.
    source.answer = lambda url: JPEG
    assert _download(tmp_path) > first
    assert not list((tmp_path / "satellite_cache_sources").rglob("*.absent"))


def test_holes_can_be_allowed(source, tmp_path, monkeypatch, capsys):
    source.answer = lambda url: JPEG if _z(url) < 4 or _every_other(url) else _raise(
        urllib.error.HTTPError(url, 404, "no such tile", {}, None))
    first = _download(tmp_path)
    for note in (tmp_path / "satellite_cache_sources").rglob("*.absent"):
        note.unlink()                                # a cache from before there were any
    source.answer = lambda url: _raise(ConnectionRefusedError("no route to host"))
    monkeypatch.setattr(S, "OUTAGE_S", 0.0)
    with pytest.raises(S.SatelliteSourceError, match="STREETZIM_ALLOW_SATELLITE_HOLES=1"):
        _download(tmp_path)
    monkeypatch.setenv("STREETZIM_ALLOW_SATELLITE_HOLES", "1")
    assert _download(tmp_path) == first
    assert "holes in imagery" in capsys.readouterr().out
    assert not list((tmp_path / "satellite_cache_sources").rglob("*.absent"))


def test_a_source_cache_that_cannot_be_written_costs_no_tile(source, tmp_path, monkeypatch, capsys):
    # A full disk counted as failed downloads: a map with hardly any imagery.
    real = open

    def full(path, *a, **k):
        if ".jpg." in str(path):
            raise OSError(28, "No space left on device")
        return real(path, *a, **k)
    monkeypatch.setattr(S, "open", full, raising=False)
    want = _download(tmp_path / "x", max_zoom=3)
    assert want == len(list((tmp_path / "x" / "out").rglob("*.webp"))) == len(set(source.asked))
    out = capsys.readouterr().out
    assert out.count("cannot keep source tiles") == 1 and "holes" not in out


def test_a_few_404s_while_the_source_is_down_are_not_remembered(source, tmp_path):
    _download(tmp_path, max_zoom=3)
    for y in (4, 5):
        (tmp_path / "out" / "3" / "4" / f"{y}.webp").unlink()
        (tmp_path / "satellite_cache_sources" / "3" / "4" / f"{y}.jpg").unlink()
    source.answer = lambda url: _raise(urllib.error.HTTPError(url, 404, "maintenance", {}, None))
    _download(tmp_path, max_zoom=3)
    assert not list((tmp_path / "satellite_cache_sources").rglob("*.absent"))


def test_a_404_of_a_source_that_is_down_is_not_remembered(source, tmp_path):
    source.answer = lambda url: JPEG if len(source.asked) <= 200 else _raise(
        urllib.error.HTTPError(url, 404, "maintenance", {}, None))
    with pytest.raises(S.SatelliteSourceError, match="nor does z0/0/0"):
        _download(tmp_path)
    assert not list((tmp_path / "satellite_cache_sources").rglob("*.absent"))


@pytest.mark.parametrize("code", [403, 404, 503])
def test_a_layer_that_is_gone_is_an_error(source, tmp_path, code):
    """Retired, or its URL changed: a map without imagery, and exit 0."""
    source.answer = lambda url: _raise(urllib.error.HTTPError(url, code, "gone", {}, None))
    with pytest.raises(S.SatelliteSourceError, match="not even z0/0/0"):
        _steps(tmp_path, satellite=True, terrain=False)


def test_a_layer_gone_since_the_last_build_is_an_error(source, tmp_path):
    # z0-3 are in the cache; within two minutes, so no outage is declared.
    assert _download(tmp_path, max_zoom=3) > 50
    source.answer = lambda url: _raise(urllib.error.HTTPError(url, 404, "gone", {}, None))
    with pytest.raises(S.SatelliteSourceError, match="nor does z0/0/0"):
        _download(tmp_path, max_zoom=4)
    # A few holes in a cached area do not need the source.
    (tmp_path / "out" / "3" / "4" / "4.webp").unlink()
    (tmp_path / "satellite_cache_sources" / "3" / "4" / "4.jpg").unlink()
    assert _download(tmp_path, max_zoom=3) > 50


def test_no_tile_at_all_because_of_failures_is_an_error(source, tmp_path):
    source.answer = lambda url: _raise(ConnectionRefusedError("refused"))
    with pytest.raises(S.SatelliteSourceError, match="no tile could be fetched"):
        _download(tmp_path, max_zoom=0)


def test_a_box_to_the_pole_is_clamped(source, tmp_path):
    # Antarctica: ValueError: math domain error.
    assert _download(tmp_path, "-180,-90,180,-60", max_zoom=2) > 0
    assert _download(tmp_path, "-180,60,180,90", max_zoom=2) > 0


def test_each_quality_has_its_own_cache(tmp_path, monkeypatch):
    # A build at quality 60 got the tiles cached at 40.
    monkeypatch.setattr(S, "CACHE_DIR", str(tmp_path))
    names = {q: Path(S.satellite_cache_dirs(sat_format="avif", tile_size=256, quality=q)[1]).name
             for q in (None, 40, 60)}
    assert names == {None: "satellite_cache_avif_256", 40: "satellite_cache_avif_256",
                     60: "satellite_cache_avif_256_q60"}
    assert S.satellite_cache_dirs(sat_format="webp", quality=65)[1].endswith("_webp_256")
    other = S.satellite_cache_dirs("s2cloudless-2016", "avif", 256, 60)
    assert Path(other[1]).name == "avif_256_q60"
    # The downloaded JPEGs are shared.
    assert S.satellite_cache_dirs(quality=60)[0] == S.satellite_cache_dirs()[0]


def test_another_quality_is_not_made_from_encoded_tiles(source, tmp_path):
    old = tmp_path / "satellite_cache_webp_256" / "0" / "0"
    old.mkdir(parents=True)
    Image.new("RGB", (256, 256), "blue").save(old / "0.webp")
    _download(tmp_path, max_zoom=0, sat_quality=90)
    with Image.open(tmp_path / "out" / "0" / "0" / "0.webp") as im:
        assert im.convert("RGB").getpixel((9, 9))[0] > 200            # red: the source's


def _steps(tmp_path, satellite=True, terrain=True, quality=65):
    args = argparse.Namespace(satellite_source=S.satellite_sources.BUILDER_DEFAULT,
                              terrain_dir=str(tmp_path / "terrain"))
    return coz._satellite_and_terrain(
        args=args, bbox_str="7,43,8,44", include_routing=False, include_satellite=satellite,
        include_terrain=terrain, include_wikidata=False, satellite_download_zoom=5,
        satellite_format="webp", satellite_quality=quality, satellite_tile_size=256,
        terrain_max_zoom=8, total_steps=8)


def _until(stop):
    """A step of hours that looks at its `stop`."""
    if stop is not None and stop.wait(10):
        raise RuntimeError("stopped")
    return 1


@pytest.mark.parametrize("fails", ["satellite", "terrain"])
def test_a_failed_step_stops_the_other_at_once(tmp_path, monkeypatch, capsys, fails):
    # A DEM failure was reported when the satellite download had ended.
    def step(name):
        def run(*a, stop=None, **kw):
            if name == fails:
                raise ValueError(f"{name} is broken")
            return _until(stop)
        return run

    monkeypatch.setattr(coz, "download_satellite_tiles", step("satellite"))
    monkeypatch.setattr(coz, "generate_terrain_tiles", step("terrain"))
    t0 = time.monotonic()
    with pytest.raises(ValueError, match=f"{fails} is broken"):
        _steps(tmp_path)
    assert time.monotonic() - t0 < 5
    assert f"failed: {fails} is broken" in capsys.readouterr().out


def test_the_step_that_failed_says_why_not_the_one_it_stopped(tmp_path, monkeypatch):
    # A failing step stops its own threads through the event it was given,
    # and is a moment in raising the reason.
    def terrain(*a, stop=None, **kw):
        stop.set()
        time.sleep(0.3)
        raise ValueError("DEM cell 49,6 did not come")

    def satellite(*a, stop=None, **kw):
        _until(stop)
        raise ValueError("the download was stopped")

    monkeypatch.setattr(coz, "download_satellite_tiles", satellite)
    monkeypatch.setattr(coz, "generate_terrain_tiles", terrain)
    with pytest.raises(ValueError, match="DEM cell"):
        _steps(tmp_path)


def test_the_download_gives_up_when_told_to(source, tmp_path):
    stop = threading.Event()

    def answer(url):
        if len(source.asked) == 30:
            stop.set()
        return JPEG

    source.answer = answer
    with pytest.raises(S.SatelliteSourceError, match="stopped"):
        _download(tmp_path, max_zoom=9, stop=stop)
    assert len(source.asked) < 60


def test_both_steps_done_is_as_before(tmp_path, monkeypatch, capsys):
    monkeypatch.setattr(S, "CACHE_DIR", str(tmp_path))
    monkeypatch.setattr(coz, "download_satellite_tiles", lambda *a, **kw: 12)
    monkeypatch.setattr(coz, "generate_terrain_tiles", lambda *a, **kw: 7)
    assert _steps(tmp_path, quality=80)[0] == str(tmp_path / "satellite_cache_webp_256_q80")
    capsys.readouterr()
    assert _steps(tmp_path) == (str(tmp_path / "satellite_cache_webp_256"),
                                str(tmp_path / "terrain"))
    out = capsys.readouterr().out
    assert "Terrain generation complete" in out and "Satellite download complete" in out
