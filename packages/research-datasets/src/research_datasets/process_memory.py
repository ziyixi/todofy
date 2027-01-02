"""How much memory there is for more processes, and giving back what a step no longer needs."""

from __future__ import annotations

import ctypes
import gc
import sys
from contextlib import suppress
from pathlib import Path
from typing import Any

import pyarrow as pa

# What the build itself grows to on a weekly dataset, and what it may always still grow by.
CALLER_MIB = 3072
GROWTH_MIB = 512
# Nobody's: a container this close to its limit ends the build.
SPARE_MIB = 896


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


def own_memory_mib(*, status: Path = Path("/proc/self/status")) -> int:
    """Memory of this process that the kernel cannot drop, 0 where the system does not say."""
    try:
        rows = dict(line.split(":", 1) for line in status.read_text().splitlines())
        return int(rows["RssAnon"].split()[0]) // 1024
    except (OSError, KeyError, ValueError):
        return 0


def memory_to_share_mib() -> int:
    """What other processes may take: the free memory less what the build itself still grows by."""
    return free_memory_mib() - SPARE_MIB - max(CALLER_MIB - own_memory_mib(), GROWTH_MIB)


def clear_version_cache(version: Any) -> None:
    clear_fn = getattr(version, "clear_cache", None)
    if callable(clear_fn):
        clear_fn()


def release_memory(version: Any) -> None:
    """Give back what the last step read and freed, to the system too."""
    clear_version_cache(version)
    gc.collect()
    pa.default_memory_pool().release_unused()
    if sys.platform.startswith("linux"):
        with suppress(Exception):
            ctypes.CDLL("libc.so.6").malloc_trim(0)
