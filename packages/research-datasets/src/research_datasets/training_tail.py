"""Server-cached prospective final-anchor tail shards and strict server-bundle enforcement."""

from __future__ import annotations

import hashlib
import os
from collections.abc import Mapping, Sequence
from datetime import date
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd
import pyarrow as pa
import pyarrow.parquet as pq

from . import clocks
from .cells import object_cells
from .client import DatasetError

REQUIRE_SERVER_BUNDLE_ENV = "RESEARCH_DATASETS_REQUIRE_SERVER_BUNDLE"
_TAIL_ARTIFACT_KEYS = ("anchors", "x_tier1", "labels", "raw_missing")


def server_bundle_required(explicit: bool | None = None) -> bool:
    """Return True when cold local/Colab materialization is forbidden."""
    if explicit is not None:
        return bool(explicit)
    raw = os.environ.get(REQUIRE_SERVER_BUNDLE_ENV, "").strip().lower()
    return raw in {"1", "true", "yes", "on"}


def _sha256_file(path: Path) -> tuple[str, int]:
    digest = hashlib.sha256()
    size = 0
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
            size += len(chunk)
    return digest.hexdigest(), size


def _write_zstd_parquet(table: pa.Table, path: Path) -> dict[str, Any]:
    pq.write_table(table, path, compression="zstd", compression_level=6)
    sha256, size_bytes = _sha256_file(path)
    return {
        "filename": path.name,
        "sha256": sha256,
        "size_bytes": size_bytes,
    }


def prospective_tail_file_items(bundle_meta: Mapping[str, Any], key_prefix: str) -> list[dict[str, Any]]:
    """Return prefetchable artifact entries for an optional server-built prospective tail."""
    tail = bundle_meta.get("prospective_tail")
    if not isinstance(tail, Mapping):
        return []
    arts = tail.get("artifacts")
    if not isinstance(arts, Mapping):
        return []
    items: list[dict[str, Any]] = []
    for name in _TAIL_ARTIFACT_KEYS:
        obj = arts.get(name)
        if not isinstance(obj, Mapping):
            continue
        key = str(obj.get("key") or f"{key_prefix}/{obj['filename']}")
        items.append(
            {
                "key": key,
                "sha256": str(obj["sha256"]),
                "size_bytes": int(obj["size_bytes"]),
            }
        )
    return items


def validate_tail_alignment(
    *,
    tail_anc: pd.DataFrame,
    tail_x: pd.DataFrame,
    tail_labels: pd.DataFrame,
    expected_x_cols: Sequence[str],
    expected_label_cols: Sequence[str],
    expected_anchor_cols: Sequence[str],
) -> None:
    """Fail loudly if a prospective tail does not match the server bundle's exact schema."""
    if tail_anc.empty:
        raise DatasetError("TRAINING_BUNDLE_TAIL_MISMATCH", "Prospective tail produced zero anchor rows.")
    expected_x = set(expected_x_cols)
    actual_x = set(tail_x.columns)
    if actual_x != expected_x:
        missing = sorted(expected_x - actual_x)
        extra = sorted(actual_x - expected_x)
        raise DatasetError(
            "TRAINING_BUNDLE_TAIL_MISMATCH",
            f"Prospective tail feature columns mismatch server bundle: missing={missing[:8]} extra={extra[:8]}",
        )
    missing_labels = sorted(set(expected_label_cols) - set(tail_labels.columns))
    if missing_labels:
        raise DatasetError(
            "TRAINING_BUNDLE_TAIL_MISMATCH",
            f"Prospective tail label columns missing from server bundle schema: {missing_labels[:8]}",
        )
    missing_anchors = sorted(set(expected_anchor_cols) - set(tail_anc.columns))
    if missing_anchors:
        raise DatasetError(
            "TRAINING_BUNDLE_TAIL_MISMATCH",
            f"Prospective tail anchor columns missing from server bundle schema: {missing_anchors[:8]}",
        )


