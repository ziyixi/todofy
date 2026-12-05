"""Unit tests for SDK 2.9.0 opt-in research hooks: raw diagnostics, raw missingness masks,
routine/opportunistic insiders, embedding-peer-relative features and 8-K model provenance."""

from __future__ import annotations

import dataclasses
import hashlib
import json
import math
import tempfile
import unittest
import warnings
from datetime import date, timedelta
from pathlib import Path
from types import SimpleNamespace
from typing import Any, ClassVar

import numpy as np
import pandas as pd

import research_datasets
from research_datasets import (
    DEFAULT_EXTRA_GROUPS,
    EXTRA_GROUPS,
    INSIDER_OPP_COLUMNS,
    RAW_DIAGNOSTIC_COLUMNS,
    build_server_training_bundle,
    ev8k_model_mix,
    fundamentals_derived,
    insider_opportunistic_features,
    pack_missing_mask,
    raw_diagnostics,
    unpack_missing_mask,
    validate_recipe,
)
from research_datasets.feature_groups import FEATURE_GROUPS, group_columns
from research_datasets.groups.peer_relative import EMB_REL_COLUMNS
from research_datasets.raw_diagnostics import (
    NT_LOOKBACK_DAYS,
    _event_store_for,
    sec_kind_window_flag,
)
from research_datasets.training import (
    _classify_feature,
    load_training_bundle,
    slice_training_view,
)
from tests.test_extra_features import SyntheticVersion, _midnight_et_utc_iso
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
DAY_NS = 86_400_000_000_000
POLICY = "public_reconstructed"
QWEN = "Qwen/Qwen3-Embedding-4B"
OTHER_MODEL = "other/model-x"

# Digest of "group:operator_hash" lines for the enabled default-recipe groups, captured
# from the unmodified 2.8.4 builders. A change means a cached production part rebuilds.
DEFAULT_OPERATOR_HASH_DIGEST = (
    "6333305f687d2fa78633ff3099539ddb41ddf61386638475bb8eb9fa59c991fe"
)


def _default_operator_hash_lines() -> list[str]:
    recipe, _text, _sha = validate_recipe(None)
    lines: list[str] = []
    for name, cfg in recipe["feature_groups"].items():
        if not cfg.get("enabled", True):
            continue
        spec = FEATURE_GROUPS[name]
        params = {
            **spec.default_params,
            **{k: v for k, v in cfg.items() if k != "enabled"},
        }
        lines.append(f"{name}:{spec.operator_hash(params)}")
    return lines


def _anchor_frame(
    rows: list[tuple[str, date, int]], extra: dict[str, list[Any]] | None = None
) -> pd.DataFrame:
    """Anchors with ``decision_at`` given as UTC nanoseconds."""
    frame = pd.DataFrame(
        {
            "asset_id": [r[0] for r in rows],
            "signal_session": [r[1] for r in rows],
            "decision_at": [pd.Timestamp(r[2], unit="ns", tz="UTC") for r in rows],
        }
    )
    for key, values in (extra or {}).items():
        frame[key] = values
    return frame


def _nt_event(day: date) -> dict[str, Any]:
    stamp = f"{day.isoformat()}T17:00:00Z"
    return {
        "source": "sec",
        "event_uid": f"ev-nt-{day.isoformat()}",
        "event_id": f"ev-nt-{day.isoformat()}",
        "observation_sequence": 1,
        "form": "NT 10-Q",
        "items": "",
        "event_kinds": ["late_filing_notice"],
        "filing_date": day.isoformat(),
        "event_date": day.isoformat(),
        "asset_ids": [ASSET_1],
        "asset_first_seen_at": stamp,
        "content_first_seen_at": stamp,
        "observation_recorded_at": stamp,
        "public_time_precision": "second",
        "public_at": stamp,
        "public_date": day.isoformat(),
        "public_time_basis": "sec_acceptance",
        "story_key": "",
    }


def _rich_version(sessions: list[date], *, nt_on: date | None = None) -> Any:
    ver = _build_rich_synthetic_version(sessions=sessions)
    if nt_on is not None:
        ev = ver._families["event_observations"]
        ver._families["event_observations"] = pd.concat(
            [ev, pd.DataFrame([_nt_event(nt_on)])], ignore_index=True
        )
        ver.manifest["data_families"]["event_observations"]["rows"] += 1
    return ver


def _add_earnings(ver: Any, sessions: list[date]) -> None:
    quarters = (
        ("2023-03-31", "2023-05-15"),
        ("2023-06-30", "2023-07-30"),
        ("2023-09-30", "2023-11-14"),
        ("2023-12-31", "2024-02-14"),
        ("2024-03-31", "2024-05-01"),
    )
    rows = []
    for idx, (period_end, pub) in enumerate(quarters):
        day = date.fromisoformat(pub)
        react = next((s for s in sessions if s >= day), None)
        rows.append(
            {
                "announcement_id": f"{CIK_1}:q{idx}",
                "asset_id": ASSET_1,
                "kind": "8k_item_2_02",
                "role": "results_candidate",
                "filing_date": pub,
                "public_at": f"{pub}T12:00:00Z",
                "period_end_estimated": period_end,
                "reaction_session_initial": react.isoformat() if react else None,
                "reaction_session": react.isoformat() if react else None,
                "volume_ratio_reaction": 1.5,
                "reaction_known_at": f"{react.isoformat()}T21:00:00Z"
                if react
                else None,
            }
        )
    ver._families["earnings_announcements"] = pd.DataFrame(rows)
    ver.manifest["data_families"]["earnings_announcements"] = {
        "schema_version": 1,
        "rows": len(rows),
    }


def _add_later_restatement(ver: Any, filed: str, values: dict[str, str]) -> None:
    """Append a second 10-Q/A for CIK_1's Q1 2024 (the fixture restates it on 2024-06-12)."""
    facts = ver._families["fundamentals"]
    later = facts[(facts["cik"] == CIK_1) & (facts["form"] == "10-Q/A")].copy()
    pub = f"{filed}T16:30:00-04:00"
    later["fact_id"] = later["fact_id"] + "-later"
    later["accession"] = later["accession"] + "-later"
    later["value"] = [values[tag] for tag in later["tag"]]
    later["observation_sequence"] = 3
    later["filed"] = filed
    later["public_date"] = filed
    for col in ("public_at", "observed_at", "content_first_seen_at", "available_at"):
        later[col] = pub
    ver._families["fundamentals"] = pd.concat([facts, later], ignore_index=True)
    ver.manifest["data_families"]["fundamentals"]["rows"] += len(later)


