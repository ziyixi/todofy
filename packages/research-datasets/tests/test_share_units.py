"""Share count unit checks and market value bounds."""

from __future__ import annotations

import unittest
from collections.abc import Mapping
from datetime import date, timedelta
from decimal import Decimal
from typing import Any

import numpy as np
import pandas as pd

from research_datasets import clocks
from research_datasets.fundamentals_derived import (
    IssuerStateMachine,
    PeriodValue,
    _sanitize_unit_scales,
    normalize_facts,
)
from research_datasets.materialize import _anchor_market_caps
from research_datasets.stores import FUND_CHANNELS, PriceStore, build_fund_store
from tests.test_fundamentals_derived import CIK, make_fact

COVER = "shares_outstanding_cover"
BALANCE = "shares_outstanding_bs"
BASIC = "shares_weighted_basic"
DILUTED = "shares_weighted_diluted"
FIRST = date(2025, 3, 31)
SECOND = date(2025, 6, 30)
SMALL = 20_000_000
LARGE = 20_000_000_000
Periods = dict[str, dict[tuple[date | None, date], PeriodValue]]


def add(periods: Periods, name: str, end: date, value: int | str, days: int = 90) -> None:
    start = None if name in (COVER, BALANCE) else end - timedelta(days=days)
    row = PeriodValue("ok", Decimal(value), str(value), 1, start, end, "reported", "ref", name, "", end)
    periods.setdefault(name, {})[start, end] = row


def pair() -> Periods:
    periods: Periods = {}
    add(periods, COVER, FIRST, SMALL)
    add(periods, COVER, SECOND, LARGE)
    return periods


