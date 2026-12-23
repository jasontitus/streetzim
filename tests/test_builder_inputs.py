"""create_osm_zim.main refuses at once, with exit 2 and one line, what it used
to find out hours into a build; and still takes what always worked."""
from __future__ import annotations

import os
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

import create_osm_zim as coz  # noqa: E402


class Started(Exception):
    """The checks are over: the build begins."""


@pytest.fixture
def run(tmp_path, monkeypatch):
    """main() with one input that is there, up to the first phase."""
    def begin(**kw):
        raise Started

    monkeypatch.setattr(coz, "_acquire_tiles", begin)
    monkeypatch.setattr(coz, "log_viewer_freshness", lambda: None)
    (tmp_path / "t.mbtiles").touch()
    (tmp_path / "there").touch()
    monkeypatch.chdir(tmp_path)
    return lambda *argv: coz.main(["--mbtiles", "t.mbtiles", "--name", "T", *argv])


BOX = "--bbox=5,49,7,51"


@pytest.mark.parametrize("argv, said", [
    (["-o", "gone/x.zim"], "--output: no folder"),
    (["-o", "."], "is a folder"),
    (["--map-center", "5"], "--map-center '5' must be 'LON,LAT'"),
    (["--map-center", "5,x"], "--map-center '5,x' must be 'LON,LAT'"),
    (["--map-center=20.7,-157.5"], "wrong way round"),
    (["--search-cache", "gone.jsonl"], "--search-cache: no file gone.jsonl"),
    (["--mbtiles", "gone.mbtiles"], "--mbtiles: no file gone.mbtiles"),
    (["--pbf", "gone.pbf"], "--pbf: no file gone.pbf"),
    (["--overture-addresses", "gone.parquet"], "--overture-addresses: no file"),
    (["--overture-places", "gone.parquet"], "--overture-places: no file"),
    (["--bundle-wiki-articles", "--wiki-articles-source", "gone.zim"],
     "--wiki-articles-source: no file"),
    (["--bbox=1,2,3"], "--bbox '1,2,3'"),
    (["--bbox=1,2,x,4"], "--bbox '1,2,x,4'"),
    (["--bbox=5,51,7,49"], "--bbox '5,51,7,49'"),
    (["--bbox=5,49,5,51"], "--bbox '5,49,5,51'"),
    (["--bbox=5,-91,7,51"], "--bbox '5,-91,7,51'"),
    (["--bbox=5,nan,7,51"], "--bbox '5,nan,7,51'"),
    (["--area", "atlantis"], "unknown area atlantis"),
])
def test_what_cannot_build_is_refused_in_one_line(run, capsys, argv, said):
    with pytest.raises(SystemExit) as e:
        run(BOX, *argv)
    assert e.value.code == 2
    last = capsys.readouterr().err.rstrip().splitlines()[-1]
    assert "error: " in last and said in last


@pytest.mark.parametrize("flag", ["--satellite", "--terrain"])
def test_a_layer_that_needs_a_box_is_not_dropped(run, capsys, flag):
    # The build went on, and the ZIM came out without the layer asked for.
    with pytest.raises(SystemExit) as e:
        run(flag)
    assert e.value.code == 2
    assert f"{flag} needs --bbox" in capsys.readouterr().err
    with pytest.raises(Started):
        run(flag, BOX)


def test_no_source_of_tiles_is_one_line(tmp_path, monkeypatch, capsys):
    monkeypatch.chdir(tmp_path)
    with pytest.raises(SystemExit) as e:
        coz.main(["--name", "T"])
    assert e.value.code == 2
    assert "--mbtiles is needed" in capsys.readouterr().err.splitlines()[-1]


@pytest.mark.skipif(os.geteuid() == 0, reason="root may write anywhere")
def test_a_read_only_output_folder(run, tmp_path, capsys):
    (tmp_path / "ro").mkdir(mode=0o500)
    with pytest.raises(SystemExit) as e:
        run(BOX, "-o", "ro/x.zim")
    assert e.value.code == 2 and "cannot write" in capsys.readouterr().err


@pytest.mark.parametrize("argv", [
    [],                                                       # no box at all
    ["--bbox=172.8,-23.2,-176.5,-11.2"],                      # across the antimeridian
    ["--bbox=172.8,-23.2,183.5,-11.2"],                       # the same, unwrapped
    ["--bbox=-180,-85,180,85", "--terrain"],                  # ops/build-world-z13.sh
    ["--bbox=-180,-90,180,90"],
    ["--bbox= 5,49, 7,51 "],
    [BOX, "--map-center=-157.5,20.7"],
    [BOX, "--map-center", "7, 50"],
    [BOX, "--search-cache", "there", "--pbf", "there", "-o", "new.zim"],
    [BOX, "--overture-addresses", "the*", "--overture-places", "s3://bucket/x.parquet"],
    [BOX, "--overture-places", "gone", "--pbf", "gone", "--skip-address-extract"],
    [BOX, "--wiki-articles-source", "gone.zim"],              # not used without the bundling
])
def test_what_worked_still_does(run, argv):
    with pytest.raises(Started):
        run(*argv)


def test_a_missing_url_cache_is_only_warned_about(run, capsys):
    with pytest.raises(Started):
        run(BOX, "--overture-places", "there", "--url-cache", "gone.json")
    assert "gone.json does not exist" in capsys.readouterr().out


def test_the_scripts_boxes_pass():
    """Every box of the region registry and every preset."""
    from streetzim import area
    boxes = [a["bbox"] for a in coz.KNOWN_AREAS.values() if a.get("bbox")]
    for line in (ROOT / "cloud" / "regions.tsv").read_text(encoding="utf-8").splitlines():
        cols = line.split("\t")
        if not line.startswith("#") and len(cols) > 3:
            boxes.append(cols[2])
    assert len(boxes) > 50
    for box in boxes:
        area.normalize(coz.parse_bbox(box))