class RawDiagnosticsTests(unittest.TestCase):
    def test_fq_restated_reads_only_revisions_public_by_the_decision(self) -> None:
        sessions = _nyse_sessions(date(2024, 4, 15), 75)
        # Q1 2024 is first filed 2024-05-01 and restated 2024-06-12 (net income
        # 100M -> 60M, revenue 500M -> 450M); a later 10-Q/A follows on 2024-07-16.
        days = (date(2024, 6, 3), date(2024, 7, 1), date(2024, 7, 25))
        rows = []
        for day in days:
            sig = max(s for s in sessions if s <= day)
            rows.append((ASSET_1, sig, int(pd.Timestamp(f"{day}T10:00:00Z").value)))
        anchors = _anchor_frame(rows)

        def flags(values: dict[str, str] | None) -> list[float]:
            ver = _rich_version(sessions)
            if values is not None:
                _add_later_restatement(ver, "2024-07-16", values)
            out = raw_diagnostics(
                ver, anchors, time_policy=POLICY, columns=["raw_fq_restated"]
            )
            return out["raw_fq_restated"].astype(float).tolist()

        self.assertEqual(flags(None), [0.0, 1.0, 1.0])
        # A further change after the decision cannot clear an earlier public restatement.
        changed = {"NetIncomeLoss": "70000000", "Revenues": "460000000"}
        self.assertEqual(flags(changed), [0.0, 1.0, 1.0])
        # Neither can a later revert; once the revert is public the value is back at first.
        reverted = {"NetIncomeLoss": "100000000", "Revenues": "500000000"}
        self.assertEqual(flags(reverted), [0.0, 1.0, 0.0])

        # The default ledger is unchanged; the history is opt-in.
        ver = _rich_version(sessions)
        _add_later_restatement(ver, "2024-07-16", changed)
        plain = research_datasets.fiscal_quarters(
            ver, time_policy=POLICY, concepts=("revenue", "net_income"), ciks=[CIK_1]
        )
        self.assertNotIn("revisions", plain.columns)
        hist = fundamentals_derived._fiscal_quarter_ledger(
            ver,
            time_policy=POLICY,
            concepts=("revenue", "net_income"),
            ciks=[CIK_1],
            record_revisions=True,
        )
        pd.testing.assert_frame_equal(hist.drop(columns="revisions"), plain)
        q1 = hist[hist["period_end"] == date(2024, 3, 31)].set_index("concept")
        self.assertEqual(
            [v for _, v in q1.loc["net_income", "revisions"]], [60e6, 70e6]
        )
        self.assertEqual([v for _, v in q1.loc["revenue", "revisions"]], [450e6, 460e6])

    def test_earnings_next_days_and_basis_match_the_earnings_group(self) -> None:
        sessions = _nyse_sessions(date(2024, 4, 15), 75)
        ver = _rich_version(sessions)
        _add_earnings(ver, sessions)
        recipe = {
            "schema_version": 1,
            "sampling": "weekly",
            "time_policy": "public_reconstructed",
            "horizons_trading_days": [5],
            "feature_groups": {"earnings_pead_sue": {"enabled": True}},
        }
        with tempfile.TemporaryDirectory() as tmp:
            ver._client = SimpleNamespace(cache_dir=Path(tmp) / "cache")
            mat = research_datasets.materialize(ver, recipe_yaml=recipe)
            cols = ["raw_earn_days_until_next", "earn_next_basis"]
            fresh = raw_diagnostics(
                ver, mat.anchors.frame, time_policy=POLICY, columns=cols
            )
            reused = raw_diagnostics(
                ver, mat.anchors.frame, time_policy=POLICY, columns=cols, x=mat.X
            )
        ref = mat.X["earn_days_until_next_est"].to_numpy(dtype=np.float32)
        a1 = (mat.anchors.frame["asset_id"] == ASSET_1).to_numpy()
        self.assertTrue(np.isfinite(ref[a1]).all())
        for out in (fresh, reused):
            np.testing.assert_array_equal(
                out["raw_earn_days_until_next"].to_numpy(dtype=np.float32), ref
            )
            self.assertEqual(set(out.loc[a1, "earn_next_basis"]), {"prior_year_lag"})
            self.assertTrue(out.loc[~a1, "earn_next_basis"].isna().all())
            self.assertEqual(
                list(out["earn_next_basis"].cat.categories),
                ["finnhub_calendar", "prior_year_lag"],
            )

    def test_market_cap_bound_adv_and_unknown_column(self) -> None:
        sessions = _nyse_sessions(date(2024, 4, 15), 20)
        ver = _rich_version(sessions)
        dec = int(pd.Timestamp("2024-05-01T10:00:00Z").value)
        anchors = _anchor_frame(
            [(ASSET_1, sessions[5], dec)] * 4,
            {
                "market_cap_usd": [5.0e5, 1.0e9, 3.0e13, np.nan],
                "adv21_usd": [1.0, 2.0, 3.0, np.nan],
            },
        )
        out = raw_diagnostics(
            ver,
            anchors,
            time_policy=POLICY,
            columns=["raw_market_cap_usd", "raw_adv21_usd"],
        )
        np.testing.assert_array_equal(
            out["raw_market_cap_usd"].to_numpy(), [np.nan, 1.0e9, np.nan, np.nan]
        )
        np.testing.assert_array_equal(
            out["raw_adv21_usd"].to_numpy(), [1.0, 2.0, 3.0, np.nan]
        )
        self.assertEqual(
            out.attrs["raw_diagnostics"]["market_cap_out_of_bounds_rows"], 2
        )
        # The bound lives only in the diagnostic: the anchors keep their raw values.
        self.assertEqual(float(anchors["market_cap_usd"].iloc[2]), 3.0e13)
        with self.assertRaisesRegex(ValueError, "RAW_DIAGNOSTICS_UNKNOWN_COLUMN"):
            raw_diagnostics(ver, anchors, time_policy=POLICY, columns=["resid_vol_21d"])
        self.assertNotIn("resid_vol_21d", RAW_DIAGNOSTIC_COLUMNS)

    def test_nt_notice_window_edges_are_point_in_time(self) -> None:
        sessions = _nyse_sessions(date(2024, 4, 15), 75)
        nt_day = date(2024, 5, 20)
        ver = _rich_version(sessions, nt_on=nt_day)
        store, pos = _event_store_for(ver, [ASSET_1], "public_reconstructed")
        code = store.kinds.index("late_filing_notice")
        a_i = pos[ASSET_1]
        e0, e1 = int(store.asset_offsets[a_i]), int(store.asset_offsets[a_i + 1])
        hits = store.available_at_ns[e0:e1][store.kind_code[e0:e1] == code]
        self.assertEqual(len(hits), 1)
        av = int(hits[0])
        offsets = [
            -1,
            0,
            89 * DAY_NS,
            NT_LOOKBACK_DAYS * DAY_NS - 1,
            NT_LOOKBACK_DAYS * DAY_NS,
            91 * DAY_NS,
        ]
        anchors = _anchor_frame([(ASSET_1, sessions[0], av + off) for off in offsets])
        out = raw_diagnostics(
            ver,
            anchors,
            time_policy=POLICY,
            columns=["raw_veto_nt_90d", "raw_veto_non_reliance_365d"],
        )
        np.testing.assert_array_equal(
            out["raw_veto_nt_90d"].to_numpy(), [0.0, 1.0, 1.0, 1.0, 0.0, 0.0]
        )
        self.assertEqual(out.attrs["raw_diagnostics"]["nt_rows"], 3)
        # An invalid decision instant is unknown, never "no veto".
        flag = sec_kind_window_flag(
            store,
            np.array([a_i]),
            np.array([np.iinfo(np.int64).min]),
            frozenset({"late_filing_notice"}),
            90,
        )
        self.assertTrue(math.isnan(float(flag[0])))

    def test_non_reliance_matches_restatement_column_and_x_is_unchanged(self) -> None:
        sessions = _nyse_sessions(date(2024, 4, 15), 75)
        ver = _rich_version(sessions, nt_on=date(2024, 5, 20))
        recipe = {
            "schema_version": 1,
            "sampling": "daily",
            "time_policy": "public_reconstructed",
            "horizons_trading_days": [5],
            "feature_groups": {"fundamental_restatement": {"enabled": True}},
        }
        with tempfile.TemporaryDirectory() as tmp:
            ver._client = SimpleNamespace(cache_dir=Path(tmp) / "cache")
            mat = research_datasets.materialize(ver, recipe_yaml=recipe)
            x_before = mat.X.copy()
            anc_before = mat.anchors.frame.copy()
            diag = raw_diagnostics(
                ver, mat.anchors.frame, time_policy=POLICY, stores=mat.stores, x=mat.X
            )
            self.assertEqual(list(diag.columns), list(RAW_DIAGNOSTIC_COLUMNS))
            self.assertFalse(set(diag.columns) & set(mat.X.columns))
            pd.testing.assert_frame_equal(mat.X, x_before)
            pd.testing.assert_frame_equal(mat.anchors.frame, anc_before)
            self.assertFalse(any(c.startswith("raw_") for c in mat.anchors.frame))

            nr = diag["raw_veto_non_reliance_365d"].to_numpy(dtype=np.float32)
            ref = mat.X["restate_sec_non_reliance_365d"].to_numpy(dtype=np.float32)
            ok = np.isfinite(ref)
            self.assertTrue(ok.any())
            np.testing.assert_array_equal(nr[ok], ref[ok])
            self.assertGreater(float(np.nansum(nr)), 0.0)

            # Fresh event store (no materialized stores) gives the same flags.
            fresh = raw_diagnostics(
                ver,
                mat.anchors.frame,
                time_policy=POLICY,
                columns=["raw_veto_non_reliance_365d"],
            )
            np.testing.assert_array_equal(
                fresh["raw_veto_non_reliance_365d"].to_numpy()[ok], ref[ok]
            )

            af = mat.anchors.frame
            a1 = (af["asset_id"] == ASSET_1).to_numpy()
            self.assertEqual(set(diag.loc[a1, "issuer_cik"].dropna()), {CIK_1})
            self.assertEqual(
                set(diag.loc[~a1 & (af["asset_id"] == ASSET_2), "issuer_cik"].dropna()),
                {CIK_2},
            )
            # Restated Q1 2024 (10-Q/A on 2024-06-12) is flagged only once public.
            sess = af["signal_session"].to_numpy()
            before = a1 & (sess <= date(2024, 6, 11))
            after = a1 & (sess >= date(2024, 6, 13))
            fq = diag["raw_fq_restated"].to_numpy(dtype=np.float64)
            self.assertTrue(np.all(fq[before][np.isfinite(fq[before])] == 0.0))
            self.assertTrue(np.all(fq[after] == 1.0))
            # No 8-K structured events in this fixture.
            self.assertIn(
                "sec_8k_events", diag.attrs["raw_diagnostics"]["missing_sources"]
            )
            self.assertIn(
                "earnings_announcements",
                diag.attrs["raw_diagnostics"]["missing_sources"],
            )

    def test_ev8k_model_ids_window_and_model_mix_warning(self) -> None:
        sessions = _nyse_sessions(date(2024, 4, 15), 40)
        ver = _rich_version(sessions)
        ev = pd.DataFrame(
            [
                {
                    "accession": "8k-a",
                    "cik": CIK_1,
                    "filing_date": "2024-04-22",
                    "accepted_at": "2024-04-22T21:00:00Z",
                    "model_id": "model-a",
                    "extractor_version": "sec8k-v2.0",
                    "items": "8.01",
                    "ev8k_mna_sentiment": 0.1,
                },
                {
                    "accession": "8k-b",
                    "cik": CIK_1,
                    "filing_date": "2024-05-06",
                    "accepted_at": "2024-05-06T21:00:00Z",
                    "model_id": "model-b",
                    "extractor_version": "sec8k-v2.0",
                    "items": "5.02",
                    "ev8k_mna_sentiment": 0.2,
                },
                {
                    "accession": "8k-c",
                    "cik": CIK_2,
                    "filing_date": "2023-12-04",
                    "accepted_at": "2023-12-04T21:00:00Z",
                    "model_id": "model-a",
                    "extractor_version": "sec8k-v2.0",
                    "items": "2.02",
                    "ev8k_mna_sentiment": 0.3,
                },
            ]
        )
        ver._families["sec_8k_events"] = ev
        ver.manifest["data_families"]["sec_8k_events"] = {
            "schema_version": 1,
            "rows": 3,
        }
        dec = [
            int(pd.Timestamp("2024-04-29T10:00:00Z").value),
            int(pd.Timestamp("2024-05-10T10:00:00Z").value),
            int(pd.Timestamp("2024-08-20T10:00:00Z").value),
            int(pd.Timestamp("2024-05-10T10:00:00Z").value),
        ]
        anchors = _anchor_frame(
            [
                (ASSET_1, sessions[8], dec[0]),
                (ASSET_1, sessions[18], dec[1]),
                (ASSET_1, sessions[-1], dec[2]),
                (ASSET_2, sessions[18], dec[3]),
            ]
        )
        out = raw_diagnostics(
            ver, anchors, time_policy=POLICY, columns=["raw_ev8k_model_ids_90d"]
        )
        self.assertEqual(
            out["raw_ev8k_model_ids_90d"].tolist(),
            ["model-a", "model-a|model-b", "", ""],
        )

        with warnings.catch_warnings():
            warnings.simplefilter("error")
            mix = ev8k_model_mix(ver)
        self.assertEqual(
            mix[["year", "extractor_version", "model_id", "rows", "accessions"]]
            .astype({"year": int, "rows": int, "accessions": int})
            .to_dict("records"),
            [
                {
                    "year": 2023,
                    "extractor_version": "sec8k-v2.0",
                    "model_id": "model-a",
                    "rows": 1,
                    "accessions": 1,
                },
                {
                    "year": 2024,
                    "extractor_version": "sec8k-v2.0",
                    "model_id": "model-a",
                    "rows": 1,
                    "accessions": 1,
                },
                {
                    "year": 2024,
                    "extractor_version": "sec8k-v2.0",
                    "model_id": "model-b",
                    "rows": 1,
                    "accessions": 1,
                },
            ],
        )
        self.assertEqual(mix.attrs["accessions_multi_extractor"], 0)
        self.assertNotIn("items", mix.columns)

        dup = ev.iloc[[0]].assign(extractor_version="sec8k-v2.1", model_id="model-c")
        ver._families["sec_8k_events"] = pd.concat([ev, dup], ignore_index=True)
        with self.assertWarnsRegex(RuntimeWarning, "EV8K_MULTI_EXTRACTOR"):
            mix2 = ev8k_model_mix(ver)
        self.assertEqual(mix2.attrs["accessions_multi_extractor"], 1)
        self.assertEqual(int(mix2["rows"].sum()), 4)


