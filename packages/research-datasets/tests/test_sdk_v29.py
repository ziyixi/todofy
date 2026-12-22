"""Unit tests for SDK 2.9.0: return panels, Yang-Zhang volatility, residual labels and causal splits."""

from __future__ import annotations

import dataclasses
import hashlib
import itertools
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
    DEFAULT_TRAINING_RECIPE_YAML,
    build_server_training_bundle,
    causal_train_mask,
    daily_returns_panel,
    label_uniqueness_weights,
    staggered_non_overlapping_folds,
    validate_recipe,
    yang_zhang_volatility,
)
from research_datasets.labels import (
    RESIDUAL_FORWARD_SUFFIXES,
    barra_residuals,
    gauss_rank_cross_section,
    norm_ppf_vec,
    residual_label_columns,
    residual_vol_labels,
    sector_beta_adjusted,
    sector_factor_residuals,
    total_return_series,
)
from research_datasets.stores import PRICE_CHANNELS, MacroStore, PriceStore, build_price_store
from research_datasets.training import (
    _LoadedTrainingBundle,
    load_training_bundle,
    slice_training_view,
)
from tests import training_contract
from tests.test_sdk_v26 import ASSET_2, _make_price_rows
from tests.test_sdk_v27 import _build_rich_synthetic_version
from tests.test_stores_and_materialize import (
    ASSET_1,
    ASSET_SPY,
    _nyse_sessions,
    _SyntheticVersion,
)

GOLDEN = Path(__file__).with_name("training_contract_v2_8_4.json")
PANEL_ID = "77777777-7777-4777-8777-777777777777"
# Three full sectors, one small sector (pooled / session fallback) and unknown names.
PANEL_SICS = ("3571",) * 9 + ("6021",) * 9 + ("2834",) * 9 + ("4911",) * 3 + ("",) * 6
PANEL_RECIPE: dict[str, Any] = {
    "schema_version": 1,
    "name": "residual-panel",
    "sampling": "weekly",
    "time_policy": "public_reconstructed",
    "horizons_trading_days": [5, 21, 63],
    "feature_groups": {
        "price_momentum_reversal": {"enabled": True, "windows": [1, 5]},
        "fundamental_quality": {"enabled": True},
    },
}


def _sessions_between(start: date, end: date) -> list[date]:
    days: list[date] = []
    cur = start
    while cur <= end:
        if cur.weekday() < 5 and cur not in research_datasets.nyse_holidays(cur.year):
            days.append(cur)
        cur += timedelta(days=1)
    return days


