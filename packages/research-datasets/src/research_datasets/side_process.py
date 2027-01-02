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
from concurrent.futures.process import BrokenProcessPool
from typing import Any, Self

from . import issuer_pool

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
    if issuer_pool.free_memory_mib() < issuer_pool.LOWEST_MIB:
        raise MemoryError("the memory left belongs to the caller")
    return task(issuer_pool.opened_version(), **fixed)


class SideProcess:
    """Runs ``task(version, **fixed)`` one after the other next to the caller; without the memory for it, not at all."""

    def __init__(self, version: Any) -> None:
        self._version = version
        self._executor: ProcessPoolExecutor | None = None
        self._asked = False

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

    @property
    def open(self) -> bool:
        """Whether there is such a process; the first time it is asked, the memory left decides."""
        if not self._asked:
            self._asked = True
            cores = len(os.sched_getaffinity(0)) if hasattr(os, "sched_getaffinity") else os.cpu_count() or 1
            if cores > 2 and issuer_pool.free_memory_mib() >= issuer_pool.RESERVE_MIB + PROCESS_MIB:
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
            LOGGER.info("everything stays in one process: %s", type(err).__name__)

    def submit(self, task: Callable[..., Any], **fixed: Any) -> Future[Any] | None:
        if not self.open or self._executor is None:
            return None
        try:
            return self._executor.submit(_run, task, fixed)
        except (OSError, BrokenProcessPool) as err:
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
