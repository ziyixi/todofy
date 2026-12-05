"""Unit tests for SDK 2.8.0: Data v2 source gates, PIT mcap/ADV anchors, Qwen3 peers, LLM semantics, macro separation & MLOps publish."""

from __future__ import annotations

import base64
import hashlib
import http.server
import io
import json
import math
import tarfile
import tempfile
import threading
import unittest
from dataclasses import replace
from datetime import date
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import numpy as np
import pandas as pd

import research_datasets
from research_datasets import (
    build_server_training_bundle,
    continuous_feature_scorecard,
    publish_ml_run,
    source_coverage_placebo_audit,
)
from research_datasets.groups.domain import build_llm_filing_semantics
from research_datasets.ml_publish import unpack_model_bundle_archive
from research_datasets.stores import PriceStore, build_price_store
from research_datasets.training import (
    SEQ_PRICE_CHANNELS,
    load_training_bundle,
    slice_training_view,
)
from tests.test_sdk_v26 import ASSET_2, CIK_2, _make_price_rows
from tests.test_sdk_v27 import _build_rich_synthetic_version
from tests.test_stores_and_materialize import (
    ASSET_1,
    ASSET_SPY,
    CIK_1,
    _nyse_sessions,
    _SyntheticVersion,
)

ASSET_3 = "00000000-0000-4000-8000-000000000003"
CIK_3 = "0000000003"


