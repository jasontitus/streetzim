"""streetzim.workers.WorkerPool: the pool of every parallel builder step.

multiprocessing.Pool waited for ever when a worker was killed (the container's
memory limit). Each test that kills one runs in a child process with a time
limit, so such a pool fails here instead of hanging."""
from __future__ import annotations

import ast
import contextlib
import multiprocessing
import os
import signal
import subprocess
import sys
import textwrap
import threading
import time
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from streetzim import workers as W  # noqa: E402
from streetzim.workers import WorkerPool  # noqa: E402


def _double(n):
    return n * 2


def _fail(n):
    if n == 5:
        raise KeyError("tile five")
    return n


def _pid_after(seconds):
    time.sleep(seconds)
    return os.getpid()


def _start(value):
    os.environ["WORKER_START"] = value


def _started(_n):
    return os.environ["WORKER_START"]


def _run(tmp_path, body):
    """Run `body` as a program; its output. A hang fails the test."""
    script = tmp_path / "program.py"
    script.write_text(f"import sys\nsys.path.insert(0, {str(ROOT)!r})\n" + textwrap.dedent(body))
    r = subprocess.run([sys.executable, str(script)], capture_output=True, text=True, timeout=60)
    assert r.returncode == 0, r.stdout + r.stderr
    return r.stdout


def test_map_keeps_the_order_and_imap_gives_everything():
    with WorkerPool(2) as pool:
        assert pool.map(_double, range(50), chunksize=7) == [n * 2 for n in range(50)]
        assert sorted(pool.imap_unordered(_double, range(50), chunksize=7)) == [
            n * 2 for n in range(50)]
        assert pool.map(_double, []) == [] and list(pool.imap_unordered(_double, [])) == []


@pytest.mark.parametrize("run", [WorkerPool.map, lambda *a: list(WorkerPool.imap_unordered(*a))])
def test_a_workers_exception_is_raised_as_itself(run):
    with pytest.raises(KeyError, match="tile five"), WorkerPool(2) as pool:
        run(pool, _fail, range(20))


@pytest.mark.parametrize("run", [
    "with WorkerPool(2) as pool: pool.map(send, range(6))",
    "with WorkerPool(2) as pool: list(pool.imap_unordered(send, range(6)))",
    "pool = WorkerPool(2); next(pool.imap_unordered(send, range(1, 6))); pool._executor.submit(send, 0); "
    "time.sleep(1.5); pool.kill(); raise WorkerDied('killed')"])
def test_a_worker_killed_while_it_sends_its_result_ends_the_build(tmp_path, run):
    # The executor waited for the rest of the result for good.
    out = _run(tmp_path, f"""
        import multiprocessing, os, signal, time
        from streetzim.workers import WorkerDied, WorkerPool

        class Part:
            \"\"\"The start of a large result, then the out-of-memory killer.\"\"\"
            def __reduce__(self):
                q = Part.queue
                q._writer._send((1 << 20).to_bytes(4, "big") + b"x" * 1000)
                os.kill(os.getpid(), signal.SIGKILL)

        def send(n):
            if n == 0:
                import gc
                from multiprocessing.queues import SimpleQueue
                Part.queue = next(q for q in gc.get_objects() if type(q) is SimpleQueue)
                return Part()
            time.sleep(0.2)
            return n

        if __name__ == "__main__":
            try:
                {run}
            except WorkerDied as e:
                print("died:", e)
        """)
    assert "died:" in out


def test_a_pool_ended_while_a_result_is_sent_lets_the_build_end(tmp_path):
    # Within the watcher's first second.
    out = _run(tmp_path, """
        import time
        from streetzim.workers import WorkerPool

        def big(n):
            return b"x" * 300_000_000

        if __name__ == "__main__":
            for wait in (0.3, 0.5, 0.7):
                pool = WorkerPool(2)
                pool._executor.submit(big, 1)
                time.sleep(wait)
                pool.kill()
            print("ended")
        """)
    assert "ended" in out


def test_a_pool_dropped_unused_leaves_no_thread():
    pool = W.ProcessPoolExecutor(1)
    W.watch_workers(pool, every=0.05)
    watcher = next(t for t in threading.enumerate() if t.name == "worker-watch" and t.is_alive())
    time.sleep(0.3)                     # it has looked at the pool
    del pool
    watcher.join(5)
    assert not watcher.is_alive()


