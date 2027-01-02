"""Per-issuer work on a few processes, as many as the free memory holds.

An issuer's figures follow from its own filings, so the replay of thousands of filing histories can be shared out.
Every result equals a serial run's: the processes call the same functions, results come back in order, and whatever a
process did not finish is computed by the caller.
"""

from __future__ import annotations

import gc
import logging
import multiprocessing
import os
import pickle
import threading
import time
from collections.abc import Callable, Hashable, Iterator, Sequence
from concurrent.futures import Future, ProcessPoolExecutor, wait
from concurrent.futures.process import BrokenProcessPool
from contextlib import suppress
from pathlib import Path
from typing import Any, Self

LOGGER = logging.getLogger(__name__)

ISSUERS_PER_TASK = 32
# What one process holds at its peak, and what the caller itself may still grow by.
WORKER_MIB = 700
RESERVE_MIB = 2560
# With less than this left, a process gives its next batch back to the caller instead of starting it.
LOWEST_MIB = 1536

_version: Any = None
# What is being derived in the background, by the cache directory it is written to.
_ahead: dict[str, list[tuple[Future[Any], Hashable, frozenset[str]]]] = {}


def _cgroup_free_bytes(root: Path) -> int | None:
    """What the container may still allocate: its limit less what the kernel cannot drop. None without a limit."""
    try:
        limit = int((root / "memory.max").read_text())
    except (OSError, ValueError):  # no such counter outside a container, `max` without a limit
        return None
    try:
        rows = dict(line.split() for line in (root / "memory.stat").read_text().splitlines())
        held = int(rows["anon"]) + int(rows["shmem"]) + int(rows["kernel"]) - int(rows["slab_reclaimable"])
    except (OSError, KeyError, ValueError):
        return 0
    return limit - held


def free_memory_mib(*, meminfo: Path = Path("/proc/meminfo"), cgroup: Path = Path("/sys/fs/cgroup")) -> int:
    """Memory this process could still use, 0 where the system does not say."""
    try:
        fields = dict(line.split(":", 1) for line in meminfo.read_text().splitlines())
        free = int(fields["MemAvailable"].split()[0]) * 1024
    except (OSError, KeyError, ValueError):
        return 0
    limited = _cgroup_free_bytes(cgroup)
    return max(0, free if limited is None else min(free, limited)) // 2**20


