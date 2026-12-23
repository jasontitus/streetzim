"""What the build downloads besides the map tiles: the OSM extract, the DEM
cells of download_dem.py, the shapefiles and Overture's extracts. A download
that breaks off is tried again or fails; it is never left where a later build
takes it for the whole file. A local server stands in for the sources."""
from __future__ import annotations

import argparse
import functools
import http.server
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import types
import zipfile
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

import download_dem  # noqa: E402
from streetzim import cli, common, download, scraperlib, terrain  # noqa: E402

BODY = b"II*\x00" + bytes(range(256)) * 12_000            # 3 MB
FETCH = ROOT / "resources" / "tilemaker" / "fetch-shapefiles.sh"


class Flaky(http.server.BaseHTTPRequestHandler):
    """BODY, cut off halfway for the first `cuts` GETs."""
    cuts = 0
    gets = 0

    def log_message(self, *a):
        pass

    def _head(self, start=0):
        self.send_response(206 if start else 200)
        self.send_header("Content-Length", str(len(BODY) - start))
        self.send_header("ETag", '"v1"')
        self.send_header("Accept-Ranges", "bytes")
        if start:
            self.send_header("Content-Range", f"bytes {start}-{len(BODY) - 1}/{len(BODY)}")
        self.end_headers()

    def do_HEAD(self):
        self._head()

    def do_GET(self):
        type(self).gets += 1
        m = re.match(r"bytes=(\d+)-", self.headers.get("Range", ""))
        start = int(m.group(1)) if m else 0
        self._head(start)
        body = BODY[start:]
        if type(self).gets <= type(self).cuts:
            self.wfile.write(body[:len(body) // 2])
            self.wfile.flush()
            self.connection.close()
            return
        self.wfile.write(body)


@pytest.fixture
def flaky(monkeypatch):
    """A server; set flaky.cuts to the number of answers to break off."""
    monkeypatch.setenv("NO_PROXY", "127.0.0.1")
    monkeypatch.setenv("no_proxy", "127.0.0.1")
    monkeypatch.setattr(download, "RETRY_WAIT", 0)
    monkeypatch.setattr(terrain.time, "sleep", lambda s: None)
    handler = type("Handler", (Flaky,), {"cuts": 0, "gets": 0})
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    handler.url = f"http://127.0.0.1:{server.server_port}/file"
    yield handler
    server.shutdown()
    server.server_close()


# ----------------------------------------------------------- the OSM extract


def test_an_extract_that_broke_off_is_resumed(flaky, tmp_path):
    # The old one returned normally with half the file.
    flaky.cuts = 1
    common.download_file(flaky.url, str(tmp_path / "source.osm.pbf"), "extract")
    assert (tmp_path / "source.osm.pbf").read_bytes() == BODY
    assert flaky.gets == 2


def test_an_extract_that_keeps_breaking_off_fails(flaky, tmp_path):
    flaky.cuts = 99
    with pytest.raises(OSError, match="body"):
        common.download_file(flaky.url, str(tmp_path / "source.osm.pbf"))
    assert not (tmp_path / "source.osm.pbf").exists()


def test_the_retrying_session_resumes_a_broken_body_too(flaky, tmp_path, monkeypatch):
    """On Python 3.14 the request goes through zimscraperlib's session, whose
    ChunkedEncodingError was taken for a permanent failure."""
    requests = pytest.importorskip("requests")
    monkeypatch.setattr(scraperlib, "AVAILABLE", True)
    monkeypatch.setattr(scraperlib, "session", requests.Session, raising=False)
    flaky.cuts = 1
    dest = download.fetch_resumable(flaky.url, tmp_path / "f", user_agent="test")
    assert dest.read_bytes() == BODY and flaky.gets == 2


# ------------------------------------------------------------ download_dem.py


def _dem(monkeypatch, url):
    monkeypatch.setattr(download_dem, "COPERNICUS_DEM_URL", url)
    monkeypatch.setattr(download_dem, "_DEEP", False)      # BODY is no real TIFF


def test_a_dem_cell_that_broke_off_is_fetched_again(flaky, tmp_path, monkeypatch):
    _dem(monkeypatch, flaky.url)
    flaky.cuts = 1
    status = download_dem.download_tile((50, 5, str(tmp_path)))
    assert status[:4] == ("downloaded", 50, 5, len(BODY))
    assert [p.name for p in tmp_path.iterdir()] == ["dem_N50_E005.tif"]
    assert download_dem.download_tile((50, 5, str(tmp_path)))[0] == "cached"


def test_download_dem_fails_when_a_cell_does(flaky, tmp_path, monkeypatch, capsys):
    _dem(monkeypatch, flaky.url)
    flaky.cuts = 10 ** 9
    monkeypatch.setattr(download_dem, "range", lambda a, b: [a + 90], raising=False)
    monkeypatch.setattr(sys, "argv", ["download_dem.py", "--dest", str(tmp_path)])
    assert download_dem.main() == 1
    err = capsys.readouterr().err
    assert "0,-90" in err and "GLO-30" in err
    assert list(tmp_path.iterdir()) == []


def test_download_dem_runs_as_a_script(tmp_path):
    r = subprocess.run([sys.executable, str(ROOT / "download_dem.py"), "--help"],
                       capture_output=True, text=True, cwd=tmp_path)
    assert r.returncode == 0 and "--dest" in r.stdout


# ------------------------------------------------------------- the shapefiles

LAYERS = {"cultural/ne_10m_urban_areas": "ne_10m_urban_areas",
          "physical/ne_10m_antarctic_ice_shelves_polys": "ne_10m_antarctic_ice_shelves_polys",
          "physical/ne_10m_glaciated_areas": "ne_10m_glaciated_areas"}
PARTS = (".shp", ".shx", ".dbf", ".prj")


@pytest.fixture
def shapefiles(tmp_path, monkeypatch):
    """The four archives as file:// URLs; the folder to fetch into."""
    if not all(map(shutil.which, ("bash", "curl", "unzip"))):
        pytest.skip("needs bash, curl and unzip")
    web = tmp_path / "web"

    def archive(path, inside):
        path.parent.mkdir(parents=True, exist_ok=True)
        with zipfile.ZipFile(path, "w") as z:
            for ext in PARTS:
                z.writestr(inside + ext, "new " + ext)

    archive(web / "water.zip", "water-polygons-split-4326/water_polygons")
    for spec, name in LAYERS.items():
        archive(web / f"{spec}.zip", name)
    monkeypatch.setenv("WATER_URL", (web / "water.zip").as_uri())
    monkeypatch.setenv("NE_BASE", web.as_uri())
    return tmp_path / "shp"


def _shp_files(folder):
    return sorted(str(p.relative_to(folder)) for p in folder.rglob("*")
                  if p.is_file() and not p.name.startswith("."))


def test_a_layer_without_its_index_is_fetched_again(shapefiles):
    # A run killed between the .shp and its .shx: the .shp alone passed.
    cli.ensure_shapefiles(shapefiles)
    want = _shp_files(shapefiles)
    assert len(want) == 4 * len(PARTS)
    (shapefiles / "coastline" / "water_polygons.shx").unlink()
    (shapefiles / "landcover" / LAYERS["physical/ne_10m_glaciated_areas"]
     / "ne_10m_glaciated_areas.dbf").unlink()
    cli.ensure_shapefiles(shapefiles)
    assert _shp_files(shapefiles) == want
    assert not list((shapefiles / "coastline").glob(".fetch.tmp.*"))


def test_the_shp_comes_last(shapefiles, tmp_path):
    """Whoever sees a layer's .shp sees all of it."""
    tools = tmp_path / "bin"
    tools.mkdir()
    log = tmp_path / "moves"
    (tools / "mv").write_text(f'#!/bin/sh\nfor a; do :; done\necho "$@" >> {log}\n'
                              f'exec {shutil.which("mv")} "$@"\n')
    (tools / "mv").chmod(0o755)
    subprocess.run(["bash", str(FETCH), str(shapefiles)], check=True, capture_output=True,
                   env={**os.environ, "PATH": f"{tools}:{os.environ['PATH']}"})
    moves = [ln for ln in log.read_text().splitlines() if "water_polygons" in ln]
    assert moves and moves[-1].count("water_polygons.shp") == 1
    assert not any("water_polygons.shp" in m or "water_polygons.*" in m for m in moves[:-1])
    # Staged on the same file system: the move is a rename.
    assert all(str(shapefiles) in m.split()[1] for m in moves)


def test_two_fetches_do_not_mix(shapefiles, tmp_path):
    runs = [subprocess.Popen(["bash", str(FETCH), str(shapefiles)], stdout=subprocess.PIPE,
                             stderr=subprocess.STDOUT, text=True) for _ in range(2)]
    outs = [r.communicate(timeout=60)[0] for r in runs]
    assert [r.returncode for r in runs] == [0, 0], outs
    assert len(_shp_files(shapefiles)) == 4 * len(PARTS)


def test_shapefiles_that_cannot_be_fetched_are_one_error(shapefiles, monkeypatch):
    monkeypatch.setenv("WATER_URL", "file:///nowhere/water.zip")
    with pytest.raises(ValueError, match=r"could not fetch the shapefiles.*--shapefiles"):
        cli.ensure_shapefiles(shapefiles)
    assert not (shapefiles / "coastline" / "water_polygons.shp").exists()


def test_the_command_ends_in_one_line_without_the_shapefiles(shapefiles, tmp_path, monkeypatch,
                                                             capsys):
    # The fetch was outside of what _build catches: a traceback.
    monkeypatch.setenv("WATER_URL", "file:///nowhere/water.zip")
    monkeypatch.setattr(cli, "plan", lambda *a, **kw: ([], {}))
    args = argparse.Namespace(mbtiles=None, mbtiles_url=None, shapefiles=str(shapefiles))
    cwd = os.getcwd()
    assert cli._build(args, tmp_path / "dl", None, tmp_path / "work", tmp_path / "b.zim",
                      tmp_path / "f.zim") != 0
    assert "could not fetch the shapefiles" in capsys.readouterr().err
    assert os.getcwd() == cwd


def test_a_folder_without_locks_is_fetched_into(shapefiles, tmp_path):
    """A network file system: `flock: 9: No locks available`, and no build."""
    tools = tmp_path / "bin"
    tools.mkdir()
    (tools / "flock").write_text("#!/bin/sh\necho 'flock: 9: No locks available' >&2\nexit 71\n")
    (tools / "flock").chmod(0o755)
    other = shapefiles / "coastline" / ".fetch.tmp.other"       # perhaps being written now
    other.mkdir(parents=True)
    r = subprocess.run(["bash", str(FETCH), str(shapefiles)], capture_output=True, text=True,
                       env={**os.environ, "PATH": f"{tools}:{os.environ['PATH']}"})
    assert r.returncode == 0, r.stdout + r.stderr
    assert "going on without" in r.stdout and other.is_dir()
    assert len(_shp_files(shapefiles)) == 4 * len(PARTS)


# ----------------------------------------------------------- Overture extracts


def test_two_builds_share_one_overture_download(tmp_path, monkeypatch):
    """The second one unlinked and rewrote the first one's .part."""
    pytest.importorskip("duckdb")
    calls = []

    def fetch(theme, bbox, release, out):
        calls.append(theme)
        with open(out, "wb") as f:
            for _ in range(4):
                f.write(b"x" * 1000)
                f.flush()
                time.sleep(0.05)
        return out

    monkeypatch.setitem(sys.modules, "download_overture_data", types.SimpleNamespace(
        resolve_release=lambda rel, themes: "2026-09-23.1", download_overture=fetch))
    got, errors = [], []

    def build():
        try:
            got.append(cli.fetch_overture("1,2,3,4", "latest", tmp_path))
        except BaseException as e:
            errors.append(e)

    threads = [threading.Thread(target=build) for _ in range(2)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(30)
    assert errors == [] and got[0] == got[1]
    assert sorted(calls) == ["addresses", "places"]
    assert all(p.stat().st_size == 4000 for p in got[0].values())


@pytest.fixture
def overture(monkeypatch, tmp_path):
    """download_overture on a local parquet in place of Overture's files."""
    duckdb = pytest.importorskip("duckdb")
    import download_overture_data as ov
    source = tmp_path / "source.parquet"
    duckdb.connect().execute(
        "COPY (SELECT 'here' AS name, {'xmin': 1.0, 'xmax': 1.0, 'ymin': 1.0, 'ymax': 1.0} "
        f"AS bbox) TO '{source}' (FORMAT PARQUET)")

    class Con:
        """Extensions are not needed, nor the network they come over."""
        def __init__(self):
            self.con = duckdb.connect()

        def execute(self, sql):
            if sql.startswith(("INSTALL", "SET")) or sql == ov.DUCKDB_HTTP_SETTINGS:
                return self.con
            return self.con.execute(sql)

    monkeypatch.setattr(ov, "duckdb_connect", Con)
    monkeypatch.setattr(ov, "OVERTURE_HTTPS", str(tmp_path))
    monkeypatch.setattr(ov, "theme_files", lambda release, theme: ["source.parquet"])
    monkeypatch.setattr(ov, "stac_files", lambda *a: None)
    monkeypatch.setattr(ov, "resolve_release", lambda release, themes: release)
    monkeypatch.setitem(ov.THEME_SPECS, "addresses", {"columns": "name", "s3_glob": "*"})
    return functools.partial(ov.download_overture, "addresses", "0,0,2,2", "2026-09-23.1")


def test_a_truncated_parquet_is_not_taken_for_a_cached_one(overture, tmp_path):
    import duckdb
    out = tmp_path / "out.parquet"
    overture(str(out))
    whole = out.read_bytes()
    out.write_bytes(whole[:len(whole) // 2])               # what a killed COPY leaves
    overture(str(out))
    assert duckdb.sql(f"SELECT name FROM '{out}'").fetchall() == [("here",)]
    before = out.stat().st_mtime_ns
    overture(str(out))                                     # whole: used as it is
    assert out.stat().st_mtime_ns == before


def test_a_failed_copy_leaves_nothing_at_the_output_path(overture, tmp_path, monkeypatch):
    import download_overture_data as ov
    real = ov.overture_sql

    def broken(columns, source, box, path, **kw):
        Path(path).write_bytes(b"PAR1 half")
        return real("no_such_column", source, box, path, **kw)

    monkeypatch.setattr(ov, "overture_sql", broken)
    out = tmp_path / "out.parquet"
    with pytest.raises(Exception, match="no_such_column"):
        overture(str(out))
    assert sorted(p.name for p in tmp_path.iterdir()) == ["source.parquet"]
