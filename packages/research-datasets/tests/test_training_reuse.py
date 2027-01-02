"""Unit tests for content-addressed whole-bundle and prefix shard reuse."""

from __future__ import annotations

import json
import tempfile
import unittest
import warnings
from datetime import date
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import patch

import numpy as np
import pandas as pd
import pyarrow.parquet as pq

import research_datasets
from research_datasets import build_server_training_bundle, clocks, training
from research_datasets import training_reuse as reuse
from research_datasets.materialize import sec_clock_version
from research_datasets.stores import Anchors, MacroStore, PriceStore, Stores, build_event_store, build_fund_store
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
        tc.assertEqual(a.dtype, b.dtype)
        np.testing.assert_array_equal(left[col].isna(), right[col].isna())
        if a.dtype.kind in "biufmM":
            tc.assertEqual(a.tobytes(), b.tobytes(), msg=f"Byte mismatch: {col}")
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


def _feature_cut(
    name: str, row: dict[str, Any], *, time_policy: str = "public_reconstructed", sec_clock: str = "acceptance"
) -> str | None:
    """One Friday anchor and fixed stores isolate a single raw-family change."""
    days = [date(2024, 12, 27), date(2024, 12, 30)]
    version = _SyntheticVersion(
        calendar=days,
        universe=[],
        prices_adj=pd.DataFrame(),
        prices_raw=pd.DataFrame(),
        families={name: pd.DataFrame([row])},
    )
    anchors = Anchors(
        order_sha256="fixed",
        assets=("A",),
        sessions=tuple(days),
        sampling="weekly",
        benchmark_id="",
        time_policy=time_policy,
        frame=pd.DataFrame(
            {
                "asset_id": ["A"],
                "signal_session": [days[0]],
                "entry_session": [days[1]],
                "decision_at": [clocks.decision_at(days[1])],
            }
        ),
    )
    cal = clocks.Calendar(days)
    empty = SimpleNamespace(manifest={})
    stores = Stores(
        anchors=anchors,
        prices=PriceStore(np.ones((1, 2, 1), dtype=np.float32), assets=["A"], sessions=days, channels=["close_raw"]),
        macro=MacroStore(np.zeros((2, 1), dtype=np.float32), sessions=days, columns=["macro"], time_policy=time_policy),
        events=build_event_store(empty, [], time_policy=time_policy, cal=cal),
        fundamentals=build_fund_store(empty, [], time_policy=time_policy, cal=cal),
    )
    hasher = reuse.PrefixHasher(
        sec_clock_version(version, {"sec_clock": sec_clock}), stores, anchors, config_fingerprint="stable"
    )
    return hasher.causal_fingerprint(days[0].isoformat())