class ShareCountTest(unittest.TestCase):
    def test_two_dates_tie_even_with_four_matching_concepts_on_the_second(self) -> None:
        for extra in ((), (BALANCE, BASIC, DILUTED)):
            periods = pair()
            for name in extra:
                add(periods, name, SECOND, LARGE)
            before = {name: dict(rows) for name, rows in periods.items()}
            _sanitize_unit_scales(periods)
            self.assertEqual(periods, before)

    def test_income_supports_small_or_large_count(self) -> None:
        for end, correct in ((FIRST, SMALL), (SECOND, LARGE)):
            for reverse in (False, True):
                periods = pair()
                add(periods, "net_income", end, -2 * correct)
                add(periods, "eps_diluted", end, -2)
                if reverse:
                    periods = {k: dict(reversed(list(v.items()))) for k, v in reversed(list(periods.items()))}
                protected = periods[COVER][None, end]
                _sanitize_unit_scales(periods)
                self.assertIs(periods[COVER][None, end], protected)
                self.assertEqual([p.decimal_value for p in periods[COVER].values()], [correct, correct])

    def test_later_majority_only_changes_the_new_snapshot(self) -> None:
        rows = [
            make_fact(
                f"count-{i}",
                "EntityCommonStockSharesOutstanding",
                str(count),
                None,
                end,
                taxonomy="dei",
                unit="shares",
                currency="",
                period_kind="instant",
                public_at=at,
            )
            for i, (end, at, count) in enumerate(
                [
                    ("2025-03-31", "2025-05-01T12:00:00Z", SMALL),
                    ("2025-06-30", "2025-08-01T12:00:00Z", LARGE),
                    ("2025-09-30", "2025-11-03T12:00:00Z", SMALL),
                ]
            )
        ]

        def replay(source: list[dict[str, Any]]) -> list[dict[date, Decimal | None]]:
            snapshots = []

            def capture(
                clock: int,
                quarters: Mapping[str, Mapping[tuple[date, int], PeriodValue]],
                periods: Mapping[str, Mapping[tuple[date | None, date], PeriodValue]],
            ) -> None:
                snapshots.append(periods["shares_outstanding"])

            facts, _ = normalize_facts(pd.DataFrame(source), time_policy="public_reconstructed")
            machine = IssuerStateMachine(CIK, target_views=("shares_outstanding_i",), snapshot_callback=capture)
            machine.ingest(facts)
            return [{end: pv.decimal_value for (_, end), pv in values.items()} for values in snapshots]

        history = replay(rows)
        self.assertEqual(history[:2], replay(rows[:2]))
        self.assertEqual(history[0], {FIRST: SMALL})
        self.assertEqual(history[1], {FIRST: SMALL, SECOND: LARGE})
        self.assertEqual(history[2], {FIRST: SMALL, SECOND: SMALL, date(2025, 9, 30): SMALL})

    def test_split_aligns_before_grouping(self) -> None:
        periods: Periods = {}
        add(periods, COVER, FIRST, SMALL)
        add(periods, COVER, SECOND, 10 * SMALL)
        add(periods, DILUTED, SECOND, 10 * SMALL * 1000)
        _sanitize_unit_scales(periods, lambda start, end: 10.0 if start == FIRST and end == SECOND else 1.0)
        self.assertEqual([p.decimal_value for p in periods[COVER].values()], [SMALL, 10 * SMALL])
        self.assertEqual(next(iter(periods[DILUTED].values())).decimal_value, 10 * SMALL)

    def test_shared_end_counts_distinct_concepts_only(self) -> None:
        periods: Periods = {}
        for name in (BALANCE, BASIC, DILUTED):
            add(periods, name, FIRST, SMALL)
        add(periods, COVER, FIRST, LARGE)
        periods["shares_outstanding"] = periods[COVER].copy()
        _sanitize_unit_scales(periods)
        self.assertEqual(periods[COVER][None, FIRST].decimal_value, SMALL)
        self.assertEqual(periods["shares_outstanding"][None, FIRST].decimal_value, SMALL)

    def test_instant_uses_shortest_matching_income_period(self) -> None:
        for count, correct in ((200_000_000_000, 200_000_000), (20_000_000_000_000, SMALL)):
            periods: Periods = {}
            add(periods, COVER, FIRST, count)
            add(periods, "net_income", FIRST, 6_000_000, 364)
            add(periods, "eps_basic", FIRST, 1, 364)
            add(periods, "net_income", FIRST, 2 * correct)
            add(periods, "eps_diluted", FIRST, "0.00001")
            add(periods, "eps_basic", FIRST, 2)
            _sanitize_unit_scales(periods)
            self.assertEqual(periods[COVER][None, FIRST].decimal_value, correct)

    def test_equal_distance_uses_earlier_end_and_median(self) -> None:
        for reverse in (False, True):
            periods: Periods = {}
            for name, n in ((COVER, SMALL), (BALANCE, SMALL * 3), (BASIC, SMALL * 2)):
                add(periods, name, FIRST, n)
            add(periods, COVER, FIRST + timedelta(days=180), SMALL)
            add(periods, COVER, FIRST + timedelta(days=90), LARGE * 3)
            if reverse:
                periods = dict(reversed(list(periods.items())))
            _sanitize_unit_scales(periods)
            self.assertEqual(periods[COVER][None, FIRST + timedelta(days=90)].decimal_value, SMALL * 3)

    def test_no_reference_beyond_window_or_without_evidence(self) -> None:
        for days in (400, 401):
            periods: Periods = {}
            add(periods, COVER, FIRST, SMALL)
            last = FIRST + timedelta(days=days)
            add(periods, COVER, last, SMALL * 1_000_000)
            _sanitize_unit_scales(periods)
            self.assertEqual(periods[COVER][None, last].decimal_value, SMALL if days == 400 else SMALL * 1_000_000)

    def test_market_value_bounds_and_daily_volume(self) -> None:
        cases = [
            # Value, volume, retained.
            (1e6 - 1, 1e6, False),
            (1e6, 1e6, True),
            (49e9, 1e5, True),
            (50e9, 5e6, True),
            (50e9, 4e6, False),
            (50e9, np.nan, True),
            (50e9, 0.0, True),
            (6e12, 20e9, True),
            (2e13, 20e9, True),
            (2.1e13, 20e9, False),
        ]
        n = len(cases)
        cal = clocks.Calendar([FIRST])
        prices = PriceStore(
            np.ones((n, 1, 3)),
            assets=[str(i) for i in range(n)],
            sessions=cal.days,
            channels=("close_raw", "close_adj", "split_index"),
        )
        values = np.full((n, len(FUND_CHANNELS)), np.nan)
        values[:, FUND_CHANNELS.index("shares_outstanding")] = [v for v, _, _ in cases]
        store = build_fund_store(None, [], time_policy="public_reconstructed", cal=cal)
        store.snap_offsets = np.arange(n + 1)
        store.snap_epoch_ns = np.full(n, pd.Timestamp("2025-03-31T12:00:00Z").value)
        store.quarter_values = values
        actual = _anchor_market_caps(
            prices,
            store,
            cal,
            snap_ids=np.arange(n),
            asset_idxs=np.arange(n),
            sess_idxs=np.zeros(n, dtype=int),
            is_bench=np.zeros(n, dtype=bool),
            adv21_usd=np.array([v for _, v, _ in cases]),
        )
        expected = np.array([v if ok else np.nan for v, _, ok in cases], dtype=np.float32)
        np.testing.assert_array_equal(actual, expected)
