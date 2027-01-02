"""One more process for work that waits for nothing the caller is still doing.

The caller hands over calls in the order in which it will need their results last. Whatever the process has not begun
when the caller gets there is done by the caller, and so is what the process gave back. The functions are the same on
both sides, and so are their results.
"""

from __future__ import annotations

import gc
import logging
import multiprocessing
import os
import pickle
from collections.abc import Callable
from concurrent.futures import Future, ProcessPoolExecutor
from typing import Any, Self

from . import issuer_pool, process_memory

LOGGER = logging.getLogger(__name__)

# What the process holds at its peak on a weekly dataset.
PROCESS_MIB = 1792

_kept: dict[str, Any] = {}


def once(name: str, make: Callable[[], Any]) -> Any:
    """In the process: the last value made under ``name``, so that calls in a row share what they read."""
    if name not in _kept:
        _kept.clear()
        gc.collect()
        _kept[name] = make()
    return _kept[name]


def _run(task: Callable[..., Any], fixed: dict[str, Any]) -> Any:
    version = issuer_pool.opened_version()
    growth = max(PROCESS_MIB - process_memory.own_memory_mib(), 0)
    if process_memory.free_memory_mib() < process_memory.SPARE_MIB + growth:
        # The caller does it then, and needs what was kept here for the next call.
        _kept.clear()
        process_memory.release_memory(version)
        raise MemoryError("the memory left belongs to the caller")
    return task(version, **fixed)


class SideProcess:
    """Runs ``task(version, **fixed)`` one after the other next to the caller, from ``start`` on."""

    def __init__(self, version: Any) -> None:
        self._version = version
        self._executor: ProcessPoolExecutor | None = None
        self._failed = False

    def __enter__(self) -> Self:
        return self

    def __exit__(self, failed: type[BaseException] | None, *_: object) -> None:
        if self._executor is not None:
            # Nobody reads the result of a build that was called off, and the process may have minutes to go.
            stop = getattr(self._executor, "terminate_workers", None) if failed else None  # since Python 3.14
            if stop is not None:
                stop()
            self._executor.shutdown(wait=True, cancel_futures=True)
            self._executor = None

    def start(self, *, claimed_mib: int = 0) -> bool:
        """Whether there is such a process, now that it is asked for.

        It needs a core and its memory, beside the ``claimed_mib`` that others may still take. Without them there is
        none yet, and the caller asks again later. A daemon may not have any.
        """
        if self._executor is None and not self._failed and not multiprocessing.current_process().daemon:
            cores = len(os.sched_getaffinity(0)) if hasattr(os, "sched_getaffinity") else os.cpu_count() or 1
            if cores > 2 and process_memory.memory_to_share_mib() - claimed_mib >= PROCESS_MIB:
                self._start()
        return self._executor is not None

    def _start(self) -> None:
        try:
            self._executor = ProcessPoolExecutor(
                1,
                mp_context=multiprocessing.get_context("spawn"),
                initializer=issuer_pool.open_version,
                initargs=(pickle.dumps(self._version), os.getpid()),
            )
        except (OSError, TypeError, AttributeError, pickle.PicklingError, NotImplementedError) as err:
            self._failed = True
            LOGGER.info("everything stays in one process: %s", type(err).__name__)

    def submit(self, task: Callable[..., Any], **fixed: Any) -> Future[Any] | None:
        if self._executor is None:
            return None
        try:
            return self._executor.submit(_run, task, fixed)
        except (OSError, RuntimeError) as err:  # a process that died is a RuntimeError, a thread that cannot start too
            # What stopped this process from starting stops the next one too.
            self._executor.shutdown(wait=False, cancel_futures=True)
            self._executor, self._failed = None, True
            LOGGER.warning("side process not available: %s", type(err).__name__)
            return None


def settle(future: Future[Any] | None) -> tuple[bool, Any]:
    """Whether the process did it, and its result. What it has not begun it will not begin after this."""
    if future is None or future.cancel():
        return False, None
    try:
        return True, future.result()
    except Exception as err:  # noqa: BLE001 - whatever it was, the caller does the work itself and meets it there
        LOGGER.warning("the side process gave its work back: %s", type(err).__name__)
        return False, None