class TrainingViewRawTests(unittest.TestCase):
    RECIPE: ClassVar[dict[str, Any]] = {
        "schema_version": 1,
        "name": "raw-view",
        "sampling": "daily",
        "time_policy": "public_reconstructed",
        "horizons_trading_days": [5],
        "feature_groups": {
            "price_momentum_reversal": {"enabled": True, "windows": [1, 21]},
            "fundamental_restatement": {"enabled": True},
            "fundamental_quality": {"enabled": True},
        },
    }

    def test_view_diagnostics_use_the_bundle_time_policy_without_stores(self) -> None:
        import importlib
        from unittest.mock import patch

        # The package exports a function of the same name; bind the module.
        rd_mod = importlib.import_module("research_datasets.raw_diagnostics")
        sessions = _nyse_sessions(date(2024, 4, 15), 60)
        ver = _rich_version(sessions)
        recipe = {**self.RECIPE, "time_policy": "observed_content"}
        seen: list[str] = []
        real = rd_mod.raw_diagnostics

        def spy(*args: Any, **kwargs: Any) -> pd.DataFrame:
            seen.append(kwargs["time_policy"])
            return real(*args, **kwargs)

        with tempfile.TemporaryDirectory() as tmp:
            ver._client = SimpleNamespace(cache_dir=Path(tmp) / "cache")
            loaded = load_training_bundle(ver, progress=False, recipe_yaml=recipe)
            self.assertEqual(loaded.macro_store.time_policy, "observed_content")
            for include_stores in (True, False):
                view = slice_training_view(
                    loaded, as_of=sessions[-1], pad_to=8, include_stores=include_stores
                )
                self.assertEqual(view.macro_store is None, not include_stores)
                with patch.object(rd_mod, "raw_diagnostics", side_effect=spy):
                    out = view.raw_diagnostics(ver, columns=["raw_veto_nt_90d"])
                self.assertEqual(len(out), len(view.X))
            self.assertEqual(seen, ["observed_content", "observed_content"])

            other = _rich_version(sessions)
            other.id = "88888888-8888-4888-8888-888888888888"
            with self.assertRaisesRegex(ValueError, "RAW_DIAGNOSTICS_DATASET_MISMATCH"):
                view.raw_diagnostics(other, columns=["raw_veto_nt_90d"])
            unknown = dataclasses.replace(view, _source_bundle=None, macro_store=None)
            with self.assertRaisesRegex(
                ValueError, "RAW_DIAGNOSTICS_TIME_POLICY_UNKNOWN"
            ):
                unknown.raw_diagnostics(ver, columns=["raw_veto_nt_90d"])
            # The public reader takes no default policy.
            with self.assertRaises(TypeError):
                raw_diagnostics(ver, view.anchors, columns=["raw_veto_nt_90d"])  # type: ignore[call-arg]

    def test_forecast_tail_missingness_matches_cold_rebuild(self) -> None:
        sessions = _nyse_sessions(date(2024, 1, 2), 80)
        while sessions[-1].weekday() != 4:
            sessions = sessions[:-1]
        cutoff = sessions[-1]
        following = cutoff + timedelta(days=3)
        recipe = {
            "schema_version": 1,
            "sampling": "weekly",
            "time_policy": "public_reconstructed",
            "horizons_trading_days": [5, 21],
            "feature_groups": {
                "price_momentum_reversal": {"enabled": True, "windows": [1, 5]},
                "fundamental_restatement": {"enabled": True},
                "llm_filing_semantics": {"enabled": True},
            },
        }
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            bundle_dir = root / "server-bundle"
            base_ver = _build_rich_synthetic_version(sessions=sessions)
            base_ver._client = SimpleNamespace(cache_dir=root / "build-cache")
            metadata = build_server_training_bundle(
                base_ver, bundle_dir, recipe_yaml=recipe, benchmark="SPY"
            )

            def version(name: str, *, server: bool) -> Any:
                ver = _build_rich_synthetic_version(sessions=sessions)
                ver.recipe_yaml = lambda: recipe
                ver._training_bundle_cache = {}
                ver._df_cache = {}
                ver._client = SimpleNamespace(cache_dir=root / name, quiet=True)
                if server:
                    ver.manifest["research_recipe"] = {
                        "training_bundle": {
                            **metadata,
                            "bundle_json": {
                                "key": "training/bundle.json",
                                **metadata["bundle_json"],
                            },
                        }
                    }
                    ver._client._artifact = lambda item, on_chunk=None: (
                        bundle_dir / str(item["key"]).rsplit("/", 1)[-1]
                    )
                    ver._client._artifact_cached = lambda _: True
                return ver

            def forecast_view(ver: Any) -> Any:
                return research_datasets.Dataset.training(
                    ver,
                    as_of=cutoff,
                    fit_end=cutoff,
                    recipe_yaml=recipe,
                    next_session=following,
                    pad_to=128,
                    progress=False,
                )

            cold = forecast_view(version("cold", server=False))
            self.assertEqual(cold._source_bundle.raw_source["kind"], "raw_parts")
            # Frozen server bundle plus the appended live anchor.
            fast = forecast_view(version("fast", server=True))
            # The same append onto an already loaded default bundle.
            cached_ver = version("cached", server=True)
            base = load_training_bundle(cached_ver, progress=False, recipe_yaml=recipe)
            cached_ver._training_bundle_cache["__default__"] = base
            cached = forecast_view(cached_ver)
            self.assertIs(cached._source_bundle.price_store, base.price_store)
            self.assertNotIn("tail_start", base.raw_source)

            c_mask, c_summary = cold.raw_missing_mask(), cold.raw_missing_summary()
            c_diag = cold.raw_diagnostics(columns=["raw_veto_non_reliance_365d"])
            cols = list(cold.X.columns)
            binary = list(cold.column_types["tier2_c_binary"])
            self.assertIn("restate_sec_non_reliance_365d", binary)
            for view in (fast, cached):
                pd.testing.assert_frame_equal(view.X, cold.X)
                source = view._source_bundle.raw_source
                self.assertEqual(source["kind"], "bundle_tier1")
                tail = view.anchors["row_id"].to_numpy() >= source["rows"]
                self.assertEqual(int(tail.sum()), 2)
                mask, summary = view.raw_missing_mask(), view.raw_missing_summary()
                self.assertEqual(summary.attrs["heuristic_tail_rows"], 0)
                self.assertEqual(summary.attrs["forecast_tail_rows"], 2)
                for j, col in enumerate(cols):
                    ctype = summary.loc[col, "column_type"]
                    if ctype in {"tier2_c_binary", "tier2_c_sparse", "tier2_d_macro"}:
                        np.testing.assert_array_equal(
                            mask[:, j], c_mask[:, j], err_msg=col
                        )
                        self.assertEqual(summary.loc[col, "basis"], "exact", col)
                        self.assertEqual(c_summary.loc[col, "basis"], "exact", col)
                # A binary 0 on the live row is "no event", never missing.
                jb = cols.index("restate_sec_non_reliance_365d")
                self.assertTrue((view.X.loc[tail, cols[jb]] == 0.0).all())
                self.assertFalse(mask[tail, jb].any())
                diag = view.raw_diagnostics(columns=["raw_veto_non_reliance_365d"])
                np.testing.assert_array_equal(
                    diag["raw_veto_non_reliance_365d"].to_numpy(),
                    c_diag["raw_veto_non_reliance_365d"].to_numpy(),
                )
                self.assertTrue(
                    np.isfinite(
                        diag["raw_veto_non_reliance_365d"].to_numpy()[tail]
                    ).all()
                )

            # Without any pre-fill source a binary 0 still never counts as missing.
            blind = slice_training_view(
                dataclasses.replace(fast._source_bundle, raw_source={}),
                as_of=cutoff,
                fit_end=cutoff,
                pad_to=128,
            )
            b_mask, b_summary = blind.raw_missing_mask(), blind.raw_missing_summary()
            for col in binary:
                self.assertEqual(b_summary.loc[col, "basis"], "unavailable")
                self.assertFalse(b_mask[:, cols.index(col)].any())

    def test_raw_missing_mask_and_diagnostics_local_and_frozen(self) -> None:
        sessions = _nyse_sessions(date(2024, 4, 15), 75)
        ver = _rich_version(sessions)
        recipe = self.RECIPE
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            ver._client = SimpleNamespace(cache_dir=root / "cache")
            mat = research_datasets.materialize(ver, recipe_yaml=recipe)
            local = load_training_bundle(ver, progress=False, recipe_yaml=recipe)
            bundle_dir = root / "bundle"
            meta = build_server_training_bundle(ver, bundle_dir, recipe_yaml=recipe)
            key_prefix = f"datasets/{ver.id}/training/{meta['bundle_id']}"
            archive_dir = root / key_prefix
            archive_dir.parent.mkdir(parents=True)
            bundle_dir.rename(archive_dir)
            descriptor = {"key": f"{key_prefix}/bundle.json", **meta["bundle_json"]}
            manifest = {**ver.manifest, "training_bundle": {"bundle_json": descriptor}}
            (root / f"datasets/{ver.id}/manifest.json").write_text(
                json.dumps(manifest), encoding="utf-8"
            )
            frozen = load_training_bundle(
                research_datasets.load_local(root, ver.id), progress=False
            )
            self.assertTrue(frozen.bundle_id.startswith("tb-v2-"))

            views = {}
            for name, loaded in (("local", local), ("frozen", frozen)):
                view = slice_training_view(
                    loaded, as_of=sessions[60], fit_end=sessions[40], pad_to=8
                )
                x_before = view.X.copy()
                y_before = view.y.copy()
                anc_before = view.anchors.copy()
                mask = view.raw_missing_mask()
                summary = view.raw_missing_summary()
                packed = view.raw_missing_mask(packed=True)
                # Computed on request only: X, labels and anchors never change.
                pd.testing.assert_frame_equal(view.X, x_before)
                pd.testing.assert_frame_equal(view.y, y_before)
                pd.testing.assert_frame_equal(view.anchors, anc_before)
                self.assertEqual(mask.shape, view.X.shape)
                self.assertEqual(mask.dtype, np.bool_)
                self.assertEqual(
                    packed.shape, (len(view.X), math.ceil(view.X.shape[1] / 8))
                )
                np.testing.assert_array_equal(
                    unpack_missing_mask(packed, view.X.shape[1]), mask
                )
                np.testing.assert_array_equal(
                    unpack_missing_mask(pack_missing_mask(mask), mask.shape[1]), mask
                )
                self.assertEqual(list(summary.index), list(view.X.columns))
                self.assertEqual(
                    list(summary.columns),
                    [
                        "column_type",
                        "basis",
                        "missing_rows",
                        "raw_missing_rate",
                        "fit_missing_rate",
                    ],
                )
                self.assertIs(view.raw_missing_mask(), mask)
                views[name] = (view, mask, summary)

            # Locally the parts give exact pre-transform missingness.
            view, mask, summary = views["local"]
            row_ids = view.anchors["row_id"].to_numpy(dtype=np.int64)
            for col in ("pmom_ret_21d", "restate_sec_non_reliance_365d"):
                j = list(view.X.columns).index(col)
                self.assertEqual(summary.loc[col, "basis"], "exact")
                expected = ~np.isfinite(mat.X[col].to_numpy(dtype=np.float64)[row_ids])
                np.testing.assert_array_equal(mask[:, j], expected)
            self.assertTrue(mask[:, list(view.X.columns).index("pmom_ret_21d")].any())

            # The frozen bundle: binary/sparse columns stay exact, ranked ones are heuristic.
            f_view, f_mask, f_summary = views["frozen"]
            self.assertEqual(f_summary.loc["pmom_ret_21d", "basis"], "zero_heuristic")
            self.assertEqual(
                f_summary.loc["restate_sec_non_reliance_365d", "basis"], "exact"
            )
            self.assertEqual(f_summary.attrs["source"], "bundle_tier1")
            j = list(f_view.X.columns).index("restate_sec_non_reliance_365d")
            jl = list(view.X.columns).index("restate_sec_non_reliance_365d")
            np.testing.assert_array_equal(f_mask[:, j], mask[:, jl])
            # Heuristic never misses a value that was really missing.
            j_a1 = list(f_view.X.columns).index("pmom_ret_21d")
            jl_a1 = list(view.X.columns).index("pmom_ret_21d")
            self.assertTrue(np.all(f_mask[:, j_a1] | ~mask[:, jl_a1]))

            for name in ("local", "frozen"):
                v = views[name][0]
                diag = v.raw_diagnostics()
                self.assertEqual(diag.index.tolist(), v.X.index.tolist())
                self.assertEqual(v.transform_state["raw_diagnostics"], "legacy_partial")
                nr = diag["raw_veto_non_reliance_365d"].to_numpy(dtype=np.float32)
                rid = v.anchors["row_id"].to_numpy(dtype=np.int64)
                ref = mat.X["restate_sec_non_reliance_365d"].to_numpy(dtype=np.float32)[
                    rid
                ]
                np.testing.assert_array_equal(nr, ref)
                mc = diag["raw_market_cap_usd"].to_numpy()
                self.assertTrue(np.all(np.isnan(mc) | (mc <= 2.0e13)))
                full = v.raw_diagnostics(ver)
                self.assertEqual(list(full.columns), list(RAW_DIAGNOSTIC_COLUMNS))
                a1 = (v.anchors["asset_id"] == ASSET_1).to_numpy()
                self.assertEqual(set(full.loc[a1, "issuer_cik"].dropna()), {CIK_1})
                self.assertFalse(set(full.columns) & set(v.X.columns))


