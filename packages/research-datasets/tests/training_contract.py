"""Frozen default training contract: recipe digest, server-bundle columns, metadata and values.

Only APIs that already existed in SDK 2.8.4 are used, so the golden file
``training_contract_v2_8_4.json`` is captured by running this module against the 2.8.4
sources (``PYTHONPATH=<2.8.4 src>:. python -m tests.training_contract > tests/...json``) and
``test_sdk_v29`` compares the current SDK with it.

Values are compared through per-column fingerprints that do not depend on the parquet
writer: non-float columns by a digest of their canonical text, float columns by the exact
pattern of finite/NaN/inf entries plus sums (plain, absolute, squared and row-weighted)
compared with a small relative tolerance, which absorbs last-bit differences between
platforms but not a changed value.
"""

from __future__ import annotations

import hashlib
import json
import math
import sys
import tempfile
import warnings
from datetime import date, datetime
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import numpy as np
import pandas as pd
import pyarrow.parquet as pq

import research_datasets
from research_datasets import (
    DEFAULT_TRAINING_RECIPE_YAML,
    build_server_training_bundle,
    validate_recipe,
)
from research_datasets.feature_groups import FEATURE_GROUPS
from research_datasets.training import _read_zstd_tensor_shards
from tests.test_sdk_v27 import _build_rich_synthetic_version

FIXTURE_END = "2024-08-30"
# The short fixture leaves the 252-session beta targets empty; the long one fills them.
FIXTURES: dict[str, str] = {"short": "2024-01-02", "long": "2023-01-03"}
FLOAT_REL_TOL = 1e-6
_EXACT_META = (
    "anchor_order_sha256",
    "benchmark_idx",
    "bundle_id",
    "column_types",
    "dataset_id",
    "feature_semantics_version",
    "horizons",
    "label_columns",
    "macro_columns",
    "n_features_tier1",
    "n_rows",
    "price_assets",
    "price_channels",
    "price_shape",
    "recipe_sha256",
    "sampling",
    "schema_version",
    "tier1_columns",
    "time_policy",
)
_SIZE_KEYS = frozenset({"sha256", "size_bytes"})


def fixture_sessions(start: str) -> list[date]:
    return [
        d
        for d in pd.bdate_range(start, FIXTURE_END).date
        if d not in research_datasets.nyse_holidays(d.year)
    ]


def _canon(value: Any) -> Any:
    if value is None:
        return None
    if isinstance(value, (pd.Timestamp, datetime, date)):
        return None if pd.isna(value) else value.isoformat()
    if isinstance(value, np.generic):
        value = value.item()
    if isinstance(value, float):
        return None if math.isnan(value) else repr(value)
    if isinstance(value, (bool, int, str)):
        return value
    try:
        if pd.isna(value):
            return None
    except (TypeError, ValueError):
        pass
    return str(value)


def column_fingerprint(values: Any) -> dict[str, Any]:
    """Platform-independent fingerprint of one column (see the module docstring)."""
    arr = np.asarray(values)
    if arr.dtype.kind == "f":
        v = arr.astype(np.float64).ravel()
        fin = np.isfinite(v)
        state = np.where(fin, 0, np.where(np.isnan(v), 1, np.where(v > 0, 2, 3)))
        f = np.where(fin, v, 0.0)
        w = (np.arange(len(v), dtype=np.float64) + 1.0) / max(len(v), 1)
        return {
            "kind": "float",
            "n": len(v),
            "states": hashlib.sha256(state.astype(np.uint8).tobytes()).hexdigest()[:16],
            "finite": int(fin.sum()),
            "sum": float(f.sum()),
            "abs": float(np.abs(f).sum()),
            "sq": float((f * f).sum()),
            "wsum": float((f * w).sum()),
        }
    text = json.dumps([_canon(x) for x in arr.ravel().tolist()], sort_keys=True)
    return {
        "kind": "exact",
        "n": int(arr.size),
        "digest": hashlib.sha256(text.encode("utf-8")).hexdigest()[:32],
    }


def frame_fingerprint(frame: pd.DataFrame) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for col in frame.columns:
        ser = frame[col]
        values = (
            ser.astype(object).to_numpy()
            if isinstance(ser.dtype, pd.CategoricalDtype)
            or pd.api.types.is_datetime64_any_dtype(ser.dtype)
            else ser.to_numpy()
        )
        out[str(col)] = column_fingerprint(values)
    return out


def _layout(artifact: Any) -> Any:
    """An artifact descriptor without its byte-level sha256 and size."""
    if isinstance(artifact, list):
        return [_layout(a) for a in artifact]
    return {k: v for k, v in sorted(artifact.items()) if k not in _SIZE_KEYS}


def recipe_contract() -> dict[str, Any]:
    _, text, sha = validate_recipe(None)
    return {
        "recipe_text_len": len(text),
        "recipe_text_sha256": hashlib.sha256(text.encode("utf-8")).hexdigest(),
        "recipe_sha256": sha,
        "recipe_sha256_from_text": validate_recipe(DEFAULT_TRAINING_RECIPE_YAML)[2],
        "recipe_is_default_text": text == DEFAULT_TRAINING_RECIPE_YAML,
    }


def operator_hash_contract(names: list[str] | None = None) -> dict[str, Any]:
    """Builder-source digest of every group registered in 2.8.4 (default parameters)."""
    groups = list(FEATURE_GROUPS) if names is None else list(names)
    lines = [
        f"{g}:{FEATURE_GROUPS[g].operator_hash(dict(FEATURE_GROUPS[g].default_params))}"
        for g in groups
    ]
    return {
        "groups": groups,
        "digest": hashlib.sha256("\n".join(lines).encode("utf-8")).hexdigest(),
    }


