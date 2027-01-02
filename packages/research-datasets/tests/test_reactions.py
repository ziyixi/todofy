"""Returns around a publication, from levels small enough to check by hand."""

from __future__ import annotations

import unittest
from datetime import date, timedelta

import numpy as np

from research_datasets import clocks
from research_datasets.clocks import NAT, NEVER
from research_datasets.reactions import PRE_SESSIONS, Reactions, ReactionWindows
from research_datasets.stores import PRICE_CHANNELS, PriceStore

SESSIONS = 30
ASSET, MARKET = 0, 1
CALENDAR = clocks.Calendar([date(2024, 1, 1) + timedelta(days=i) for i in range(SESSIONS)])


def _store(asset: list[float], market: list[float], *, invalid: tuple[int, ...] = ()) -> PriceStore:
    data = np.full((2, SESSIONS, len(PRICE_CHANNELS)), np.nan, dtype=np.float32)
    data[ASSET, :, PRICE_CHANNELS.index("close_adj")] = asset
    data[MARKET, :, PRICE_CHANNELS.index("tr_index")] = market
    data[ASSET, list(invalid), PRICE_CHANNELS.index("bar_invalid")] = 1.0
    return PriceStore(data=data, assets=["a", "m"], sessions=CALENDAR.days, benchmark_idx=MARKET)


class ReactionWindowsTest(unittest.TestCase):
    def setUp(self) -> None:
        # The asset doubles at session 25 and again at 27; the market gains a tenth at 25.
        self.asset = [1.0] * 25 + [2.0] * 2 + [4.0] * 3
        self.market = [10.0] * 25 + [11.0] * 5
        # Published after the close of session 24: 25 is the first to react, 27 the third.
        self.published = int(CALENDAR.closes[24])

    def at(self, prices: PriceStore | None, public_ns: int, **limits: int) -> tuple[float, ...]:
        found = ReactionWindows(prices, CALENDAR, **limits).at(ASSET, [public_ns])
        return tuple(values[0].item() for values in found)

    def test_returns_are_measured_against_the_market(self) -> None:
        before, one, three, ready_one, ready_three = self.at(_store(self.asset, self.market), self.published)
        self.assertEqual(before, 0.0)
        self.assertAlmostEqual(one, 1.0 - 0.1)
        self.assertAlmostEqual(three, 3.0 - 0.1)
        self.assertEqual((ready_one, ready_three), (int(CALENDAR.closes[25]), int(CALENDAR.closes[27])))

    def test_an_invalid_bar_is_stepped_over_on_both_sides(self) -> None:
        self.asset[23] = 0.5
        prices = _store(self.asset, self.market, invalid=(24, 25))
        before, one, _, ready_one, _ = self.at(prices, self.published)
        self.assertAlmostEqual(before, -0.5)
        self.assertAlmostEqual(one, 3.0 - 0.1)
        self.assertEqual(ready_one, int(CALENDAR.closes[26]))

    def test_the_market_itself_is_not_measured_against_itself(self) -> None:
        found = ReactionWindows(_store(self.asset, self.market), CALENDAR).at(MARKET, [self.published])
        self.assertAlmostEqual(float(found.post_1d_ret[0]), 0.1)

    def test_a_reaction_after_the_cutoff_is_not_known(self) -> None:
        limit = int(CALENDAR.closes[26])
        _, one, three, _, ready_three = self.at(_store(self.asset, self.market), self.published, max_decision_ns=limit)
        self.assertAlmostEqual(one, 1.0 - 0.1)
        self.assertTrue(np.isnan(three))
        self.assertEqual(ready_three, NEVER)

    def test_too_little_before_or_after_is_unknown(self) -> None:
        prices = _store(self.asset, self.market)
        early = self.at(prices, int(CALENDAR.closes[PRE_SESSIONS - 1]))
        self.assertTrue(np.isnan(early[0]))
        self.assertEqual(early[1], 0.0)
        first = self.at(prices, int(CALENDAR.closes[0]) - 1)
        self.assertTrue(np.isnan(first[1]))
        self.assertEqual(first[3], int(CALENDAR.closes[0]))
        last = self.at(prices, int(CALENDAR.closes[-1]))
        self.assertTrue(np.isnan(last[1]))
        self.assertEqual(last[3:], (NEVER, NEVER))

    def test_nothing_is_known_without_a_time_an_asset_or_prices(self) -> None:
        prices = _store(self.asset, self.market)
        unknown = (NEVER, NEVER)
        self.assertEqual(self.at(prices, NAT)[3:], unknown)
        self.assertEqual(self.at(None, self.published)[3:], unknown)
        found = ReactionWindows(prices, CALENDAR).at(-1, [self.published])
        self.assertTrue(np.isnan(found.pre_ret_21d[0]))

    def test_an_asset_without_a_usable_level_has_no_reaction(self) -> None:
        found = self.at(_store([np.nan] * SESSIONS, self.market), self.published)
        self.assertTrue(np.isnan(found[1]))
        self.assertEqual(found[3], NEVER)

    def test_parts_are_joined_in_order_and_none_is_fine(self) -> None:
        windows = ReactionWindows(_store(self.asset, self.market), CALENDAR)
        joined = Reactions.join([windows.at(ASSET, [self.published]), windows.at(MARKET, [self.published, NAT])])
        self.assertEqual([round(float(x), 4) for x in joined.post_1d_ret[:2]], [0.9, 0.1])
        self.assertEqual(len(Reactions.join([]).ready_1d_ns), 0)


if __name__ == "__main__":
    unittest.main()