class DefaultContractTests(unittest.TestCase):
    def test_default_recipe_never_enables_new_groups_and_hashes_are_frozen(
        self,
    ) -> None:
        recipe, _text, _sha = validate_recipe(None)
        for name in ("insider_opportunistic", "embedding_peer_relative"):
            self.assertNotIn(name, recipe["feature_groups"])
            self.assertIn(name, FEATURE_GROUPS)
        lines = _default_operator_hash_lines()
        self.assertEqual(
            hashlib.sha256("\n".join(lines).encode("utf-8")).hexdigest(),
            DEFAULT_OPERATOR_HASH_DIGEST,
        )
        for name in recipe["feature_groups"]:
            self.assertEqual(FEATURE_GROUPS[name].depends_on, ())

    def test_extra_groups_and_column_types(self) -> None:
        self.assertEqual(
            EXTRA_GROUPS,
            (
                "reference",
                "market_etf",
                "insider",
                "short_interest",
                "text_change",
                "borrow",
            ),
        )
        self.assertEqual(
            DEFAULT_EXTRA_GROUPS,
            ("reference", "market_etf", "insider", "short_interest", "text_change"),
        )
        self.assertEqual(group_columns("insider_opportunistic"), INSIDER_OPP_COLUMNS)
        self.assertEqual(group_columns("embedding_peer_relative"), EMB_REL_COLUMNS)
        for col in ("ins_opp_classifiable", "ins_opp_csuite_buy_90d"):
            self.assertEqual(_classify_feature(col), "tier2_c_binary")
        for col in (
            "ins_opp_buyers_90d",
            "ins_opp_buy_value_mcap_90d",
            "ins_routine_buyers_90d",
            "emb_rel_n_peers",
        ):
            self.assertEqual(_classify_feature(col), "tier2_c_sparse")
        for col in EMB_REL_COLUMNS[:-1]:
            self.assertEqual(_classify_feature(col), "tier1_a1")
        self.assertFalse(any(c.startswith("resid_vol_") for c in EMB_REL_COLUMNS))