def write_prospective_tail_shards(
    *,
    tail_day: date,
    next_day: date,
    tail_anc: pd.DataFrame,
    tail_x: pd.DataFrame,
    tail_labels: pd.DataFrame,
    tail_missing: Mapping[str, np.ndarray],
    macro_row: np.ndarray,
    tier1_columns: Sequence[str],
    out_dir: Path,
) -> dict[str, Any]:
    """Serialize one pre-materialized prospective tail session into compact Zstd parquets."""
    validate_tail_alignment(
        tail_anc=tail_anc,
        tail_x=tail_x,
        tail_labels=tail_labels,
        expected_x_cols=tier1_columns,
        expected_label_cols=list(tail_labels.columns),
        expected_anchor_cols=list(tail_anc.columns),
    )

    anc_out = tail_anc.copy()
    anc_out["asset_id"] = anc_out["asset_id"].astype(str)
    anc_out["signal_session"] = [clocks.day(v).isoformat() for v in anc_out["signal_session"]]
    anc_out["entry_session"] = [
        clocks.day(v).isoformat() if pd.notna(v) and v is not None else "" for v in anc_out["entry_session"]
    ]
    anc_entry = _write_zstd_parquet(
        pa.Table.from_pandas(anc_out, preserve_index=False),
        out_dir / "prospective_tail_anchors.parquet",
    )

    x_arrays = [
        pa.array(tail_x[col].to_numpy(dtype=np.float32, copy=False), type=pa.float32()) for col in tier1_columns
    ]
    x_entry = _write_zstd_parquet(
        pa.table(x_arrays, names=list(tier1_columns)),
        out_dir / "prospective_tail_x_tier1.parquet",
    )

    lbl_out = tail_labels.copy()
    if "signal_session" in lbl_out.columns:
        lbl_out["signal_session"] = [clocks.day(v).isoformat() for v in lbl_out["signal_session"]]
    lbl_entry = _write_zstd_parquet(
        pa.Table.from_pandas(lbl_out, preserve_index=False),
        out_dir / "prospective_tail_labels.parquet",
    )

    missing_arrays = {
        str(col): pa.array(np.asarray(tail_missing[col], dtype=bool), type=pa.bool_())
        for col in tier1_columns
        if col in tail_missing
    }
    missing_tbl = pa.table(missing_arrays) if missing_arrays else pa.table({"_row": pa.array([], type=pa.bool_())})
    missing_entry = _write_zstd_parquet(
        missing_tbl,
        out_dir / "prospective_tail_raw_missing.parquet",
    )

    return {
        "signal_session": tail_day.isoformat(),
        "next_session": next_day.isoformat(),
        "include_final_session": True,
        "n_rows": len(tail_anc),
        # The forecast has a later decision than the last row in the immutable historical store.
        "macro_row": [float(value) if np.isfinite(value) else None for value in macro_row],
        "artifacts": {
            "anchors": anc_entry,
            "x_tier1": x_entry,
            "labels": lbl_entry,
            "raw_missing": missing_entry,
        },
    }


def _normalize_anchor_frame(anc_df: pd.DataFrame) -> pd.DataFrame:
    anc_df["asset_id"] = pd.Series(object_cells(anc_df["asset_id"]), index=anc_df.index, dtype=object)
    anc_df["signal_session"] = pd.Series(
        [clocks.day(v) for v in anc_df["signal_session"]],
        index=anc_df.index,
        dtype=object,
    )
    anc_df["entry_session"] = pd.Series(
        [clocks.day(v) if isinstance(v, str) and v else None for v in anc_df["entry_session"]],
        index=anc_df.index,
        dtype=object,
    )
    for col in ("decision_at", "previous_decision_at"):
        if col in anc_df.columns:
            anc_df[col] = pd.to_datetime(anc_df[col], utc=True).dt.as_unit("ns")
    return anc_df


def load_server_prospective_tail(
    meta: Mapping[str, Any],
    *,
    client: Any,
    key_prefix: str,
    tail_day: date,
    next_session: str | date,
) -> tuple[pd.DataFrame, pd.DataFrame, pd.DataFrame, dict[str, np.ndarray]] | None:
    """Load verified server-precomputed prospective tail shards when they match the request."""
    tail = meta.get("prospective_tail")
    if not isinstance(tail, Mapping):
        return None
    if tail.get("signal_session") != tail_day.isoformat():
        return None
    if tail.get("next_session") != clocks.day(next_session).isoformat():
        return None
    if "macro_row" not in tail:
        # Earlier tails may have been evaluated on the last frozen morning.
        return None
    row = tail["macro_row"]
    if not isinstance(row, list) or len(row) != len(meta["macro_columns"]):
        raise DatasetError("TRAINING_BUNDLE_TAIL_MISMATCH", "Prospective macro row does not match the frozen columns.")
    arts = tail.get("artifacts")
    if not isinstance(arts, Mapping) or not all(isinstance(arts.get(k), Mapping) for k in _TAIL_ARTIFACT_KEYS):
        return None

    def _artifact_path(name: str) -> Path:
        obj = arts[name]
        item = {
            "key": str(obj.get("key") or f"{key_prefix}/{obj['filename']}"),
            "sha256": str(obj["sha256"]),
            "size_bytes": int(obj["size_bytes"]),
        }
        return client._artifact(item)

    tail_anc = _normalize_anchor_frame(pd.read_parquet(_artifact_path("anchors")))
    tail_x = pd.read_parquet(_artifact_path("x_tier1"))
    tail_labels = pd.read_parquet(_artifact_path("labels"))
    if "signal_session" in tail_labels.columns:
        tail_labels["signal_session"] = pd.Series(
            [clocks.day(v) for v in tail_labels["signal_session"]],
            index=tail_labels.index,
            dtype=object,
        )
    missing_df = pd.read_parquet(_artifact_path("raw_missing"))
    tail_missing = {
        str(col): missing_df[col].to_numpy(dtype=bool, copy=True) for col in missing_df.columns if col != "_row"
    }
    return tail_anc, tail_x, tail_labels, tail_missing
