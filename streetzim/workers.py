"""Spawned worker processes for the builder's parallel steps.

`multiprocessing.Pool` replaces a worker that dies and never answers for the
chunk it was working on, so a build whose worker was killed (a container's
memory limit, most often) waits for ever. WorkerPool runs on
ProcessPoolExecutor, which notices, and raises WorkerDied instead; for a
worker killed while it sends its result, with the help of watch_workers.

The workers are spawned, never forked: they inherit no open GDAL handle, lock
or thread of the build. What they run must be importable by name. An exception
raised in a worker, or by its initializer, reaches the caller as itself; one
that cannot be pickled as a RuntimeError with its traceback.

A worker ends when the build does, however that ends (SIGKILL, the
out-of-memory killer, a SIGTERM no one handles). ProcessPoolExecutor's own
would wait for work for good, holding the build's stdout open, so that
`create_osm_zim.py | tee log` never returned.
"""
from __future__ import annotations

import multiprocessing
import os
import threading
import time
import traceback
import weakref
from collections import deque
from concurrent.futures import FIRST_COMPLETED, Future, ProcessPoolExecutor, wait
from concurrent.futures.process import BrokenProcessPool
from itertools import islice
from multiprocessing import connection
from typing import TYPE_CHECKING, Any, TypeVar

from streetzim.isolate import portable

if TYPE_CHECKING:
    from collections.abc import Callable, Iterable, Iterator

T = TypeVar("T")
R = TypeVar("R")

# Chunks handed out per worker: one to work on and one waiting. More would
# hold their arguments and results in memory without keeping a worker busier.
CHUNKS_PER_WORKER = 2


class WorkerDied(RuntimeError):
    """A worker process ended before it returned its result."""


_start_error: BaseException | None = None      # in a worker: its initializer's


def exit_with_parent() -> None:
    """End this worker when the build is gone: for the initializer of a
    ProcessPoolExecutor that is not a WorkerPool. Unlike isolate._watch_parent
    a thread will do: it sleeps on a pipe the build holds open (closed by the
    system when the build dies, a zombie included), and no worker's step
    keeps the GIL for long. That one stops a process group; workers have
    none of their own."""
    parent = multiprocessing.parent_process()

    def wait_for_it() -> None:
        assert parent is not None
        parent.join()
        os._exit(1)

    if parent is not None:
        threading.Thread(target=wait_for_it, name="parent-watch", daemon=True).start()


def watch_workers(executor: ProcessPoolExecutor, every: float = 1.0, grace: float = 3.0) -> None:
    """Have `executor` notice a worker killed half way through sending its
    result. Its manager thread then waits for the rest, which cannot come, nor
    can the end of the pipe: this process and the other workers hold it open.
    So those are ended and this side of the pipe is closed, and the executor
    fails with BrokenProcessPool as for any other death."""
    processes: Any = getattr(executor, "_processes", None)
    results: Any = getattr(executor, "_result_queue", None)
    known = weakref.ref(executor)               # to be dropped without shutdown()

    def watch() -> None:
        manager: Any = None                     # started with the first chunk
        dead_since: float | None = None
        while True:
            time.sleep(every)
            if manager is None:
                pool: Any = known()
                manager = getattr(pool, "_executor_manager_thread", None)
                if manager is None:
                    if pool is None or getattr(pool, "_shutdown_thread", True):
                        return
                    del pool
                    continue
                del pool
            if not manager.is_alive():
                return                          # shut down, or it noticed
            workers = list(processes.values())
            # Asking the sentinels first: exitcode reaps, which is the
            # manager's to do unless it is stuck.
            if not connection.wait([w.sentinel for w in workers], 0):
                continue
            if dead_since is None:
                dead_since = time.monotonic()
            if time.monotonic() - dead_since < grace or not any(w.exitcode for w in workers):
                continue
            for w in workers:
                w.terminate()
            results._writer.close()
            return

    if processes is not None and hasattr(results, "_writer"):
        threading.Thread(target=watch, name="worker-watch", daemon=True).start()