def worker_count(tasks: int, *, beside_mib: int = 0) -> int:
    """Processes worth starting for ``tasks``: one core stays with the caller, and memory decides the rest.

    Another process of the caller's may still grow to ``beside_mib``. It takes no core from these: the caller mostly
    waits for them while they run. A process that was started for a caller starts none itself: the caller counted on
    that.
    """
    if _version is not None:
        return 0
    try:
        cores = len(os.sched_getaffinity(0))
    except AttributeError:
        cores = os.cpu_count() or 1
    memory = free_memory_mib() - RESERVE_MIB - beside_mib
    return max(0, min(cores - 1, tasks // 2, memory // WORKER_MIB))


def _leave_with(parent: int) -> None:
    while os.getppid() == parent:
        time.sleep(1.0)
    os._exit(1)


def open_version(payload: bytes, parent: int) -> None:
    """What a process starts with: the dataset its calls read, and the end of its caller as its own."""
    global _version
    import pyarrow as pa

    # A caller that was killed cannot stop its processes.
    threading.Thread(target=_leave_with, args=(parent,), daemon=True).start()
    with suppress(OSError):
        os.nice(5)
    pa.set_cpu_count(1)
    _version = pickle.loads(payload)


def opened_version() -> Any:
    return _version


def _run(task: Callable[..., Any], ciks: Sequence[str], fixed: dict[str, Any]) -> Any:
    import pyarrow as pa

    if free_memory_mib() < LOWEST_MIB:
        raise MemoryError("the memory left belongs to the caller")
    try:
        return task(_version, ciks, **fixed)
    finally:
        if hasattr(_version, "clear_cache"):
            _version.clear_cache()
        gc.collect()
        pa.default_memory_pool().release_unused()


class IssuerPool:
    """Runs ``task(version, ciks, **fixed)`` for batches of issuers; with no processes, here and now."""

    def __init__(self, version: Any, issuers: int, *, beside_mib: int = 0) -> None:
        self._version = version
        self._executor: ProcessPoolExecutor | None = None
        self._failed = False
        self._directory = ""
        self._running: list[Future[Any]] = []
        workers = worker_count(issuers // ISSUERS_PER_TASK, beside_mib=beside_mib)
        if workers < 2:
            return
        try:
            payload = pickle.dumps(version)
            self._executor = ProcessPoolExecutor(
                workers,
                mp_context=multiprocessing.get_context("spawn"),
                initializer=open_version,
                initargs=(payload, os.getpid()),
            )
        except (OSError, TypeError, AttributeError, pickle.PicklingError, NotImplementedError) as err:
            LOGGER.info("issuers stay in one process: %s", type(err).__name__)

    def __enter__(self) -> Self:
        return self

    def __exit__(self, *_: object) -> None:
        if self._directory:
            _ahead.pop(self._directory, None)
            wait([future for future in self._running if not future.cancel()])
        if self._executor is not None:
            self._executor.shutdown(wait=True, cancel_futures=True)
            self._executor = None

    @property
    def parallel(self) -> bool:
        return self._executor is not None and not self._failed

    def _submit(self, task: Callable[..., Any], ciks: Sequence[str], fixed: dict[str, Any]) -> Future[Any] | None:
        if self._executor is None or self._failed:
            return None
        try:
            return self._executor.submit(_run, task, ciks, fixed)
        except (OSError, BrokenProcessPool) as err:
            # What stopped this process from starting stops the next one too: the caller does the rest.
            self._failed = True
            LOGGER.warning("issuer process not available: %s", type(err).__name__)
            return None

    def map(self, task: Callable[..., Any], batches: Sequence[Sequence[str]], **fixed: Any) -> Iterator[Any]:
        """The result of every batch, in the order of ``batches``."""
        futures = [self._submit(task, batch, fixed) for batch in batches]
        for batch, future in zip(batches, futures, strict=True):
            if future is not None:
                try:
                    result = future.result()
                except (BrokenProcessPool, MemoryError, pickle.PicklingError) as err:
                    LOGGER.warning("an issuer process gave its batch back: %s", type(err).__name__)
                else:
                    yield result
                    continue
            yield task(self._version, batch, **fixed)

    def derive_ahead(
        self,
        ciks: Sequence[str],
        directory: Path | None,
        tasks: Sequence[tuple[Hashable, Callable[..., Any], dict[str, Any]]],
    ) -> None:
        """Fill the cache in ``directory`` while the caller goes on with other work; the pool's last calls.

        Each of ``tasks`` is the name that ``settle`` waits for, the function and its arguments, in the order in which
        the caller will need them.
        """
        if self._executor is None or directory is None:
            return
        self._directory = str(directory)
        running = _ahead.setdefault(self._directory, [])
        for name, task, fixed in tasks:
            for start in range(0, len(ciks), ISSUERS_PER_TASK):
                batch = list(ciks[start : start + ISSUERS_PER_TASK])
                future = self._submit(task, batch, fixed)
                if future is not None:
                    self._running.append(future)
                    running.append((future, name, frozenset(batch)))
        # The processes leave, and give their memory back, as soon as nothing is left to take.
        self._executor.shutdown(wait=False)


def settle(directory: Path, name: Hashable, ciks: Sequence[str]) -> None:
    """Wait until no process is still deriving ``name`` for ``ciks``; what failed is left to the caller."""
    wanted = set(ciks)
    for future, their_name, batch in _ahead.get(str(directory), ()):
        if their_name == name and wanted & batch:
            with suppress(Exception):
                future.result()