def server_bundle_contract(start: str) -> dict[str, Any]:
    """Columns, metadata and value fingerprints of the default server training bundle."""
    sessions = fixture_sessions(start)
    version = _build_rich_synthetic_version(sessions=sessions)
    with tempfile.TemporaryDirectory() as tmp, warnings.catch_warnings():
        warnings.simplefilter("ignore")
        root = Path(tmp)
        version._client = SimpleNamespace(cache_dir=root / "cache")
        meta = build_server_training_bundle(
            version, root / "bundle", cache_dir=root / "server-cache"
        )
        bundle_dir = root / "bundle"
        plain = json.loads(json.dumps(meta))
        arts = plain["artifacts"]
        out: dict[str, Any] = {"sessions": [start, FIXTURE_END, len(sessions)]}
        values: dict[str, Any] = {}
        for kind, key, count_key in (
            ("anchors_parts", "anchors", "n_anchor_parts"),
            ("labels_parts", "labels", "n_label_parts"),
            ("x_tier1_parts", "x", "n_x_parts"),
        ):
            names = [
                pq.read_schema(bundle_dir / p["filename"]).names for p in arts[kind]
            ]
            out[f"{key}_parquet_columns"] = names[0]
            out[f"{key}_parquet_columns_consistent"] = all(n == names[0] for n in names)
            out[count_key] = len(names)
            frame = pd.concat(
                [
                    pq.read_table(bundle_dir / p["filename"]).to_pandas()
                    for p in arts[kind]
                ],
                ignore_index=True,
            )
            values[key] = frame_fingerprint(frame)
        macro = pq.read_table(bundle_dir / arts["macro_store"]["filename"]).to_pandas()
        values["macro_store"] = frame_fingerprint(macro)
        tensor = _read_zstd_tensor_shards(
            [(bundle_dir / p["filename"], p) for p in arts["price_shards"]],
            plain["price_shape"],
        )
        values["price_store"] = {
            str(ch): column_fingerprint(tensor[:, :, i])
            for i, ch in enumerate(plain["price_channels"])
        }
        out["meta_keys"] = sorted(plain)
        out["artifact_keys"] = sorted(arts)
        out["artifact_layout"] = {k: _layout(v) for k, v in sorted(arts.items())}
        out["bundle_json_layout"] = _layout(plain["bundle_json"])
        for key in _EXACT_META:
            out[f"meta.{key}"] = plain[key]
        out["meta.price_sessions_first_last"] = [
            plain["price_sessions"][0],
            plain["price_sessions"][-1],
            len(plain["price_sessions"]),
        ]
        out["meta.macro_sessions_len"] = len(plain["macro_sessions"])
        stored = json.loads((bundle_dir / "bundle.json").read_text("utf-8"))
        out["bundle_json_keys"] = sorted(stored)
        out["values"] = values
    return out


def capture() -> dict[str, Any]:
    return {
        "_comment": (
            "Frozen 2.8.4 training contract, captured by running tests/training_contract.py "
            "against the unmodified 2.8.4 sources: the default recipe text digest, the "
            "builder-source digest of every 2.8.4 feature group, and for two synthetic "
            "fixtures the column sets, metadata and per-column value fingerprints of the "
            "default server training bundle."
        ),
        **recipe_contract(),
        "operator_hashes": operator_hash_contract(),
        "fixtures": {name: server_bundle_contract(s) for name, s in FIXTURES.items()},
    }


def float_fingerprint_mismatches(
    found: dict[str, Any], expected: dict[str, Any], rel_tol: float = FLOAT_REL_TOL
) -> list[str]:
    """Names of the fingerprint fields that differ (sums within ``rel_tol`` of scale)."""
    bad = [k for k in ("kind", "n", "states", "finite") if found[k] != expected[k]]
    scale = max(float(expected["abs"]), 1e-12)
    for key in ("sum", "abs", "wsum"):
        if abs(float(found[key]) - float(expected[key])) > rel_tol * scale + 1e-12:
            bad.append(key)
    sq_scale = max(float(expected["sq"]), 1e-24)
    if abs(float(found["sq"]) - float(expected["sq"])) > rel_tol * sq_scale + 1e-24:
        bad.append("sq")
    return bad


def fingerprint_mismatches(
    found: dict[str, Any], expected: dict[str, Any]
) -> list[str]:
    if expected.get("kind") == "float":
        if found.get("kind") != "float":
            return ["kind"]
        return float_fingerprint_mismatches(found, expected)
    return [] if found == expected else ["digest"]


def dumps(value: Any, indent: int = 0) -> str:
    """JSON with nested objects indented and flat lists or fingerprints on one line."""
    pad = " " * (indent + 1)
    if (
        isinstance(value, dict)
        and value
        and any(isinstance(v, (dict, list)) for v in value.values())
    ):
        items = [
            f"{pad}{json.dumps(k)}: {dumps(v, indent + 1)}" for k, v in value.items()
        ]
        return "{\n" + ",\n".join(items) + "\n" + " " * indent + "}"
    if isinstance(value, list) and any(isinstance(v, (dict, list)) for v in value):
        items = [f"{pad}{dumps(v, indent + 1)}" for v in value]
        return "[\n" + ",\n".join(items) + "\n" + " " * indent + "]"
    return json.dumps(value)


if __name__ == "__main__":
    sys.stdout.write(dumps(capture()) + "\n")