def _start_worker(initializer: Callable[..., object] | None, initargs: tuple[Any, ...]) -> None:
    global _start_error
    exit_with_parent()
    if initializer is None:
        return
    try:
        initializer(*initargs)
    except Exception as e:  # noqa: BLE001 -- raised by the first chunk instead
        # ProcessPoolExecutor would only say that a process ended.
        _start_error = portable(e, traceback.format_exc())


def _run_chunk(fn: Callable[[T], R], chunk: list[T]) -> list[R]:
    if _start_error is not None:
        raise _start_error
    try:
        return [fn(item) for item in chunk]
    except Exception as e:
        told = portable(e, traceback.format_exc())
        if told is e:
            raise
        raise told from None


class WorkerPool:
    """`workers` spawned processes. Use as a context manager, or call close()
    (all is done) or kill() (stop now) at the end.

    At most CHUNKS_PER_WORKER chunks per worker are out at once, so `items`
    may be a generator of millions."""

    def __init__(self, workers: int, initializer: Callable[..., object] | None = None,
                 initargs: tuple[Any, ...] = ()) -> None:
        self._pending = max(1, workers) * CHUNKS_PER_WORKER
        self._executor = ProcessPoolExecutor(
            max_workers=max(1, workers), mp_context=multiprocessing.get_context("spawn"),
            initializer=_start_worker, initargs=(initializer, initargs))
        watch_workers(self._executor)

    def __enter__(self) -> WorkerPool:
        return self

    def __exit__(self, exc_type: object, exc: object, tb: object) -> None:
        if exc_type is None:
            self.close()
        else:
            self.kill()

    def close(self) -> None:
        """Wait for the workers to finish and end them."""
        self._executor.shutdown(wait=True)

    def kill(self) -> None:
        """End the workers without waiting for what they are doing."""
        # ProcessPoolExecutor.terminate_workers() is this, from Python 3.14.
        running: dict[int, Any] = dict(getattr(self._executor, "_processes", None) or {})
        manager: Any = getattr(self._executor, "_executor_manager_thread", None)
        results: Any = getattr(self._executor, "_result_queue", None)
        for process in running.values():
            process.terminate()
        self._executor.shutdown(wait=False, cancel_futures=True)
        # The executor's own thread reaps the workers too. Whichever of the two
        # comes second may take a worker for still running, so let it end first.
        if manager is not None:
            manager.join(2)
            if manager.is_alive() and hasattr(results, "_writer"):
                results._writer.close()         # as watch_workers does
            manager.join(10)
        for process in running.values():
            process.join(10)

    def _submit(self, fn: Callable[[T], R], items: Iterator[T],
                chunksize: int) -> Future[list[R]] | None:
        chunk = list(islice(items, max(1, chunksize)))
        return self._executor.submit(_run_chunk, fn, chunk) if chunk else None

    def map(self, fn: Callable[[T], R], items: Iterable[T], chunksize: int = 1) -> list[R]:
        """fn of every item, in the order of `items`."""
        source = iter(items)
        out: list[R] = []
        pending: deque[Future[list[R]]] = deque()
        try:
            while True:
                while len(pending) < self._pending:
                    future = self._submit(fn, source, chunksize)
                    if future is None:
                        break
                    pending.append(future)
                if not pending:
                    return out
                out += pending.popleft().result()
        except BrokenProcessPool as e:
            raise _died() from e
        finally:
            for future in pending:
                future.cancel()

    def imap_unordered(self, fn: Callable[[T], R], items: Iterable[T],
                       chunksize: int = 1) -> Iterator[R]:
        """fn of every item, as they come in."""
        source = iter(items)
        pending: set[Future[list[R]]] = set()
        try:
            while True:
                while len(pending) < self._pending:
                    future = self._submit(fn, source, chunksize)
                    if future is None:
                        break
                    pending.add(future)
                if not pending:
                    return
                done, pending = wait(pending, return_when=FIRST_COMPLETED)
                while done:                 # pop: the results are not kept
                    yield from done.pop().result()
        except BrokenProcessPool as e:
            raise _died() from e
        finally:
            for future in pending:
                future.cancel()


def _died() -> WorkerDied:
    return WorkerDied(
        "a worker process ended unexpectedly (see the output above), often "
        "because the out-of-memory killer stopped it: then give the build "
        "more memory, or fewer processes (--cpus)")