# ---------------------------------------------------------------------------
# Routine vs opportunistic insiders
# ---------------------------------------------------------------------------

OWNER_A = "0000900001"  # routine: March of every year
OWNER_B = "0000900002"  # opportunistic, officer
OWNER_C = "0000900003"  # unclassified: two years only
OWNER_D = "0000900004"  # opportunistic, joint filer with E
OWNER_E = "0000900005"
OWNER_F = "0000900006"  # opportunistic, buys only in the 180d window


def _tx(
    acc: str,
    owners: list[str],
    trans_day: date,
    code: str,
    shares: float,
    price: float,
    *,
    avail_iso: str | None = None,
    officer: bool = False,
    titles: tuple[str, ...] = (),
) -> dict[str, Any]:
    avail = avail_iso or _midnight_et_utc_iso(trans_day + timedelta(days=2))
    return {
        "accession": acc,
        "issuer_cik": CIK_1,
        "document_type": "4",
        "filing_date": (trans_day + timedelta(days=1)).isoformat(),
        "available_at": avail,
        "observed_at": avail,
        "owner_ciks": owners,
        "any_officer": officer,
        "officer_titles": list(titles),
        "aff10b5one": True if trans_day >= date(2023, 4, 1) else None,
        "seq": 1,
        "trans_date": trans_day.isoformat(),
        "trans_code": code,
        "acq_disp": "A" if code == "P" else "D",
        "shares": shares,
        "price": price,
    }