class SdkV28Tests(unittest.TestCase):
    def test_sequence_missing_channels_survive_local_and_prebuilt_price_views(
        self,
    ) -> None:
        sessions = _nyse_sessions(date(2024, 1, 2), 60)
        recipe = {
            "schema_version": 1,
            "sampling": "weekly",
            "time_policy": "public_reconstructed",
            "horizons_trading_days": [5],
            "feature_groups": {
                "price_momentum_reversal": {"enabled": True, "windows": [1, 5]}
            },
        }
        for canonical in (False, True):
            with (
                self.subTest(canonical=canonical),
                tempfile.TemporaryDirectory() as tmp,
            ):
                root = Path(tmp)
                version = _build_rich_synthetic_version(sessions=sessions)
                version._client = SimpleNamespace(cache_dir=root / "cache")
                adjusted = version._prices_adj
                adjusted.loc[
                    adjusted.asset_id.eq(ASSET_1)
                    & adjusted.date.eq(sessions[30].isoformat()),
                    "close",
                ] = np.nan
                # vwap is not a modeled sequence channel. A missing high affects
                # hl_range_ratio even when the independent canonical return exists.
                raw = version._prices_raw
                raw["vwap"] = np.nan
                raw.loc[
                    raw.asset_id.eq(ASSET_1) & raw.date.eq(sessions[34].isoformat()),
                    "high",
                ] = np.nan
                local = load_training_bundle(
                    version, progress=False, recipe_yaml=recipe
                )
                bundle_dir = root / "bundle"
                metadata = build_server_training_bundle(
                    version,
                    bundle_dir,
                    recipe_yaml=recipe,
                    cache_dir=root / "server-cache",
                )
                prefix = f"datasets/{version.id}/training/{metadata['bundle_id']}"
                archive = root / prefix
                archive.parent.mkdir(parents=True)
                bundle_dir.rename(archive)
                descriptor = {"key": f"{prefix}/bundle.json", **metadata["bundle_json"]}
                manifest = {
                    **version.manifest,
                    "training_bundle": {"bundle_json": descriptor},
                }
                (root / f"datasets/{version.id}/manifest.json").write_text(
                    json.dumps(manifest), encoding="utf-8"
                )
                frozen_bytes = {
                    path.name: path.read_bytes() for path in archive.iterdir()
                }
                frozen = load_training_bundle(
                    research_datasets.load_local(root, version.id), progress=False
                )
                vendor_prices = None
                if not canonical:
                    vendor = _SyntheticVersion(
                        calendar=sessions,
                        universe=version._universe,
                        families={},
                        prices_adj=adjusted,
                        prices_raw=raw,
                    )
                    vendor_prices = build_price_store(
                        vendor,
                        local.price_store.assets,
                        sessions,
                        benchmark_id=ASSET_SPY,
                    )
                    vendor_prices.save(root / "vendor-store")
                reference = None
                for prebuilt, loaded in enumerate((local, frozen)):
                    view = slice_training_view(
                        loaded,
                        as_of=sessions[44],
                        fit_end=sessions[24],
                        pad_to=128,
                    )
                    batch = view.to_jax(pad_to=128, horizons=(5,), as_jax=False)
                    if vendor_prices is not None:
                        batch = replace(
                            batch,
                            _price_store=PriceStore.load(root / "vendor-store")
                            if prebuilt
                            else vendor_prices,
                        )
                    sequence = batch.seq_window_batch([-1], window=40)["x_seq"]
                    self.assertEqual(sequence.shape, (1, 128, 40, 7))
                    self.assertTrue(np.isfinite(sequence).all())
                    prices = batch._price_store
                    self.assertEqual(set(prices.assets), set(version.resolve()))
                    subject = prices.assets.index(ASSET_1)
                    control = prices.assets.index(ASSET_2)
                    slots = batch.asset_idx[-1]
                    subject_slot = int(np.flatnonzero(slots == subject)[0])
                    control_slot = int(np.flatnonzero(slots == control)[0])
                    self.assertTrue(batch.valid_mask[-1, subject_slot])
                    self.assertTrue(batch.valid_mask[-1, control_slot])
                    end = int(batch.session_idx[-1])

                    def at(day_index, end=end):
                        return 39 - (end - day_index)

                    for day_index in (30, 31):
                        self.assertEqual(
                            np.isfinite(prices.channel("ret_1d")[subject, day_index]),
                            canonical,
                        )
                        self.assertEqual(
                            sequence[0, subject_slot, at(day_index), -1],
                            0.0 if canonical else 1.0,
                        )
                    self.assertEqual(prices.channel("bar_invalid")[subject, 31], 0)
                    self.assertEqual(sequence[0, subject_slot, at(29), -1], 0)
                    self.assertEqual(sequence[0, subject_slot, at(32), -1], 0)
                    self.assertEqual(sequence[0, subject_slot, at(34), -1], 1)
                    self.assertTrue(
                        (sequence[0, control_slot, at(29) : at(35), -1] == 0).all()
                    )
                    # The aggregate seventh indicator does not erase other finite
                    # numeric channels on a partially unavailable sequence row.
                    for day_index in (31, 34):
                        for channel_index, name in enumerate(SEQ_PRICE_CHANNELS):
                            value = prices.channel(name)[subject, day_index]
                            mean, std = batch._seq_stats.get(name, (0.0, 1.0))
                            expected = np.clip((value - mean) / max(std, 1e-6), -8, 8)
                            if not np.isfinite(expected):
                                expected = 0.0
                            self.assertAlmostEqual(
                                sequence[0, subject_slot, at(day_index), channel_index],
                                expected,
                                places=5,
                            )
                    if reference is None:
                        reference = sequence.copy()
                    else:
                        np.testing.assert_array_equal(sequence, reference)
                self.assertEqual(
                    {path.name: path.read_bytes() for path in archive.iterdir()},
                    frozen_bytes,
                )

    def test_explicit_next_session_keeps_frozen_training_and_adds_only_forecast_anchor(
        self,
    ) -> None:
        cutoff, following, fit_end = (
            date(2024, 8, 30),
            date(2024, 9, 3),
            date(2024, 8, 23),
        )
        sessions = [
            day
            for day in pd.bdate_range("2024-01-02", cutoff).date
            if day not in research_datasets.nyse_holidays(day.year)
        ]
        version = _build_rich_synthetic_version(sessions=sessions)
        recipe = {
            "schema_version": 1,
            "name": "forecast-boundary",
            "sampling": "weekly",
            "time_policy": "public_reconstructed",
            "horizons_trading_days": [5, 21, 63],
            "feature_groups": {
                "price_momentum_reversal": {"enabled": True, "windows": [1, 5]},
                "fundamental_restatement": {"enabled": True},
            },
        }
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            bundle_dir = root / "frozen-bundle"
            metadata = build_server_training_bundle(
                version, bundle_dir, recipe_yaml=recipe, cache_dir=root / "server-cache"
            )
            frozen_bytes = {
                path.name: path.read_bytes()
                for path in bundle_dir.iterdir()
                if path.is_file()
            }
            artifact_reads = []

            def artifact(item, **kwargs):
                artifact_reads.append(item["key"])
                return bundle_dir / str(item["key"]).rsplit("/", 1)[-1]

            version.manifest["research_recipe"] = {
                "training_bundle": {
                    **metadata,
                    "bundle_json": {
                        "key": "training/bundle.json",
                        **metadata["bundle_json"],
                    },
                }
            }
            version.recipe_yaml = lambda: recipe
            version._client = SimpleNamespace(
                cache_dir=root / "client-cache",
                quiet=True,
                _artifact=artifact,
                _artifact_cached=lambda _: True,
            )
            version._training_bundle_cache = {}
            version._df_cache = {}
            version.clear_cache = lambda: research_datasets.Dataset.clear_cache(version)
            historical = research_datasets.Dataset.training(
                version, as_of=cutoff, fit_end=fit_end, pad_to=128, progress=False
            )
            self.assertEqual(historical.anchors["signal_session"].max(), fit_end)
            reads = len(artifact_reads)
            forecast = research_datasets.Dataset.training(
                version,
                as_of=cutoff,
                fit_end=fit_end,
                pad_to=128,
                next_session=following,
                progress=False,
            )
            self.assertEqual(len(artifact_reads), reads)
            self.assertEqual(forecast.anchors["signal_session"].max(), cutoff)
            latest = forecast.anchors["signal_session"] == cutoff
            self.assertTrue(latest.any())
            self.assertEqual(
                set(forecast.anchors.loc[latest, "entry_session"]), {following}
            )
            for horizon in (5, 21, 63):
                self.assertTrue(
                    forecast.y.loc[latest, f"h{horizon}_asset_return"].isna().all()
                )
                self.assertFalse(forecast.y.loc[latest, f"trainable_{horizon}d"].any())
            self.assertEqual(tuple(forecast.price_store.sessions), tuple(sessions))
            self.assertEqual(tuple(forecast.macro_store.sessions), tuple(sessions))
            self.assertEqual(len(forecast.ind_ff12), len(forecast.anchors))
            self.assertEqual(forecast.transform_state, historical.transform_state)
            pd.testing.assert_frame_equal(
                forecast.anchors.iloc[: len(historical.anchors)].drop(columns="row_id"),
                historical.anchors.drop(columns="row_id"),
            )
            pd.testing.assert_frame_equal(
                forecast.X.iloc[: len(historical.X)], historical.X
            )
            batch = forecast.to_jax(pad_to=128, horizons=(5, 21, 63), as_jax=False)
            self.assertEqual(batch.signal_sessions[-1], cutoff)
            self.assertTrue(batch.valid_mask[-1].any())
            self.assertFalse(batch.trainable_mask[-1].any())
            self.assertFalse(batch.risk_mask[-1].any())
            again = research_datasets.Dataset.training(
                version, as_of=cutoff, fit_end=fit_end, pad_to=128, progress=False
            )
            pd.testing.assert_frame_equal(again.anchors, historical.anchors)
            pd.testing.assert_frame_equal(again.X, historical.X)
            self.assertNotEqual(forecast.bundle_id, historical.bundle_id)
            self.assertEqual(
                frozen_bytes,
                {
                    path.name: path.read_bytes()
                    for path in bundle_dir.iterdir()
                    if path.is_file()
                },
            )
            research_datasets.Dataset.training(
                version,
                as_of=cutoff,
                fit_end=fit_end,
                pad_to=128,
                next_session=following.isoformat(),
                progress=False,
            )
            self.assertEqual(len(version._training_bundle_cache), 2)
            live_fit = research_datasets.Dataset.training(
                version,
                as_of=cutoff,
                fit_end=cutoff,
                next_session=following,
                pad_to=128,
                progress=False,
            )
            self.assertEqual(live_fit.transform_state["fit_end"], cutoff.isoformat())
            self.assertEqual(
                live_fit.transform_state["fit_session_idx"], len(sessions) - 1
            )
            for horizon in (5, 21, 63):
                self.assertFalse(live_fit.y.loc[latest, f"trainable_{horizon}d"].any())
            warm = research_datasets.Dataset.materialize(
                version, recipe, cache_dir=root / "client-cache", next_session=following
            )
            self.assertEqual(warm.report["next_session"], following.isoformat())
            self.assertEqual(warm.anchors.frame["signal_session"].max(), cutoff)
            cache_keys = set(version._training_bundle_cache)
            with self.assertRaisesRegex(ValueError, "next_session"):
                research_datasets.Dataset.training(
                    version, next_session=cutoff, progress=False
                )
            with self.assertRaisesRegex(ValueError, "max_date"):
                research_datasets.Dataset.materialize(
                    version, recipe, max_date=fit_end, next_session=following
                )
            self.assertEqual(set(version._training_bundle_cache), cache_keys)

    def test_sec_unknown_survives_materialization_frozen_bundle_and_jax(self) -> None:
        sessions = _nyse_sessions(date(2024, 1, 2), 80)
        ver = _build_rich_synthetic_version(sessions=sessions)
        ev_cols = (
            "ev8k_mna_sentiment",
            "ev8k_exec_departure_sev",
            "ev8k_buyback_pct_mcap",
            "ev8k_guidance_shock",
            "ev8k_distress_litigation",
        )
        diff_cols = (
            "diff_item1a_new_risk_sev",
            "diff_item1a_tone_shift",
            "diff_mdna_margin_driver",
            "diff_mdna_acct_policy_chg",
            "diff_substantive_chg_ratio",
        )

        def diff_row(
            day: int, form: str, model: str, value: float | None
        ) -> dict[str, Any]:
            is_k = form == "10-K"
            return {
                "accession": f"diff-{day}",
                "cik": CIK_1,
                "form": form,
                "section": "item_1a_risk_factors" if is_k else "item_2_mdna",
                "accepted_at": f"{sessions[day].isoformat()}T17:00:00Z",
                "model_id": model,
                **{
                    c: value if (i < 2) == is_k or i == 4 else None
                    for i, c in enumerate(diff_cols)
                },
            }

        families = {
            "sec_8k_events": pd.DataFrame(
                [
                    {
                        "accession": "unknown",
                        "cik": CIK_1,
                        "accepted_at": f"{sessions[10].isoformat()}T17:00:00Z",
                        "model_id": "fetch_unavailable",
                        **dict.fromkeys(ev_cols, None),
                    },
                    {
                        "accession": "known-zero",
                        "cik": CIK_2,
                        "accepted_at": f"{sessions[10].isoformat()}T17:00:00Z",
                        "model_id": "deterministic:verified_empty",
                        **dict.fromkeys(ev_cols, 0.0),
                    },
                    {
                        "accession": "later-signal",
                        "cik": CIK_2,
                        "accepted_at": f"{sessions[28].isoformat()}T17:00:00Z",
                        "model_id": "synthetic-model",
                        **dict.fromkeys(ev_cols, 100.0),
                    },
                ]
            ),
            "sec_filing_diffs": pd.DataFrame(
                [
                    diff_row(5, "10-K", "synthetic-model", 0.6),
                    diff_row(10, "10-Q", "synthetic-model", 0.4),
                    diff_row(15, "10-K", "fetch_unavailable", None),
                    diff_row(20, "10-Q", "deterministic:verified_unchanged", 0.0),
                    diff_row(25, "10-K", "deterministic:verified_unchanged", 0.0),
                    diff_row(35, "10-Q", "failed", None),
                    diff_row(40, "10-K", "synthetic-model", 0.9),
                ]
            ),
        }
        for name, frame in families.items():
            ver._families[name] = frame
            ver.manifest["data_families"][name] = {
                "schema_version": 1,
                "rows": len(frame),
            }
        recipe = {
            "schema_version": 1,
            "name": "sec-missingness",
            "sampling": "daily",
            "time_policy": "public_reconstructed",
            "horizons_trading_days": [5],
            "feature_groups": {"llm_filing_semantics": {"enabled": True}},
        }
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            ver._client = SimpleNamespace(cache_dir=root / "cache")
            mat = research_datasets.materialize(ver, recipe_yaml=recipe)

            def raw_value(day: int, col: str) -> float:
                rows = (mat.anchors.frame["asset_id"] == ASSET_1) & (
                    mat.anchors.frame["signal_session"] == sessions[day]
                )
                return float(mat.X.loc[rows, col].iloc[0])

            self.assertAlmostEqual(raw_value(12, diff_cols[0]), 0.6, places=6)
            self.assertAlmostEqual(raw_value(12, diff_cols[2]), 0.4, places=6)
            self.assertTrue(math.isnan(raw_value(17, diff_cols[0])))
            self.assertAlmostEqual(raw_value(17, diff_cols[2]), 0.4, places=6)
            self.assertTrue(math.isnan(raw_value(22, diff_cols[0])))
            self.assertEqual(raw_value(22, diff_cols[2]), 0.0)
            self.assertEqual(raw_value(27, diff_cols[0]), 0.0)
            self.assertTrue(math.isnan(raw_value(37, diff_cols[2])))
            self.assertEqual(raw_value(37, diff_cols[0]), 0.0)
            self.assertTrue(math.isnan(raw_value(42, diff_cols[2])))
            self.assertAlmostEqual(raw_value(42, diff_cols[0]), 0.9, places=6)

            warm = research_datasets.materialize(ver, recipe_yaml=recipe)
            self.assertEqual(warm.report["cached_groups"], ["llm_filing_semantics"])
            pd.testing.assert_frame_equal(mat.X, warm.X)

            local = load_training_bundle(ver, progress=False, recipe_yaml=recipe)
            bundle_dir = root / "bundle"
            meta = build_server_training_bundle(ver, bundle_dir, recipe_yaml=recipe)
            key_prefix = f"datasets/{ver.id}/training/{meta['bundle_id']}"
            archive_dir = root / key_prefix
            archive_dir.parent.mkdir(parents=True)
            bundle_dir.rename(archive_dir)
            descriptor = {"key": f"{key_prefix}/bundle.json", **meta["bundle_json"]}
            manifest = {**ver.manifest, "training_bundle": {"bundle_json": descriptor}}
            manifest_path = root / f"datasets/{ver.id}/manifest.json"
            manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
            ds = research_datasets.load_local(root, ver.id)
            frozen = load_training_bundle(ds, progress=False)
            self.assertTrue(frozen.bundle_id.startswith("tb-v2-"))

            for loaded in (local, frozen):
                for use_csr in (True, False):
                    if not use_csr:
                        loaded.sparse_csr.clear()
                        loaded.sparse_fit_cache.clear()
                    view = slice_training_view(
                        loaded, as_of=sessions[30], fit_end=sessions[12], pad_to=128
                    )
                    unknown = (view.anchors["asset_id"] == ASSET_1) & (
                        view.anchors["signal_session"] == sessions[17]
                    )
                    known = (view.anchors["asset_id"] == ASSET_2) & (
                        view.anchors["signal_session"] == sessions[17]
                    )
                    self.assertTrue(
                        view.X.loc[unknown, list(ev_cols)].isna().all().all()
                    )
                    self.assertTrue(
                        (view.X.loc[known, list(ev_cols)] == 0.0).all().all()
                    )
                    self.assertTrue(view.X.loc[unknown, diff_cols[0]].isna().all())
                    batch = view.to_jax(as_jax=False)
                    week = batch.signal_sessions.index(sessions[17])
                    slot_unknown = int(
                        np.flatnonzero(
                            batch.asset_idx[week]
                            == view.anchors.loc[unknown, "asset_idx"].iloc[0]
                        )[0]
                    )
                    slot_known = int(
                        np.flatnonzero(
                            batch.asset_idx[week]
                            == view.anchors.loc[known, "asset_idx"].iloc[0]
                        )[0]
                    )
                    for col in ev_cols:
                        j = batch.feature_names.index(col)
                        self.assertTrue(
                            math.isnan(float(batch.x_tab[week, slot_unknown, j]))
                        )
                        self.assertEqual(float(batch.x_tab[week, slot_known, j]), 0.0)
                    self.assertTrue(
                        math.isnan(
                            float(
                                batch.x_tab[
                                    week,
                                    slot_unknown,
                                    batch.feature_names.index(diff_cols[0]),
                                ]
                            )
                        )
                    )
                    self.assertEqual(
                        view.transform_state["sparse_scales"][ev_cols[0]], 1.0
                    )
                    self.assertEqual(view.transform_state["sec_semantics"], "preserved")

            public_view = ds.training(
                as_of=sessions[30], fit_end=sessions[12], pad_to=128, progress=False
            )
            pd.testing.assert_frame_equal(public_view.X, view.X)

            # Old immutable bundles remain readable, with their unrecoverable
            # source ambiguity exposed to callers instead of relabelled as fixed.
            old_meta = json.loads((archive_dir / "bundle.json").read_text())
            old_meta.pop("feature_semantics_version")
            legacy_path = archive_dir / "legacy-bundle.json"
            legacy_payload = json.dumps(old_meta).encode()
            legacy_path.write_bytes(legacy_payload)
            manifest["training_bundle"]["bundle_json"] = {
                "key": f"{key_prefix}/{legacy_path.name}",
                "sha256": hashlib.sha256(legacy_payload).hexdigest(),
                "size_bytes": len(legacy_payload),
            }
            manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
            legacy_ds = research_datasets.load_local(root, ver.id)
            with self.assertWarnsRegex(UserWarning, "unknown_provenance"):
                legacy_view = legacy_ds.training(
                    as_of=sessions[30],
                    fit_end=sessions[12],
                    pad_to=128,
                    progress=False,
                )
            self.assertEqual(
                legacy_view.transform_state["sec_semantics"], "unknown_provenance"
            )

    def test_sec_legacy_zero_markers_are_unknown_and_verified_zeros_remain_known(
        self,
    ) -> None:
        ev_cols = (
            "ev8k_mna_sentiment",
            "ev8k_exec_departure_sev",
            "ev8k_buyback_pct_mcap",
            "ev8k_guidance_shock",
            "ev8k_distress_litigation",
        )
        diff_cols = (
            "diff_item1a_new_risk_sev",
            "diff_item1a_tone_shift",
            "diff_mdna_margin_driver",
            "diff_mdna_acct_policy_chg",
            "diff_substantive_chg_ratio",
        )
        for model_id, known in (
            ("deterministic:empty", False),
            ("deterministic:unchanged", False),
            ("deterministic:failed", False),
            ("deterministic:parse_failed", False),
            ("fetch_unavailable", False),
            ("failed", False),
            ("deterministic:verified_empty", True),
            ("deterministic:verified_unchanged", True),
            ("synthetic-model", True),
        ):
            with self.subTest(model_id=model_id):
                af = pd.DataFrame({"decision_at": ["2024-02-02T11:00:00Z"]})
                common = {
                    "cik": CIK_1,
                    "accepted_at": "2024-02-01T17:00:00Z",
                    "model_id": model_id,
                }
                frames = {
                    "sec_8k_events": pd.DataFrame(
                        [{**common, **dict.fromkeys(ev_cols, 0.0)}]
                    ),
                    "sec_filing_diffs": pd.DataFrame(
                        [{**common, **dict.fromkeys(diff_cols, 0.0)}]
                    ),
                }
                ctx = SimpleNamespace(
                    stores=SimpleNamespace(anchors=SimpleNamespace(frame=af)),
                    families=set(frames),
                    ciks=pd.Series([CIK_1]),
                    time_policy="public_reconstructed",
                    version=SimpleNamespace(family=frames.__getitem__),
                )
                result = build_llm_filing_semantics(ctx, {})
                if known:
                    self.assertTrue((result == 0.0).all().all())
                else:
                    self.assertTrue(result.isna().all().all())
                # Entirely unknown SEC columns must stay visible through Tier 1.
                anchors = pd.DataFrame({"signal_session": [date(2024, 2, 1)]})
                transformed, _ = research_datasets.build_tier1_features(result, anchors)
                pd.testing.assert_index_equal(transformed.columns[:-1], result.columns)
                self.assertEqual(
                    bool(transformed[list(ev_cols + diff_cols)].isna().all().all()),
                    not known,
                )

    def test_version_and_unverified_news_physical_gate(self) -> None:
        self.assertEqual(research_datasets.__version__, "2.9.0")
        sessions = _nyse_sessions(date(2024, 1, 2), 90)
        ver = _build_rich_synthetic_version(sessions=sessions)
        anchors_df = pd.DataFrame(
            {
                "signal_session": sessions[:20] * 2,
                "in_universe": [True] * 40,
                "is_benchmark": [False] * 40,
            }
        )
        rng = np.random.default_rng(11)
        x_raw = pd.DataFrame(
            {
                "pmom_ret_21d": rng.standard_normal(40),
                "alpaca_news_events_21d": rng.uniform(0.0, 10.0, size=40),
                "alpaca_news_events_rank_21d": rng.uniform(0.0, 1.0, size=40),
                "news_21d_rank": rng.uniform(0.0, 1.0, size=40),
                "earn_days_since": np.linspace(10.0, 900.0, 40),
            }
        )

        # Default physical gate drops unverified news and caps days_since at <= 365
        x_t1, col_types = research_datasets.build_tier1_features(x_raw, anchors_df)
        self.assertNotIn("alpaca_news_events_21d", x_t1.columns)
        self.assertNotIn("news_21d_rank", x_t1.columns)
        self.assertIn("alpaca_news_events_21d", col_types["dropped"])
        self.assertLessEqual(float(x_t1["earn_days_since"].max()), 365.0)

        # Explicit opt-in permits verified news
        x_opt, _ = research_datasets.build_tier1_features(
            x_raw, anchors_df, allow_unverified_news=True
        )
        self.assertIn("alpaca_news_events_21d", x_opt.columns)
        self.assertIn("news_21d_rank", x_opt.columns)
        del ver

    def test_anchors_pit_market_cap_diluted_fallback_and_cusip_short_interest(
        self,
    ) -> None:
        sessions = _nyse_sessions(date(2024, 1, 2), 80)
        n_s = len(sessions)
        # ASSET_1 reports ONLY WeightedAverageNumberOfDilutedSharesOutstanding (10,000,000 shares)
        p_df, dr_df = _make_price_rows(
            sessions,
            {
                ASSET_SPY: (np.full(n_s, 450.0), np.full(n_s, 5e7)),
                ASSET_1: (np.full(n_s, 80.0), np.full(n_s, 2e6)),
                ASSET_2: (np.full(n_s, 40.0), np.full(n_s, 1e6)),
            },
        )
        pub = "2024-02-01T16:30:00-05:00"
        facts = pd.DataFrame(
            [
                {
                    "fact_id": "f-dil-1",
                    "cik": CIK_1,
                    "metric": "WeightedAverageNumberOfDilutedSharesOutstanding",
                    "source": "sec",
                    "taxonomy": "us-gaap",
                    "tag": "WeightedAverageNumberOfDilutedSharesOutstanding",
                    "tag_priority": 1,
                    "unit": "shares",
                    "currency": "",
                    "period_start": "2023-10-01",
                    "period_end": "2023-12-31",
                    "period_kind": "duration",
                    "form": "10-Q",
                    "accession": "0001-0001",
                    "filed": "2024-02-01",
                    "public_at": pub,
                    "public_date": "2024-02-01",
                    "public_time_precision": "second",
                    "observed_at": pub,
                    "content_first_seen_at": pub,
                    "available_at": pub,
                    "observation_sequence": 1,
                    "value": "10000000",
                    "is_retracted": False,
                }
            ]
        )
        si_df = pd.DataFrame(
            [
                {
                    "asset_id": ASSET_1,
                    "settlement_date": "2024-02-15",
                    "available_at": "2024-02-28T05:00:00Z",
                    "observed_at": "2024-02-28T05:00:00Z",
                    "current_short": 500_000.0,
                    "previous_short": 400_000.0,
                    "days_to_cover": 2.5,
                    "split_flag": False,
                    "link_basis": "cusip_interval",
                    "observation_sequence": 1,
                }
            ]
        )
        months = sorted({d.strftime("%Y-%m") for d in sessions})
        uni_rows = [
            {
                "rule_version": "pit-largecap-v2",
                "effective_month": m,
                "effective_from": f"{m}-01",
                "asset_id": aid,
                "member": True,
                "warmup": False,
                "observation_sequence": 1,
            }
            for m in months
            for aid in (ASSET_1, ASSET_2)
        ]
        ver = _SyntheticVersion(
            calendar=sessions,
            universe=[
                {
                    "asset_id": ASSET_1,
                    "symbol": "AAA",
                    "cik": CIK_1,
                    "issuer_mapping_status": "verified",
                    "security_type": "common",
                    "status": "active",
                    "is_benchmark": False,
                },
                {
                    "asset_id": ASSET_2,
                    "symbol": "BBB",
                    "cik": CIK_2,
                    "issuer_mapping_status": "verified",
                    "security_type": "common",
                    "status": "active",
                    "is_benchmark": False,
                },
                {
                    "asset_id": ASSET_SPY,
                    "symbol": "SPY",
                    "cik": "",
                    "issuer_mapping_status": "unknown",
                    "security_type": "etf",
                    "status": "active",
                    "is_benchmark": True,
                },
            ],
            prices_raw=p_df.assign(adjustment="raw"),
            prices_adj=p_df,
            families={
                "daily_returns": dr_df,
                "fundamentals": facts,
                "short_interest": si_df,
                "universe_membership": pd.DataFrame(uni_rows),
            },
        )
        recipe = {
            "schema_version": 1,
            "name": "mcap-si-test",
            "sampling": "weekly",
            "time_policy": "public_reconstructed",
            "horizons_trading_days": [5],
            "feature_groups": {
                "valuation_dynamic": {"enabled": True},
                "short_interest": {"enabled": True},
            },
        }
        with tempfile.TemporaryDirectory() as tmp:
            mat = research_datasets.materialize(ver, recipe_yaml=recipe, cache_dir=tmp)
            af = mat.anchors.frame
            self.assertIn("market_cap_usd", af.columns)
            self.assertIn("adv21_usd", af.columns)

            post_filing = (af["asset_id"] == ASSET_1) & (
                af["signal_session"] >= date(2024, 3, 5)
            )
            self.assertTrue(post_filing.any())
            # 10,000,000 diluted shares * $80.00 = $800,000,000 (NOT adv21 = $160,000,000!)
            self.assertAlmostEqual(
                float(af.loc[post_filing, "market_cap_usd"].iloc[0]),
                800_000_000.0,
                delta=1e3,
            )
            self.assertAlmostEqual(
                float(af.loc[post_filing, "adv21_usd"].iloc[0]),
                160_000_000.0,
                delta=1e3,
            )
            # valuation_dynamic also resolved log_market_cap via shares_weighted_diluted_q
            self.assertAlmostEqual(
                float(mat.X.loc[post_filing, "val_log_market_cap"].iloc[0]),
                math.log(800_000_000.0),
                places=4,
            )
            # Historical CUSIP-linked short interest accepted!
            self.assertAlmostEqual(
                float(mat.X.loc[post_filing, "si_days_to_cover"].iloc[0]),
                2.5,
                places=4,
            )

    def test_qwen3_embedding_peers_llm_semantics_and_macro_separation(self) -> None:
        sessions = _nyse_sessions(date(2024, 1, 2), 130)
        n_s = len(sessions)
        rng = np.random.default_rng(99)
        spy_r = rng.normal(0.0003, 0.006, size=n_s)
        a1_r = spy_r + rng.normal(0.0, 0.01, size=n_s)
        a2_r = spy_r + rng.normal(0.0, 0.01, size=n_s)
        a3_r = spy_r + rng.normal(0.0, 0.01, size=n_s)
        # Inject strong +12% 5d rally in peer ASSET_2 right around session 80
        a2_r[76:81] += 0.025

        p_df, dr_df = _make_price_rows(
            sessions,
            {
                ASSET_SPY: (450.0 * np.exp(np.cumsum(spy_r)), np.full(n_s, 5e7)),
                ASSET_1: (100.0 * np.exp(np.cumsum(a1_r)), np.full(n_s, 3e6)),
                ASSET_2: (60.0 * np.exp(np.cumsum(a2_r)), np.full(n_s, 2e6)),
                ASSET_3: (45.0 * np.exp(np.cumsum(a3_r)), np.full(n_s, 1.5e6)),
            },
        )

        # Synthetic 256d float16 Qwen3-Embedding-4B Item 1 vectors:
        # CIK_1 and CIK_2 share nearly identical business embedding (~0.98 cosine); CIK_3 is orthogonal.
        v_base = np.zeros(256, dtype=np.float32)
        v_base[0] = 1.0
        v_peer = np.zeros(256, dtype=np.float32)
        v_peer[0] = 0.98
        v_peer[1] = 0.198997
        v_orth = np.zeros(256, dtype=np.float32)
        v_orth[2] = 1.0

        # Also add a LATER embedding for CIK_1 accepted on sessions[100] to test YoY drift & anti-leakage!
        v_shifted = np.zeros(256, dtype=np.float32)
        v_shifted[0] = 0.6
        v_shifted[1] = 0.8

        emb_df = pd.DataFrame(
            [
                {
                    "accession": "acc-1a",
                    "cik": CIK_1,
                    "filing_date": sessions[10].isoformat(),
                    "accepted_at": f"{sessions[10].isoformat()}T16:30:00-05:00",
                    "model_id": "Qwen/Qwen3-Embedding-4B",
                    "dim": 256,
                    "text_sha256": "a" * 64,
                    "vector_f16_blob": v_base.astype(np.float16).tobytes(),
                },
                {
                    "accession": "acc-2a",
                    "cik": CIK_2,
                    "filing_date": sessions[10].isoformat(),
                    "accepted_at": f"{sessions[10].isoformat()}T16:30:00-05:00",
                    "model_id": "Qwen/Qwen3-Embedding-4B",
                    "dim": 256,
                    "text_sha256": "b" * 64,
                    "vector_f16_blob": v_peer.astype(np.float16).tobytes(),
                },
                {
                    "accession": "acc-3a",
                    "cik": CIK_3,
                    "filing_date": sessions[10].isoformat(),
                    "accepted_at": f"{sessions[10].isoformat()}T16:30:00-05:00",
                    "model_id": "Qwen/Qwen3-Embedding-4B",
                    "dim": 256,
                    "text_sha256": "c" * 64,
                    "vector_f16_blob": v_orth.astype(np.float16).tobytes(),
                },
                {
                    "accession": "acc-1b",
                    "cik": CIK_1,
                    "filing_date": sessions[100].isoformat(),
                    "accepted_at": f"{sessions[100].isoformat()}T16:30:00-04:00",
                    "model_id": "Qwen/Qwen3-Embedding-4B",
                    "dim": 256,
                    "text_sha256": "d" * 64,
                    "vector_f16_blob": v_shifted.astype(np.float16).tobytes(),
                },
            ]
        )

        sec_8k_df = pd.DataFrame(
            [
                {
                    "accession": "8k-1",
                    "cik": CIK_1,
                    "accepted_at": f"{sessions[70].isoformat()}T17:00:00Z",
                    "ev8k_mna_sentiment": 0.85,
                    "ev8k_exec_departure_sev": 0.0,
                    "ev8k_buyback_pct_mcap": 0.04,
                    "ev8k_guidance_shock": 0.5,
                    "ev8k_distress_litigation": 0.0,
                }
            ]
        )
        sec_diff_df = pd.DataFrame(
            [
                {
                    "accession": "10k-diff-1",
                    "cik": CIK_1,
                    "accepted_at": f"{sessions[70].isoformat()}T17:00:00Z",
                    "diff_item1a_new_risk_sev": 0.72,
                    "diff_item1a_tone_shift": -0.35,
                    "diff_mdna_margin_driver": 0.40,
                    "diff_mdna_acct_policy_chg": 0.10,
                    "diff_substantive_chg_ratio": 0.22,
                }
            ]
        )
        ref_rows = [
            {
                "series_id": sid,
                "date": d.isoformat(),
                "value": val,
                "observation_sequence": 1,
                "observed_at": f"{d.isoformat()}T12:00:00Z",
                "available_at": f"{d.isoformat()}T12:00:00Z",
            }
            for i_d, d in enumerate(sessions)
            for sid, val in (
                ("VIXCLS", 15.0 + 0.08 * (i_d % 11)),
                ("VXVCLS", 17.5),
                ("DGS10", 4.1 + 0.01 * (i_d % 7)),
                ("DGS2", 4.4),
                ("DTB3", 5.2),
                ("BAA10Y", 1.9 + 0.01 * (i_d % 9)),
            )
        ]
        months = sorted({d.strftime("%Y-%m") for d in sessions})
        uni_rows = [
            {
                "rule_version": "pit-largecap-v2",
                "effective_month": m,
                "effective_from": f"{m}-01",
                "asset_id": aid,
                "member": True,
                "warmup": False,
                "observation_sequence": 1,
            }
            for m in months
            for aid in (ASSET_1, ASSET_2, ASSET_3)
        ]
        ver = _SyntheticVersion(
            calendar=sessions,
            universe=[
                {
                    "asset_id": ASSET_1,
                    "symbol": "AAA",
                    "cik": CIK_1,
                    "issuer_mapping_status": "verified",
                    "security_type": "common",
                    "status": "active",
                    "is_benchmark": False,
                },
                {
                    "asset_id": ASSET_2,
                    "symbol": "BBB",
                    "cik": CIK_2,
                    "issuer_mapping_status": "verified",
                    "security_type": "common",
                    "status": "active",
                    "is_benchmark": False,
                },
                {
                    "asset_id": ASSET_3,
                    "symbol": "SIVB",
                    "cik": CIK_3,
                    "issuer_mapping_status": "verified",
                    "security_type": "common",
                    "status": "delisted",
                    "listed_to": sessions[-5].isoformat(),
                    "is_benchmark": False,
                },
                {
                    "asset_id": ASSET_SPY,
                    "symbol": "SPY",
                    "cik": "",
                    "issuer_mapping_status": "unknown",
                    "security_type": "etf",
                    "status": "active",
                    "is_benchmark": True,
                },
            ],
            prices_raw=p_df.assign(adjustment="raw"),
            prices_adj=p_df,
            families={
                "daily_returns": dr_df,
                "reference_series": pd.DataFrame(ref_rows),
                "sec_item1_embeddings": emb_df,
                "sec_8k_events": sec_8k_df,
                "sec_filing_diffs": sec_diff_df,
                "universe_membership": pd.DataFrame(uni_rows),
            },
        )
        recipe = {
            "schema_version": 1,
            "name": "v28-full-test",
            "sampling": "weekly",
            "time_policy": "public_reconstructed",
            "horizons_trading_days": [5, 21],
            "feature_groups": {
                "price_momentum_reversal": {"enabled": True, "windows": [5, 21]},
                "macro_regime": {"enabled": True},
                "stock_macro_interactions": {"enabled": True, "window": 63},
                "embedding_peer_spillover": {"enabled": True, "top_k": 5},
                "llm_filing_semantics": {"enabled": True},
            },
        }
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            mat = research_datasets.materialize(
                ver, recipe_yaml=recipe, cache_dir=root / "mat"
            )
            af = mat.anchors.frame

            # Before session 70: 8-K & Diff features are 0 / NaN (zero look-ahead!)
            pre_70 = (af["asset_id"] == ASSET_1) & (af["signal_session"] < sessions[70])
            self.assertTrue(
                np.all(mat.X.loc[pre_70, "ev8k_mna_sentiment"].to_numpy() == 0.0)
            )
            self.assertTrue(
                bool(mat.X.loc[pre_70, "diff_item1a_new_risk_sev"].isna().all())
            )
            # Before session 100: emb_self_yoy_cos is NaN (future 10-K embedding not leaked!)
            pre_100 = (af["asset_id"] == ASSET_1) & (
                af["signal_session"] < sessions[100]
            )
            self.assertTrue(bool(mat.X.loc[pre_100, "emb_self_yoy_cos"].isna().all()))
            post_100 = (af["asset_id"] == ASSET_1) & (
                af["signal_session"] >= sessions[101]
            )
            self.assertAlmostEqual(
                float(mat.X.loc[post_100, "emb_self_yoy_cos"].iloc[0]), 0.6, places=3
            )
            # Around session 80, ASSET_1 picks up ASSET_2's rally via Qwen3 cosine spillover
            s80 = (
                (af["asset_id"] == ASSET_1)
                & (af["signal_session"] >= sessions[78])
                & (af["signal_session"] <= sessions[83])
            )
            self.assertGreater(float(mat.X.loc[s80, "emb_peer_ret_5d"].iloc[0]), 0.03)

            # Build server bundle & verify macro separation in TrainingView + JAX batch
            b_dir = root / "bundle"
            build_server_training_bundle(ver, b_dir, recipe_yaml=recipe)
            loaded = load_training_bundle(ver, progress=False, recipe_yaml=recipe)
            v_prev = slice_training_view(
                loaded,
                as_of=sessions[85],
                fit_end=sessions[75],
                pad_to=128,
            )
            v_curr = slice_training_view(
                loaded,
                as_of=sessions[-1],
                fit_end=sessions[105],
                pad_to=128,
            )

            # Date-constant macro features are separated out of X into macro_X & j.x_macro!
            self.assertFalse(
                any(c.startswith(("ref_", "etf_", "crypto_")) for c in v_curr.X.columns)
            )
            self.assertGreater(v_curr.macro_X.shape[1], 0)
            self.assertGreater(v_curr.macro_state.shape[1], 0)
            self.assertTrue(any(c.startswith("ix_") for c in v_curr.X.columns))

            j_batch = v_curr.to_jax(pad_to=128, horizons=(5, 21), as_jax=False)
            self.assertEqual(
                j_batch.x_macro.shape,
                (len(j_batch.signal_sessions), v_curr.macro_X.shape[1]),
            )
            self.assertEqual(
                j_batch.y_max_dd.shape, (len(j_batch.signal_sessions), 128, 2)
            )

            # Scorecard & Placebo Survivorship Audit
            sc = continuous_feature_scorecard(v_prev, v_curr, horizon=5)
            self.assertFalse(sc.empty)
            self.assertIn("psi", sc.columns)

            placebo_x = pd.DataFrame(
                {
                    "dividend_yield_benign": np.where(
                        af["asset_id"] == ASSET_3, np.nan, 0.02
                    ),
                    "tainted_vendor_col": np.where(
                        af["asset_id"] == ASSET_3, np.nan, 1.0
                    ),
                    "clean_embed_col": np.ones(len(af), dtype=np.float32),
                }
            )
            audit_df = source_coverage_placebo_audit(ver, X=placebo_x, anchors=af)
            by_feat = audit_df.set_index("feature")
            # Benign accounting zero passes even when correlated with small/exiting stock
            self.assertTrue(bool(by_feat.loc["dividend_yield_benign", "gate_passed"]))
            # Tainted vendor column with 100% missingness on delisted SIVB fails gate!
            self.assertFalse(bool(by_feat.loc["tainted_vendor_col", "gate_passed"]))
            self.assertTrue(bool(by_feat.loc["clean_embed_col", "gate_passed"]))
            self.assertIn("SIVB", audit_df.attrs["landmark_delisted_coverage"])

    def test_publish_ml_run_one_shot_bundle_upload(self) -> None:
        received: dict[str, Any] = {}

        class _PublishHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: Any) -> None:
                del format, args

            def do_POST(self) -> None:
                length = int(self.headers.get("Content-Length", "0"))
                raw = self.rfile.read(length)
                received["path"] = self.path
                received["auth"] = self.headers.get("Authorization")
                received["sha_hdr"] = self.headers.get("X-Bundle-Sha256")
                received["json"] = json.loads(raw.decode("utf-8"))
                resp = json.dumps({"ok": True, "version_id": "quant-v0.1"}).encode(
                    "utf-8"
                )
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(resp)))
                self.end_headers()
                self.wfile.write(resp)

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _PublishHandler)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            # Missing score_formula is rejected up-front
            with self.assertRaisesRegex(ValueError, "score_formula"):
                publish_ml_run(
                    base_url=f"http://127.0.0.1:{port}",
                    write_key="mlw_secret_test",
                    node={"version_id": "quant-v0.1"},
                    run={"run_id": "r1"},
                )

            res = publish_ml_run(
                base_url=f"http://127.0.0.1:{port}",
                write_key="mlw_secret_test",
                node={
                    "version_id": "quant-v0.1",
                    "parent_version_ids": [],
                    "colab_notebook_id": "1SdOZVeSXIMDhgmWkQqs6IKd6QKe4lTmE",
                    "notebook_title": "Quant v0.1 (20261127)",
                    "status": "prod_pinned",
                    "summary": "Clean root baseline",
                },
                run={
                    "run_id": "run-001",
                    "version_id": "quant-v0.1",
                    "dataset_id": "ds-v2",
                    "mode": "lockbox",
                    "period_cadence": "monthly",
                    "score_formula": "0.25*H8_B2 + 0.75*H10_M1c",
                    "accelerator": "tpu_v5e_1",
                    "cu_spent": 1.8,
                },
                forum_post={
                    "post_id": "p-001",
                    "version_id": "quant-v0.1",
                    "title": "Root v0.1 Baseline",
                },
                charts={"decile_ic.svg": "<svg></svg>"},
                bundle_files={"weights.bin": b"\x01\x02\x03\x04"},
            )
            self.assertTrue(res["ok"])
            self.assertEqual(received["path"], "/api/quant/ml/v1/runs:publish")
            self.assertEqual(received["auth"], "Bearer mlw_secret_test")
            body = received["json"]
            comp_bytes = base64.b64decode(body["bundle_zst_b64"])
            self.assertEqual(
                hashlib.sha256(comp_bytes).hexdigest(), received["sha_hdr"]
            )
            tar_raw = unpack_model_bundle_archive(comp_bytes)
            with tarfile.open(fileobj=io.BytesIO(tar_raw), mode="r:") as tf:
                names = set(tf.getnames())
            self.assertIn("run_manifest.json", names)
            self.assertIn("charts/decile_ic.svg", names)
            self.assertIn("artifacts/weights.bin", names)
        finally:
            server.shutdown()
            server.server_close()

    def test_bundle_matches_request_reuses_identical_v2_bundle_only(self) -> None:
        from types import SimpleNamespace

        from research_datasets.materialize import (
            ensure_builtin_groups_loaded,
            validate_recipe,
        )
        from research_datasets.training import (
            TRAINING_FEATURE_SEMANTICS_VERSION,
            _bundle_matches_request,
        )

        ensure_builtin_groups_loaded()
        _, norm_yaml, recipe_sha = validate_recipe(
            {
                "schema_version": 1,
                "sampling": "weekly",
                "feature_groups": {
                    "price_momentum_reversal": {"enabled": True, "windows": [1, 5]}
                },
            }
        )
        # Monday cutoff (2026-11-30) has last completed weekly anchor Friday 2026-11-27.
        dataset = SimpleNamespace(
            calendar=[
                date(2026, 11, 20),
                date(2026, 11, 23),
                date(2026, 11, 27),
                date(2026, 11, 30),
            ],
            manifest={},
            family=lambda *_a, **_kw: pd.DataFrame(),
        )
        meta_v2 = {
            "feature_semantics_version": TRAINING_FEATURE_SEMANTICS_VERSION,
            "recipe_sha256": recipe_sha,
            "sampling": "weekly",
        }
        # Same recipe + same-ISO-week next_session (Tue 2026-12-01) adds no anchor.
        self.assertTrue(
            _bundle_matches_request(
                dataset,
                meta_v2,
                recipe_yaml=norm_yaml,
                next_session="2026-12-01",
            )
        )
        # Modified recipe must fall back to local materialize.
        self.assertFalse(
            _bundle_matches_request(
                dataset,
                meta_v2,
                recipe_yaml={
                    "schema_version": 1,
                    "sampling": "weekly",
                    "feature_groups": {
                        "price_momentum_reversal": {"enabled": True, "windows": [1, 10]}
                    },
                },
                next_session="2026-12-01",
            )
        )
        # Legacy v1 bundle with explicit recipe must fall back to v2 local materialize.
        self.assertFalse(
            _bundle_matches_request(
                dataset,
                {**meta_v2, "feature_semantics_version": 1},
                recipe_yaml=norm_yaml,
                next_session=None,
            )
        )
        # Next-week next_session on a Friday cutoff adds a live anchor -> must fall back.
        friday_dataset = SimpleNamespace(
            calendar=[date(2026, 11, 20), date(2026, 11, 27)],
            manifest={},
            family=lambda *_a, **_kw: pd.DataFrame(),
        )
        self.assertFalse(
            _bundle_matches_request(
                friday_dataset,
                meta_v2,
                recipe_yaml=norm_yaml,
                next_session="2026-11-30",
            )
        )
        # Daily sampling with next_session changes the final anchor's decision clock -> fall back.
        self.assertFalse(
            _bundle_matches_request(
                dataset,
                {**meta_v2, "sampling": "daily"},
                recipe_yaml=norm_yaml,
                next_session="2026-12-01",
            )
        )

    def test_saturday_final_anchor_append_matches_full_cold_materialization_bit_for_bit(
        self,
    ) -> None:
        from datetime import timedelta
        from unittest.mock import patch

        from research_datasets import training as rd_training

        sessions = _nyse_sessions(date(2024, 1, 2), 80)
        # Ensure cutoff lands on a Friday so next_session is Monday (Saturday weekly freeze).
        while sessions[-1].weekday() != 4:
            sessions = sessions[:-1]
        cutoff = sessions[-1]
        following = cutoff + timedelta(days=3)
        recipe = {
            "schema_version": 1,
            "sampling": "weekly",
            "time_policy": "public_reconstructed",
            "horizons_trading_days": [5, 21, 63],
            "feature_groups": {
                "price_momentum_reversal": {"enabled": True, "windows": [1, 5]},
                "llm_filing_semantics": {"enabled": True},
            },
        }
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            bundle_dir = root / "server-bundle"
            base_ver = _build_rich_synthetic_version(sessions=sessions)
            base_ver._client = SimpleNamespace(cache_dir=root / "build-cache")
            metadata = research_datasets.build_server_training_bundle(
                base_ver,
                bundle_dir,
                recipe_yaml=recipe,
                benchmark="SPY",
                x_rows_per_part=200,
                price_shard_raw_bytes=1024 * 1024,
            )

            # Ground truth: full cold materialize (no server training bundle in manifest).
            cold_ver = _build_rich_synthetic_version(sessions=sessions)
            cold_ver.recipe_yaml = lambda: recipe
            cold_ver._client = SimpleNamespace(
                cache_dir=root / "cold-cache", quiet=True
            )
            cold_ver._training_bundle_cache = {}
            cold_ver._df_cache = {}
            cold_view = research_datasets.Dataset.training(
                cold_ver,
                as_of=cutoff,
                fit_end=cutoff,
                recipe_yaml=recipe,
                next_session=following,
                pad_to=128,
                progress=False,
            )

            # Fast path: cold cache + server v2 bundle -> appends only the final Friday anchor.
            fast_ver = _build_rich_synthetic_version(sessions=sessions)
            fast_ver.recipe_yaml = lambda: recipe
            fast_ver.manifest["research_recipe"] = {
                "training_bundle": {
                    **metadata,
                    "bundle_json": {
                        "key": "training/bundle.json",
                        **metadata["bundle_json"],
                    },
                }
            }
            fast_ver._client = SimpleNamespace(
                cache_dir=root / "fast-cache",
                quiet=True,
                _artifact=lambda item, on_chunk=None: (
                    bundle_dir / str(item["key"]).rsplit("/", 1)[-1]
                ),
                _artifact_cached=lambda _: True,
            )
            fast_ver._training_bundle_cache = {}
            fast_ver._df_cache = {}

            calls: list[dict[str, Any]] = []
            real_materialize = rd_training.materialize

            def spy_materialize(*args, **kwargs):
                calls.append(dict(kwargs))
                return real_materialize(*args, **kwargs)

            with patch.object(rd_training, "materialize", side_effect=spy_materialize):
                fast_view = research_datasets.Dataset.training(
                    fast_ver,
                    as_of=cutoff,
                    fit_end=cutoff,
                    recipe_yaml=recipe,
                    next_session=following,
                    pad_to=128,
                    progress=False,
                )

            self.assertEqual(len(calls), 1)
            self.assertEqual(calls[0]["start"], cutoff)
            self.assertEqual(calls[0]["end"], cutoff)
            self.assertIsNotNone(calls[0]["_preloaded_price_store"])
            self.assertIsNotNone(calls[0]["_preloaded_macro_store"])
            self.assertTrue(fast_view.bundle_id.startswith("tb-v2-"))
            self.assertTrue(
                fast_view.bundle_id.endswith(f"-next-{following.isoformat()}")
            )
            pd.testing.assert_frame_equal(
                fast_view.anchors.drop(columns="row_id"),
                cold_view.anchors.drop(columns="row_id"),
            )
            pd.testing.assert_frame_equal(fast_view.X, cold_view.X)
            pd.testing.assert_frame_equal(fast_view.y, cold_view.y)
            self.assertEqual(fast_view.transform_state, cold_view.transform_state)

    def test_client_parallel_artifacts_downloads_and_verifies_concurrently(
        self,
    ) -> None:
        import threading
        import urllib.parse
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

        payloads = {
            f"parts/part-{i}.parquet": f"synthetic-shard-{i}".encode() * 64
            for i in range(6)
        }

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                q = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
                key = q.get("key", [""])[0]
                body = payloads.get(key)
                if body is None:
                    self.send_response(404)
                    self.end_headers()
                    return
                self.send_response(200)
                self.send_header("Content-Type", "application/octet-stream")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *_args):
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with tempfile.TemporaryDirectory() as tmp:
                client = research_datasets.Client(
                    "synthetic-key",
                    f"http://127.0.0.1:{port}",
                    Path(tmp),
                    max_requests=20,
                    quiet=True,
                )
                items = [
                    {
                        "key": key,
                        "sha256": hashlib.sha256(body).hexdigest(),
                        "size_bytes": len(body),
                    }
                    for key, body in payloads.items()
                ]
                paths = client._artifacts(items, max_workers=4)
                self.assertEqual(len(paths), 6)
                for p, (_, body) in zip(paths, payloads.items()):
                    self.assertEqual(p.read_bytes(), body)
                self.assertEqual(client.usage()["requests"], 6)
                self.assertEqual(client.usage()["cached_parts"], 0)
                # Second call serves all 6 from local cache with zero extra requests.
                paths2 = client._artifacts(items, max_workers=4)
                self.assertEqual(paths2, paths)
                self.assertEqual(client.usage()["requests"], 6)
                self.assertEqual(client.usage()["cached_parts"], 6)
        finally:
            server.shutdown()
            server.server_close()

    def test_client_counts_cold_tier_answers_and_retries_a_busy_cold_read(
        self,
    ) -> None:
        import urllib.parse
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
        from unittest import mock

        body = b"synthetic-cold-shard" * 32
        key = "datasets/synthetic/part-0.parquet"
        calls: list[str] = []

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                q = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
                calls.append(q.get("key", [""])[0])
                if len(calls) == 1:
                    problem = json.dumps(
                        {
                            "error": {
                                "code": 503,
                                "status": "UNAVAILABLE",
                                "message": "synthetic busy",
                                "details": [
                                    {
                                        "@type": "type.googleapis.com/google.rpc.ErrorInfo",
                                        "reason": "COLD_READ_BUSY",
                                    }
                                ],
                            }
                        }
                    ).encode()
                    self.send_response(503)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Retry-After", "2")
                    self.send_header("Content-Length", str(len(problem)))
                    self.end_headers()
                    self.wfile.write(problem)
                    return
                self.send_response(200)
                self.send_header("Content-Type", "application/octet-stream")
                self.send_header("Content-Length", str(len(body)))
                self.send_header("x-quant-read-tier", "cold")
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *_args):
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with (
                tempfile.TemporaryDirectory() as tmp,
                mock.patch("research_datasets.client.time.sleep") as sleep,
            ):
                client = research_datasets.Client(
                    "synthetic-key",
                    f"http://127.0.0.1:{server.server_address[1]}",
                    Path(tmp),
                    max_requests=20,
                    quiet=True,
                )
                item = {
                    "key": key,
                    "sha256": hashlib.sha256(body).hexdigest(),
                    "size_bytes": len(body),
                }
                self.assertEqual(client._artifact(item).read_bytes(), body)
                self.assertEqual(calls, [key, key])
                sleep.assert_called_once_with(2.0)
                self.assertEqual(
                    client.usage(),
                    {
                        "requests": 2,
                        "bytes": len(body),
                        "cached_parts": 0,
                        "cold_parts": 1,
                    },
                )
                # A cached part is not read again, so it is not counted as cold again.
                client._artifact(item)
                self.assertEqual(client.usage()["cold_parts"], 1)
                self.assertIn(
                    "retry-after", research_datasets.client._HINTS["COLD_READ_BUSY"]
                )
                self.assertIn(
                    "冷备份", research_datasets.client._HINTS["COLD_COPY_LOST"]
                )
        finally:
            server.shutdown()
            server.server_close()


if __name__ == "__main__":
    unittest.main()
