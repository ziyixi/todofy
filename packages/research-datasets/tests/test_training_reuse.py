"""Unit tests for content-addressed whole-bundle and prefix shard reuse."""

from __future__ import annotations

import json
import shutil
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


def _multiply_bar(ver: _SyntheticVersion, target_day: str) -> None:
    """Change one asset's bar of ``target_day``, as a vendor's later correction would."""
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


class TestTrainingBundleReuse(unittest.TestCase):
    """Later builds against one prior bundle, whose history ends 15 sessions earlier.

    The history and the prior bundle cost most of a case, so the class builds them once; no case may change them.
    """

    root: Path
    sessions: list[Any]
    prior_sessions: list[Any]
    base: _SyntheticVersion
    meta: dict[str, Any]
    index: dict[str, Any]

    @classmethod
    def setUpClass(cls) -> None:
        tmp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(tmp.cleanup)
        cls.root = Path(tmp.name)
        cls.sessions = [
            d
            for d in pd.bdate_range("2024-01-02", "2024-09-13").date
            if d not in research_datasets.nyse_holidays(d.year)
        ]
        cls.prior_sessions = cls.sessions[:-15]
        cls.base = _build_rich_synthetic_version(sessions=cls.sessions)
        cls.meta, cls.index = cls.build(cls.version("prior", cls.prior_sessions), "prior")

    @classmethod
    def version(cls, name: str, sessions: list[Any] | None = None) -> _SyntheticVersion:
        return _slice_version_to_sessions(
            cls.base, sessions or cls.sessions, dataset_id=f"ds-{name}", cache_dir=cls.root / f"cache-{name}"
        )

    @classmethod
    def build(
        cls, version: _SyntheticVersion, name: str, *, recipe: str = _COMPACT_RECIPE, **options: Any
    ) -> tuple[dict[str, Any], dict[str, Any]]:
        """Build a bundle in ``root/name``; return its metadata and its reuse index."""
        index_path = cls.root / name / "reuse_index.json"
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            meta = build_server_training_bundle(
                version,
                cls.root / name,
                recipe_yaml=recipe,
                cache_dir=cls.root / f"source-{name}",
                x_rows_per_part=20,
                reuse_index_out=index_path,
                **options,
            )
        return meta, json.loads(index_path.read_text("utf-8"))

    @classmethod
    def prior(cls, bundle_dir: Path | None = None) -> dict[str, Any]:
        return {
            "dataset_id": "ds-prior",
            "bundle_meta": cls.meta,
            "reuse_index": cls.index,
            "artifact_paths": _artifact_map(bundle_dir or cls.root / "prior", cls.meta),
        }

    def assert_same_rows(self, left: str, left_meta: dict[str, Any], right: str, right_meta: dict[str, Any]) -> None:
        for parts in ("x_tier1_parts", "labels_parts", "anchors_parts"):
            _assert_frames_bitwise_equal(
                self,
                _concat_parts(self.root / left, left_meta["artifacts"][parts]),
                _concat_parts(self.root / right, right_meta["artifacts"][parts]),
            )

    def test_whole_bundle_exact_reuse_copies_verbatim(self) -> None:
        self.assertEqual(self.index["reuse_stats"]["mode"], "cold")
        same = self.version("same", self.prior_sessions)
        same.manifest_sha256 = self.version("prior", self.prior_sessions).manifest_sha256
        meta, index = self.build(same, "same", prior_bundle=self.prior())
        stats = index["reuse_stats"]
        self.assertEqual(stats["mode"], "whole_bundle")
        self.assertEqual(stats["rebuilt_x_rows"], 0)
        self.assertEqual(stats["rebuilt_label_rows"], 0)
        self.assertEqual(stats["reused_x_rows"], meta["n_rows"])
        self.assertEqual(stats["reused_label_rows"], meta["n_rows"])
        self.assertEqual(meta["dataset_id"], "ds-same")
        for parts in ("x_tier1_parts", "labels_parts"):
            self.assertEqual(
                [p["sha256"] for p in self.meta["artifacts"][parts]],
                [p["sha256"] for p in meta["artifacts"][parts]],
            )

    def test_cross_week_prefix_reuse_matches_cold_build_bitwise(self) -> None:
        self.assertGreaterEqual(len(self.index["x_session_checkpoints"]), 2)
        self.assertGreaterEqual(len(self.index["label_session_checkpoints"]), 1)
        reused, index = self.build(self.version("later"), "later", prior_bundle=self.prior(), reuse_tail_sessions=15)
        stats = index["reuse_stats"]
        self.assertEqual(stats["mode"], "prefix")
        self.assertGreater(stats["reused_x_rows"], 0)
        self.assertGreater(stats["rebuilt_x_rows"], 0)
        self.assertGreater(stats["reused_label_rows"], 0)
        self.assertGreater(stats["reused_bytes"], 0)
        self.assertTrue(stats["x_cutoff_session"])
        self.assertTrue(stats["label_cutoff_session"])

        # A cold build of the same version must match the incremental one bitwise.
        cold, _ = self.build(self.version("later"), "later-cold")
        for key in ("n_rows", "tier1_columns", "column_types", "label_columns", "anchor_order_sha256"):
            self.assertEqual(reused[key], cold[key], key)
        for parts in ("x_tier1_parts", "labels_parts"):
            self.assertEqual(
                [(p["filename"], p["start_row"], p["end_row"]) for p in reused["artifacts"][parts]],
                [(p["filename"], p["start_row"], p["end_row"]) for p in cold["artifacts"][parts]],
            )
        self.assert_same_rows("later", reused, "later-cold", cold)

    def test_a_change_on_the_first_session_reuses_nothing(self) -> None:
        changed = self.version("first-day")
        _multiply_bar(changed, self.prior_sessions[0].isoformat())
        _, index = self.build(changed, "first-day", prior_bundle=self.prior(), reuse_tail_sessions=15)
        self.assertEqual(index["reuse_stats"]["reused_x_rows"], 0)
        self.assertEqual(index["reuse_stats"]["reused_label_rows"], 0)

    def test_a_change_in_the_history_ends_reuse_before_it_and_matches_cold(self) -> None:
        day = self.prior_sessions[60].isoformat()
        changed, again = self.version("mid-day"), self.version("mid-day")
        _multiply_bar(changed, day)
        _multiply_bar(again, day)
        reused, index = self.build(changed, "mid-day", prior_bundle=self.prior(), reuse_tail_sessions=15)
        stats = index["reuse_stats"]
        self.assertEqual(stats["mode"], "prefix")
        self.assertGreater(stats["reused_x_rows"], 0)
        self.assertLess(stats["x_cutoff_session"], day)
        cold, _ = self.build(again, "mid-day-cold")
        self.assert_same_rows("mid-day", reused, "mid-day-cold", cold)

    def test_a_changed_recipe_rebuilds_everything(self) -> None:
        _, index = self.build(
            self.version("recipe"),
            "recipe",
            recipe=_ALT_RECIPE,
            prior_bundle=self.prior(),
            reuse_tail_sessions=15,
        )
        self.assertEqual(index["reuse_stats"]["mode"], "cold")

    def test_a_corrupted_prior_shard_is_rejected_by_its_digest(self) -> None:
        damaged = self.root / "damaged-prior"
        shutil.copytree(self.root / "prior", damaged)
        first_x = damaged / self.meta["artifacts"]["x_tier1_parts"][0]["filename"]
        raw = bytearray(first_x.read_bytes())
        raw[0] ^= 0xFF
        first_x.write_bytes(bytes(raw))
        meta, index = self.build(
            self.version("damaged"), "damaged", prior_bundle=self.prior(damaged), reuse_tail_sessions=15
        )
        self.assertEqual(index["reuse_stats"]["reused_x_rows"], 0)
        self.assertGreater(meta["n_rows"], 0)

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