def _insider_rows(
    year: int,
    *,
    b_late_avail: str | None = None,
    b_titles: tuple[str, ...] = ("Chief Executive Officer",),
) -> list[dict[str, Any]]:
    y3, y2, y1 = year - 3, year - 2, year - 1
    rows = [
        _tx("a1", [OWNER_A], date(y3, 3, 10), "S", 10, 5.0),
        _tx("a2", [OWNER_A], date(y2, 3, 15), "S", 10, 5.0),
        _tx("a3", [OWNER_A], date(y1, 3, 9), "S", 10, 5.0),
        _tx(
            "a4",
            [OWNER_A],
            date(year, 6, 1),
            "P",
            100,
            10.0,
            officer=True,
            titles=("CFO",),
        ),
        _tx("b1", [OWNER_B], date(y3, 2, 10), "S", 10, 5.0),
        _tx("b2", [OWNER_B], date(y2, 6, 15), "P", 10, 5.0),
        _tx("b3", [OWNER_B], date(y1, 9, 12), "S", 10, 5.0, avail_iso=b_late_avail),
        _tx(
            "b4",
            [OWNER_B],
            date(year, 6, 5),
            "P",
            1000,
            10.0,
            officer=True,
            titles=b_titles,
        ),
        _tx("c1", [OWNER_C], date(y2, 4, 1), "S", 10, 5.0),
        _tx("c2", [OWNER_C], date(y1, 4, 4), "S", 10, 5.0),
        _tx("c3", [OWNER_C], date(year, 6, 6), "P", 100, 10.0),
        _tx("de1", [OWNER_D, OWNER_E], date(y3, 5, 11), "P", 10, 5.0),
        _tx("de2", [OWNER_D, OWNER_E], date(y2, 7, 12), "P", 10, 5.0),
        _tx("de3", [OWNER_D, OWNER_E], date(y1, 11, 14), "P", 10, 5.0),
        _tx("de4", [OWNER_D, OWNER_E], date(year, 6, 7), "P", 500, 20.0),
        _tx("d5", [OWNER_D], date(year, 6, 20), "S", 250, 40.0),
        _tx("f1", [OWNER_F], date(y3, 8, 3), "S", 10, 5.0),
        _tx("f2", [OWNER_F], date(y2, 10, 4), "S", 10, 5.0),
        _tx("f3", [OWNER_F], date(y1, 12, 5), "S", 10, 5.0),
        _tx("f4", [OWNER_F], date(year, 2, 1), "P", 100, 10.0),
    ]
    # Form 4/A rows never count.
    amended = _tx("x1", [OWNER_C], date(year, 6, 8), "P", 999, 99.0)
    amended["document_type"] = "4/A"
    rows.append(amended)
    return rows


def _insider_checks(
    year: int, *, skip: tuple[str, ...] = (), month_end: date | None = None
) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for y in range(year - 3, year + 1):
        for q in range(1, 5):
            key = f"{y}q{q}"
            if key in skip or (y == year and q > 2):
                continue
            rows.append(
                {
                    "source": "sec_insider_dataset",
                    "unit_key": key,
                    "status": "checked",
                    "checked_at": f"{y + (q == 4)}-{(q * 3) % 12 + 1:02d}-15T00:00:00Z",
                }
            )
    end = month_end or date(year, 12, 31)
    rows.append(
        {
            "source": "sec_insider_daily",
            "unit_key": f"{year}-07-01",
            "period_start": f"{year}-07-01",
            "period_end": end.isoformat(),
            "status": "checked",
            "scope_ciks": [CIK_1],
            "checked_at": f"{year}-07-01T01:00:00Z",
        }
    )
    return rows


def _insider_version(
    sessions: list[date], tx: list[dict[str, Any]], checks: list[dict[str, Any]]
) -> SyntheticVersion:
    return SyntheticVersion(
        calendar=sessions,
        universe=[
            {
                "asset_id": ASSET_1,
                "symbol": "AAA",
                "status": "active",
                "cik": CIK_1,
                "issuer_mapping_status": "verified",
            }
        ],
        families={
            "insider_transactions": pd.DataFrame(tx),
            "reference_checks": pd.DataFrame(checks),
        },
    )


def _insider_candidates(sessions: list[date]) -> pd.DataFrame:
    rows = []
    for idx in range(len(sessions) - 1):
        entry = sessions[idx + 1]
        rows.append(
            {
                "asset_id": ASSET_1,
                "signal_session": sessions[idx],
                "entry_session": entry,
                "decision_at": pd.Timestamp(entry)
                .tz_localize("America/New_York")
                .replace(hour=6)
                .tz_convert("UTC"),
                "in_universe": True,
                "is_benchmark": False,
            }
        )
    return pd.DataFrame(rows)