def _build_panel_version(
    *, start: date = date(2023, 3, 1), end: date = date(2024, 8, 30), seed: int = 7
) -> tuple[_SyntheticVersion, list[date], list[str]]:
    """36 synthetic stocks with sector factors plus a SPY benchmark."""
    sessions = _sessions_between(start, end)
    rng = np.random.default_rng(seed)
    n = len(sessions)
    market = rng.normal(3e-4, 0.01, n)
    sector_ret = {sic: rng.normal(0.0, 0.006, n) for sic in set(PANEL_SICS)}
    prices: dict[str, tuple[np.ndarray, np.ndarray]] = {ASSET_SPY: (400.0 * np.exp(np.cumsum(market)), np.full(n, 5e7))}
    universe: list[dict[str, Any]] = [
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
    profiles: list[dict[str, Any]] = []
    ids: list[str] = []
    for i, sic in enumerate(PANEL_SICS):
        aid = f"00000000-0000-4000-8000-{i + 100:012d}"
        cik = f"{i + 5000:010d}"
        ids.append(aid)
        beta = 0.6 + 0.8 * rng.random()
        ret = beta * market + sector_ret[sic] + rng.normal(0.0, 0.012, n)
        prices[aid] = (50.0 * np.exp(np.cumsum(ret)), np.full(n, 1e6 + 1e4 * i))
        universe.append(
            {
                "asset_id": aid,
                "symbol": f"S{i:02d}",
                "cik": cik,
                "issuer_mapping_status": "verified",
                "security_type": "common",
                "status": "active",
                "is_benchmark": False,
            }
        )
        if sic:
            profiles.append(
                {
                    "cik": cik,
                    "sic": sic,
                    "observed_at": "2022-12-01T00:00:00Z",
                    "observation_sequence": 1,
                }
            )
    p_df, dr_df = _make_price_rows(sessions, prices)
    months = sorted({d.strftime("%Y-%m") for d in sessions})
    membership = [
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
        for aid in ids
    ]
    version = _SyntheticVersion(
        calendar=sessions,
        universe=universe,
        prices_raw=p_df.assign(adjustment="raw"),
        prices_adj=p_df,
        families={
            "daily_returns": dr_df,
            "issuer_profiles": pd.DataFrame(profiles),
            "universe_membership": pd.DataFrame(membership),
        },
    )
    version.id = PANEL_ID
    version.manifest["dataset_id"] = PANEL_ID
    return version, sessions, ids


def _mini_store(
    sessions: list[date],
    prices: pd.DataFrame,
    daily: pd.DataFrame,
    assets: list[str],
    *,
    raw_prices: pd.DataFrame | None = None,
) -> PriceStore:
    """PriceStore for ``assets`` plus the SPY benchmark from synthetic rows."""
    universe = [
        {
            "asset_id": aid,
            "symbol": f"T{i}",
            "cik": "",
            "issuer_mapping_status": "unknown",
            "security_type": "etf" if aid == ASSET_SPY else "common",
            "status": "active",
            "is_benchmark": aid == ASSET_SPY,
        }
        for i, aid in enumerate([ASSET_SPY, *assets])
    ]
    version = _SyntheticVersion(
        calendar=sessions,
        universe=universe,
        families={"daily_returns": daily},
        prices_adj=prices,
        prices_raw=(prices if raw_prices is None else raw_prices).assign(adjustment="raw"),
    )
    return build_price_store(version, assets, sessions, benchmark_id=ASSET_SPY)


def _store_from_channels(
    channels: dict[str, np.ndarray],
    sessions: list[date],
    *,
    benchmark_idx: int = -1,
) -> PriceStore:
    n_assets, n_sess = next(iter(channels.values())).shape
    data = np.full((n_assets, n_sess, len(PRICE_CHANNELS)), np.nan, dtype=np.float32)
    for name, values in channels.items():
        data[:, :, PRICE_CHANNELS.index(name)] = values
    return PriceStore(
        data,
        assets=[f"asset-{i}" for i in range(n_assets)],
        sessions=sessions,
        benchmark_idx=benchmark_idx,
    )


def _yang_zhang_reference(store: PriceStore, window: int, min_periods: int) -> np.ndarray:
    o_all = store.channel("overnight_ret").astype(np.float64)
    op = store.channel("open_raw").astype(np.float64)
    hi = store.channel("high_raw").astype(np.float64)
    lo = store.channel("low_raw").astype(np.float64)
    cl = store.channel("close_raw").astype(np.float64)
    inv = store.channel("bar_invalid").astype(np.float64)
    n_assets, n_sess = op.shape
    out = np.full((n_assets, n_sess), np.nan)
    for a in range(n_assets):
        for t in range(n_sess):
            os_, cs, rs = [], [], []
            for d in range(max(0, t - window + 1), t + 1):
                values = (o_all[a, d], op[a, d], hi[a, d], lo[a, d], cl[a, d])
                if not all(math.isfinite(v) for v in values):
                    continue
                if min(values[1:]) <= 0.0 or (math.isfinite(inv[a, d]) and inv[a, d] > 0.5):
                    continue
                o = math.log1p(o_all[a, d])
                c = math.log(cl[a, d] / op[a, d])
                u = max(math.log(hi[a, d] / op[a, d]), c, 0.0)
                dn = min(math.log(lo[a, d] / op[a, d]), c, 0.0)
                os_.append(o)
                cs.append(c)
                rs.append(u * (u - c) + dn * (dn - c))
            n = len(os_)
            if n < max(2, min_periods):
                continue
            mo, mc = sum(os_) / n, sum(cs) / n
            var_o = sum((x - mo) ** 2 for x in os_) / (n - 1)
            var_c = sum((x - mc) ** 2 for x in cs) / (n - 1)
            k = 0.34 / (1.34 + (n + 1) / (n - 1))
            out[a, t] = math.sqrt(max(var_o + k * var_c + (1 - k) * sum(rs) / n, 0.0))
    return out


def _robust_mean_reference(values: list[float]) -> float:
    ordered = sorted(values)
    m = len(ordered)
    med = ordered[m // 2] if m % 2 else 0.5 * (ordered[m // 2 - 1] + ordered[m // 2])
    dev = sorted(abs(v - med) for v in values)
    mad = dev[m // 2] if m % 2 else 0.5 * (dev[m // 2 - 1] + dev[m // 2])
    scale = 1.4826 * mad
    if scale > 0:
        values = [min(max(v, med - 3 * scale), med + 3 * scale) for v in values]
    return sum(values) / len(values)


def _sector_residual_reference(
    ret: np.ndarray,
    rm: np.ndarray,
    beta: np.ndarray,
    sector: np.ndarray,
    member: np.ndarray,
    *,
    min_group: int = 5,
) -> np.ndarray:
    n_assets, n_sess = ret.shape
    e = np.full((n_assets, n_sess), np.nan)
    for b in range(n_assets):
        for d in range(1, n_sess):
            e[b, d] = ret[b, d] - beta[b, d - 1] * rm[d]
    counted = member & (sector >= 0) & (sector < 12) & np.isfinite(e)
    out = np.full((n_assets, n_sess), np.nan)
    for d in range(n_sess):
        for b in range(n_assets):
            others = [c for c in range(n_assets) if c != b and counted[c, d]]
            known = 0 <= sector[b, d] < 12
            same = [c for c in others if sector[c, d] == sector[b, d]] if known else []
            if known and len(same) >= min_group:
                out[b, d] = sum(e[c, d] for c in same) / len(same)
            elif others:
                out[b, d] = sum(e[c, d] for c in others) / len(others)
    return out


def _residual_vol_reference(
    ret: np.ndarray,
    rm: np.ndarray,
    sr: np.ndarray,
    a: int,
    s: int,
    *,
    b: float,
    h: int,
    last_idx: int,
) -> dict[str, float]:
    def vols(days: list[int], need: float) -> tuple[float, float]:
        def stats(use_z: bool) -> float:
            xs, ys, zs = [], [], []
            for d in days:
                x, y, z = rm[d], ret[a, d], sr[a, d]
                if not (math.isfinite(x) and math.isfinite(y)):
                    continue
                if use_z and not math.isfinite(z):
                    continue
                xs.append(x)
                ys.append(y)
                zs.append(z)
            n = len(ys)
            if n < need or n < 2 or not math.isfinite(b):
                return math.nan

            def cov(u: list[float], v: list[float]) -> float:
                mu, mv = sum(u) / n, sum(v) / n
                return sum((p - mu) * (q - mv) for p, q in zip(u, v, strict=True)) / (n - 1)

            var = cov(ys, ys) + b * b * cov(xs, xs) - 2 * b * cov(xs, ys)
            if use_z:
                var += cov(zs, zs) - 2 * cov(ys, zs) + 2 * b * cov(xs, zs)
            return math.sqrt(max(var, 0.0)) * math.sqrt(h)

        return stats(False), stats(True)

    out: dict[str, float] = {}
    if s + h <= last_idx:
        capm_f, sector_f = vols(list(range(s + 1, s + h + 1)), max(3, int(0.75 * h)))
    else:
        capm_f = sector_f = math.nan
    w = max(h, 63)
    capm_t, sector_t = vols(list(range(max(0, s - w + 1), s + 1)), math.ceil(0.75 * w))
    out[f"h{h}_fwd_capm_resid_vol"] = capm_f
    out[f"h{h}_fwd_sector_resid_vol"] = sector_f
    out[f"capm_resid_vol_{h}d"] = capm_t
    out[f"sector_resid_vol_{h}d"] = sector_t
    return out


class TrainingContractGoldenTests(unittest.TestCase):
    """The default recipe and the server bundle contract stay exactly as in 2.8.4."""

    def setUp(self) -> None:
        self.golden = json.loads(GOLDEN.read_text(encoding="utf-8"))

    def test_default_recipe_text_and_sha_are_frozen(self) -> None:
        _, text, sha = validate_recipe(None)
        self.assertEqual(text, DEFAULT_TRAINING_RECIPE_YAML)
        self.assertEqual(len(text), self.golden["recipe_text_len"])
        self.assertEqual(
            hashlib.sha256(text.encode("utf-8")).hexdigest(),
            self.golden["recipe_text_sha256"],
        )
        self.assertEqual(sha, self.golden["recipe_sha256"])
        self.assertEqual(
            validate_recipe(DEFAULT_TRAINING_RECIPE_YAML)[2],
            self.golden["recipe_sha256_from_text"],
        )
        self.assertTrue(self.golden["recipe_is_default_text"])

        self.assertEqual(
            {k: self.golden[k] for k in training_contract.recipe_contract()},
            training_contract.recipe_contract(),
        )

    def test_feature_group_builders_of_2_8_4_are_unchanged(self) -> None:
        expected = self.golden["operator_hashes"]
        self.assertEqual(len(expected["groups"]), 27)
        self.assertEqual(training_contract.operator_hash_contract(expected["groups"]), expected)

    def test_default_server_bundle_columns_meta_and_values_are_frozen(self) -> None:
        fixtures = self.golden["fixtures"]
        self.assertEqual(set(fixtures), set(training_contract.FIXTURES))
        for name, start in training_contract.FIXTURES.items():
            with self.subTest(fixture=name):
                expected = fixtures[name]
                found = training_contract.server_bundle_contract(start)
                self.assertEqual(set(found), set(expected))
                for key, value in expected.items():
                    if key != "values":
                        self.assertEqual(found[key], value, key)
                for part, columns in expected["values"].items():
                    got = found["values"][part]
                    self.assertEqual(list(got), list(columns), part)
                    bad = {
                        col: miss
                        for col, fp in columns.items()
                        if (miss := training_contract.fingerprint_mismatches(got[col], fp))
                    }
                    self.assertEqual(bad, {}, f"{name}: {part} values changed")
        # The long fixture constrains the beta-based training targets, not only their names.
        labels = fixtures["long"]["values"]["labels"]
        targets = ["welch_beta_252d", "resid_vol_63d"] + [
            f"h{h}_{kind}"
            for h in (5, 10, 21, 63, 126)
            for kind in ("beta_adj_return", "ir_return", "gauss_rank", "fwd_rvol")
        ]
        for col in targets:
            self.assertGreater(labels[col]["finite"], 0, col)

    def test_value_fingerprints_catch_a_scaled_column(self) -> None:
        values = np.array([np.nan, -0.02, 0.01, -0.05, 0.0, np.inf], dtype=np.float32)
        base = training_contract.column_fingerprint(values)
        # A last-bit difference (another platform's libm) is not a change.
        bumped = np.where(np.isfinite(values), np.nextafter(values, np.float32(1.0)), values).astype(np.float32)
        same = training_contract.column_fingerprint(bumped)
        self.assertEqual(training_contract.fingerprint_mismatches(same, base), [])
        scaled = training_contract.column_fingerprint(values * np.float32(1.5))
        self.assertIn("sum", training_contract.fingerprint_mismatches(scaled, base))
        swapped = training_contract.column_fingerprint(values[[0, 2, 1, 3, 4, 5]])
        self.assertIn("wsum", training_contract.fingerprint_mismatches(swapped, base))
        gap = values.copy()
        gap[4] = np.nan
        self.assertIn(
            "states",
            training_contract.fingerprint_mismatches(training_contract.column_fingerprint(gap), base),
        )
        text = training_contract.column_fingerprint(np.array(["a", "b"], dtype=object))
        self.assertEqual(
            training_contract.fingerprint_mismatches(
                training_contract.column_fingerprint(np.array(["a", "c"], dtype=object)),
                text,
            ),
            ["digest"],
        )


class DailyReturnsPanelTests(unittest.TestCase):
    def test_view_panel_is_causal_benchmark_first_and_matches_prebuilt(self) -> None:
        sessions = _nyse_sessions(date(2024, 1, 2), 60)
        recipe = {
            "schema_version": 1,
            "sampling": "weekly",
            "time_policy": "public_reconstructed",
            "horizons_trading_days": [5],
            "feature_groups": {"price_momentum_reversal": {"enabled": True, "windows": [1, 5]}},
        }
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            version = _build_rich_synthetic_version(sessions=sessions)
            version._client = SimpleNamespace(cache_dir=root / "cache")
            local = load_training_bundle(version, progress=False, recipe_yaml=recipe)
            metadata = build_server_training_bundle(version, root / "bundle", recipe_yaml=recipe, cache_dir=root / "sc")
            prefix = f"datasets/{version.id}/training/{metadata['bundle_id']}"
            archive = root / prefix
            archive.parent.mkdir(parents=True)
            (root / "bundle").rename(archive)
            descriptor = {"key": f"{prefix}/bundle.json", **metadata["bundle_json"]}
            manifest = {
                **version.manifest,
                "training_bundle": {"bundle_json": descriptor},
            }
            (root / f"datasets/{version.id}/manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
            frozen_bytes = {p.name: p.read_bytes() for p in archive.iterdir()}
            frozen = load_training_bundle(research_datasets.load_local(root, version.id), progress=False)
            as_of = sessions[44]
            panels = []
            for loaded in (local, frozen):
                view = slice_training_view(loaded, as_of=as_of, fit_end=sessions[24], pad_to=128)
                panel = view.daily_returns_panel(lookback_sessions=40, yang_zhang_window=10)
                self.assertEqual(panel.sessions[-1], as_of)
                self.assertEqual(len(panel.sessions), 40)
                self.assertEqual(panel.asset_ids[0], ASSET_SPY)
                self.assertEqual(panel.benchmark_asset_id, ASSET_SPY)
                self.assertEqual(set(panel.asset_ids[1:]), {ASSET_1, ASSET_2})
                self.assertEqual(panel.returns.dtype, np.float64)
                self.assertEqual(panel.returns.shape, (40, 3))
                self.assertEqual(panel.valid_mask.dtype, bool)
                self.assertEqual(panel.min_obs_ratio, 0.70)
                prices = view.price_store
                assert prices is not None
                spy = prices.channel("ret_1d")[prices.benchmark_idx, 5:45]
                np.testing.assert_array_equal(panel.returns[:, 0], spy.astype(np.float64))
                assert panel.yang_zhang_vol is not None
                self.assertEqual(panel.yang_zhang_vol.shape, (40, 3))
                with self.assertRaisesRegex(ValueError, "LEAKAGE_GUARD"):
                    view.daily_returns_panel(as_of=sessions[45])
                no_stores = slice_training_view(loaded, as_of=as_of, pad_to=128, include_stores=False)
                with self.assertRaisesRegex(ValueError, "PriceStore is unavailable"):
                    no_stores.daily_returns_panel()
                self.assertEqual(no_stores._sessions, tuple(sessions[:45]))
                ai = view.anchors["asset_idx"].to_numpy()
                si = view.anchors["session_idx"].to_numpy()
                matrix = yang_zhang_volatility(prices, window=10)
                np.testing.assert_array_equal(view.yang_zhang_at_anchors(window=10), matrix[ai, si])
                panels.append(panel)
            for name in ("returns", "valid_mask", "coverage_ratio", "yang_zhang_vol"):
                np.testing.assert_array_equal(getattr(panels[0], name), getattr(panels[1], name))
            self.assertEqual({p.name: p.read_bytes() for p in archive.iterdir()}, frozen_bytes)

            # The module function on an untruncated store reads nothing after as_of.
            store = local.price_store
            base = daily_returns_panel(store, as_of=as_of, lookback_sessions=30, yang_zhang_window=10)
            noisy = np.array(store.data, copy=True)
            noisy[:, 45:, :] = np.random.default_rng(3).normal(size=noisy[:, 45:].shape)
            corrupted = PriceStore(
                noisy,
                assets=store.assets,
                sessions=store.sessions,
                benchmark_idx=store.benchmark_idx,
            )
            other = daily_returns_panel(corrupted, as_of=as_of, lookback_sessions=30, yang_zhang_window=10)
            for name in ("returns", "valid_mask", "yang_zhang_vol", "coverage_ratio"):
                np.testing.assert_array_equal(getattr(base, name), getattr(other, name))
            self.assertEqual(base.asset_ids, other.asset_ids)
            no_bench = PriceStore(store.data, assets=store.assets, sessions=store.sessions)
            with self.assertRaisesRegex(ValueError, "BENCHMARK_UNAVAILABLE"):
                daily_returns_panel(no_bench, as_of=as_of)
            plain = daily_returns_panel(no_bench, as_of=as_of, include_benchmark=False)
            self.assertIsNone(plain.benchmark_asset_id)
            with self.assertRaisesRegex(ValueError, "NO_SESSIONS_BEFORE_AS_OF"):
                daily_returns_panel(store, as_of=date(2023, 1, 1))
            with self.assertRaisesRegex(ValueError, "UNKNOWN_ASSET_IDS"):
                daily_returns_panel(store, as_of=as_of, asset_ids=["missing"])
            with self.assertRaises(TypeError):
                daily_returns_panel(store, as_of=as_of, lookback_sessions=True)

    def test_panel_compounds_like_total_return_series(self) -> None:
        sessions = _nyse_sessions(date(2023, 6, 1), 150)
        rng = np.random.default_rng(11)
        n = len(sessions)
        prices = {
            ASSET_SPY: (
                400 * np.exp(np.cumsum(rng.normal(0, 0.01, n))),
                np.full(n, 5e7),
            ),
            ASSET_1: (90 * np.exp(np.cumsum(rng.normal(0, 0.02, n))), np.full(n, 2e6)),
            ASSET_2: (30 * np.exp(np.cumsum(rng.normal(0, 0.03, n))), np.full(n, 1e6)),
        }
        p_df, dr_df = _make_price_rows(sessions, prices)
        store = _mini_store(sessions, p_df, dr_df, [ASSET_1, ASSET_2])
        panel = daily_returns_panel(store, as_of=sessions[-1], lookback_sessions=504)
        self.assertEqual(panel.asset_ids, (ASSET_SPY, ASSET_1, ASSET_2))
        self.assertEqual(panel.return_basis, ("total_return",) * 3)
        self.assertEqual(panel.sessions, tuple(sessions))
        series = total_return_series(dr_df, sessions, list(panel.asset_ids))
        checked = 0
        for col in range(3):
            level = series.close[:, col]
            for length in (1, 21, 63, 126):
                for start in range(1, n - length, 3):
                    window = slice(start + 1, start + length + 1)
                    if not panel.valid_mask[window, col].all():
                        continue
                    compounded = float(np.prod(1.0 + panel.returns[window, col]) - 1.0)
                    reference = level[start + length] / level[start] - 1.0
                    self.assertLess(abs(compounded - reference), 1e-5)
                    checked += 1
        self.assertGreater(checked, 300)
        np.testing.assert_array_equal(
            panel.returns[:, 0],
            store.channel("ret_1d")[store.benchmark_idx].astype(np.float64),
        )

    def test_valid_mask_flags_gaps_without_zero_fill(self) -> None:
        sessions = _nyse_sessions(date(2024, 2, 1), 80)
        n = len(sessions)
        rng = np.random.default_rng(5)
        k, j = 30, 50
        vols_2 = np.full(n, 1.5e6)
        vols_2[j] = 0.0
        prices = {
            ASSET_SPY: (
                400 * np.exp(np.cumsum(rng.normal(0, 0.01, n))),
                np.full(n, 5e7),
            ),
            ASSET_1: (90 * np.exp(np.cumsum(rng.normal(0, 0.02, n))), np.full(n, 2e6)),
            ASSET_2: (30 * np.exp(np.cumsum(rng.normal(0, 0.02, n))), vols_2),
        }
        p_df, dr_df = _make_price_rows(sessions, prices, extra_dr_flags={(ASSET_1, k): {"tr_index": np.nan}})

        def store_for(daily: pd.DataFrame) -> PriceStore:
            return _mini_store(sessions, p_df, daily, [ASSET_1, ASSET_2])

        store = store_for(dr_df)
        panel = daily_returns_panel(store, as_of=sessions[-1], lookback_sessions=504)
        c1, c2 = panel.asset_ids.index(ASSET_1), panel.asset_ids.index(ASSET_2)
        for t in (k, k + 1):
            self.assertTrue(np.isnan(panel.returns[t, c1]))
            self.assertFalse(panel.valid_mask[t, c1])
        self.assertTrue(np.isnan(panel.returns[j, c2]))
        self.assertFalse(panel.valid_mask[j, c2])
        self.assertTrue(np.isfinite(store.channel("ret_1d")[1, j]))
        source = store.channel("ret_1d")[[2, 0, 1]].T.astype(np.float64)
        self.assertEqual(
            int(np.count_nonzero(panel.returns == 0.0)),
            int(np.count_nonzero((source == 0.0) & panel.valid_mask)),
        )
        np.testing.assert_array_equal(np.isnan(panel.returns), ~panel.valid_mask)
        np.testing.assert_array_equal(panel.coverage_ratio, panel.valid_mask.sum(axis=0) / float(n))
        self.assertAlmostEqual(panel.coverage_ratio[c1], (n - 3) / n)
        frame = panel.to_frame()
        self.assertEqual(list(frame.columns), list(panel.asset_ids))
        self.assertTrue(np.isnan(frame.iloc[k][ASSET_1]))

        strict = daily_returns_panel(store, as_of=sessions[-1], lookback_sessions=504, min_obs_ratio=0.99)
        self.assertIn(ASSET_1, strict.dropped_asset_ids)
        self.assertEqual(strict.asset_ids[0], ASSET_SPY)
        self.assertLess(strict.coverage_ratio[0], 0.99)

        vendor = store_for(dr_df[dr_df.asset_id != ASSET_2])
        mixed = daily_returns_panel(vendor, as_of=sessions[-1], lookback_sessions=504)
        basis = dict(zip(mixed.asset_ids, mixed.return_basis, strict=True))
        self.assertEqual(basis[ASSET_2], "vendor_adjusted")
        self.assertEqual(basis[ASSET_1], "total_return")
        self.assertEqual(basis[ASSET_SPY], "total_return")

    def test_return_basis_names_the_basis_of_the_values_up_to_as_of(self) -> None:
        sessions = _nyse_sessions(date(2024, 2, 1), 80)
        n = len(sessions)
        rng = np.random.default_rng(5)
        prices = {
            ASSET_SPY: (
                400 * np.exp(np.cumsum(rng.normal(0, 0.01, n))),
                np.full(n, 5e7),
            ),
            ASSET_1: (90 * np.exp(np.cumsum(rng.normal(0, 0.02, n))), np.full(n, 2e6)),
            ASSET_2: (30 * np.exp(np.cumsum(rng.normal(0, 0.02, n))), np.full(n, 2e6)),
        }
        p_df, dr_df = _make_price_rows(sessions, prices)
        # ASSET_2's total-return levels only start at session 50, after as_of (35): the
        # store picks its basis over the whole horizon, so its returns up to as_of are NaN.
        late = dr_df[(dr_df.asset_id != ASSET_2) | (dr_df.date >= sessions[50].isoformat())]
        as_of = sessions[35]
        full = _mini_store(sessions, p_df, late, [ASSET_1, ASSET_2])
        loose = daily_returns_panel(full, as_of=as_of, lookback_sessions=504, min_obs_ratio=0.0)
        c2 = loose.asset_ids.index(ASSET_2)
        self.assertEqual(int(np.isfinite(loose.returns[:, c2]).sum()), 0)
        self.assertEqual(loose.return_basis[c2], "unavailable")
        self.assertEqual(loose.return_basis[loose.asset_ids.index(ASSET_1)], "total_return")
        default = daily_returns_panel(full, as_of=as_of, lookback_sessions=504)
        self.assertIn(ASSET_2, default.dropped_asset_ids)
        # After its levels start the same column is labelled by its real basis.
        later = daily_returns_panel(full, as_of=sessions[-1], lookback_sessions=20, min_obs_ratio=0.0)
        self.assertEqual(later.return_basis[later.asset_ids.index(ASSET_2)], "total_return")
        # Every column with a finite return is labelled by the basis its values came from.
        vendor = _mini_store(sessions, p_df, dr_df[dr_df.asset_id != ASSET_2], [ASSET_1, ASSET_2])
        for store, expected in ((full, "total_return"), (vendor, "vendor_adjusted")):
            for k in (5, 35, 60, n - 1):
                p = daily_returns_panel(store, as_of=sessions[k], lookback_sessions=10, min_obs_ratio=0.0)
                c = p.asset_ids.index(ASSET_2)
                if np.isfinite(p.returns[:, c]).any():
                    self.assertEqual(p.return_basis[c], expected)
                else:
                    self.assertEqual(p.return_basis[c], "unavailable")


class YangZhangTests(unittest.TestCase):
    def _random_store(self, seed: int = 1) -> PriceStore:
        rng = np.random.default_rng(seed)
        n_assets, n_sess = 3, 70
        open_ = np.exp(rng.normal(4.0, 0.2, (n_assets, n_sess)))
        close = open_ * np.exp(rng.normal(0.0, 0.015, (n_assets, n_sess)))
        high = np.maximum(open_, close) * np.exp(np.abs(rng.normal(0, 0.006, (n_assets, n_sess))))
        low = np.minimum(open_, close) * np.exp(-np.abs(rng.normal(0, 0.006, (n_assets, n_sess))))
        overnight = rng.normal(0.0, 0.008, (n_assets, n_sess))
        invalid = np.zeros((n_assets, n_sess))
        invalid[1, 20] = 1.0
        overnight[2, 33] = np.nan
        return _store_from_channels(
            {
                "open_raw": open_,
                "high_raw": high,
                "low_raw": low,
                "close_raw": close,
                "overnight_ret": overnight,
                "bar_invalid": invalid,
            },
            _nyse_sessions(date(2024, 1, 2), n_sess),
        )

    def test_matches_plain_loop_reference_and_is_causal(self) -> None:
        store = self._random_store()
        found = yang_zhang_volatility(store, window=10, min_periods=8)
        expected = _yang_zhang_reference(store, 10, 8)
        np.testing.assert_array_equal(np.isnan(found), np.isnan(expected))
        np.testing.assert_allclose(found, expected, rtol=1e-10, atol=0.0)
        self.assertTrue(np.isnan(found[:, :7]).all())
        default = yang_zhang_volatility(store, window=21)
        np.testing.assert_allclose(default, _yang_zhang_reference(store, 21, 17), rtol=1e-10)
        # The invalid bar is excluded: the reference skips it as well.
        self.assertTrue(np.isfinite(found[1, 20]))
        noisy = np.array(store.data, copy=True)
        noisy[:, 41:, :] = np.random.default_rng(9).normal(size=noisy[:, 41:].shape)
        moved = PriceStore(noisy, assets=store.assets, sessions=store.sessions, benchmark_idx=-1)
        np.testing.assert_array_equal(
            yang_zhang_volatility(moved, window=10, min_periods=8)[:, :41],
            found[:, :41],
        )
        np.testing.assert_array_equal(
            yang_zhang_volatility(store, window=10, min_periods=8, stop=30),
            found[:, :30],
        )
        np.testing.assert_array_equal(
            yang_zhang_volatility(store, window=10, min_periods=8, asset_rows=[2, 0]),
            found[[2, 0]],
        )

    def test_split_in_raw_prices_does_not_move_the_estimate(self) -> None:
        sessions = _nyse_sessions(date(2024, 1, 2), 80)
        n = len(sessions)
        rng = np.random.default_rng(21)
        closes = 100 * np.exp(np.cumsum(rng.normal(0, 0.015, n)))
        prices = {
            ASSET_SPY: (
                400 * np.exp(np.cumsum(rng.normal(0, 0.01, n))),
                np.full(n, 5e7),
            ),
            ASSET_1: (closes, np.full(n, 2e6)),
        }
        p_df, dr_df = _make_price_rows(sessions, prices)
        split_day = sessions[40].isoformat()
        raw = p_df.copy()
        after = (raw.asset_id == ASSET_1) & (raw.date >= split_day)
        for col in ("open", "high", "low", "close", "vwap"):
            raw.loc[after, col] = raw.loc[after, col] / 2.0
        raw.loc[after, "volume"] = raw.loc[after, "volume"] * 2.0
        split_dr = dr_df.copy()
        dr_after = (split_dr.asset_id == ASSET_1) & (split_dr.date >= split_day)
        for col in ("open_raw", "close_raw"):
            split_dr.loc[dr_after, col] = split_dr.loc[dr_after, col] / 2.0
        stores = []
        for raw_prices, daily in ((p_df, dr_df), (raw, split_dr)):
            stores.append(_mini_store(sessions, p_df, daily, [ASSET_1], raw_prices=raw_prices))
        plain, split = (yang_zhang_volatility(s, window=21)[0] for s in stores)
        self.assertTrue(np.isfinite(plain[40:]).all())
        np.testing.assert_allclose(split, plain, rtol=1e-5)
        naive = np.log(stores[1].channel("open_raw")[0, 40] / stores[1].channel("close_raw")[0, 39])
        self.assertLess(naive, -0.5)


class SectorAdjustedLabelTests(unittest.TestCase):
    def test_sector_robust_means_fallbacks_and_population(self) -> None:
        rng = np.random.default_rng(4)
        sectors = [0] * 6 + [1] * 6 + [2] * 3 + [12] * 2 + [0, 1]
        n = len(sectors)
        values = rng.normal(0.0, 0.05, n)
        values[0] = 5.0  # an outlier the MAD clip must tame
        population = np.ones(n, dtype=bool)
        population[17] = False  # benchmark row
        population[18] = False  # untrainable row
        codes = np.zeros(n, dtype=np.int64)
        adj, fallback = sector_beta_adjusted(values, codes, sectors, population)
        pop_vals = [values[i] for i in range(n) if population[i]]
        session_mean = _robust_mean_reference(pop_vals)
        for i in range(n):
            if not population[i]:
                self.assertTrue(np.isnan(adj[i]))
                self.assertFalse(fallback[i])
                continue
            group = [values[r] for r in range(n) if population[r] and sectors[r] == sectors[i]]
            if sectors[i] < 12 and len(group) >= 5:
                expected = values[i] - _robust_mean_reference(group)
                self.assertFalse(fallback[i])
            else:
                expected = values[i] - session_mean
                self.assertTrue(fallback[i])
            self.assertAlmostEqual(adj[i], expected, places=12)
        sector0 = [values[r] for r in range(6)]
        self.assertGreater(abs(np.mean(sector0) - _robust_mean_reference(sector0)), 0.5)
        ranks = gauss_rank_cross_section(adj, codes, population & np.isfinite(adj))
        self.assertTrue(np.isnan(ranks[17:]).all())
        self.assertAlmostEqual(float(np.nanmax(ranks)), float(norm_ppf_vec(np.array([16.5 / 17]))[0]))
        # A second session is independent of the first.
        both_codes = np.concatenate([codes, np.ones(n, dtype=np.int64)])
        both_vals = np.concatenate([values, values * 3.0 + 1.0])
        both_adj, _ = sector_beta_adjusted(both_vals, both_codes, sectors + sectors, np.concatenate([population] * 2))
        np.testing.assert_array_equal(both_adj[:n], adj)


class BarraResidualTests(unittest.TestCase):
    def _session(self, rng: np.random.Generator, sectors: list[int]) -> dict[str, Any]:
        m = len(sectors)
        beta = rng.uniform(0.5, 1.5, m)
        mcap = np.exp(rng.uniform(np.log(1e9), np.log(1e11), m))
        rvol = rng.uniform(0.01, 0.03, m)
        y = 0.02 * beta - 0.001 * np.log(mcap) + rng.normal(0.0, 0.05, m)
        return {"y": y, "beta": beta, "mcap": mcap, "rvol": rvol, "sectors": sectors}

    def _stack(self, sessions: list[dict[str, Any]]) -> dict[str, np.ndarray]:
        out = {
            key: np.concatenate([np.asarray(s[key], dtype=float) for s in sessions])
            for key in ("y", "beta", "mcap", "rvol")
        }
        out["sectors"] = np.concatenate([np.asarray(s["sectors"]) for s in sessions])
        out["codes"] = np.concatenate([np.full(len(s["y"]), i, dtype=np.int64) for i, s in enumerate(sessions)])
        return out

    def _fit(self, data: dict[str, np.ndarray], y=None, **kwargs: Any):
        return barra_residuals(
            data["y"] if y is None else y,
            data["codes"],
            data["sectors"],
            data["beta"],
            data["mcap"],
            rvol63=data["rvol"],
            population=np.ones(len(data["y"]), dtype=bool),
            **kwargs,
        )

    def test_weighted_orthogonality_invariance_and_isolation(self) -> None:
        rng = np.random.default_rng(8)
        layout = [0] * 25 + [1] * 25 + [2] * 24 + [3] * 3 + [12] * 3
        data = self._stack([self._session(rng, layout), self._session(rng, layout)])
        resid, meta = self._fit(data, winsor_pct=(0.0, 100.0))
        self.assertEqual(meta["sessions_fitted"], 2)
        self.assertTrue(np.isfinite(resid).all())
        sectors = data["sectors"]
        for code in (0, 1):
            rows = data["codes"] == code
            w = np.sqrt(data["mcap"][rows])
            r = resid[rows]
            exposures = [
                (sectors[rows] == 0).astype(float),
                (sectors[rows] == 1).astype(float),
                (sectors[rows] == 2).astype(float),
                np.isin(sectors[rows], [3, 12]).astype(float),
                data["beta"][rows],
                np.log(data["mcap"][rows]),
                np.log(data["rvol"][rows]),
            ]
            for v in exposures:
                scale = float(np.sum(np.abs(w * v * r)))
                self.assertLess(abs(float(np.sum(w * v * r))), 1e-10 * scale)
        # A session constant (benchmark leg) never changes the residual, even with
        # default winsorizing; a beta-linear term does once beta is not clipped.
        shift = np.where(data["codes"] == 0, 0.013, -0.021)
        plain, _ = self._fit(data)
        shifted, _ = self._fit(data, y=data["y"] + shift)
        np.testing.assert_allclose(shifted, plain, rtol=0, atol=1e-10)
        beta_adj = data["y"] + shift * (1.0 - data["beta"])
        linear, _ = self._fit(data, y=beta_adj, winsor_pct=(0.0, 100.0))
        np.testing.assert_allclose(linear, resid, rtol=0, atol=1e-10)
        other = data["y"].copy()
        other[data["codes"] == 1] += rng.normal(0, 1.0, int((data["codes"] == 1).sum()))
        moved, _ = self._fit(data, y=other)
        np.testing.assert_array_equal(moved[data["codes"] == 0], plain[data["codes"] == 0])

    def test_market_cap_bound_single_sector_and_small_sessions(self) -> None:
        rng = np.random.default_rng(12)
        sessions = [
            self._session(rng, [0] * 20 + [1] * 20),
            self._session(rng, [3] * 40),
            self._session(rng, [0] * 20),
        ]
        sessions[0]["mcap"][5] = 1.7e14
        data = self._stack(sessions)
        resid, meta = self._fit(data)
        first = data["codes"] == 0
        self.assertTrue(np.isfinite(resid[first]).all())
        self.assertEqual(meta["mcap_invalid_rows"], 1)
        # Above the bound a market cap counts as missing: median weight, zero size score.
        missing = {**data, "mcap": data["mcap"].copy()}
        missing["mcap"][5] = np.nan
        np.testing.assert_array_equal(self._fit(missing)[0], resid)
        unbounded, meta_unbounded = self._fit(data, mcap_bound_usd=1e15)
        self.assertEqual(meta_unbounded["mcap_invalid_rows"], 0)
        self.assertFalse(np.allclose(unbounded[first], resid[first]))
        single = data["codes"] == 1
        self.assertTrue(np.isfinite(resid[single]).all())
        exact, _ = self._fit(data, winsor_pct=(0.0, 100.0))
        w = np.sqrt(data["mcap"][single])
        scale = float(np.sum(np.abs(w * exact[single])))
        self.assertLess(abs(float(np.sum(w * exact[single]))), 1e-10 * scale)
        self.assertTrue(np.isnan(resid[data["codes"] == 2]).all())
        self.assertEqual(meta["sessions_skipped"], 1)
        self.assertEqual(meta["sessions_fitted"], 2)
        no_mcap, meta_eq = barra_residuals(
            data["y"],
            data["codes"],
            data["sectors"],
            data["beta"],
            None,
            rvol63=data["rvol"],
            population=np.ones(len(data["y"]), dtype=bool),
        )
        self.assertEqual(meta_eq["sessions_equal_weight"], meta_eq["sessions_total"])
        self.assertTrue(np.isfinite(no_mcap[first]).all())


class ResidualVolatilityTests(unittest.TestCase):
    def test_sector_residuals_and_vols_match_plain_loop_oracle(self) -> None:
        rng = np.random.default_rng(31)
        n_assets, n_sess = 12, 160
        rm = rng.normal(0.0, 0.01, n_sess)
        rm[17] = np.nan
        ret = 1.1 * rm[None, :] + rng.normal(0.0, 0.015, (n_assets, n_sess))
        ret[3, 40:44] = np.nan
        beta = rng.uniform(0.7, 1.3, (n_assets, n_sess))
        sector = np.full((n_assets, n_sess), 12, dtype=np.int8)
        sector[0:6] = 2
        sector[6:9] = 4  # fewer than five names: market-wide fallback
        member = np.ones((n_assets, n_sess), dtype=bool)
        member[11, :50] = False
        member[5, 90:] = False
        sr = sector_factor_residuals(ret, rm, beta, sector, member)
        expected = _sector_residual_reference(ret, rm, beta, sector, member)
        np.testing.assert_array_equal(np.isnan(sr), np.isnan(expected))
        np.testing.assert_allclose(sr, expected, rtol=1e-12, atol=1e-15)
        # Leave-one-out: an asset's own return never enters its sector mean.
        bumped = ret.copy()
        bumped[1, 70] += 0.5
        sr_b = sector_factor_residuals(bumped, rm, beta, sector, member)
        self.assertAlmostEqual(sr_b[1, 70], sr[1, 70], places=14)
        self.assertNotEqual(sr_b[2, 70], sr[2, 70])
        self.assertNotEqual(sr_b[7, 70], sr[7, 70])

        rows_a = np.array([0, 3, 5, 7, 10, 11, 2, 2], dtype=np.int64)
        rows_s = np.array([70, 80, 100, 120, 64, 30, 150, 140], dtype=np.int64)
        beta_row = rng.uniform(0.8, 1.2, len(rows_a))
        beta_row[6] = np.nan
        found = residual_vol_labels(
            ret,
            rm,
            None,
            sr,
            asset_idx=rows_a,
            session_idx=rows_s,
            beta_row=beta_row,
            horizons=(5, 21, 63),
            last_idx=n_sess - 1,
        )
        for h in (5, 21, 63):
            for i in range(len(rows_a)):
                ref = _residual_vol_reference(
                    ret,
                    rm,
                    sr,
                    int(rows_a[i]),
                    int(rows_s[i]),
                    b=float(beta_row[i]),
                    h=h,
                    last_idx=n_sess - 1,
                )
                for name, value in ref.items():
                    got = found[name][i]
                    if math.isnan(value):
                        self.assertTrue(math.isnan(got), (name, i))
                    else:
                        self.assertAlmostEqual(got / value, 1.0, places=9, msg=(name, i))
        # Same 63-session trailing window, scaled to each horizon.
        ok = np.isfinite(found["capm_resid_vol_21d"])
        self.assertTrue(ok.any())
        np.testing.assert_allclose(
            found["capm_resid_vol_21d"][ok] / math.sqrt(21),
            found["capm_resid_vol_63d"][ok] / math.sqrt(63),
            rtol=1e-12,
        )
        # Rows whose forward window passes the end are NaN.
        self.assertTrue(np.isnan(found["h21_fwd_capm_resid_vol"][6]))
        self.assertTrue(np.isnan(found["h63_fwd_capm_resid_vol"][3]))


class ResidualLabelViewTests(unittest.TestCase):
    _tmp: ClassVar[tempfile.TemporaryDirectory[str]]
    version: ClassVar[_SyntheticVersion]
    sessions: ClassVar[list[date]]
    ids: ClassVar[list[str]]
    loaded: ClassVar[_LoadedTrainingBundle]

    @classmethod
    def setUpClass(cls) -> None:
        cls._tmp = tempfile.TemporaryDirectory()
        version, sessions, ids = _build_panel_version()
        version._client = SimpleNamespace(cache_dir=Path(cls._tmp.name) / "cache")
        cls.version, cls.sessions, cls.ids = version, sessions, ids
        loaded = load_training_bundle(version, progress=False, recipe_yaml=PANEL_RECIPE)
        anchors = loaded.anchors_df
        position = {aid: i for i, aid in enumerate(ids)}
        mcap = np.array(
            [
                (2e9 + 3e8 * position.get(str(a), 0)) * (1.0 + 0.001 * int(s))
                for a, s in zip(anchors["asset_id"], anchors["session_idx"], strict=True)
            ]
        )
        mcap[anchors["asset_id"].to_numpy() == ids[4]] = 1.7e14
        anchors["market_cap_usd"] = mcap
        cls.loaded = loaded

    @classmethod
    def tearDownClass(cls) -> None:
        cls._tmp.cleanup()

    def test_residual_columns_are_opt_in_masked_and_causal(self) -> None:
        loaded = self.loaded
        as_of = self.sessions[-30]
        base = slice_training_view(loaded, as_of=as_of, pad_to=128)
        self.assertEqual(tuple(base.y.columns), loaded.labels_cols_order)
        self.assertNotIn("residual_labels", base.transform_state)
        view = slice_training_view(loaded, as_of=as_of, pad_to=128, residual_horizons=(21, 63))
        pd.testing.assert_frame_equal(view.y[list(base.y.columns)], base.y)
        again = slice_training_view(loaded, as_of=as_of, pad_to=128)
        pd.testing.assert_frame_equal(again.y, base.y)
        self.assertEqual(again.transform_state, base.transform_state)
        state = view.transform_state["residual_labels"]
        self.assertEqual(state["version"], "residual-labels-v1")
        self.assertEqual(state["horizons"], [21, 63])
        self.assertEqual(state["weights"], "sqrt_market_cap")
        self.assertGreater(state["mcap_invalid_rows"], 0)
        self.assertGreater(state["sector_fallback_rows"], 0)
        self.assertIn("limitations", state)
        self.assertEqual(set(np.unique(loaded.ind_ff12)) - {12}, {5, 7, 9, 10})

        si = view.anchors["session_idx"].to_numpy()
        max_s_idx = view.transform_state["max_session_idx"]
        for h in (21, 63):
            fwd, trail = residual_label_columns(h)
            for col in (*fwd, *trail):
                self.assertIn(col, view.y.columns)
                self.assertEqual(view.y[col].dtype, np.float32)
            immature = si + h > max_s_idx
            self.assertTrue(immature.any())
            for col in fwd:
                self.assertTrue(view.y.loc[immature, col].isna().all(), col)
            self.assertTrue(np.isfinite(view.y.loc[immature, trail[0]]).any())
            mature = (
                ~immature
                & view.y[f"trainable_{h}d"].to_numpy(bool)
                & np.isfinite(view.y["welch_beta_252d"].to_numpy(float))
            )
            self.assertTrue(mature.any())
            for col in fwd:
                self.assertTrue(np.isfinite(view.y.loc[mature, col]).all(), col)
            capm = view.y[f"h{h}_fwd_capm_resid_vol"].to_numpy(float) / math.sqrt(h)
            rvol = view.y[f"h{h}_fwd_rvol"].to_numpy(float)
            both = np.isfinite(capm) & np.isfinite(rvol)
            self.assertTrue(both.any())
            self.assertLess(float(np.max(np.abs(capm[both] / rvol[both] - 1.0))), 1e-3)
            sector_vol = view.y[f"h{h}_fwd_sector_resid_vol"].to_numpy(float)
            fin = np.isfinite(sector_vol) & np.isfinite(capm)
            self.assertLess(float(np.median(sector_vol[fin] / math.sqrt(h) / capm[fin])), 1.0)

        # Corrupting prices, labels and anchors after as_of leaves every derived value
        # visible at as_of unchanged.
        rng = np.random.default_rng(99)
        data = np.array(loaded.price_store.data, copy=True)
        data[:, max_s_idx + 1 :, :] = rng.normal(size=data[:, max_s_idx + 1 :].shape)
        labels = {k: np.array(v, copy=True) for k, v in loaded.labels_cols_np.items()}
        si_all = loaded.session_idx
        for h in (21, 63):
            late = si_all + h > max_s_idx
            for col in (f"forward_excess_return_{h}d", f"h{h}_beta_adj_return"):
                labels[col][late] = rng.normal(size=int(late.sum())).astype(np.float32)
            labels[f"trainable_{h}d"][late] = True
        anchors = loaded.anchors_df.copy()
        after = si_all > max_s_idx
        anchors.loc[after, "market_cap_usd"] = rng.uniform(1e9, 1e12, int(after.sum()))
        corrupted = dataclasses.replace(
            loaded,
            anchors_df=anchors,
            labels_cols_np=labels,
            price_store=PriceStore(
                data,
                assets=loaded.price_store.assets,
                sessions=loaded.price_store.sessions,
                benchmark_idx=loaded.price_store.benchmark_idx,
            ),
            derived_labels_np={},
            derived_label_meta={},
            sparse_fit_cache={},
        )
        other = slice_training_view(corrupted, as_of=as_of, pad_to=128, residual_horizons=(63, 21))
        for h in (21, 63):
            fwd, trail = residual_label_columns(h)
            for col in (*fwd, *trail):
                np.testing.assert_array_equal(other.y[col].to_numpy(), view.y[col].to_numpy(), err_msg=col)

        with self.assertRaisesRegex(ValueError, "RESIDUAL_HORIZON_UNAVAILABLE"):
            slice_training_view(loaded, as_of=as_of, residual_horizons=(126,))
        with self.assertRaises(ValueError):
            slice_training_view(loaded, as_of=as_of, residual_horizons=(True,))

    def test_causal_mask_folds_and_uniqueness_on_a_view(self) -> None:
        sessions = self.sessions
        view = slice_training_view(self.loaded, as_of=sessions[-1], fit_end=sessions[-60], pad_to=128)
        si = view.anchors["session_idx"].to_numpy()
        train_end = sessions[int(np.unique(si)[-20])]
        te = sessions.index(train_end)
        m21 = view.causal_train_mask(horizon=21, train_end=train_end)
        m63 = view.causal_train_mask(horizon=63, train_end=train_end)
        self.assertTrue(m21.any() and m63.any())
        self.assertFalse(np.array_equal(m21, m63))
        for h, mask in ((21, m21), (63, m63)):
            self.assertTrue(np.all(si[mask] + h + 5 <= te))
            exits = [date.fromisoformat(v) for v in view.y.loc[mask, f"h{h}_exit_session"]]
            self.assertTrue(all(d <= train_end for d in exits))
        trainable = view.y["trainable_63d"].to_numpy(bool)
        straddle = trainable & (si + 21 <= te) & (si + 63 > te)
        self.assertTrue(straddle.any())
        self.assertFalse(m63[straddle].any())
        # The owner's call shape without a calendar agrees on sampled sessions.
        plain = causal_train_mask(view.anchors, view.y, horizon=63, train_end=train_end, embargo_sessions=5)
        np.testing.assert_array_equal(plain, m63)
        exact = causal_train_mask(view.anchors, view.y, horizon=63, train_end=train_end, calendar=sessions)
        np.testing.assert_array_equal(exact, m63)
        np.testing.assert_array_equal(
            research_datasets.training.causal_train_mask(
                view.anchors, view.y, horizon=21, train_end=train_end, calendar=sessions
            ),
            m21,
        )
        with self.assertWarns(UserWarning):
            view.causal_train_mask(horizon=21, train_end=sessions[-10])
        early = slice_training_view(self.loaded, as_of=sessions[-40], pad_to=128)
        with self.assertRaisesRegex(ValueError, "LEAKAGE_GUARD"):
            early.causal_train_mask(horizon=21, train_end=sessions[-1])
        with self.assertRaises(TypeError):
            view.causal_train_mask(horizon=21, train_end=train_end, embargo_sessions=True)
        with self.assertRaises(KeyError):
            causal_train_mask(view.anchors, view.y, horizon=126, train_end=train_end)
        tampered = view.y.copy()
        row = int(np.flatnonzero(m21)[0])
        tampered.loc[row, "h21_exit_session"] = sessions[si[row] + 22].isoformat()
        with self.assertRaisesRegex(ValueError, "EXIT_SESSION_MISMATCH"):
            causal_train_mask(
                view.anchors,
                tampered,
                horizon=21,
                train_end=train_end,
                calendar=sessions,
            )

        folds = view.staggered_folds(horizon=63, rows=m63)
        self.assertEqual(len(folds), 13)
        seen = np.concatenate(folds)
        self.assertEqual(len(seen), len(set(seen.tolist())))
        self.assertTrue(set(seen.tolist()) <= set(np.flatnonzero(m63).tolist()))
        for fold in folds:
            positions = np.unique(si[fold])
            self.assertTrue(np.all(np.diff(positions) >= 63))

        weights = view.label_uniqueness_weights(horizon=21)
        eligible = view.y["trainable_21d"].to_numpy(bool)
        self.assertTrue(np.all(weights[~eligible] == 0.0))
        self.assertTrue(np.all((weights[eligible] > 0.0) & (weights[eligible] <= 1.0)))
        # Weekly anchors with 21-session labels overlap about four deep.
        self.assertTrue(0.2 < float(np.median(weights[eligible])) < 0.27)

        # With train_end only the causal training rows count, so flipping the validity of
        # a label that ends after train_end never moves a training weight.
        w_fit = view.label_uniqueness_weights(horizon=21, train_end=train_end)
        np.testing.assert_array_equal(w_fit[~m21], 0.0)
        self.assertTrue(np.all(w_fit[m21] > 0.0))
        np.testing.assert_allclose(
            w_fit,
            label_uniqueness_weights(view.anchors, view.y, horizon=21, rows=m21),
        )
        ai = view.anchors["asset_idx"].to_numpy()
        after = np.flatnonzero(view.y["trainable_21d"].to_numpy(bool) & ~m21 & (si < te) & (si + 21 > te))
        self.assertTrue(len(after))
        flipped = dataclasses.replace(view, y=view.y.copy())
        flipped.y.iloc[after, flipped.y.columns.get_loc("trainable_21d")] = False
        np.testing.assert_array_equal(flipped.label_uniqueness_weights(horizon=21, train_end=train_end), w_fit)
        same_asset = np.isin(ai, ai[after]) & m21
        self.assertFalse(
            np.array_equal(
                flipped.label_uniqueness_weights(horizon=21)[same_asset],
                weights[same_asset],
            )
        )
        np.testing.assert_array_equal(
            view.label_uniqueness_weights(horizon=21, train_end=train_end, rows=np.flatnonzero(m21)[:3])[
                np.flatnonzero(m21)[3:]
            ],
            0.0,
        )
        with self.assertWarns(UserWarning):
            view.label_uniqueness_weights(horizon=21, train_end=sessions[-10])
        with self.assertRaisesRegex(ValueError, "LEAKAGE_GUARD"):
            early.label_uniqueness_weights(horizon=21, train_end=sessions[-1])

    def test_next_session_append_matches_cold_rebuild_and_keeps_bundle_bytes(
        self,
    ) -> None:
        version, sessions, _ = _build_panel_version()
        cutoff, following = sessions[-1], date(2024, 9, 3)
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            version._client = SimpleNamespace(cache_dir=root / "cache")
            bundle_dir = root / "frozen-bundle"
            metadata = build_server_training_bundle(
                version, bundle_dir, recipe_yaml=PANEL_RECIPE, cache_dir=root / "sc"
            )
            frozen_bytes = {p.name: p.read_bytes() for p in bundle_dir.iterdir()}

            def artifact(item, **kwargs):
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
            version.recipe_yaml = lambda: PANEL_RECIPE
            version._client = SimpleNamespace(
                cache_dir=root / "client-cache",
                quiet=True,
                _artifact=artifact,
                _artifact_cached=lambda _: True,
            )
            version._training_bundle_cache = {}
            version._df_cache = {}
            historical = research_datasets.Dataset.training(
                version,
                as_of=cutoff,
                pad_to=128,
                progress=False,
                residual_horizons=(21,),
            )
            forecast = research_datasets.Dataset.training(
                version,
                as_of=cutoff,
                pad_to=128,
                next_session=following,
                progress=False,
                residual_horizons=[21],
            )
            fwd, trail = residual_label_columns(21)
            cols = [*fwd, *trail]
            n_hist = len(historical.y)
            self.assertGreater(len(forecast.y), n_hist)
            pd.testing.assert_frame_equal(forecast.y[cols].iloc[:n_hist], historical.y[cols])
            tail = forecast.anchors["signal_session"] == cutoff
            self.assertTrue(forecast.y.loc[tail, fwd].isna().all().all())
            self.assertTrue(np.isfinite(forecast.y.loc[tail, trail[0]]).all())

            cold_version, _, _ = _build_panel_version()
            cold_version._client = SimpleNamespace(cache_dir=root / "cold-cache")
            cold = load_training_bundle(
                cold_version,
                progress=False,
                recipe_yaml=PANEL_RECIPE,
                next_session=following,
            )
            cold_view = slice_training_view(cold, as_of=cutoff, pad_to=128, residual_horizons=(21,))
            self.assertEqual(len(cold_view.y), len(forecast.y))
            pd.testing.assert_frame_equal(cold_view.y[cols], forecast.y[cols])
            self.assertEqual({p.name: p.read_bytes() for p in bundle_dir.iterdir()}, frozen_bytes)


class StaggeredFoldTests(unittest.TestCase):
    def test_weekly_partition_and_strict_holiday_gaps(self) -> None:
        weekly = list(range(0, 130, 5))
        folds = staggered_non_overlapping_folds(weekly, horizon_weeks=5)
        self.assertEqual(len(folds), 5)
        merged = np.sort(np.concatenate(folds))
        np.testing.assert_array_equal(merged, np.arange(26))
        for k, fold in enumerate(folds):
            np.testing.assert_array_equal(fold, np.arange(k, 26, 5))

        calendar = _sessions_between(date(2023, 1, 3), date(2025, 6, 30))
        week_ends = [
            d
            for i, d in enumerate(calendar)
            if i + 1 == len(calendar) or calendar[i + 1].isocalendar()[:2] != d.isocalendar()[:2]
        ]
        position = {d: i for i, d in enumerate(calendar)}
        loose = staggered_non_overlapping_folds(week_ends, horizon_weeks=13)
        gaps = [
            position[week_ends[b]] - position[week_ends[a]]
            for fold in loose
            for a, b in itertools.pairwise(fold.tolist())
        ]
        self.assertLess(min(gaps), 63)
        strict = staggered_non_overlapping_folds(week_ends, horizon_weeks=13, horizon_sessions=63, calendar=calendar)
        dropped = sum(len(f) for f in loose) - sum(len(f) for f in strict)
        self.assertGreater(dropped, 0)
        for fold in strict:
            positions = [position[week_ends[i]] for i in fold]
            self.assertTrue(all(b - a >= 63 for a, b in itertools.pairwise(positions)))
        kept = np.concatenate(strict)
        self.assertEqual(len(kept), len(set(kept.tolist())))
        with self.assertRaises(TypeError):
            staggered_non_overlapping_folds(weekly, horizon_weeks=True)
        with self.assertRaises(ValueError):
            staggered_non_overlapping_folds(weekly, horizon_weeks=0)


class UniquenessWeightTests(unittest.TestCase):
    def _frames(
        self,
        rows: list[tuple[int, int]],
        horizon: int,
        eligible: list[bool] | None = None,
    ) -> tuple[pd.DataFrame, pd.DataFrame]:
        anchors = pd.DataFrame(
            {
                "asset_idx": [a for a, _ in rows],
                "session_idx": [s for _, s in rows],
                "in_universe": True,
                "is_benchmark": False,
            }
        )
        labels = pd.DataFrame(
            {
                f"h{horizon}_exit_session": ["2024-01-02"] * len(rows),
                f"trainable_{horizon}d": eligible or [True] * len(rows),
            }
        )
        return anchors, labels

    def test_average_uniqueness_per_asset(self) -> None:
        rows = [(0, s) for s in range(0, 50, 5)]
        anchors, labels = self._frames(rows, 5)
        np.testing.assert_allclose(label_uniqueness_weights(anchors, labels, horizon=5), np.ones(10))
        anchors, labels = self._frames(rows, 10)
        weights = label_uniqueness_weights(anchors, labels, horizon=10)
        np.testing.assert_allclose(weights[1:-1], 0.5)
        self.assertAlmostEqual(weights[0], 0.75)
        self.assertAlmostEqual(weights[-1], 0.75)

        anchors, labels = self._frames(rows, 10, [True] * 5 + [False] + [True] * 4)
        weights = label_uniqueness_weights(anchors, labels, horizon=10)
        self.assertEqual(weights[5], 0.0)
        self.assertAlmostEqual(weights[4], 0.75)
        self.assertAlmostEqual(weights[6], 0.75)
        self.assertAlmostEqual(weights[3], 0.5)

        two = rows + [(1, s) for s in range(0, 50, 5)]
        anchors, labels = self._frames(two, 10)
        weights = label_uniqueness_weights(anchors, labels, horizon=10)
        np.testing.assert_allclose(weights[:10], weights[10:])
        np.testing.assert_allclose(weights[1:9], 0.5)
        labels.loc[3, "h10_exit_session"] = ""
        self.assertEqual(label_uniqueness_weights(anchors, labels, horizon=10)[3], 0.0)

    def test_training_rows_ignore_label_validity_known_after_train_end(self) -> None:
        h = 21
        cal = [date(2020, 1, 1) + timedelta(days=i) for i in range(200)]
        s = np.arange(0, 120, 5)
        anchors = pd.DataFrame(
            {
                "asset_idx": 0,
                "session_idx": s,
                "signal_session": [cal[i] for i in s],
                "in_universe": True,
                "is_benchmark": False,
            }
        )
        labels = pd.DataFrame(
            {
                f"h{h}_exit_session": [cal[i + h].isoformat() for i in s],
                f"trainable_{h}d": True,
            }
        )
        train_end = cal[60]
        mask = causal_train_mask(anchors, labels, horizon=h, train_end=train_end, calendar=cal)
        self.assertEqual(s[mask].tolist(), [0, 5, 10, 15, 20, 25, 30])
        # Only the row signalled at 45 (label ends at 66 > train_end) turns untrainable.
        late = labels.copy()
        late.loc[s == 45, f"trainable_{h}d"] = False
        whole = label_uniqueness_weights(anchors, labels, horizon=h)
        whole_late = label_uniqueness_weights(anchors, late, horizon=h)
        # Over every view row the training weights move (the documented default) ...
        self.assertFalse(np.array_equal(whole[mask], whole_late[mask]))
        # ... restricted to the training rows they cannot.
        for rows in (mask, np.flatnonzero(mask)):
            restricted = label_uniqueness_weights(anchors, labels, horizon=h, rows=rows)
            restricted_late = label_uniqueness_weights(anchors, late, horizon=h, rows=rows)
            np.testing.assert_array_equal(restricted, restricted_late)
            self.assertTrue(np.all(restricted[~mask] == 0.0))
            self.assertTrue(np.all(restricted[mask] > 0.0))
            np.testing.assert_allclose(
                restricted[mask],
                label_uniqueness_weights(anchors[mask], labels[mask], horizon=h),
            )
        with self.assertRaisesRegex(ValueError, "rows mask"):
            label_uniqueness_weights(anchors, labels, horizon=h, rows=mask[:-1])
        with self.assertRaisesRegex(ValueError, "out of range"):
            label_uniqueness_weights(anchors, labels, horizon=h, rows=[len(s)])


class VersionAndExportTests(unittest.TestCase):
    def test_version_and_public_names(self) -> None:
        self.assertEqual(research_datasets.__version__, "2.11.1")
        for name in (
            "DailyReturnsPanel",
            "daily_returns_panel",
            "yang_zhang_volatility",
            "causal_train_mask",
            "staggered_non_overlapping_folds",
            "label_uniqueness_weights",
            "attach_residual_labels",
            "residual_label_columns",
            "RESIDUAL_LABEL_VERSION",
            "RESIDUAL_FORWARD_SUFFIXES",
            "MCAP_BOUND_USD",
        ):
            self.assertIn(name, research_datasets.__all__)
            self.assertTrue(hasattr(research_datasets, name))
        for name in (
            "causal_train_mask",
            "staggered_non_overlapping_folds",
            "label_uniqueness_weights",
        ):
            self.assertIs(
                getattr(research_datasets.training, name),
                getattr(research_datasets, name),
            )
        self.assertEqual(research_datasets.MCAP_BOUND_USD, 2e13)
        self.assertEqual(len(RESIDUAL_FORWARD_SUFFIXES), 6)
        self.assertFalse(
            any(col.startswith("resid_vol_") for h in (21, 63, 126) for col in sum(residual_label_columns(h), ()))
        )
        self.assertIsInstance(_LoadedTrainingBundle.__dataclass_fields__, dict)
        with warnings.catch_warnings():
            warnings.simplefilter("error")
            research_datasets.residual_label_columns(126)


class ProspectiveTailCacheTests(unittest.TestCase):
    def test_preserve_columns_aligns_single_day_tail_with_all_nan_sparse_column(self) -> None:
        from research_datasets.training import build_tier1_features

        anchors = pd.DataFrame(
            {
                "signal_session": [date(2024, 9, 2), date(2024, 9, 2)],
                "in_universe": [True, True],
                "is_benchmark": [False, False],
            }
        )
        raw_tail = pd.DataFrame(
            {
                "ret_1d": [0.01, -0.02],
                "earn_sue_age_days": [np.nan, np.nan],
                "si_pct_shares": [np.nan, np.nan],
                "unexpected_new_col": [1.0, 2.0],
            }
        )
        aligned, _ = build_tier1_features(
            raw_tail,
            anchors,
            preserve_columns=("ret_1d", "earn_sue_age_days", "si_pct_shares", "ind_ff12_code"),
        )
        self.assertEqual(set(aligned.columns), {"ret_1d", "earn_sue_age_days", "si_pct_shares", "ind_ff12_code"})
        self.assertTrue(aligned["earn_sue_age_days"].isna().all())
        self.assertEqual(aligned["si_pct_shares"].tolist(), [0.0, 0.0])

    def test_final_macro_clock_matches_direct_client_and_server_reads(self) -> None:
        from unittest.mock import patch

        from research_datasets import training as rd_training

        cutoff, following = date(2024, 9, 6), date(2024, 9, 9)
        version, sessions, _ = _build_panel_version(start=date(2023, 10, 2), end=cutoff)
        rich = _build_rich_synthetic_version(sessions=sessions)
        reference = rich._families["reference_series"]
        reference = reference.loc[reference["date"] <= cutoff.isoformat()].copy()
        for series, initial, close in (("DGS10", 4.0, 3.5), ("BAA10Y", 2.0, 2.2), ("VIXCLS", 20.0, 21.0)):
            mask = reference["series_id"] == series
            reference.loc[mask, "value"] = initial + 0.025 * np.sin(np.arange(mask.sum()))
            last = mask & (reference["date"] == cutoff.isoformat())
            reference.loc[last, "value"] = close
            reference.loc[last, ["available_at", "observed_at"]] = "2024-09-06T16:15:00-04:00"
        # A correction just after the Monday decision must not replace Friday's observation.
        future = reference.loc[(reference["date"] == cutoff.isoformat()) & (reference["series_id"] == "DGS10")].copy()
        future["value"] = 99.0
        future["observation_sequence"] = 2
        future[["available_at", "observed_at"]] = "2024-09-09T06:00:01-04:00"
        facts = rich._families["fundamentals"]
        asset = facts.loc[facts["tag"] == "Assets"].iloc[0].to_dict()
        balances = [
            {**asset, "fact_id": f"{i}-{tag}", "cik": row["cik"], "tag": tag, "metric": tag, "value": str(value)}
            for i, row in enumerate(version._universe[1:])
            for tag, value in (
                ("Assets", 1_000_000_000),
                ("CashAndCashEquivalentsAtCarryingValue", 10_000_000 * (i + 1)),
            )
        ]
        version._families["fundamentals"] = pd.DataFrame(balances)
        version._families["reference_series"] = pd.concat([reference, future], ignore_index=True)
        for key in ("fundamentals", "reference_series"):
            version.manifest["data_families"][key] = {"schema_version": 1, "rows": len(version._families[key])}
        recipe = {
            **PANEL_RECIPE,
            "feature_groups": {
                "price_momentum_reversal": {"enabled": True, "windows": [1, 5]},
                "macro_regime": {"enabled": True},
                "stock_macro_interactions": {"enabled": True},
            },
        }
        live: dict[str, Any] = {"next_session": following, "include_final_session": True}
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            version._client = SimpleNamespace(cache_dir=root / "direct")
            direct = load_training_bundle(version, recipe_yaml=recipe, progress=False, **live)
            expected = slice_training_view(direct, as_of=cutoff, exclude_macro_from_X=False)
            direct.macro_store.save(root / "roundtrip")
            self.assertEqual(MacroStore.load(root / "roundtrip").next_session, following)
            self.assertEqual(int((expected.anchors["signal_session"] == cutoff).sum()), 36)
            for col, value in (("raw_dgs10", 3.5), ("raw_baa10y", 2.2), ("raw_vixcls", 21.0)):
                self.assertAlmostEqual(
                    float(direct.macro_store.data[-1, direct.macro_store.columns.index(col)]), value, places=6
                )
            self.assertTrue(
                np.isnan(direct.macro_store.data[-1, direct.macro_store.columns.index("crypto_weekend_gap_btc")])
            )
            plain = root / "plain"
            for server in (False, True):
                directory = root / "server" if server else plain
                version.manifest.pop("research_recipe", None)
                version._client = SimpleNamespace(cache_dir=directory / "cache")
                metadata = build_server_training_bundle(
                    version,
                    directory,
                    recipe_yaml=recipe,
                    cache_dir=directory / "stores",
                    prospective_next_session=following if server else None,
                )
                if server:
                    for path in plain.iterdir():
                        if path.is_file() and path.name != "bundle.json":
                            self.assertEqual(path.read_bytes(), (directory / path.name).read_bytes())

                def artifact(item: dict[str, Any], folder: Path = directory, **_kwargs: Any) -> Path:
                    return folder / str(item["key"]).rsplit("/", 1)[-1]

                version.manifest["research_recipe"] = {
                    "training_bundle": {
                        **metadata,
                        "bundle_json": {"key": "training/bundle.json", **metadata["bundle_json"]},
                    }
                }
                version.recipe_yaml = lambda: recipe
                version._client = SimpleNamespace(
                    cache_dir=directory / "client", quiet=True, _artifact=artifact, _artifact_cached=lambda _: True
                )
                version._training_bundle_cache = {}
                version._df_cache = {}
                for warm in (False, True):
                    with self.subTest(server=server, warm=warm):
                        version._training_bundle_cache = {}
                        if warm:
                            research_datasets.Dataset.training(version, as_of=cutoff, progress=False)
                        history = version._training_bundle_cache.get("__default__")
                        before = history.macro_store.data.tobytes() if history else None
                        with (
                            patch.object(rd_training, "materialize", wraps=rd_training.materialize) as calls,
                            patch.object(
                                rd_training,
                                "_append_final_anchor_to_loaded",
                                wraps=rd_training._append_final_anchor_to_loaded,
                            ) as append,
                        ):
                            view = research_datasets.Dataset.training(
                                version,
                                as_of=cutoff,
                                progress=False,
                                require_server_bundle=server,
                                exclude_macro_from_X=False,
                                **live,
                            )
                        self.assertEqual(append.call_count, int(warm))
                        if server:
                            calls.assert_not_called()
                        if history:
                            self.assertEqual(history.macro_store.data.tobytes(), before)
                        pd.testing.assert_frame_equal(view.X, expected.X, check_exact=True)
                        pd.testing.assert_frame_equal(view.macro_state, expected.macro_state, check_exact=True)
                        self.assertEqual(view.macro_store.next_session, following)
                        self.assertEqual(view.macro_store.data.tobytes(), direct.macro_store.data.tobytes())
                if server:
                    # An old tail cannot prove which macro row its interactions used.
                    legacy = json.loads((directory / "bundle.json").read_text())
                    del legacy["prospective_tail"]["macro_row"]
                    version._training_bundle_cache = {}
                    with (
                        patch.object(rd_training, "_read_bundle_meta", return_value=(legacy, "training")),
                        self.assertRaisesRegex(research_datasets.DatasetError, "TRAINING_BUNDLE_REQUIRED"),
                    ):
                        load_training_bundle(version, require_server_bundle=True, progress=False, **live)

    def test_server_prospective_tail_loads_with_zero_materialize_and_matches_cold_rebuild(self) -> None:
        from unittest.mock import patch

        from research_datasets import training as rd_training
        from research_datasets.training_tail import REQUIRE_SERVER_BUNDLE_ENV

        version, sessions, _ = _build_panel_version()
        cutoff, following = sessions[-1], date(2024, 9, 3)
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            plain_dir = root / "plain-bundle"
            tail_dir = root / "tail-bundle"
            version._client = SimpleNamespace(cache_dir=root / "cache-plain")
            build_server_training_bundle(version, plain_dir, recipe_yaml=PANEL_RECIPE, cache_dir=root / "sc1")
            plain_bytes = {p.name: p.read_bytes() for p in plain_dir.iterdir() if p.name != "bundle.json"}

            version._client = SimpleNamespace(cache_dir=root / "cache-tail")
            metadata = build_server_training_bundle(
                version,
                tail_dir,
                recipe_yaml=PANEL_RECIPE,
                cache_dir=root / "sc2",
                prospective_next_session=following,
            )
            self.assertIn("prospective_tail", metadata)
            self.assertEqual(metadata["prospective_tail"]["signal_session"], cutoff.isoformat())
            self.assertEqual(metadata["prospective_tail"]["next_session"], following.isoformat())
            for name, body in plain_bytes.items():
                self.assertEqual((tail_dir / name).read_bytes(), body)

            def artifact(item: dict[str, Any], **kwargs: Any) -> Path:
                del kwargs
                return tail_dir / str(item["key"]).rsplit("/", 1)[-1]

            version.manifest["research_recipe"] = {
                "training_bundle": {
                    **metadata,
                    "bundle_json": {"key": "training/bundle.json", **metadata["bundle_json"]},
                }
            }
            version.recipe_yaml = lambda: PANEL_RECIPE
            version._client = SimpleNamespace(
                cache_dir=root / "client-cache",
                quiet=True,
                _artifact=artifact,
                _artifact_cached=lambda _: True,
            )
            version._training_bundle_cache = {}
            version._df_cache = {}

            def forbid_materialize(*_args: Any, **_kwargs: Any) -> Any:
                raise AssertionError("materialize() must never be called when server prospective_tail exists")

            with (
                patch.dict("os.environ", {REQUIRE_SERVER_BUNDLE_ENV: "1"}),
                patch.object(rd_training, "materialize", side_effect=forbid_materialize),
            ):
                # Cold RAM cache path (direct server bundle + server prospective_tail load).
                direct_view = research_datasets.Dataset.training(
                    version,
                    as_of=cutoff,
                    pad_to=128,
                    next_session=following,
                    include_final_session=True,
                    progress=False,
                    residual_horizons=(21,),
                )
                # Warm cached-base path (load historical default first, then append server prospective_tail).
                version._training_bundle_cache = {}
                research_datasets.Dataset.training(version, as_of=cutoff, pad_to=128, progress=False)
                warm_view = research_datasets.Dataset.training(
                    version,
                    as_of=cutoff,
                    pad_to=128,
                    next_session=following,
                    include_final_session=True,
                    progress=False,
                    residual_horizons=(21,),
                )

            cold_version, _, _ = _build_panel_version()
            cold_version._client = SimpleNamespace(cache_dir=root / "cold-cache")
            cold_bundle = load_training_bundle(
                cold_version,
                progress=False,
                recipe_yaml=PANEL_RECIPE,
                next_session=following,
                include_final_session=True,
            )
            cold_view = slice_training_view(cold_bundle, as_of=cutoff, pad_to=128, residual_horizons=(21,))
            for view in (direct_view, warm_view):
                pd.testing.assert_frame_equal(
                    view.anchors.drop(columns="row_id"),
                    cold_view.anchors.drop(columns="row_id"),
                )
                pd.testing.assert_frame_equal(view.X, cold_view.X)
                pd.testing.assert_frame_equal(view.y, cold_view.y)

    def test_require_server_bundle_forbids_cold_and_tail_recompute(self) -> None:
        from unittest.mock import patch

        from research_datasets import training as rd_training
        from research_datasets.client import DatasetError
        from research_datasets.training_tail import REQUIRE_SERVER_BUNDLE_ENV

        version, sessions, _ = _build_panel_version()
        cutoff, following = sessions[-1], date(2024, 9, 3)
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            version._client = SimpleNamespace(cache_dir=root / "no-bundle", quiet=True)
            version._training_bundle_cache = {}
            with (
                patch.dict("os.environ", {REQUIRE_SERVER_BUNDLE_ENV: "1"}),
                patch.object(rd_training, "materialize", side_effect=AssertionError("must not materialize")),
                self.assertRaises(DatasetError) as no_bundle_err,
            ):
                research_datasets.Dataset.training(version, as_of=cutoff, progress=False)
            self.assertEqual(no_bundle_err.exception.reason, "TRAINING_BUNDLE_REQUIRED")

            # Server bundle WITHOUT prospective_tail must also refuse tail materialize when strict.
            bundle_dir = root / "legacy-bundle"
            metadata = build_server_training_bundle(
                version, bundle_dir, recipe_yaml=PANEL_RECIPE, cache_dir=root / "sc"
            )
            version.manifest["research_recipe"] = {
                "training_bundle": {
                    **metadata,
                    "bundle_json": {"key": "training/bundle.json", **metadata["bundle_json"]},
                }
            }
            version.recipe_yaml = lambda: PANEL_RECIPE
            version._client = SimpleNamespace(
                cache_dir=root / "client-cache",
                quiet=True,
                _artifact=lambda item, **_: bundle_dir / str(item["key"]).rsplit("/", 1)[-1],
                _artifact_cached=lambda _: True,
            )
            version._training_bundle_cache = {}
            with (
                patch.object(rd_training, "materialize", side_effect=AssertionError("must not materialize")),
                self.assertRaises(DatasetError) as missing_tail_err,
            ):
                research_datasets.Dataset.training(
                    version,
                    as_of=cutoff,
                    next_session=following,
                    include_final_session=True,
                    progress=False,
                    require_server_bundle=True,
                )
            self.assertEqual(missing_tail_err.exception.reason, "TRAINING_BUNDLE_REQUIRED")

    def test_mismatched_tail_raises_instead_of_silently_falling_back_to_cold_materialize(self) -> None:
        from unittest.mock import patch

        from research_datasets import training as rd_training
        from research_datasets.client import DatasetError

        version, sessions, _ = _build_panel_version()
        cutoff, following = sessions[-1], date(2024, 9, 3)
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            bundle_dir = root / "legacy-bundle"
            version._client = SimpleNamespace(cache_dir=root / "sc-client")
            metadata = build_server_training_bundle(
                version, bundle_dir, recipe_yaml=PANEL_RECIPE, cache_dir=root / "sc"
            )
            version.manifest["research_recipe"] = {
                "training_bundle": {
                    **metadata,
                    "bundle_json": {"key": "training/bundle.json", **metadata["bundle_json"]},
                }
            }
            version.recipe_yaml = lambda: PANEL_RECIPE
            version._client = SimpleNamespace(
                cache_dir=root / "client-cache",
                quiet=True,
                _artifact=lambda item, **_: bundle_dir / str(item["key"]).rsplit("/", 1)[-1],
                _artifact_cached=lambda _: True,
            )
            version._training_bundle_cache = {}

            def broken_tail(
                *_args: Any, **_kwargs: Any
            ) -> tuple[pd.DataFrame, pd.DataFrame, pd.DataFrame, dict[str, np.ndarray], MacroStore]:
                return (
                    pd.DataFrame({"signal_session": [cutoff]}),
                    pd.DataFrame({"wrong_col": [0.0]}),
                    pd.DataFrame({"signal_session": [cutoff]}),
                    {},
                    _kwargs["macro_store"],
                )

            with (
                patch.object(rd_training, "_materialize_final_anchor_tail", side_effect=broken_tail),
                patch.object(rd_training, "materialize", side_effect=AssertionError("must not cold-fallback")),
                self.assertRaises(DatasetError) as mismatch_err,
            ):
                research_datasets.Dataset.training(
                    version,
                    as_of=cutoff,
                    next_session=following,
                    include_final_session=True,
                    progress=False,
                )
            self.assertEqual(mismatch_err.exception.reason, "TRAINING_BUNDLE_TAIL_MISMATCH")


if __name__ == "__main__":
    unittest.main()
