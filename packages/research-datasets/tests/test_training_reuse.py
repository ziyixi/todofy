"""Unit tests for content-addressed whole-bundle and prefix shard reuse."""

from __future__ import annotations

import json
import tempfile
import unittest
import warnings
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import numpy as np
import pandas as pd
import pyarrow.parquet as pq

import research_datasets
from research_datasets import build_server_training_bundle
from tests.test_sdk_v27 import _build_rich_synthetic_version
from tests.test_stores_and_materialize import _SyntheticVersion

_COMPACT_RECIPE = """
schema_version: 1
name: reuse-test-recipe
sampling: weekly
time_policy: public_reconstructed
horizons_trading_days: [5, 10]
feature_groups:
  price_momentum_reversal:
    enabled: true
    windows: [5, 21]
  price_vol_beta:
    enabled: true
    windows: [5, 21]
  fundamentals_pit:
    enabled: true
  macro_regime:
    enabled: true
"""

_ALT_RECIPE = """
schema_version: 1
name: reuse-test-recipe-alt
sampling: weekly
time_policy: public_reconstructed
horizons_trading_days: [5, 10]
feature_groups:
  price_momentum_reversal:
    enabled: true
    windows: [5, 10, 21]
  price_vol_beta:
    enabled: true
    windows: [5, 21]
  fundamentals_pit:
    enabled: true
  macro_regime:
    enabled: true
"""


def _artifact_map(bundle_dir: Path, meta: dict[str, Any]) -> dict[str, str]:
    arts = meta["artifacts"]
    paths: dict[str, str] = {}
    for list_key in ("anchors_parts", "x_tier1_parts", "labels_parts", "price_shards"):
        for item in arts.get(list_key) or ():
            fname = str(item["filename"])
            paths[fname] = str(bundle_dir / fname)
    for single_key in ("anchors", "labels", "macro_store"):
        item = arts.get(single_key)
        if isinstance(item, dict) and item.get("filename"):
            fname = str(item["filename"])
            paths[fname] = str(bundle_dir / fname)
    tail = meta.get("prospective_tail")
    if isinstance(tail, dict) and isinstance(tail.get("artifacts"), dict):
        for item in tail["artifacts"].values():
            fname = str(item["filename"])
            paths[fname] = str(bundle_dir / fname)
    return paths


def _concat_parts(bundle_dir: Path, parts: list[dict[str, Any]]) -> pd.DataFrame:
    return pd.concat(
        [pq.read_table(bundle_dir / p["filename"]).to_pandas() for p in parts],
        ignore_index=True,
    )


def _assert_frames_bitwise_equal(tc: unittest.TestCase, left: pd.DataFrame, right: pd.DataFrame) -> None:
    tc.assertEqual(list(left.columns), list(right.columns))
    tc.assertEqual(len(left), len(right))
    for col in left.columns:
        a = left[col].to_numpy()
        b = right[col].to_numpy()
        if a.dtype.kind == "f" or b.dtype.kind == "f":
            np.testing.assert_array_equal(a.astype(np.float64), b.astype(np.float64))
        else:
            tc.assertEqual(left[col].tolist(), right[col].tolist(), msg=f"Column mismatch: {col}")