class InsiderOpportunisticTests(unittest.TestCase):
    def setUp(self) -> None:
        self.sessions = _nyse_sessions(date(2023, 7, 10), 3)
        self.cands = _insider_candidates(self.sessions)
        self.fund = pd.DataFrame(
            {"market_cap_issuer_value": [1.0e9] * len(self.cands)},
            index=self.cands.index,
        )

    def _run(self, tx: list[dict[str, Any]], checks: list[dict[str, Any]], fund=None):
        ver = _insider_version(self.sessions, tx, checks)
        return insider_opportunistic_features(
            ver,
            self.cands,
            time_policy="public_reconstructed",
            fundamentals=self.fund if fund is None else fund,
        )

    def test_routine_opportunistic_joint_and_windows(self) -> None:
        out = self._run(_insider_rows(2023), _insider_checks(2023))
        self.assertEqual(list(out.columns), list(INSIDER_OPP_COLUMNS))
        self.assertTrue(all(str(t) == "float64" for t in out.dtypes))
        row = out.iloc[0]
        self.assertEqual(row["ins_opp_classifiable"], 1.0)
        # B plus the joint D/E filing count each owner; C is unclassified, A routine.
        self.assertEqual(row["ins_opp_buyers_90d"], 3.0)
        self.assertEqual(row["ins_opp_buyers_180d"], 4.0)
        self.assertEqual(row["ins_routine_buyers_90d"], 1.0)
        self.assertEqual(row["ins_opp_csuite_buy_90d"], 1.0)
        # Opportunistic buys 10,000 + 10,000; opportunistic sell 10,000.
        self.assertAlmostEqual(row["ins_opp_net_ratio_90d"], 1.0 / 3.0)
        self.assertAlmostEqual(row["ins_opp_buy_value_mcap_90d"], 20_000.0 / 1.0e9)

    def test_late_filed_trade_is_not_used_before_it_is_public(self) -> None:
        late = "2023-07-11T16:00:00Z"  # after the first decision, before the second
        out = self._run(_insider_rows(2023, b_late_avail=late), _insider_checks(2023))
        self.assertEqual(out["ins_opp_buyers_90d"].tolist(), [2.0, 3.0])
        self.assertEqual(out["ins_opp_csuite_buy_90d"].tolist(), [0.0, 1.0])

    def test_csuite_regex_and_outputs_carry_no_identifiers(self) -> None:
        out = self._run(
            _insider_rows(2023, b_titles=("Senior Vice President",)),
            _insider_checks(2023),
        )
        self.assertEqual(out["ins_opp_csuite_buy_90d"].tolist(), [0.0, 0.0])
        out_chair = self._run(
            _insider_rows(2023, b_titles=("Chairman of the Board",)),
            _insider_checks(2023),
        )
        self.assertEqual(out_chair["ins_opp_csuite_buy_90d"].tolist(), [1.0, 1.0])
        for frame in (out, out_chair):
            self.assertFalse(any(dt == object for dt in frame.dtypes))
            text = frame.to_csv()
            for secret in (OWNER_A, OWNER_B, "Chairman", "Vice", "CFO"):
                self.assertNotIn(secret, text)

    def test_classification_needs_three_years_of_coverage(self) -> None:
        out = self._run(_insider_rows(2023), _insider_checks(2023, skip=("2020q1",)))
        self.assertEqual(out["ins_opp_classifiable"].tolist(), [0.0, 0.0])
        for col in INSIDER_OPP_COLUMNS:
            if col != "ins_opp_classifiable":
                self.assertTrue(out[col].isna().all(), col)
        # Data that only starts mid-year is never classifiable for that window.
        out_2019 = self._run(
            _insider_rows(2023), _insider_checks(2023, skip=("2020q1", "2020q2"))
        )
        self.assertEqual(out_2019["ins_opp_classifiable"].tolist(), [0.0, 0.0])

    def test_value_scaling_is_nan_for_implausible_market_cap(self) -> None:
        fund = pd.DataFrame(
            {"market_cap_issuer_value": [3.0e13] * len(self.cands)},
            index=self.cands.index,
        )
        out = self._run(_insider_rows(2023), _insider_checks(2023), fund=fund)
        self.assertTrue(out["ins_opp_buy_value_mcap_90d"].isna().all())
        self.assertEqual(out["ins_opp_buyers_90d"].tolist(), [3.0, 3.0])

    def test_uncovered_recent_window_gives_nan_windows(self) -> None:
        checks = [
            c for c in _insider_checks(2023) if c["source"] != "sec_insider_daily"
        ]
        checks = [c for c in checks if c["unit_key"] != "2023q2"]
        out = self._run(_insider_rows(2023), checks)
        self.assertEqual(out["ins_opp_classifiable"].tolist(), [1.0, 1.0])
        self.assertTrue(out["ins_opp_buyers_90d"].isna().all())


# ---------------------------------------------------------------------------
# Embedding-peer-relative features
# ---------------------------------------------------------------------------


def _unit_f16(vec: np.ndarray) -> np.ndarray:
    v = vec.astype(np.float16).astype(np.float32)
    return v / np.linalg.norm(v)