def test_the_items_are_taken_as_needed():
    taken = []

    def items():
        for n in range(1000):
            taken.append(n)
            yield n

    with WorkerPool(2) as pool:
        results = pool.imap_unordered(_double, items(), chunksize=3)
        next(results)
        # Two chunks per worker, and nothing beyond them.
        assert len(taken) <= 3 * 2 * W.CHUNKS_PER_WORKER
        results.close()
        # map() has to give them all back, but does not send them all out.
        most, submit = 0, pool._submit

        def counting(*args):
            nonlocal most
            future = submit(*args)
            if future is not None:
                running.append(future)
                most = max(most, sum(not f.done() for f in running))
            return future
        running = []
        pool._submit = counting
        pool.map(_pid_after, [0.01] * 40)
        assert most <= 2 * W.CHUNKS_PER_WORKER


def test_workers_run_their_initializer():
    with WorkerPool(1, initializer=_start, initargs=("here",)) as pool:
        assert pool.map(_started, [1]) == ["here"]


def test_an_error_does_not_wait_for_the_running_work():
    t0 = time.monotonic()
    with pytest.raises(ZeroDivisionError), WorkerPool(2) as pool:
        results = pool.imap_unordered(_pid_after, [0, 60, 60])
        pid = next(results)
        1 / 0  # noqa: B018
    assert time.monotonic() - t0 < 30
    with pytest.raises(ProcessLookupError):
        os.kill(pid, 0)


@pytest.mark.parametrize("call", ["pool.map(work, range(40))",
                                  "list(pool.imap_unordered(work, range(40), chunksize=4))"])
def test_a_killed_worker_ends_the_build_with_a_reason(tmp_path, call):
    out = _run(tmp_path, f"""
        import os, signal
        from streetzim.workers import WorkerDied, WorkerPool

        def work(n):
            if n == 9:
                os.kill(os.getpid(), signal.SIGKILL)
            return n

        if __name__ == "__main__":
            try:
                with WorkerPool(2) as pool:
                    {call}
            except WorkerDied as e:
                print(e)
        """)
    assert "out-of-memory killer" in out and "--cpus" in out


def test_a_killed_terrain_worker_fails_the_build(tmp_path):
    """The terrain step itself: it hung for ever, with no output."""
    pytest.importorskip("rasterio")
    pytest.importorskip("mercantile")
    out = _run(tmp_path, f"""
        import os, signal
        from streetzim import terrain as T

        def die(args):
            os.kill(os.getpid(), signal.SIGKILL)

        if __name__ == "__main__":
            T.CACHE_DIR = {str(tmp_path)!r}
            T._generate_one_terrain_tile = die
            T.plan_vrts = lambda plan, dem_dir, stats=None: ("g.vrt", "l.vrt")
            try:
                T.generate_terrain_tiles("7.39,43.715,7.46,43.765",
                                         {str(tmp_path / "terrain")!r}, max_zoom=9)
            except RuntimeError as e:
                print("failed:", e)
        """)
    assert "failed: a worker process ended unexpectedly" in out


POOLED = ["create_osm_zim.py", *sorted(
    str(p.relative_to(ROOT)) for p in (ROOT / "streetzim").rglob("*.py"))]


@pytest.mark.parametrize("path", POOLED)
def test_no_builder_step_uses_a_pool_that_can_hang(path):
    calls = [n.lineno for n in ast.walk(ast.parse((ROOT / path).read_text(encoding="utf-8")))
             if isinstance(n, ast.Call) and isinstance(n.func, ast.Attribute)
             and n.func.attr == "Pool"]
    assert not calls, f"{path}: lines {calls}: use streetzim.workers.WorkerPool"


def _cannot_start():
    raise ValueError("no such DEM")


class _Awkward(Exception):
    """Pickles, but cannot be made again from its args."""

    def __init__(self, a, b):
        super().__init__(f"{a} and {b}")


def _awkward(_n):
    raise _Awkward("this", "that")


