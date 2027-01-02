"""What replaying one issuer's filings gave, kept under a name made of everything it follows from.

Two weekly datasets in a row hold the same fact rows for nearly every issuer, and replaying the filings is most of a
build. A result is therefore named after the issuer's frozen rows, its split events, the request, and the code and the
libraries that did the replay: a later build finds it exactly when a replay would give the same again.
"""

from __future__ import annotations

import hashlib
import json
import os
import pickle
import zlib
from collections.abc import Callable, Iterable, Mapping, Sequence
from contextlib import suppress
from datetime import date
from functools import lru_cache
from pathlib import Path
from typing import Any

import pyarrow as pa
import pyarrow.compute as pc

from .provenance import PACKAGE_DIRECTORY, environment

# Every module that a replay runs through, and the two that read the facts for it: the rows in the name are the stored
# ones, before the reader adds what it derives. Which securities count as common equity (valuation.py) only picks the
# split events, and these are in the name themselves.
REPLAY_MODULES = (
    "asof.py",
    "cells.py",
    "client.py",
    "clocks.py",
    "concepts.py",
    "constants.py",
    "fund_replay.py",
    "fundamentals_derived.py",
    "issuer_pool.py",
    "issuer_shelf.py",
    "process_memory.py",
    "provenance.py",
    "surrogates.py",
)
UNUSED_DAYS = 30
RELEASES_KEPT = 2


@lru_cache(maxsize=1)
def _replay_digest() -> str:
    digest = hashlib.sha256(json.dumps(environment(), sort_keys=True).encode())
    for name in REPLAY_MODULES:
        digest.update(hashlib.sha256((PACKAGE_DIRECTORY / name).read_bytes()).digest())
    return digest.hexdigest()


def _issuer_slices(table: pa.Table) -> Iterable[tuple[str, pa.Table]]:
    """The runs of rows of one issuer, in the table's order."""
    runs = pc.run_end_encode(table.column("cik").combine_chunks())
    start = 0
    for cik, end in zip(runs.values.to_pylist(), runs.run_ends.to_pylist(), strict=True):
        yield str(cik).strip().zfill(10), table.slice(start, end - start)
        start = end


def rows_digests(tables: Iterable[pa.Table]) -> dict[str, str]:
    """SHA-256 of each issuer's rows and of where a part ended among them, whatever other issuers lie around.

    Facts are read part by part, and an observation replaces the one before it only within its part.
    """
    found: dict[str, list[pa.Table]] = {}
    cuts: dict[str, dict[int, int]] = {}
    for part, table in enumerate(tables):
        if table.num_rows:
            for cik, rows in _issuer_slices(table):
                found.setdefault(cik, []).append(rows)
                held = cuts.setdefault(cik, {})
                held[part] = held.get(part, 0) + rows.num_rows
    digests = {}
    for cik, slices in found.items():
        # The empty slice makes even a single run a fresh copy: a view would carry bits of the rows around it.
        rows = pa.concat_tables([*slices, slices[0].slice(0, 0)]).combine_chunks().replace_schema_metadata(None)
        sink = pa.BufferOutputStream()
        with pa.ipc.new_stream(sink, rows.schema) as writer:
            writer.write_table(rows)
        digest = hashlib.sha256(json.dumps(list(cuts[cik].values())).encode())
        digest.update(sink.getvalue())
        digests[cik] = digest.hexdigest()
    return digests


def _write(path: Path, content: bytes) -> None:
    with suppress(OSError):
        path.parent.mkdir(parents=True, exist_ok=True)
        part = path.with_name(f"{path.name}.{os.getpid()}.tmp")
        part.write_bytes(content)
        part.replace(path)


def _facts_digests(
    ciks: Sequence[str], directory: Path, tables: Callable[[Sequence[str]], Iterable[pa.Table]]
) -> dict[str, str]:
    """The digests of ``ciks``, read from ``directory`` where an earlier pass over the same dataset left them."""
    found: dict[str, str] = {}
    for cik in ciks:
        with suppress(OSError, UnicodeDecodeError):
            text = (directory / cik).read_text("utf-8")
            if len(text) == hashlib.sha256().digest_size * 2:
                found[cik] = text
    missing = [cik for cik in ciks if cik not in found]
    if missing:
        try:
            digests = rows_digests(tables(missing))
        except (pa.ArrowInvalid, pa.ArrowTypeError):  # rows that no frozen dataset holds, such as mixed types
            return found
        for cik in missing:
            found[cik] = digests.get(cik, hashlib.sha256(b"no facts").hexdigest())
            _write(directory / cik, found[cik].encode())
    return found


class IssuerShelf:
    """Results by issuer; an issuer without a name is never found and never kept."""

    def __init__(self, paths: Mapping[str, Path]) -> None:
        self._paths = paths

    def get(self, cik: str) -> Any | None:
        path = self._paths.get(cik)
        if path is None:
            return None
        # A file that is missing, cut short or damaged is derived again; zlib checks its own sum.
        with suppress(OSError, EOFError, zlib.error, pickle.UnpicklingError):
            value = pickle.loads(zlib.decompress(path.read_bytes()))
            os.utime(path)
            return value
        return None

    def put(self, cik: str, value: Any) -> None:
        path = self._paths.get(cik)
        if path is not None:
            _write(path, zlib.compress(pickle.dumps(value, protocol=pickle.HIGHEST_PROTOCOL), 1))


def open_shelf(
    root: Path,
    ciks: Sequence[str],
    *,
    request: Mapping[str, Any],
    splits: Mapping[str, Sequence[tuple[date, float]]],
    digests: Path,
    tables: Callable[[Sequence[str]], Iterable[pa.Table]],
) -> IssuerShelf:
    """The shelf of one ``request`` for ``ciks``; ``digests`` is where this dataset keeps the digests of its facts."""
    asked = hashlib.sha256(json.dumps(request, sort_keys=True).encode()).hexdigest()[:16]
    directory = root / _replay_digest()[:16] / f"{request['kind']}-{asked}"
    paths = {}
    for cik, facts in _facts_digests(ciks, digests, tables).items():
        events = [[day.isoformat(), repr(ratio)] for day, ratio in splits.get(cik, ())]
        name = hashlib.sha256(json.dumps([facts, events]).encode()).hexdigest()[:32]
        paths[cik] = directory / f"{cik}-{name}"
    return IssuerShelf(paths)


def prune(root: Path, *, now: float) -> int:
    """Delete what no build used for a month, and everything of all but the last two releases; the number of files."""
    releases = []
    for directory in root.iterdir() if root.is_dir() else ():
        files = [(path, path.stat().st_mtime) for path in directory.rglob("*") if path.is_file()]
        releases.append((max((used for _, used in files), default=0.0), directory, files))
    releases.sort(key=lambda release: release[0], reverse=True)
    deleted = 0
    for rank, (_, directory, files) in enumerate(releases):
        for path, used in files:
            if rank >= RELEASES_KEPT or used < now - UNUSED_DAYS * 86_400:
                path.unlink(missing_ok=True)
                deleted += 1
        for empty in sorted((path for path in directory.rglob("*") if path.is_dir()), reverse=True):
            with suppress(OSError):
                empty.rmdir()
        with suppress(OSError):
            directory.rmdir()
    return deleted
