"""Features and labels read a few securities at a time: the values must not show how many."""

from __future__ import annotations

import tempfile
import unittest
import warnings
from collections.abc import Mapping
from datetime import date
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest import mock

import numpy as np
import pandas as pd

from research_datasets import clocks, labels
from research_datasets.feature_groups import FEATURE_GROUPS, ensure_builtin_groups_loaded
from research_datasets.groups import blocks, signals
from research_datasets.stores import (
    PRICE_CHANNELS,
    PRICE_STORE_DRAFT,
    Anchors,
    PriceStore,
    Stores,
    build_price_store,
)
from tests.test_sdk_v27 import _build_rich_synthetic_version

N_ASSETS, BENCHMARK = 23, 9
SESSIONS = [d.date() for d in pd.bdate_range("2023-01-02", periods=330)]
GROUPS = (
    "price_momentum_reversal",
    "price_vol_beta",
    "price_range_anchor",
    "price_liquidity_shock",
    "macro_sensitivity_crisis",
    "sec_shock_interaction",
    "stock_macro_interactions",
    "peer_spillover",
)
# Stands in for the stores and the context, of which a builder reads only a few fields.
Stub: Any = SimpleNamespace


def _prices(rng: np.random.Generator) -> PriceStore:
    """Random walks with gaps, late listings, invalid bars and a split."""
    ret = rng.normal(0, 0.03, (N_ASSETS, len(SESSIONS)))
    level = 40 * np.exp(np.cumsum(ret, axis=1))
    data = np.repeat(level[:, :, None], len(PRICE_CHANNELS), axis=2).astype(np.float32)
    for i, name in enumerate(PRICE_CHANNELS):
        if name in {"ret_1d", "overnight_ret", "intraday_ret"}:
            data[:, :, i] = ret * (1.0 if name == "ret_1d" else 0.5)
        elif name in {"bar_invalid", "bar_extreme", "tr_suspect"}:
            data[:, :, i] = rng.random(ret.shape) < 0.01
        elif name in {"volume_raw", "trade_count_raw"}:
            data[:, :, i] = rng.integers(1_000, 90_000, ret.shape)
    data[:, :, PRICE_CHANNELS.index("high_raw")] *= 1.02
    data[:, :, PRICE_CHANNELS.index("low_raw")] *= 0.97
    data[:, :, PRICE_CHANNELS.index("split_index")] = 1.0
    data[4, 200:, PRICE_CHANNELS.index("split_index")] = 2.0
    data[3, :170] = np.nan
    data[17, :250] = np.nan
    data[12, 100:140, PRICE_CHANNELS.index("ret_1d")] = np.nan
    return PriceStore(data, assets=[f"a{i}" for i in range(N_ASSETS)], sessions=SESSIONS, benchmark_idx=BENCHMARK)


def _context(benchmark_idx: int = BENCHMARK) -> Any:
    rng = np.random.default_rng(11)
    prices = _prices(rng)
    prices.benchmark_idx = benchmark_idx
    days = np.arange(20, len(SESSIONS), 5)
    asset_idx = np.tile(np.arange(N_ASSETS), len(days))
    session_idx = np.repeat(days, N_ASSETS)
    keep = rng.permutation(len(asset_idx))[: int(0.9 * len(asset_idx))]  # in no order: rows must come back in theirs
    asset_idx, session_idx = asset_idx[keep], session_idx[keep]
    asset_idx[5] = -1  # a security without prices
    frame = pd.DataFrame(
        {
            "asset_id": [f"a{i}" for i in asset_idx],
            "signal_session": [SESSIONS[i] for i in session_idx],
            "asset_idx": asset_idx.astype(np.int32),
            "session_idx": session_idx.astype(np.int32),
            "fund_snap_id": np.full(len(asset_idx), -1, dtype=np.int32),
        },
        index=pd.RangeIndex(100, 100 + len(asset_idx)),
    )
    frame["decision_at"] = pd.to_datetime(frame["signal_session"], utc=True) + pd.Timedelta(hours=23)
    macro_columns = [
        *("raw_dgs10", "raw_dgs2", "raw_baa10y", "raw_dcoilwtico", "raw_dtwexbgs", "raw_vixcls", "raw_vxvcls"),
        *("etf_ret_1d_spy", "etf_ret_1d_qqq", "etf_ret_1d_gld", "etf_ret_1d_iwm", "etf_ret_1d_iwf", "etf_ret_1d_iwd"),
        *("crypto_ret_1d_btc", "crypto_weekend_gap_btc", "etf_size_ret_63d", "etf_rvol_21d_spy"),
    ]
    per_asset = 12
    event_days = rng.integers(0, len(SESSIONS), N_ASSETS * per_asset)
    closes = pd.to_datetime(pd.Series(SESSIONS), utc=True).dt.as_unit("ns").astype("int64").to_numpy()
    events = Stub(
        kinds=["officer_director_change", "bankruptcy", "shelf_registration", "merger_proxy", "other"],
        asset_offsets=np.arange(0, len(event_days) + 1, per_asset),
        source_id=np.zeros(len(event_days), dtype=np.int8),
        available_at_ns=closes[event_days] + 15 * 3_600_000_000_000,
        event_date_ordinals=np.array([d.toordinal() for d in SESSIONS], dtype=np.int32)[event_days],
        kind_code=rng.integers(0, 5, len(event_days)),
    )
    stores = Stores(
        anchors=Anchors(frame, "", prices.assets, tuple(SESSIONS), "public_reconstructed", "weekly"),
        prices=prices,
        fundamentals=Stub(snap_offsets=np.zeros(1, dtype=np.int64)),
        events=events,
        macro=Stub(
            data=np.abs(rng.normal(1, 0.1, (len(SESSIONS), len(macro_columns)))).astype(np.float32),
            columns=macro_columns,
            sessions=SESSIONS,
        ),
    )
    return Stub(
        stores=stores,
        families=frozenset(),
        version=None,
        time_policy="public_reconstructed",
        calendar=clocks.Calendar(SESSIONS),
        samples=frame[["asset_id", "signal_session", "decision_at"]],
        ciks=pd.Series([f"{i // 2:010d}" for i in asset_idx], index=frame.index),
    )


