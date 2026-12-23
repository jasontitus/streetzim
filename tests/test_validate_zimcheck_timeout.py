"""validate_zim's zimcheck time limit: 5400 s unless STREETZIM_ZIMCHECK_TIMEOUT
gives a positive number of seconds up to a day (a busy host ran zimru on the 35 GB and
61 GB maps past 1800 s, 2026-10-18)."""
import importlib.util
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("validate_zim", ROOT / "cloud" / "validate_zim.py")
V = importlib.util.module_from_spec(spec)
spec.loader.exec_module(V)


@pytest.mark.parametrize("value, want", [(None, 5400.0), ("", 5400.0), ("7200", 7200.0),
                                         ("90.5", 90.5), ("0", 5400.0), ("-5", 5400.0),
                                         ("abc", 5400.0), ("inf", 5400.0), ("nan", 5400.0),
                                         ("1e9", 5400.0), ("86400", 86400.0)])
def test_the_limit(monkeypatch, value, want):
    if value is None:
        monkeypatch.delenv("STREETZIM_ZIMCHECK_TIMEOUT", raising=False)
    else:
        monkeypatch.setenv("STREETZIM_ZIMCHECK_TIMEOUT", value)
    assert V._zimcheck_timeout() == want


def test_the_check_uses_it(monkeypatch, tmp_path):
    seen = {}

    def fake_run(cmd, **kw):
        seen["timeout"] = kw.get("timeout")
        raise subprocess.TimeoutExpired(cmd, kw.get("timeout"))

    zimcheck = tmp_path / "zimcheck"
    zimcheck.write_text("#!/bin/sh\nexit 0\n")
    zimcheck.chmod(0o755)
    monkeypatch.setenv("ZIMRU_ZIMCHECK", str(zimcheck))
    monkeypatch.setenv("STREETZIM_ZIMCHECK_TIMEOUT", "4321")
    monkeypatch.setattr(subprocess, "run", fake_run)   # imported inside the check
    status, msg = V._chk_zimcheck_external(str(tmp_path / "x.zim"))
    assert seen["timeout"] == 4321.0
    assert (status, msg) == ("fail", "zimcheck timed out after 4321 s")


# ---- the verdict ----------------------------------------------------------

HEAD = "[INFO] Checking zim file x.zim\n[INFO] Zimcheck version is 3.8.0\n"
PASS = "[INFO] Overall Test Status: Pass\n[INFO] Total time taken by zimcheck: <3 seconds.\n"
FAIL = "[INFO] Overall Test Status: Fail\n[INFO] Total time taken by zimcheck: <3 seconds.\n"
OCEAN = "[ERROR] Empty Article: tiles/5/1/2.pbf\n"
BROKEN = "[ERROR] Empty Article: index.html\n"


def _run(monkeypatch, tmp_path, output, exit_line, *, require=False):
    """The check's answer for a zimcheck that prints ``output``, then runs
    ``exit_line``."""
    (tmp_path / "said").write_text(output)
    zimcheck = tmp_path / "zimcheck"
    zimcheck.write_text(f'#!/bin/sh\ncat "{tmp_path}/said"\n{exit_line}\n')
    zimcheck.chmod(0o755)
    monkeypatch.setenv("ZIMRU_ZIMCHECK", str(zimcheck))
    if require:
        monkeypatch.setenv("STREETZIM_REQUIRE_ZIMCHECK", "1")
    else:
        monkeypatch.delenv("STREETZIM_REQUIRE_ZIMCHECK", raising=False)
    return V._chk_zimcheck_external(str(tmp_path / "x.zim"))


@pytest.mark.parametrize("require", [False, True])
@pytest.mark.parametrize("output, exit_line, says", [
    (HEAD, "kill -9 $$", "killed by signal 9"),
    (HEAD + PASS, "kill -11 $$", "killed by signal 11"),
    ("", "exit 0", "without a verdict"),
    ("zimcheck: unknown option\n", "exit 1", "unknown option"),
    (HEAD, "exit 137", "exited 137"),                 # killed in a container
    (HEAD + OCEAN, "exit 1", "without a verdict"),    # died after its first finding
    (HEAD + FAIL, "exit 1", "no error block"),
    (HEAD + PASS, "exit 1", "no error block"),
    (HEAD + BROKEN + FAIL, "exit 1", "unexpected zimcheck block"),
    ("[INFO] link to: Overall Test Status: Pass\n" + HEAD + FAIL, "exit 0", "no error block"),
])
def test_only_a_verdict_passes(monkeypatch, tmp_path, output, exit_line, says, require):
    status, msg = _run(monkeypatch, tmp_path, output, exit_line, require=require)
    assert status == "fail" and says in msg, msg