def _embedding_version(sessions: list[date]) -> tuple[Any, dict[str, np.ndarray]]:
    n_s = len(sessions)
    rng = np.random.default_rng(7)
    spy_r = rng.normal(0.0003, 0.006, size=n_s)
    p_df, dr_df = _make_price_rows(
        sessions,
        {
            ASSET_SPY: (450.0 * np.exp(np.cumsum(spy_r)), np.full(n_s, 5e7)),
            ASSET_1: (100.0 * np.exp(np.cumsum(spy_r * 1.1)), np.full(n_s, 3e6)),
            ASSET_2: (60.0 * np.exp(np.cumsum(spy_r * 0.9)), np.full(n_s, 2e6)),
            ASSET_3: (45.0 * np.exp(np.cumsum(spy_r)), np.full(n_s, 1.5e6)),
        },
    )
    dim = 64
    v1 = np.zeros(dim, dtype=np.float32)
    v1[0] = 1.0
    v2 = np.zeros(dim, dtype=np.float32)
    v2[0], v2[1] = 0.98, 0.198997
    v3 = np.zeros(dim, dtype=np.float32)
    v3[0], v3[2] = 0.5, 0.866025
    other = np.zeros(dim, dtype=np.float32)
    other[1] = 1.0

    def emb(
        acc: str, cik: str, day: date, vec: np.ndarray, model: str
    ) -> dict[str, Any]:
        return {
            "accession": acc,
            "cik": cik,
            "filing_date": day.isoformat(),
            "accepted_at": f"{day.isoformat()}T21:30:00Z",
            "model_id": model,
            "dim": dim,
            "text_sha256": acc[-1] * 64,
            "vector_f16_blob": vec.astype(np.float16).tobytes(),
        }

    emb_df = pd.DataFrame(
        [
            emb("emb-1", CIK_1, sessions[5], v1, QWEN),
            emb("emb-2", CIK_2, sessions[5], v2, QWEN),
            emb("emb-3", CIK_3, sessions[5], v3, QWEN),
            # A later vector from another model must never mix into the cosine space.
            emb("emb-4", CIK_2, sessions[20], other, OTHER_MODEL),
        ]
    )
    ev_rows = [
        ("8k-1", CIK_1, sessions[12], 0.8),
        ("8k-2", CIK_3, sessions[15], -0.4),
        ("8k-3", CIK_2, sessions[25], 0.3),
    ]
    sec_8k = pd.DataFrame(
        [
            {
                "accession": acc,
                "cik": cik,
                "filing_date": day.isoformat(),
                "accepted_at": f"{day.isoformat()}T21:00:00Z",
                "model_id": "model-a",
                "extractor_version": "sec8k-v2.0",
                "ev8k_mna_sentiment": val,
                "ev8k_exec_departure_sev": 0.0,
                "ev8k_buyback_pct_mcap": 0.01 * (k + 1),
                "ev8k_guidance_shock": 0.0,
                "ev8k_distress_litigation": 0.0,
            }
            for k, (acc, cik, day, val) in enumerate(ev_rows)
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
        for aid in (ASSET_1, ASSET_2, ASSET_3)
    ]
    universe = [
        {
            "asset_id": aid,
            "symbol": sym,
            "cik": cik,
            "issuer_mapping_status": "verified",
            "security_type": "common",
            "status": "active",
            "is_benchmark": False,
        }
        for aid, sym, cik in (
            (ASSET_1, "AAA", CIK_1),
            (ASSET_2, "BBB", CIK_2),
            (ASSET_3, "CCC", CIK_3),
        )
    ] + [
        {
            "asset_id": ASSET_SPY,
            "symbol": "SPY",
            "cik": "",
            "issuer_mapping_status": "unknown",
            "security_type": "etf",
            "status": "active",
            "is_benchmark": True,
        }
    ]
    year = sessions[-1].year
    tx = _insider_rows(year)
    ver = _SyntheticVersion(
        calendar=sessions,
        universe=universe,
        prices_raw=p_df.assign(adjustment="raw"),
        prices_adj=p_df,
        families={
            "daily_returns": dr_df,
            "sec_item1_embeddings": emb_df,
            "sec_8k_events": sec_8k,
            "universe_membership": pd.DataFrame(uni_rows),
            "insider_transactions": pd.DataFrame(tx),
            "reference_checks": pd.DataFrame(_insider_checks(year)),
        },
    )
    vecs = {CIK_1: _unit_f16(v1), CIK_2: _unit_f16(v2), CIK_3: _unit_f16(v3)}
    return ver, vecs


class EmbeddingPeerRelativeTests(unittest.TestCase):
    def setUp(self) -> None:
        self.sessions = _nyse_sessions(date(2025, 4, 1), 60)
        self.ver, self.vecs = _embedding_version(self.sessions)
        self.recipe: dict[str, Any] = {
            "schema_version": 1,
            "sampling": "weekly",
            "time_policy": "public_reconstructed",
            "horizons_trading_days": [5],
            "feature_groups": {
                # Listed before its dependency on purpose: the build order follows depends_on.
                "embedding_peer_relative": {"enabled": True, "top_k": 5},
                "llm_filing_semantics": {"enabled": True},
            },
        }

    def test_peer_relative_formula_model_filter_and_missing_dependencies(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            mat = research_datasets.materialize(
                self.ver, recipe_yaml=self.recipe, cache_dir=root / "mat"
            )
            self.assertEqual(
                mat.report["recomputed_groups"],
                ["llm_filing_semantics", "embedding_peer_relative"],
            )
            reports = mat.report["group_reports"]
            self.assertEqual(
                set(reports["missing_dependencies"]),
                {
                    "earnings_pead_sue",
                    "fundamental_quality",
                    "valuation_dynamic",
                    "filing_text_change",
                },
            )
            emb_rep = reports["embedding_peer_relative"]
            self.assertEqual(emb_rep["model_id"], QWEN)
            self.assertEqual(emb_rep["rows_other_model"], 1)
            self.assertTrue(mat.X["emb_rel_gross_margin_ttm"].isna().all())

            af = mat.anchors.frame
            cik_of = {ASSET_1: CIK_1, ASSET_2: CIK_2, ASSET_3: CIK_3}
            cos = {
                (a, b): float(np.dot(self.vecs[a], self.vecs[b]))
                for a in self.vecs
                for b in self.vecs
            }
            checked = 0
            for col_out, col_src in (
                ("emb_rel_ev8k_mna_sentiment", "ev8k_mna_sentiment"),
                ("emb_rel_ev8k_buyback_pct_mcap", "ev8k_buyback_pct_mcap"),
            ):
                for s in sorted(set(af["signal_session"])):
                    rows = af.index[af["signal_session"] == s]
                    if len(rows) != 3 or s <= self.sessions[5]:
                        continue
                    vals = {
                        cik_of[str(af.loc[r, "asset_id"])]: float(mat.X.loc[r, col_src])
                        for r in rows
                    }
                    for r in rows:
                        me = cik_of[str(af.loc[r, "asset_id"])]
                        peers = [c for c in vals if c != me]
                        w = np.array([cos[(me, c)] for c in peers])
                        pv = np.array([vals[c] for c in peers])
                        expected = vals[me] - float(np.dot(w, pv) / w.sum())
                        self.assertAlmostEqual(
                            float(mat.X.loc[r, col_out]), expected, places=5
                        )
                        self.assertEqual(float(mat.X.loc[r, "emb_rel_n_peers"]), 2.0)
                        checked += 1
            self.assertGreater(checked, 20)
            early = af["signal_session"] <= self.sessions[4]
            self.assertTrue(mat.X.loc[early, "emb_rel_n_peers"].isna().all())

            # Only the other model: a single issuer has a vector, so nobody has peers.
            other = {
                **self.recipe,
                "feature_groups": {
                    **self.recipe["feature_groups"],
                    "embedding_peer_relative": {
                        "enabled": True,
                        "model_id": OTHER_MODEL,
                    },
                },
            }
            mat_o = research_datasets.materialize(
                self.ver, recipe_yaml=other, cache_dir=root / "mat"
            )
            self.assertEqual(
                mat_o.report["group_reports"]["embedding_peer_relative"]["model_id"],
                OTHER_MODEL,
            )
            a2_late = (af["asset_id"] == ASSET_2) & (
                af["signal_session"] > self.sessions[21]
            )
            self.assertTrue(
                (mat_o.X.loc[a2_late, "emb_rel_n_peers"] == 0.0).all() and a2_late.any()
            )
            self.assertTrue(
                mat_o.X.loc[af["asset_id"] == ASSET_1, "emb_rel_n_peers"].isna().all()
            )
            self.assertTrue(
                mat_o.X[[c for c in EMB_REL_COLUMNS if c != "emb_rel_n_peers"]]
                .isna()
                .all()
                .all()
            )

    def test_cache_invalidates_when_a_dependency_changes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            cache = Path(tmp) / "mat"
            research_datasets.materialize(
                self.ver, recipe_yaml=self.recipe, cache_dir=cache
            )
            warm = research_datasets.materialize(
                self.ver, recipe_yaml=self.recipe, cache_dir=cache
            )
            self.assertEqual(warm.report["recomputed_groups"], [])
            self.assertNotIn("group_reports", warm.report)
            changed = {
                **self.recipe,
                "feature_groups": {
                    **self.recipe["feature_groups"],
                    "llm_filing_semantics": {
                        "enabled": True,
                        "ev8k_half_life_days": 10.0,
                    },
                },
            }
            cold = research_datasets.materialize(
                self.ver, recipe_yaml=changed, cache_dir=cache
            )
            self.assertEqual(
                cold.report["recomputed_groups"],
                ["llm_filing_semantics", "embedding_peer_relative"],
            )
            # Without the dependency in the recipe the hash changes again (absent marker).
            alone = {
                **self.recipe,
                "feature_groups": {
                    "embedding_peer_relative": {"enabled": True, "top_k": 5}
                },
            }
            solo = research_datasets.materialize(
                self.ver, recipe_yaml=alone, cache_dir=cache
            )
            self.assertEqual(
                solo.report["recomputed_groups"], ["embedding_peer_relative"]
            )
            self.assertIn(
                "llm_filing_semantics",
                solo.report["group_reports"]["missing_dependencies"],
            )
            self.assertTrue(solo.X["emb_rel_ev8k_mna_sentiment"].isna().all())
            self.assertFalse(solo.X["emb_rel_n_peers"].isna().all())

    def test_insider_group_matches_direct_features(self) -> None:
        recipe = {
            "schema_version": 1,
            "sampling": "weekly",
            "time_policy": "public_reconstructed",
            "horizons_trading_days": [5],
            "feature_groups": {"insider_opportunistic": {"enabled": True}},
        }
        with tempfile.TemporaryDirectory() as tmp:
            mat = research_datasets.materialize(
                self.ver, recipe_yaml=recipe, cache_dir=Path(tmp) / "mat"
            )
            self.assertEqual(list(mat.X.columns), list(INSIDER_OPP_COLUMNS))
            samples = mat.anchors.frame[["asset_id", "signal_session", "decision_at"]]
            direct = insider_opportunistic_features(
                self.ver, samples, time_policy="public_reconstructed"
            )
            np.testing.assert_allclose(
                mat.X.to_numpy(dtype=np.float64),
                direct.to_numpy(dtype=np.float64).astype(np.float32),
                rtol=1e-6,
            )
            a1 = mat.anchors.frame["asset_id"] == ASSET_1
            self.assertTrue((mat.X.loc[a1, "ins_opp_classifiable"] == 1.0).all())
            # No fundamentals in this fixture: value scaling is unknown, counts are not.
            self.assertTrue(mat.X["ins_opp_buy_value_mcap_90d"].isna().all())
            late = a1 & (mat.anchors.frame["signal_session"] >= date(2025, 6, 10))
            self.assertTrue((mat.X.loc[late, "ins_opp_buyers_90d"] >= 3.0).all())


if __name__ == "__main__":
    unittest.main()