class AssetBlockTests(unittest.TestCase):
    def setUp(self) -> None:
        ensure_builtin_groups_loaded()
        industry = mock.patch.object(
            signals,
            "_industry",
            Stub(
                industry=lambda _v, samples, **_k: pd.DataFrame(
                    {"ff12": [f"I{int(a[1:]) % 3}" if a[1:].isdigit() else "" for a in samples["asset_id"]]}
                )
            ),
        )
        industry.start()
        self.addCleanup(industry.stop)
        warnings.simplefilter("ignore", RuntimeWarning)
        self.addCleanup(warnings.resetwarnings)

    def _features(self, name: str, block: int, benchmark_idx: int = BENCHMARK) -> pd.DataFrame:
        spec = FEATURE_GROUPS[name]
        with mock.patch.object(blocks, "BLOCK_ASSETS", block):
            return spec.builder(_context(benchmark_idx), dict(spec.default_params))

    def test_every_feature_is_the_same_to_the_last_bit(self) -> None:
        for name in GROUPS:
            whole = self._features(name, N_ASSETS)
            self.assertTrue(np.isfinite(whole.to_numpy()).any(axis=0).any(), name)
            for block in (1, 4, 22):
                with self.subTest(group=name, block=block):
                    got = self._features(name, block)
                    self.assertTrue(got.index.equals(whole.index))
                    self.assertEqual(list(got.columns), list(whole.columns))
                    for column in whole.columns:
                        self.assertEqual(got[column].dtype, whole[column].dtype, column)
                        self.assertEqual(got[column].to_numpy().tobytes(), whole[column].to_numpy().tobytes(), column)

    def test_without_a_benchmark_all_securities_stay_together(self) -> None:
        whole = self._features("price_vol_beta", N_ASSETS, benchmark_idx=-1)
        self.assertEqual(self._features("price_vol_beta", 4, benchmark_idx=-1).to_csv(), whole.to_csv())

    def test_a_builder_never_holds_more_than_a_block(self) -> None:
        seen: list[int] = []

        def build(ctx: Any, _params: Mapping[str, Any]) -> pd.DataFrame:
            seen.append(len(ctx.stores.prices.data))
            return pd.DataFrame({"x": ctx.stores.anchors.frame["asset_idx"].to_numpy()})

        with mock.patch.object(blocks, "BLOCK_ASSETS", 4):
            blocks.by_asset_blocks(build)(_context(), {})
        self.assertEqual(seen, [5] * 5 + [4])

    def test_risk_labels_are_the_same_to_the_last_bit(self) -> None:
        for benchmark_idx in (BENCHMARK, -1):
            ctx = _context(benchmark_idx)
            frame = ctx.stores.anchors.frame.assign(is_benchmark=lambda f: f["asset_idx"] == BENCHMARK)
            rng = np.random.default_rng(3)
            base = pd.DataFrame({"signal_session": frame["signal_session"]}, index=frame.index)
            for h in (5, 21):
                base[f"h{h}_asset_return"] = rng.normal(0, 0.05, len(frame))
                base[f"h{h}_benchmark_return"] = rng.normal(0, 0.02, len(frame))
            found = []
            for chunk in (1_000, 1, 4):
                with mock.patch.object(labels, "_CHUNK", chunk):
                    found.append(
                        labels.attach_risk_adjusted_labels(
                            base, frame, ctx.stores.prices, cal=ctx.calendar, horizons=(5, 21), rf_daily=[1e-4] * 300
                        )
                    )
            self.assertTrue(np.isfinite(found[0]["h21_fwd_rvol"]).any())
            self.assertTrue(np.isfinite(found[0]["h21_gauss_rank"]).any())
            for other in found[1:]:
                for column in found[0].columns.drop("signal_session"):
                    self.assertEqual(found[0][column].to_numpy().tobytes(), other[column].to_numpy().tobytes(), column)


class PriceTableFileTests(unittest.TestCase):
    def test_the_file_holds_what_the_table_in_memory_holds(self) -> None:
        sessions = [d.date() for d in pd.bdate_range("2024-01-02", "2024-08-30")]
        version = _build_rich_synthetic_version(sessions=sessions)
        assets = version.universe["asset_id"].astype(str).tolist()
        with tempfile.TemporaryDirectory() as tmp:
            plain, direct = Path(tmp, "plain"), Path(tmp, "direct")
            build_price_store(version, assets, sessions, max_date=date(2024, 8, 1)).save(plain)
            store = build_price_store(version, assets, sessions, max_date=date(2024, 8, 1), directory=direct)
            self.assertIsInstance(store.data, np.memmap)
            self.assertTrue((direct / PRICE_STORE_DRAFT).is_file())
            store.save(direct)
            self.assertEqual(sorted(p.name for p in direct.iterdir()), ["price_store.meta.json", "price_store.npy"])
            for path in plain.iterdir():
                self.assertEqual(path.read_bytes(), (direct / path.name).read_bytes(), path.name)


if __name__ == "__main__":
    unittest.main()
