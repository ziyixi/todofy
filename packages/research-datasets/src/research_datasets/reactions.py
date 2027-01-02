"""Market-adjusted returns around the publication of events and statements."""

from __future__ import annotations

from collections.abc import Sequence
from typing import TYPE_CHECKING, NamedTuple, Self

import numpy as np

from . import clocks
from .clocks import NAT, NEVER

if TYPE_CHECKING:
    from .stores import PriceStore

PRE_SESSIONS = 21


class Reactions(NamedTuple):
    """One entry per publication: returns before and after it, and when each later one is known."""

    pre_ret_21d: np.ndarray
    post_1d_ret: np.ndarray
    post_3d_ret: np.ndarray
    ready_1d_ns: np.ndarray
    ready_3d_ns: np.ndarray

    @classmethod
    def unknown(cls, count: int) -> Self:
        nan, never = np.full(count, np.nan), np.full(count, NEVER, dtype=np.int64)
        return cls(nan, nan.copy(), nan.copy(), never, never.copy())

    @classmethod
    def join(cls, parts: Sequence[Self]) -> Self:
        return cls(*map(np.concatenate, zip(*(cls.unknown(0), *parts), strict=True)))


class _Levels:
    """The level of one asset by session, and the nearest session with a usable one on either side."""

    def __init__(self, prices: PriceStore, asset: int, sessions: int) -> None:
        total_return = prices.channel("tr_index")[asset][:sessions]
        has_total_return = bool(np.any(np.isfinite(total_return) & (total_return > 0)))
        level = total_return if has_total_return else prices.channel("close_adj")[asset][:sessions]
        invalid = prices.channel("bar_invalid")[asset][:sessions]
        self.valid = np.isfinite(level) & (level > 0) & ~(np.isfinite(invalid) & (invalid > 0.5))
        self.level = level.astype(np.float64)
        position = np.arange(sessions)
        # Both take a session that is out of range too: -1 before the first one, `sessions` after the last one.
        self.last = np.append(np.maximum.accumulate(np.where(self.valid, position, -1)), -1)
        following = np.minimum.accumulate(np.where(self.valid, position, sessions)[::-1])[::-1]
        self.next = np.append(following, sessions)

    def change(self, first: np.ndarray, last: np.ndarray) -> np.ndarray:
        """From one usable session to another."""
        return self.level[last] / self.level[first] - 1.0


class ReactionWindows:
    """What an asset returned against the market in the 21 sessions before a publication and the 1 and 3 after it."""

    def __init__(self, prices: PriceStore | None, cal: clocks.Calendar, *, max_decision_ns: int | None = None) -> None:
        self._prices = prices
        self._sessions = min(len(cal.days), prices.data.shape[1]) if prices is not None else 0
        self._closes = np.asarray(cal.closes[: self._sessions], dtype=np.int64)
        self._max_decision_ns = max_decision_ns
        self._market: _Levels | None = None
        if prices is not None and self._sessions and 0 <= prices.benchmark_idx < prices.data.shape[0]:
            self._market = _Levels(prices, prices.benchmark_idx, self._sessions)

    def at(self, asset: int, public_ns: Sequence[int] | np.ndarray) -> Reactions:
        published = np.asarray(public_ns, dtype=np.int64)
        result = Reactions.unknown(len(published))
        if self._prices is None or asset < 0 or not self._sessions:
            return result
        known = np.flatnonzero(published != NAT)
        if not len(known):
            return result
        own = _Levels(self._prices, asset, self._sessions)
        market = None if asset == self._prices.benchmark_idx else self._market
        # The first session that closes after the publication is the first one to react to it.
        first = np.searchsorted(self._closes, published[known], side="right")
        before = own.last[first - 1]
        start = before - PRE_SESSIONS
        usable = (start >= 0) & own.valid[np.maximum(start, 0)]
        result.pre_ret_21d[known[usable]] = self._against(market, own, start[usable], before[usable])
        for sessions, returns, ready in (
            (1, result.post_1d_ret, result.ready_1d_ns),
            (3, result.post_3d_ret, result.ready_3d_ns),
        ):
            after = own.next[np.minimum(first + sessions - 1, self._sessions)]
            reached = after < self._sessions
            if self._max_decision_ns is not None:
                reached[reached] = self._closes[after[reached]] <= self._max_decision_ns
            ready[known[reached]] = self._closes[after[reached]]
            usable = reached & (before >= 0)
            returns[known[usable]] = self._against(market, own, before[usable], after[usable])
        return result

    @staticmethod
    def _against(market: _Levels | None, own: _Levels, first: np.ndarray, last: np.ndarray) -> np.ndarray:
        returned = own.change(first, last)
        if market is not None:
            both = market.valid[first] & market.valid[last]
            returned[both] -= market.change(first[both], last[both])
        return returned