class TestPrefixInputs(unittest.TestCase):
    def test_every_family_is_protected_or_explicitly_excluded(self) -> None:
        features = {name for name, use in reuse.FAMILY_USES.items() if use.feature}
        labels = {name for name, use in reuse.FAMILY_USES.items() if use.label}
        excluded = {name for name, use in reuse.FAMILY_USES.items() if use.excluded.strip()}
        self.assertEqual(features | labels | excluded, set(research_datasets.FAMILY_SPECS))
        self.assertFalse((features | labels) & excluded)
        self.assertEqual(len(excluded), 10)
        self.assertIn("evaluation_only", reuse.FAMILY_USES["factor_returns"].excluded)
        self.assertTrue({"daily_returns", "reference_series", "universe_membership"} <= features & labels)
        self.assertIn("delistings", labels)

    def test_one_historical_field_invalidates_each_direct_feature_input(self) -> None:
        instant = "2024-12-26T16:00:00Z"
        public = {"public_at": instant, "public_time_precision": "second"}
        interval = {"valid_from": "2024-01-01", "observed_at": "2025-02-01T00:00:00Z"}
        available = {"available_at": instant}
        filing = {"accepted_at": instant, "filing_date": "2024-12-26"}
        rows = {
            "short_interest": (available, "days_to_cover"),
            "financial_checks": ({"checked_at": instant}, "check_sequence"),
            "issuer_profiles": ({"observed_at": "2025-02-01T00:00:00Z"}, "sic"),
            "share_classes": (public, "value"),
            "symbol_history": (interval, "symbol"),
            "issuer_history": (interval, "cik"),
            "reference_checks": ({"checked_at": instant}, "unit_key"),
            "insider_transactions": (available, "shares"),
            "text_changes": (available, "cosine"),
            "release_documents": (filing, "sequence"),
            "extraction_results": ({"recorded_at": "2025-02-01T00:00:00Z"}, "run_index"),
            "extraction_facts": (filing, "value_low_base"),
            "fundamentals": (public, "value"),
            "corporate_actions": ({"effect_date": "2024-12-26"}, "split_ratio"),
            "earnings_announcements": (public, "volume_ratio_reaction"),
            "earnings_observations": ({"observed_at": instant}, "eps_actual"),
            "event_observations": (public, "observation_sequence"),
            "news_versions": ({"observed_at": instant}, "story_key"),
            "source_checks": ({"checked_at": instant}, "status"),
            "sec_8k_events": (filing, "ev8k_mna_sentiment"),
            "sec_filing_diffs": (filing, "diff_item1a_new_risk_sev"),
            "sec_item1_embeddings": (filing, "embedding"),
            "universe_membership": ({"effective_month": "2024-12"}, "observation_sequence"),
            "reference_series": ({"date": "2024-12-26", **available}, "value"),
        }
        self.assertEqual(set(rows), set(reuse._FEATURE_INPUTS))
        for family, (fields, column) in rows.items():
            with self.subTest(family=family):
                before = _feature_cut(family, {**fields, column: 1})
                self.assertIsNotNone(before)
                self.assertNotEqual(before, _feature_cut(family, {**fields, column: 40}))

    def test_future_intervals_and_unobserved_rows_do_not_change_the_cut(self) -> None:
        for name, start, value in (
            ("issuer_history", "valid_from", "cik"),
            ("symbol_history", "valid_from", "symbol"),
            ("universe_membership", "effective_month", "member"),
            ("source_checks", "checked_start", "status"),
            ("reference_checks", "period_start", "status"),
            ("corporate_actions", "effect_date", "split_ratio"),
        ):
            with self.subTest(name=name):
                fields = {start: "2025-01-01", "observed_at": "2024-12-26T16:00:00Z"}
                self.assertEqual(_feature_cut(name, {**fields, value: 1}), _feature_cut(name, {**fields, value: 2}))
        for stamp in (None, "2024-12-30T09:00:01-05:00"):
            data = {"available_at": "2024-12-26T16:00:00Z", "observed_at": stamp}
            self.assertEqual(
                _feature_cut("short_interest", {**data, "days_to_cover": 1}, time_policy="observed_content"),
                _feature_cut("short_interest", {**data, "days_to_cover": 40}, time_policy="observed_content"),
            )

    def test_next_session_cut_is_inclusive_and_respects_reader_clocks(self) -> None:
        for family, clock, metric in (
            ("sec_8k_events", "accepted_at", "ev8k_mna_sentiment"),
            ("sec_filing_diffs", "accepted_at", "diff_item1a_tone_shift"),
            ("earnings_announcements", "public_at", "volume_ratio_reaction"),
            ("release_documents", "accepted_at", "sequence"),
            ("short_interest", "available_at", "days_to_cover"),
        ):
            for time, visible in (("05:59:59", True), ("06:00:00", True), ("06:00:01", False)):
                with self.subTest(family=family, time=time):
                    fields = {clock: f"2024-12-30T{time}-05:00", "filing_date": "2024-12-30"}
                    a = _feature_cut(family, {**fields, metric: 1})
                    b = _feature_cut(family, {**fields, metric: 2})
                    self.assertEqual(a != b, visible)
        # Public SEC timing moves an acceptance to the later filing date.
        item = {"accepted_at": "2024-12-27T16:00:00-05:00", "filing_date": "2024-12-31", "ev8k_mna_sentiment": 1}
        changed = {**item, "ev8k_mna_sentiment": 2}
        self.assertNotEqual(_feature_cut("sec_8k_events", item), _feature_cut("sec_8k_events", changed))
        self.assertEqual(
            _feature_cut("sec_8k_events", item, sec_clock="public"),
            _feature_cut("sec_8k_events", changed, sec_clock="public"),
        )
        # The SEC group allows capture grace, but release documents require the actual observation.
        for family, captured, visible in (
            ("sec_8k_events", "recorded_at", True),
            ("release_documents", "observed_at", False),
        ):
            metric = "sequence" if family == "release_documents" else "ev8k_mna_sentiment"
            fields = {
                "accepted_at": "2024-12-27T16:00:00-05:00",
                "filing_date": "2024-12-27",
                captured: "2024-12-30T07:00:00-05:00",
            }
            a = _feature_cut(family, {**fields, metric: 1}, time_policy="observed_content")
            b = _feature_cut(family, {**fields, metric: 2}, time_policy="observed_content")
            self.assertEqual(a != b, visible)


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

            # A new installation with a changed helper must rebuild even for an identical freeze.
            third = root / "b3"
            with patch("research_datasets.provenance._package_digest", return_value="e" * 64):
                rebuilt = build_server_training_bundle(
                    v2,
                    third,
                    recipe_yaml=_COMPACT_RECIPE,
                    cache_dir=root / "sc3",
                    x_rows_per_part=20,
                    prior_bundle={
                        "dataset_id": "ds-v1",
                        "bundle_meta": m1,
                        "reuse_index": idx1,
                        "artifact_paths": _artifact_map(b1_dir, m1),
                    },
                    reuse_index_out=third / "reuse_index.json",
                )
            stats = json.loads((third / "reuse_index.json").read_text())["reuse_stats"]
            self.assertEqual(stats["reused_x_rows"], 0)
            self.assertEqual(stats["rebuilt_x_rows"], m1["n_rows"])
            for kind in ("anchors_parts", "labels_parts", "x_tier1_parts"):
                _assert_frames_bitwise_equal(
                    self,
                    _concat_parts(b1_dir, m1["artifacts"][kind]),
                    _concat_parts(third, rebuilt["artifacts"][kind]),
                )

    def test_a_build_stopped_at_any_step_goes_on_to_the_same_files(self) -> None:
        sessions = self._sessions()
        with tempfile.TemporaryDirectory() as tmp, warnings.catch_warnings():
            warnings.simplefilter("ignore")
            root = Path(tmp)
            base = _build_rich_synthetic_version(sessions=sessions)
            version = _slice_version_to_sessions(base, sessions, dataset_id="ds-v1", cache_dir=root / "c1")
            steps: list[tuple[str, str]] = []

            def build(name: str, cache: str, stop_at: tuple[str, str] | None = None) -> dict[str, bytes]:
                def progress(phase: str, step: str, _done: int, _total: int) -> None:
                    steps.append((phase, step))
                    if (phase, step) == stop_at:
                        raise InterruptedError(step)

                out = root / name
                out.mkdir()
                build_server_training_bundle(
                    version, out, recipe_yaml=_COMPACT_RECIPE, cache_dir=root / cache, on_progress=progress
                )
                return {path.name: path.read_bytes() for path in out.iterdir()}

            undisturbed = build("undisturbed", "cache")
            stops = [step for step in dict.fromkeys(steps) if step[0] in {"building_stores", "building_features"}]
            self.assertGreater(len(stops), 4)
            for number, stop in enumerate([stops[0], stops[len(stops) // 2], stops[-1], steps[-1]]):
                with self.subTest(stop=stop):
                    with self.assertRaises(InterruptedError):
                        build(f"cut-{number}", f"cache-{number}", stop)
                    self.assertEqual(build(f"resumed-{number}", f"cache-{number}"), undisturbed)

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
            with patch.object(training, "_stream_tier1_x_shards", wraps=training._stream_tier1_x_shards) as compute:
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
            self.assertEqual(idx2["schema_version"], 4)
            compute.assert_called_once()
            tail = compute.call_args.args[1]
            self.assertEqual(len(tail), stats["rebuilt_x_rows"])
            self.assertTrue((tail["signal_session"].astype(str) > stats["x_cutoff_session"]).all())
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

    def test_cross_year_terminal_revision_changes_only_the_affected_label_prefix(self) -> None:
        days = [
            d
            for d in pd.bdate_range("2024-10-01", "2025-05-16").date
            if d not in research_datasets.nyse_holidays(d.year)
        ]
        base = _build_rich_synthetic_version(sessions=days)
        aid = base._universe[0]["asset_id"]
        other = base._universe[1]["asset_id"]

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)

            def build(
                name: str, settlement: float, later: float, prior: dict[str, Any] | None = None
            ) -> tuple[dict[str, Any], pd.DataFrame]:
                dest = root / name
                calendar = days[:-10] if name == "first" else days
                version = _slice_version_to_sessions(base, calendar, dataset_id=name, cache_dir=root / f"cache-{name}")
                dr = version._families["daily_returns"].copy()
                dr.loc[dr["asset_id"] == aid, ["open_raw", "close_raw", "tr_index"]] = 100.0
                for security, exit_day, amount in (
                    (aid, "2025-01-03", settlement),
                    (other, days[-11].isoformat(), later),
                ):
                    hit = dr["asset_id"] == security
                    row = hit & (dr["date"] == exit_day)
                    self.assertEqual(int(row.sum()), 1)
                    dr.loc[row, ["row_kind", "terminal_basis", "tr_status", "tr_index", "cash_amount"]] = [
                        "terminal",
                        "cash",
                        "terminal",
                        amount,
                        100.0,
                    ]
                    dr = dr.loc[~(hit & (dr["date"] > exit_day))].copy()
                version._families["daily_returns"] = dr.reset_index(drop=True)
                path = dest / "reuse_index.json"
                meta = build_server_training_bundle(
                    version,
                    dest,
                    recipe_yaml=_COMPACT_RECIPE,
                    cache_dir=root / f"parts-{name}",
                    x_rows_per_part=20,
                    reuse_index_out=path,
                    prior_bundle=prior,
                    reuse_tail_sessions=15,
                )
                bundle = {
                    "dataset_id": name,
                    "bundle_meta": meta,
                    "reuse_index": json.loads(path.read_text("utf-8")),
                    "artifact_paths": _artifact_map(dest, meta),
                }
                return bundle, _concat_parts(dest, meta["artifacts"]["labels_parts"])

            previous, first = build("first", 100, 100)
            corrected, merged = build("corrected", 60, 100, previous)
            _, cold = build("cold", 60, 100)
            for frame, expected in ((first, 0.0), (merged, -0.4), (cold, -0.4)):
                signal = (frame["asset_id"] == aid) & (frame["signal_session"].astype(str) == "2024-12-27")
                self.assertEqual(int(signal.sum()), 1)
                self.assertAlmostEqual(float(frame.loc[signal, "h5_asset_return"].iloc[0]), expected, places=7)
            _assert_frames_bitwise_equal(self, merged, cold)
            stats = corrected["reuse_index"]["reuse_stats"]
            self.assertLess(stats["label_cutoff_session"], "2024-12-27")
            self.assertGreater(stats["reused_label_rows"], 0)
            self.assertGreater(stats["reused_x_rows"], 0)
            late, _ = build("late", 100, 60, previous)
            cutoff = late["reuse_index"]["reuse_stats"]["label_cutoff_session"]
            latest = next(
                cp for cp in previous["reuse_index"]["label_session_checkpoints"] if cp["max_signal_session"] == cutoff
            )
            self.assertGreaterEqual(cutoff, "2024-12-27")
            self.assertLess(latest["max_exit_session"], days[-11].isoformat())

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

            # A v2 index is ineligible even when all its static fields and artifact hashes match.
            legacy = {**prior, "reuse_index": {**idx1, "schema_version": 2}}
            self.assertIsNone(
                reuse.try_reuse_whole_bundle(
                    v1, root / "legacy", prior_bundle=legacy, whole_bundle_fingerprint=idx1["whole_bundle_fingerprint"]
                )
            )
            next_version = _slice_version_to_sessions(base, all_sessions, dataset_id="new", cache_dir=root / "next")
            next_index = root / "new" / "reuse_index.json"
            build_server_training_bundle(
                next_version,
                root / "new",
                recipe_yaml=_COMPACT_RECIPE,
                cache_dir=root / "new-cache",
                x_rows_per_part=20,
                prior_bundle=legacy,
                reuse_index_out=next_index,
                reuse_tail_sessions=15,
            )
            rebuilt = json.loads(next_index.read_text("utf-8"))
            self.assertEqual(rebuilt["schema_version"], 4)
            self.assertEqual(rebuilt["reuse_stats"]["mode"], "cold")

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
