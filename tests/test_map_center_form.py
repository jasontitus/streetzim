"""The documented form of a western --map-center is one argparse takes: after
a space, "-157.5,20.7" reads as an option."""
from __future__ import annotations

import re
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent


@pytest.mark.parametrize("script", ["create_osm_zim.py", "cloud/repackage_zim.py"])
def test_the_help_gives_a_form_that_parses(script):
    def run(*args):
        return subprocess.run([sys.executable, str(ROOT / script), *args], capture_output=True, text=True, cwd=ROOT)
    text = " ".join(run("--help").stdout.split())
    form = re.search(r"Format: (\S+)", text)
    assert form, text
    # Refused for what is still missing, not for the centre.
    err = run(form[1]).stderr
    assert "expected one argument" not in err and "unrecognized" not in err, err
    assert form[1].startswith("--map-center=-")


def test_the_operator_note_uses_it():
    text = (ROOT / "ops" / "docs" / "remote-rebuild.md").read_text(encoding="utf-8")
    assert not re.search(r"--map-center[ \"']+-", text)
