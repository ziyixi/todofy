"""The verified Parquet part of one feature group: built here or in the side process, read back by both."""

from __future__ import annotations

import ctypes
import gc
import json
import os
import sys
from collections.abc import Callable, Mapping, Sequence
from concurrent.futures import Future
from contextlib import suppress
from dataclasses import dataclass
from functools import partial
from pathlib import Path
from typing import Any, NamedTuple

import numpy as np
import pandas as pd
import pyarrow as pa
import pyarrow.parquet as pq

from . import side_process
from .client import DatasetError
from .feature_groups import FEATURE_GROUPS, STANDALONE_GROUPS, GroupBuildContext, ensure_builtin_groups_loaded
from .stores import Stores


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


class PartOrigin(NamedTuple):
    """What the rows of a part belong to; a part of anything else is refused."""

    rows: int
    anchor_order_sha256: str
    manifest_sha256: str
    time_policy: str


@dataclass(frozen=True)
class GroupPart:
    """One enabled group of a recipe and the file its columns go to."""

    name: str
    params: dict[str, Any]
    declared: list[str]
    kept: list[str]
    op_hash: str
    path: Path

    def build(self, ctx: GroupBuildContext, origin: PartOrigin) -> pd.DataFrame:
        built = FEATURE_GROUPS[self.name].builder(ctx, self.params)
        missing_cols = [c for c in self.declared if c not in built.columns]
        if missing_cols:
            raise DatasetError("INTEGRITY", f"{self.name} 缺少声明列：{missing_cols}")
        self.path.parent.mkdir(parents=True, exist_ok=True)
        table = pa.table(
            {col: pa.array(built[col].to_numpy(dtype=np.float32), type=pa.float32()) for col in self.declared}
        ).replace_schema_metadata(
            {
                "anchor_order_sha256": origin.anchor_order_sha256,
                "manifest_sha256": origin.manifest_sha256,
                "time_policy": origin.time_policy,
                "operator_hash": self.op_hash,
                "declared_columns": json.dumps(self.declared),
            }
        )
        draft = self.path.with_suffix(f".parquet.{os.getpid()}.tmp")
        pq.write_table(table, draft, compression="zstd")
        draft.replace(self.path)
        return built

    def read(self, origin: PartOrigin, columns: Sequence[str]) -> pd.DataFrame:
        part = pq.ParquetFile(self.path)
        if part.metadata.num_rows != origin.rows:
            raise DatasetError(
                "INTEGRITY",
                f"ANCHOR_ORDER_MISMATCH: {self.name} part has {part.metadata.num_rows} rows != anchors {origin.rows}",
            )
        meta = {key.decode(): value.decode() for key, value in (part.schema_arrow.metadata or {}).items()}
        order = meta.get("anchor_order_sha256", "")
        if order != origin.anchor_order_sha256:
            raise DatasetError(
                "INTEGRITY",
                f"ANCHOR_ORDER_MISMATCH: {self.name} part anchor_order_sha256 {order[:12]} "
                f"!= {origin.anchor_order_sha256[:12]}",
            )
        for key, expected in (
            ("manifest_sha256", origin.manifest_sha256),
            ("time_policy", origin.time_policy),
            ("operator_hash", self.op_hash),
        ):
            if meta.get(key, "") != expected:
                raise DatasetError("INTEGRITY", f"{self.name} part {key} mismatch")
        if not columns:
            return pd.DataFrame(index=pd.RangeIndex(origin.rows))
        return part.read(columns=list(columns)).to_pandas()


class Beside(NamedTuple):
    """The side process of a build, and what to hand to it after the groups, once the stores are on disk."""

    process: side_process.SideProcess
    then: Callable[[Path], None]


def _build(
    version: Any, *, part: GroupPart, origin: PartOrigin, open_context: Callable[[Any], GroupBuildContext], name: str
) -> None:
    """In the side process. The file is the result."""
    ctx = side_process.once(name, partial(open_context, version))
    part.build(ctx, origin)
    release_memory(ctx.version)


def _open_context(
    version: Any, *, view: Callable[[Any], Any], stores_dir: Path, settings: Mapping[str, Any]
) -> GroupBuildContext:
    ensure_builtin_groups_loaded()
    return GroupBuildContext(version=view(version), stores=Stores.load(stores_dir, mmap=True), **settings)


def build_beside(
    beside: side_process.SideProcess,
    parts: Sequence[GroupPart],
    origin: PartOrigin,
    *,
    view: Callable[[Any], Any],
    stores_dir: Path,
    settings: Mapping[str, Any],
) -> dict[str, Future[Any]]:
    """Hand the groups that stand alone to the side process, which opens the saved stores for them.

    ``view`` makes of the process's dataset the version that the caller builds with.
    """
    waiting = {part.name: part for part in parts if not part.path.is_file()}
    open_context = partial(_open_context, view=view, stores_dir=stores_dir, settings=dict(settings))
    handed: dict[str, Future[Any]] = {}
    for name in STANDALONE_GROUPS:
        if name in waiting:
            future = beside.submit(
                _build, part=waiting[name], origin=origin, open_context=open_context, name=str(stores_dir)
            )
            if future is not None:
                handed[name] = future
    return handed
