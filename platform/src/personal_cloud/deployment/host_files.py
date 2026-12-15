"""The daemon's reads and writes of the files it shares with root on the host: the connector upgrade bridge's
(contracts/connector-upgrade-v1) and the host converge's (contracts/host-converge-v1).

Root reads every file the daemon writes through its directory with `O_NOFOLLOW` and requires a regular file with one
link, owned by the daemon's user, within its cap. So the daemon writes each one as a new file of its own (`O_EXCL`, mode
0600) beside the final name, syncs it and renames it over that name in one step: root sees the old file or the whole new
one, never a link, a part or another owner's file. It reads root's files the way root reads its own: no link followed,
a regular file only, and nothing past the cap."""

from __future__ import annotations

import os
import stat
from collections.abc import Iterable
from pathlib import Path

WRITE_FLAGS = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC
READ_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC


def read(path: Path, limit: int) -> bytes | None:
    """A small regular file's bytes, or None (missing, not a regular file, a symlink, or larger than `limit`)."""
    try:
        descriptor = os.open(path, READ_FLAGS)
    except OSError:
        return None
    try:
        details = os.fstat(descriptor)
        if not stat.S_ISREG(details.st_mode) or details.st_size > limit:
            return None
        data = os.read(descriptor, limit + 1)
        return data if len(data) <= limit else None
    except OSError:
        return None
    finally:
        os.close(descriptor)


def temporary(path: Path) -> Path:
    """Where `path` is written before its rename: a hidden name beside it."""
    return path.with_name("." + path.name + ".tmp")


def staged(path: Path) -> bool:
    """Whether a file staged for `path` still waits for its rename."""
    return os.path.lexists(temporary(path))


def stage(path: Path, chunks: Iterable[bytes]) -> Path:
    """Write `chunks` to a new file of the daemon's own (0600, never through a link) beside `path` and sync it; the
    caller renames it (`commit`). A leftover file of an earlier attempt is replaced."""
    staged = temporary(path)
    staged.unlink(missing_ok=True)
    descriptor = os.open(staged, WRITE_FLAGS, 0o600)
    try:
        with os.fdopen(descriptor, "wb") as handle:
            for chunk in chunks:
                handle.write(chunk)
            handle.flush()
            os.fsync(handle.fileno())
    except BaseException:
        staged.unlink(missing_ok=True)
        raise
    return staged


def commit(path: Path) -> None:
    """Rename the staged file over `path` in one step."""
    os.replace(temporary(path), path)


def write(path: Path, data: bytes) -> None:
    """Replace `path` with `data` in one rename."""
    stage(path, (data,))
    commit(path)
