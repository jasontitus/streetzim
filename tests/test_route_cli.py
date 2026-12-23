"""cloud/route_cli.py's command line: its exit code and its coordinates."""
from __future__ import annotations

import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from cloud import route_cli  # noqa: E402
from tests.szrg_reader import parse_szrg_bytes  # noqa: E402
from tests.szrg_spatial import build_spatial  # noqa: E402
from tests.test_routing_contraflow_compat import NONE, RES  # noqa: E402
from tests.test_routing_worker_v3 import _pack_v4_graph_cls, _spatial_graph_from_dir  # noqa: E402


@pytest.fixture
def run(tmp_path, monkeypatch, capsys):
    """Runs the CLI over two streets near Cape Town that do not meet:
    0 - 1 - 2, and 3 - 4 - 5 some way north."""
    nodes = [(-339_000_000 + street * 100_000, 184_000_000 + i * 6_000) for street in (0, 1) for i in range(3)]
    edges = [(a, b, 500, 30, NONE, 0, RES) for i in (0, 1, 3, 4) for a, b in ((i, i + 1), (i + 1, i))]
    build_spatial(parse_szrg_bytes(_pack_v4_graph_cls(nodes, edges)), cell_scale=10, output_dir=tmp_path)
    monkeypatch.setattr(route_cli, "load_spatial_from_zim", lambda zim: _spatial_graph_from_dir(tmp_path))
    points = [f"{lat / 1e7},{lon / 1e7}" for lat, lon in nodes]

    def run(src, dst, *more):
        monkeypatch.setattr(sys, "argv", ["route_cli.py", "--zim=x.zim", f"--src={points[src]}",
                                          f"--dst={points[dst]}", *more])
        return route_cli.main(), capsys.readouterr().out
    return run


@pytest.mark.parametrize("mode", ["astar", "all"])
def test_the_exit_code_says_if_a_route_was_found(run, mode):
    code, out = run(0, 2, f"--mode={mode}")
    assert code == 0 and "route OK" in out
    code, out = run(0, 5, f"--mode={mode}")                 # the other street
    assert code == 1 and "no route" in out and "route OK" not in out


def test_the_unsafe_two_way_search_is_gone():
    assert not [n for n in dir(route_cli) if "bidir" in n]


@pytest.mark.parametrize("error,shown", [
    (lambda: route_cli.NoHighwayNear("no highway-tier node"), True),
    (lambda: RuntimeError("cell 7 is damaged"), False)])
def test_only_a_missing_highway_is_no_route(run, monkeypatch, error, shown):
    """A damaged graph was reported as "no route"."""
    def fail(*a, **k):
        raise error()
    monkeypatch.setattr(route_cli, "nearest_node_filtered", fail)
    if shown:
        code, out = run(0, 2, "--mode=hwy2")
        assert code == 1 and "no highway-tier node" in out
    else:
        with pytest.raises(RuntimeError, match="damaged"):
            run(0, 2, "--mode=hwy2")