def _slice_version_to_sessions(
    full_ver: _SyntheticVersion,
    sessions: list[Any],
    *,
    dataset_id: str,
    cache_dir: Path,
) -> _SyntheticVersion:
    """Create a genuine earlier-cutoff snapshot whose history matches ``full_ver`` through ``sessions[-1]``."""
    cutoff = sessions[-1].isoformat()
    cutoff_month = cutoff[:7]
    p_raw = full_ver._prices_raw
    p_adj = full_ver._prices_adj
    sliced_families: dict[str, pd.DataFrame] = {}
    for name, frame in full_ver._families.items():
        df = frame.copy()
        if name in {"daily_returns", "reference_series"} and "date" in df.columns:
            df = df.loc[df["date"] <= cutoff].reset_index(drop=True)
        elif name == "universe_membership" and "month" in df.columns:
            df = df.loc[df["month"] <= cutoff_month].reset_index(drop=True)
        elif name == "fundamentals" and "filed_date" in df.columns:
            df = df.loc[df["filed_date"] <= cutoff].reset_index(drop=True)
        elif name == "event_observations" and "filing_date" in df.columns:
            df = df.loc[df["filing_date"] <= cutoff].reset_index(drop=True)
        sliced_families[name] = df

    ver = _SyntheticVersion(
        calendar=sessions,
        universe=list(full_ver._universe),
        prices_raw=p_raw.loc[p_raw["date"] <= cutoff].reset_index(drop=True),
        prices_adj=p_adj.loc[p_adj["date"] <= cutoff].reset_index(drop=True),
        families=sliced_families,
    )
    ver.id = dataset_id
    ver.manifest["dataset_id"] = dataset_id
    ver.manifest_sha256 = f"sha-{dataset_id}-{cutoff}"
    ver._client = SimpleNamespace(cache_dir=cache_dir)
    return ver