def test_pass_and_the_known_false_positives_still_pass(monkeypatch, tmp_path):
    assert _run(monkeypatch, tmp_path, HEAD + PASS, "exit 0", require=True)[0] == "pass"
    # zimcheck itself says Fail; every block it gives is a known-OK one
    status, msg = _run(monkeypatch, tmp_path, HEAD + OCEAN * 2 + FAIL, "exit 1", require=True)
    assert status == "pass" and "known-OK" in msg


@pytest.mark.parametrize("log", ["adversarial/monaco-zimcheck.txt", "full-profile-zimcheck.txt",
                                 "golden-zimcheck.txt"])
def test_real_zimcheck_3_8_logs_pass(monkeypatch, tmp_path, log):
    text = (ROOT / "benchmarks/build-review/china-spatial-20261004" / log).read_text()
    assert _run(monkeypatch, tmp_path, text, "exit 0", require=True)[0] == "pass"


@pytest.mark.parametrize("output, exit_line", [
    ("dyld[1]: Library not loaded: libxapian.30.dylib\n", "exit 134"),
    ("zimcheck: error while loading shared libraries: libzim.so.9: cannot open\n", "exit 127")])
def test_a_zimcheck_that_cannot_start_is_skipped_or_refused(monkeypatch, tmp_path, output, exit_line):
    status, _ = _run(monkeypatch, tmp_path, output, exit_line)
    assert status == "skip"
    status, msg = _run(monkeypatch, tmp_path, output, exit_line, require=True)
    assert status == "fail" and "STREETZIM_REQUIRE_ZIMCHECK=1" in msg


def test_an_unrunnable_zimcheck_is_skipped_or_refused(monkeypatch, tmp_path):
    zimcheck = tmp_path / "zimcheck"
    zimcheck.write_text("not a program")          # no execute permission
    monkeypatch.setenv("ZIMRU_ZIMCHECK", str(zimcheck))
    monkeypatch.delenv("STREETZIM_REQUIRE_ZIMCHECK", raising=False)
    assert V._chk_zimcheck_external("x.zim")[0] == "skip"
    monkeypatch.setenv("STREETZIM_REQUIRE_ZIMCHECK", "1")
    assert V._chk_zimcheck_external("x.zim")[0] == "fail"


# ---- output that is not UTF-8 ---------------------------------------------

LATIN1 = (b"[ERROR] Invalid internal links found: 1\n"
          b"  The following links:\n- caf\xe9.html\n(/caf\xe9.html) were not found in article a.html\n")


def _zimcheck_saying(tmp_path, said, rc):
    (tmp_path / "said").write_bytes(said)
    zimcheck = tmp_path / "zimcheck"
    zimcheck.write_text(f'#!/bin/sh\ncat "{tmp_path}/said"\nexit {rc}\n')
    zimcheck.chmod(0o755)
    return zimcheck


def test_a_broken_link_that_is_not_utf8_fails(monkeypatch, tmp_path):
    """zimcheck prints links percent-decoded: "caf%E9.html" is one byte that is
    not UTF-8. Decoding it raised, which read as a zimcheck that cannot run."""
    monkeypatch.setenv("ZIMRU_ZIMCHECK", str(_zimcheck_saying(
        tmp_path, HEAD.encode() + LATIN1 + FAIL.encode(), 1)))
    monkeypatch.delenv("STREETZIM_REQUIRE_ZIMCHECK", raising=False)
    status, msg = V._chk_zimcheck_external("x.zim")
    assert status == "fail" and "unexpected zimcheck block" in msg, msg


def test_only_an_os_error_is_a_zimcheck_that_cannot_run(monkeypatch, tmp_path):
    monkeypatch.setenv("ZIMRU_ZIMCHECK", str(_zimcheck_saying(tmp_path, PASS.encode(), 0)))
    monkeypatch.delenv("STREETZIM_REQUIRE_ZIMCHECK", raising=False)
    # A NUL in the path: ValueError, a fault of the call, not of the install.
    assert V._check("z", "error", V._chk_zimcheck_external, "a\0b.zim").status == "fail"