@pytest.mark.parametrize("path", POOLED)
def test_every_executor_of_a_builder_step_ends_with_the_build(path):
    if path == "streetzim/workers.py":
        return
    tree = ast.parse((ROOT / path).read_text(encoding="utf-8"))
    watching = {f.name for f in ast.walk(tree) if isinstance(f, ast.FunctionDef)
                and any(isinstance(n, ast.Call) and ast.unparse(n.func) == "exit_with_parent"
                        for n in ast.walk(f))}
    for n in ast.walk(tree):
        if isinstance(n, ast.Call) and ast.unparse(n.func).endswith("ProcessPoolExecutor"):
            start = {k.arg: ast.unparse(k.value) for k in n.keywords}.get("initializer")
            assert start in watching, f"{path}:{n.lineno}: use streetzim.workers.WorkerPool"
        if isinstance(n, ast.With) and "ProcessPoolExecutor(" in ast.unparse(n.items[-1]):
            assert ast.unparse(n.body[0]) == f"watch_workers({ast.unparse(n.items[-1].optional_vars)})", (
                f"{path}:{n.lineno}: use streetzim.workers.WorkerPool")


def test_a_worker_that_cannot_start_says_why():
    # Both were reported as a process killed for lack of memory.
    with pytest.raises(ValueError, match="no such DEM"), \
            WorkerPool(2, initializer=_cannot_start) as pool:
        pool.map(_double, range(4))


def test_an_exception_that_does_not_pickle_is_told():
    with pytest.raises(RuntimeError, match="_Awkward: this and that"), WorkerPool(2) as pool:
        pool.map(_awkward, range(4))


@pytest.mark.parametrize("sig", [signal.SIGTERM, signal.SIGKILL])
@pytest.mark.parametrize("busy, pool", [
    (True, "WorkerPool(2)"), (False, "WorkerPool(2)"),
    # The two of the search step, which keep the results in order themselves.
    (False, "ProcessPoolExecutor(2, mp_context=multiprocessing.get_context('spawn'), "
            "initializer=_init_location_worker, initargs=({},))")])
def test_the_workers_end_with_the_build(tmp_path, sig, busy, pool):
    """They waited for ever for more work, and held the build's stdout: the
    `create_osm_zim.py | tee log` of the ops scripts never returned."""
    script = tmp_path / "program.py"
    script.write_text(f"import sys\nsys.path.insert(0, {str(ROOT)!r})\n" + textwrap.dedent(f"""
        import multiprocessing, os, time
        from concurrent.futures import ProcessPoolExecutor
        from streetzim.search_extract import _init_location_worker
        from streetzim.workers import WorkerPool

        def work(n):
            if n >= 2 and {busy}:
                time.sleep(120)
            time.sleep(0.2)
            return os.getpid()

        if __name__ == "__main__":
            pool = {pool}
            print(*set(pool.map(work, range(2))), flush=True)
            if {busy}:
                pool.map(work, range(2, 9))
            time.sleep(120)
        """))
    build = subprocess.Popen([sys.executable, str(script)], stdout=subprocess.PIPE, text=True)
    pids = []
    try:
        pids = [int(p) for p in build.stdout.readline().split()]
        assert pids
        time.sleep(0.3)
        build.send_signal(sig)
        reader = threading.Thread(target=build.stdout.read, daemon=True)     # the `tee`
        reader.start()
        reader.join(15)
        assert not reader.is_alive(), "stdout is still open"
        for pid in pids:
            with pytest.raises(ProcessLookupError):
                _gone(pid)
    finally:
        build.kill()
        build.wait()
        for pid in pids:
            with contextlib.suppress(ProcessLookupError):
                os.kill(pid, signal.SIGKILL)


def _gone(pid, within=5.0):
    """ProcessLookupError once `pid` is gone, a zombie included (an orphan
    may wait a while for a container's init to reap it)."""
    until = time.monotonic() + within
    while time.monotonic() < until:
        os.kill(pid, 0)
        with contextlib.suppress(OSError):
            if Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[0] == "Z":
                raise ProcessLookupError(pid)
        time.sleep(0.05)


def test_a_killed_pool_is_gone_when_kill_returns(monkeypatch):
    # The executor's thread reaps the workers as well; kill() returned before
    # it was done, and now and then a dead worker still counted as running.
    from concurrent.futures.process import _ExecutorManagerThread as Manager
    join = Manager._join_executor_internals

    def late(self, *args, **kwargs):
        time.sleep(0.5)
        return join(self, *args, **kwargs)
    monkeypatch.setattr(Manager, "_join_executor_internals", late)
    pool = WorkerPool(2)
    results = pool.imap_unordered(abs, range(100))
    next(results)
    results.close()
    manager = pool._executor._executor_manager_thread
    pool.kill()
    assert not manager.is_alive()
    assert multiprocessing.active_children() == []
