"""ops/cloud/rollout_viewer_patch.sh, run on a stand-in project with every
command that patches, serves, checks or uploads replaced: what a second
rollout does with the regions of the first."""
from __future__ import annotations

import os
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "ops/cloud/rollout_viewer_patch.sh"

PYTHON = """#!/bin/bash
case "$1" in
  cloud/patch_viewer_inplace.py) echo "$2" >> patched.txt;;
  -|-c) cat > /dev/null;;          # reads what it is given, like the real one
esac
exit 0
"""
NODE = """#!/bin/bash
echo "NO OVERLAPS"; echo "all 7 devices passed"; echo '{"styleLoaded":true}'
"""
UPLOAD = """#!/bin/bash
echo "$1" >> uploaded.txt
[ "$1" = slow ] && exit 6
exit 0
"""


def _exe(p: Path, text: str) -> None:
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(text)
    p.chmod(0o755)


@pytest.fixture
def project(tmp_path):
    text = SCRIPT.read_text().replace("/storage/streetzim", str(tmp_path))
    _exe(tmp_path / "cloud/rollout_viewer_patch.sh", text)
    _exe(tmp_path / "cloud/upload_validated.sh", UPLOAD)
    _exe(tmp_path / "cloud/kiwix_viewer_gate.sh", "#!/bin/bash\n")
    _exe(tmp_path / "venv-linux/bin/python3", PYTHON)
    _exe(tmp_path / ".browser-libs/node-v20.18.1-linux-x64/bin/node", NODE)
    _exe(tmp_path / "tools/kiwix-tools_x/kiwix-serve", "#!/bin/bash\n")
    for name, out in (("ss", ""), ("curl", "printf 200"), ("sleep", ""), ("pgrep", ""), ("git", "")):
        _exe(tmp_path / "bin" / name, f"#!/bin/bash\n{out}\n")
    (tmp_path / "tmp").mkdir()
    rows = ["id\tzim\tterm\tbytes"]
    for rid in ("one", "slow", "gone"):
        rows.append(f"{rid}\tosm-{rid}.zim\tTown\t1000")
        if rid != "gone":
            (tmp_path / f"osm-{rid}.zim").write_bytes(b"x")
    (tmp_path / "rollout-viewer.tsv").write_text("\n".join(rows) + "\n")
    return tmp_path


def _viewer(project: Path, code: str) -> None:
    for d in ("resources/viewer", "web/drive/viewer"):
        (project / d).mkdir(parents=True, exist_ok=True)
        stamp = f"var SZ_VIEWER_BUILD = '{code}';" if code else ""
        (project / d / "index.html").write_text(f"<script>{stamp}</script>")


def _run(project: Path) -> tuple[subprocess.CompletedProcess, list[str]]:
    sent = project / "uploaded.txt"
    sent.unlink(missing_ok=True)
    env = {**os.environ, "PATH": f"{project}/bin:{os.environ['PATH']}", "CHROME_PATH": "/none"}
    r = subprocess.run(["bash", str(project / "cloud/rollout_viewer_patch.sh")],
                       env=env, capture_output=True, text=True, timeout=60)
    return r, sent.read_text().split() if sent.exists() else []


def _counts(r) -> dict:
    tail = r.stdout[r.stdout.rindex("complete ==="):].splitlines()[1:]
    return {k: int(n) for k, n in (line.split() for line in tail if line.strip())}


def test_a_new_viewer_goes_to_regions_an_earlier_rollout_shipped(project):
    _viewer(project, "0123abcd")
    r, sent = _run(project)
    assert r.returncode == 0, r.stdout + r.stderr
    assert sent == ["one", "slow"]
    assert _counts(r) == {"uploaded": 1, "upload-pending": 1, "missing": 1}

    # The same viewer again: those two are done, and the log says so.
    r, sent = _run(project)
    assert sent == []
    assert _counts(r) == {"uploaded": 1, "upload-pending": 1, "missing": 1}
    for rid in ("one", "slow"):
        assert f"=== {rid}  already shipped with viewer 0123abcd" in r.stdout

    # The next viewer: every region again, and counts of this rollout only.
    _viewer(project, "4567cdef")
    r, sent = _run(project)
    assert sent == ["one", "slow"]
    assert "already shipped" not in r.stdout
    assert _counts(r) == {"uploaded": 1, "upload-pending": 1, "missing": 1}


def test_rows_that_name_no_viewer_do_not_count_as_shipped(project):
    """The status file of the rollouts before the column was there."""
    _viewer(project, "4567cdef")
    (project / "rollout-viewer-status.tsv").write_text(
        "id\tstatus\tzim\tfinished\none\tuploaded\tosm-one.zim\t2026-10-22T10:00:00-07:00\n")
    r, sent = _run(project)
    assert sent == ["one", "slow"]
    assert _counts(r)["uploaded"] == 1


def test_a_viewer_without_its_code_is_not_rolled_out(project):
    _viewer(project, "")
    r, sent = _run(project)
    assert r.returncode == 1 and "SZ_VIEWER_BUILD" in r.stderr
    assert sent == [] and not (project / "patched.txt").exists()
