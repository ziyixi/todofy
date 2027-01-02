"""The verified Parquet part of one feature group: built here or in the side process, read back by both."""

from __future__ import annotations

import json
import os
from collections.abc import Callable, Mapping, Sequence
from concurrent.futures import Future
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
from .feature_groups import FEATURE_GROUPS, STANDALONE_GROUPS, GroupBuildContext, all_built_in
from .process_memory import release_memory
from .stores import Stores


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
    return GroupBuildContext(version=view(version), stores=Stores.load(stores_dir, mmap=True), **settings)


class StandaloneParts:
    """The groups that stand alone: built by the side process from the moment it can be started.

    ``view`` makes of the process's dataset the version that the caller builds with. ``stores_dir`` holds the saved
    stores, which the process opens. A build with groups that the caller registered itself stays in one process, since
    the other one would not know them.
    """

    def __init__(
        self,
        beside: Beside | None,
        parts: Sequence[GroupPart],
        origin: PartOrigin,
        *,
        view: Callable[[Any], Any],
        stores_dir: Path | None,
        settings: Mapping[str, Any],
    ) -> None:
        self._beside = beside
        self._parts = {part.name: part for part in parts}
        self._origin = origin
        self._view = view
        self._stores_dir = stores_dir
        self._settings = dict(settings)
        self._handed: dict[str, Future[Any]] = {}

    def hand_over(self, *, claimed_mib: int = 0) -> None:
        """Give the process everything not built yet, once: when the memory that others leave is enough for it."""
        if self._beside is None or self._stores_dir is None or not self._parts or not all_built_in(self._parts):
            return
        process, then = self._beside
        if not process.start(claimed_mib=claimed_mib):
            return
        self._beside = None
        open_context = partial(_open_context, view=self._view, stores_dir=self._stores_dir, settings=self._settings)
        for name in STANDALONE_GROUPS:
            part = self._parts.get(name)
            if part is None or part.path.is_file():
                continue
            future = process.submit(
                _build, part=part, origin=self._origin, open_context=open_context, name=str(self._stores_dir)
            )
            if future is not None:
                self._handed[name] = future
        then(self._stores_dir)

    def built(self, name: str) -> bool:
        """Whether the process built it. What it has not begun is the caller's after this."""
        done, _ = side_process.settle(self._handed.pop(name, None))
        return done