class TestTrainingBundleReuse(unittest.TestCase):
    def _sessions(self) -> list[Any]:
        return [
            d
            for d in pd.bdate_range("2024-01-02", "2024-09-13").date
            if d not in research_datasets.nyse_holidays(d.year)
        ]

    def test_whole_bundle_exact_reuse_copies_verbatim(self) -> None:
        sessions = self._sessions()
        with tempfile.TemporaryDirectory() as tmp, warnings.catch_warnings():
            warnings.simplefilter("ignore")
            root = Path(tmp)
            base = _build_rich_synthetic_version(sessions=sessions)
            v1 = _slice_version_to_sessions(base, sessions, dataset_id="ds-v1", cache_dir=root / "c1")
            b1_dir = root / "b1"
            idx1_path = b1_dir / "reuse_index.json"
            m1 = build_server_training_bundle(
                v1,
                b1_dir,
                recipe_yaml=_COMPACT_RECIPE,
                cache_dir=root / "sc1",
                x_rows_per_part=20,
                reuse_index_out=idx1_path,
            )
            idx1 = json.loads(idx1_path.read_text("utf-8"))
            self.assertEqual(idx1["reuse_stats"]["mode"], "cold")

            v2 = _slice_version_to_sessions(base, sessions, dataset_id="ds-v2", cache_dir=root / "c2")
            v2.manifest_sha256 = v1.manifest_sha256
            b2_dir = root / "b2"
            idx2_path = b2_dir / "reuse_index.json"
            m2 = build_server_training_bundle(
                v2,
                b2_dir,
                recipe_yaml=_COMPACT_RECIPE,
                cache_dir=root / "sc2",
                x_rows_per_part=20,
                prior_bundle={
                    "dataset_id": "ds-v1",
                    "bundle_meta": m1,
                    "reuse_index": idx1,
                    "artifact_paths": _artifact_map(b1_dir, m1),
                },
                reuse_index_out=idx2_path,
            )
            idx2 = json.loads(idx2_path.read_text("utf-8"))
            self.assertEqual(idx2["reuse_stats"]["mode"], "whole_bundle")
            self.assertEqual(idx2["reuse_stats"]["rebuilt_x_rows"], 0)
            self.assertEqual(idx2["reuse_stats"]["rebuilt_label_rows"], 0)
            self.assertEqual(idx2["reuse_stats"]["reused_x_rows"], m2["n_rows"])
            self.assertEqual(idx2["reuse_stats"]["reused_label_rows"], m2["n_rows"])
            self.assertEqual(m2["dataset_id"], "ds-v2")
            self.assertEqual(
                [p["sha256"] for p in m1["artifacts"]["x_tier1_parts"]],
                [p["sha256"] for p in m2["artifacts"]["x_tier1_parts"]],
            )
            self.assertEqual(
                [p["sha256"] for p in m1["artifacts"]["labels_parts"]],
                [p["sha256"] for p in m2["artifacts"]["labels_parts"]],
            )

    def test_cross_week_prefix_reuse_matches_cold_build_bitwise(self) -> None:
        all_sessions = self._sessions()
        week1_sessions = all_sessions[:-15]
        with tempfile.TemporaryDirectory() as tmp, warnings.catch_warnings():
            warnings.simplefilter("ignore")
            root = Path(tmp)
            base = _build_rich_synthetic_version(sessions=all_sessions)
            v1 = _slice_version_to_sessions(base, week1_sessions, dataset_id="ds-w1", cache_dir=root / "c1")
            b1_dir = root / "b1"
            idx1_path = b1_dir / "reuse_index.json"
            m1 = build_server_training_bundle(
                v1,
                b1_dir,
                recipe_yaml=_COMPACT_RECIPE,
                cache_dir=root / "sc1",
                x_rows_per_part=20,
                reuse_index_out=idx1_path,
            )
            idx1 = json.loads(idx1_path.read_text("utf-8"))
            self.assertGreaterEqual(len(idx1["x_session_checkpoints"]), 2)
            self.assertGreaterEqual(len(idx1["label_session_checkpoints"]), 1)

            v2_inc = _slice_version_to_sessions(base, all_sessions, dataset_id="ds-w2", cache_dir=root / "c2-inc")
            b2_inc_dir = root / "b2-inc"
            idx2_path = b2_inc_dir / "reuse_index.json"
            m2_inc = build_server_training_bundle(
                v2_inc,
                b2_inc_dir,
                recipe_yaml=_COMPACT_RECIPE,
                cache_dir=root / "sc2-inc",
                x_rows_per_part=20,
                prior_bundle={
                    "dataset_id": "ds-w1",
                    "bundle_meta": m1,
                    "reuse_index": idx1,
                    "artifact_paths": _artifact_map(b1_dir, m1),
                },
                reuse_index_out=idx2_path,
                reuse_tail_sessions=15,
            )
            idx2 = json.loads(idx2_path.read_text("utf-8"))
            stats = idx2["reuse_stats"]
            self.assertEqual(stats["mode"], "prefix")
            self.assertGreater(stats["reused_x_rows"], 0)
            self.assertGreater(stats["rebuilt_x_rows"], 0)
            self.assertGreater(stats["reused_label_rows"], 0)
            self.assertGreater(stats["reused_bytes"], 0)
            self.assertTrue(stats["x_cutoff_session"])
            self.assertTrue(stats["label_cutoff_session"])

            # Cold full build on week 2 must match incremental build bitwise.
            v2_cold = _slice_version_to_sessions(base, all_sessions, dataset_id="ds-w2", cache_dir=root / "c2-cold")
            b2_cold_dir = root / "b2-cold"
            m2_cold = build_server_training_bundle(
                v2_cold,
                b2_cold_dir,
                recipe_yaml=_COMPACT_RECIPE,
                cache_dir=root / "sc2-cold",
                x_rows_per_part=20,
            )

            self.assertEqual(m2_inc["n_rows"], m2_cold["n_rows"])
            self.assertEqual(m2_inc["tier1_columns"], m2_cold["tier1_columns"])
            self.assertEqual(m2_inc["column_types"], m2_cold["column_types"])
            self.assertEqual(m2_inc["label_columns"], m2_cold["label_columns"])
            self.assertEqual(m2_inc["anchor_order_sha256"], m2_cold["anchor_order_sha256"])
            self.assertEqual(
                [(p["filename"], p["start_row"], p["end_row"]) for p in m2_inc["artifacts"]["x_tier1_parts"]],
                [(p["filename"], p["start_row"], p["end_row"]) for p in m2_cold["artifacts"]["x_tier1_parts"]],
            )
            self.assertEqual(
                [(p["filename"], p["start_row"], p["end_row"]) for p in m2_inc["artifacts"]["labels_parts"]],
                [(p["filename"], p["start_row"], p["end_row"]) for p in m2_cold["artifacts"]["labels_parts"]],
            )

            _assert_frames_bitwise_equal(
                self,
                _concat_parts(b2_inc_dir, m2_inc["artifacts"]["x_tier1_parts"]),
                _concat_parts(b2_cold_dir, m2_cold["artifacts"]["x_tier1_parts"]),
            )
            _assert_frames_bitwise_equal(
                self,
                _concat_parts(b2_inc_dir, m2_inc["artifacts"]["labels_parts"]),
                _concat_parts(b2_cold_dir, m2_cold["artifacts"]["labels_parts"]),
            )
            _assert_frames_bitwise_equal(
                self,
                _concat_parts(b2_inc_dir, m2_inc["artifacts"]["anchors_parts"]),
                _concat_parts(b2_cold_dir, m2_cold["artifacts"]["anchors_parts"]),
            )

    def test_historical_mutation_invalidates_prefix_and_matches_cold(self) -> None:
        all_sessions = self._sessions()
        week1_sessions = all_sessions[:-15]
        with tempfile.TemporaryDirectory() as tmp, warnings.catch_warnings():
            warnings.simplefilter("ignore")
            root = Path(tmp)
            base = _build_rich_synthetic_version(sessions=all_sessions)
            v1 = _slice_version_to_sessions(base, week1_sessions, dataset_id="ds-w1", cache_dir=root / "c1")
            b1_dir = root / "b1"
            idx1_path = b1_dir / "reuse_index.json"
            m1 = build_server_training_bundle(
                v1,
                b1_dir,
                recipe_yaml=_COMPACT_RECIPE,
                cache_dir=root / "sc1",
                x_rows_per_part=20,
                reuse_index_out=idx1_path,
            )
            idx1 = json.loads(idx1_path.read_text("utf-8"))

            def _mutate_bar(ver: _SyntheticVersion, target_day: str) -> None:
                dr = ver._families["daily_returns"].copy()
                target_aid = str(dr["asset_id"].iloc[0])
                dr_mask = (dr["date"] == target_day) & (dr["asset_id"] == target_aid)
                dr.loc[dr_mask, "tr_index"] = dr.loc[dr_mask, "tr_index"] * 1.15
                dr.loc[dr_mask, "close_raw"] = dr.loc[dr_mask, "close_raw"] * 1.15
                ver._families["daily_returns"] = dr
                p_raw = ver._prices_raw.copy()
                pr_mask = (p_raw["date"] == target_day) & (p_raw["asset_id"] == target_aid)
                p_raw.loc[pr_mask, "close"] = p_raw.loc[pr_mask, "close"] * 1.15
                ver._prices_raw = p_raw
                ver.manifest_sha256 = f"mutated-{target_day}-{ver.manifest_sha256}"

            # 1. Mutation on the very first session invalidates every checkpoint -> cold rebuild.
            first_day = week1_sessions[0].isoformat()
            v2_inc = _slice_version_to_sessions(base, all_sessions, dataset_id="ds-w2-mut0", cache_dir=root / "c2-mut0")
            _mutate_bar(v2_inc, first_day)
            b2_inc_dir = root / "b2-mut0-inc"
            idx2_path = b2_inc_dir / "reuse_index.json"
            m2_inc = build_server_training_bundle(
                v2_inc,
                b2_inc_dir,
                recipe_yaml=_COMPACT_RECIPE,
                cache_dir=root / "sc2-mut0-inc",
                x_rows_per_part=20,
                prior_bundle={
                    "dataset_id": "ds-w1",
                    "bundle_meta": m1,
                    "reuse_index": idx1,
                    "artifact_paths": _artifact_map(b1_dir, m1),
                },
                reuse_index_out=idx2_path,
                reuse_tail_sessions=15,
            )
            idx2 = json.loads(idx2_path.read_text("utf-8"))
            self.assertEqual(idx2["reuse_stats"]["reused_x_rows"], 0)
            self.assertEqual(idx2["reuse_stats"]["reused_label_rows"], 0)

            v2_cold = _slice_version_to_sessions(
                base, all_sessions, dataset_id="ds-w2-mut0", cache_dir=root / "c2-mut0-cold"
            )
            _mutate_bar(v2_cold, first_day)
            b2_cold_dir = root / "b2-mut0-cold"
            m2_cold = build_server_training_bundle(
                v2_cold,
                b2_cold_dir,
                recipe_yaml=_COMPACT_RECIPE,
                cache_dir=root / "sc2-mut0-cold",
                x_rows_per_part=20,
            )
            _assert_frames_bitwise_equal(
                self,
                _concat_parts(b2_inc_dir, m2_inc["artifacts"]["x_tier1_parts"]),
                _concat_parts(b2_cold_dir, m2_cold["artifacts"]["x_tier1_parts"]),
            )
            _assert_frames_bitwise_equal(
                self,
                _concat_parts(b2_inc_dir, m2_inc["artifacts"]["labels_parts"]),
                _concat_parts(b2_cold_dir, m2_cold["artifacts"]["labels_parts"]),
            )

            # 2. Mid-history mutation truncates reuse strictly before the mutated day and still matches cold bitwise.
            mid_day = week1_sessions[60].isoformat()
            v2_mid = _slice_version_to_sessions(base, all_sessions, dataset_id="ds-w2-mid", cache_dir=root / "c2-mid")
            _mutate_bar(v2_mid, mid_day)
            b2_mid_dir = root / "b2-mid-inc"
            idx_mid_path = b2_mid_dir / "reuse_index.json"
            m2_mid = build_server_training_bundle(
                v2_mid,
                b2_mid_dir,
                recipe_yaml=_COMPACT_RECIPE,
                cache_dir=root / "sc2-mid-inc",
                x_rows_per_part=20,
                prior_bundle={
                    "dataset_id": "ds-w1",
                    "bundle_meta": m1,
                    "reuse_index": idx1,
                    "artifact_paths": _artifact_map(b1_dir, m1),
                },
                reuse_index_out=idx_mid_path,
                reuse_tail_sessions=15,
            )
            mid_stats = json.loads(idx_mid_path.read_text("utf-8"))["reuse_stats"]
            self.assertEqual(mid_stats["mode"], "prefix")
            self.assertGreater(mid_stats["reused_x_rows"], 0)
            self.assertLess(mid_stats["x_cutoff_session"], mid_day)

            v2_mid_cold = _slice_version_to_sessions(
                base, all_sessions, dataset_id="ds-w2-mid", cache_dir=root / "c2-mid-cold"
            )
            _mutate_bar(v2_mid_cold, mid_day)
            b2_mid_cold_dir = root / "b2-mid-cold"
            m2_mid_cold = build_server_training_bundle(
                v2_mid_cold,
                b2_mid_cold_dir,
                recipe_yaml=_COMPACT_RECIPE,
                cache_dir=root / "sc2-mid-cold",
                x_rows_per_part=20,
            )
            _assert_frames_bitwise_equal(
                self,
                _concat_parts(b2_mid_dir, m2_mid["artifacts"]["x_tier1_parts"]),
                _concat_parts(b2_mid_cold_dir, m2_mid_cold["artifacts"]["x_tier1_parts"]),
            )
            _assert_frames_bitwise_equal(
                self,
                _concat_parts(b2_mid_dir, m2_mid["artifacts"]["labels_parts"]),
                _concat_parts(b2_mid_cold_dir, m2_mid_cold["artifacts"]["labels_parts"]),
            )

    def test_recipe_change_and_corrupted_prior_shard_fall_back_safely(self) -> None:
        all_sessions = self._sessions()
        week1_sessions = all_sessions[:-15]
        with tempfile.TemporaryDirectory() as tmp, warnings.catch_warnings():
            warnings.simplefilter("ignore")
            root = Path(tmp)
            base = _build_rich_synthetic_version(sessions=all_sessions)
            v1 = _slice_version_to_sessions(base, week1_sessions, dataset_id="ds-w1", cache_dir=root / "c1")
            b1_dir = root / "b1"
            idx1_path = b1_dir / "reuse_index.json"
            m1 = build_server_training_bundle(
                v1,
                b1_dir,
                recipe_yaml=_COMPACT_RECIPE,
                cache_dir=root / "sc1",
                x_rows_per_part=20,
                reuse_index_out=idx1_path,
            )
            idx1 = json.loads(idx1_path.read_text("utf-8"))
            prior = {
                "dataset_id": "ds-w1",
                "bundle_meta": m1,
                "reuse_index": idx1,
                "artifact_paths": _artifact_map(b1_dir, m1),
            }

            # 1. Recipe change -> cold rebuild.
            v2_alt = _slice_version_to_sessions(base, all_sessions, dataset_id="ds-w2-alt", cache_dir=root / "c2-alt")
            idx_alt = root / "b2-alt" / "reuse_index.json"
            build_server_training_bundle(
                v2_alt,
                root / "b2-alt",
                recipe_yaml=_ALT_RECIPE,
                cache_dir=root / "sc2-alt",
                x_rows_per_part=20,
                prior_bundle=prior,
                reuse_index_out=idx_alt,
                reuse_tail_sessions=15,
            )
            self.assertEqual(json.loads(idx_alt.read_text("utf-8"))["reuse_stats"]["mode"], "cold")

            # 2. Corrupted prior x_tier1_part-00000.parquet -> rejected by SHA-256 check, clean fallback.
            first_x = b1_dir / m1["artifacts"]["x_tier1_parts"][0]["filename"]
            raw = bytearray(first_x.read_bytes())
            raw[0] ^= 0xFF
            first_x.write_bytes(bytes(raw))

            v2_corrupt = _slice_version_to_sessions(
                base, all_sessions, dataset_id="ds-w2-corrupt", cache_dir=root / "c2-corrupt"
            )
            idx_corrupt = root / "b2-corrupt" / "reuse_index.json"
            m2_corrupt = build_server_training_bundle(
                v2_corrupt,
                root / "b2-corrupt",
                recipe_yaml=_COMPACT_RECIPE,
                cache_dir=root / "sc2-corrupt",
                x_rows_per_part=20,
                prior_bundle=prior,
                reuse_index_out=idx_corrupt,
                reuse_tail_sessions=15,
            )
            corrupt_stats = json.loads(idx_corrupt.read_text("utf-8"))["reuse_stats"]
            self.assertEqual(corrupt_stats["reused_x_rows"], 0)
            self.assertGreater(m2_corrupt["n_rows"], 0)

    def test_hash_frame_rows_handles_string_ndarrays_and_binary_blobs(self) -> None:
        from research_datasets.training_reuse import _hash_frame_rows

        df_a = pd.DataFrame(
            {
                "asset_ids": [np.array(["a-1", "a-2"], dtype=object), np.array(["a-3"], dtype=str)],
                "vec": [np.array([1.0, 2.0], dtype=np.float32), np.array([3.0, np.nan], dtype=np.float32)],
                "blob": [b"\x01\x02\x03", b"\x04\x05"],
            }
        )
        df_b = df_a.iloc[::-1].reset_index(drop=True)
        self.assertEqual(_hash_frame_rows(df_a), _hash_frame_rows(df_b))


if __name__ == "__main__":
    unittest.main()
