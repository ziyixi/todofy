"""Price groups built a block of securities at a time, so their memory does not grow with the universe.

A price group works on whole ``[securities, sessions]`` float64 tables, about ten of them at once, and keeps only
the values at the anchor rows. Each security needs its own history and the benchmark's, nothing else, so a builder
gets a store that holds one block of securities. The values are the same to the last bit.
"""

from __future__ import annotations

import copy
import functools
from collections.abc import Callable, Mapping
from dataclasses import replace
from typing import Any

import numpy as np
import pandas as pd

from ..feature_groups import GroupBuildContext
from ..stores import PriceStore

# With the benchmark's row a block has 256 rows, the chunk of the rolling helpers.
BLOCK_ASSETS = 255

Builder = Callable[[GroupBuildContext, Mapping[str, Any]], pd.DataFrame]


def by_asset_blocks(build: Builder) -> Builder:
    """Run ``build`` on one block of securities after the other.

    Only for a builder that compares no two securities and reads nothing of ``ctx`` but the stores and the calendar.
    """

    @functools.wraps(build)
    def in_blocks(ctx: GroupBuildContext, params: Mapping[str, Any]) -> pd.DataFrame:
        prices = ctx.stores.prices
        frame = ctx.stores.anchors.frame
        n_assets = len(prices.data)
        # Without a benchmark the market is the mean of all securities, which needs all of them.
        if n_assets <= BLOCK_ASSETS or not 0 <= prices.benchmark_idx < n_assets or not len(frame):
            return build(ctx, params)
        assets = frame["asset_idx"].to_numpy(dtype=np.int64)
        # A row without a security still gets the columns that depend on the day alone: it goes with the first block.
        assets = np.where((assets >= 0) & (assets < n_assets), assets, -1)
        blocks = np.maximum(assets, 0) // BLOCK_ASSETS
        order = np.argsort(blocks, kind="stable")
        columns: dict[str, np.ndarray] = {}
        for rows in np.split(order, np.flatnonzero(np.diff(blocks[order])) + 1):
            part = build(_block_context(ctx, rows, assets[rows], int(blocks[rows[0]]) * BLOCK_ASSETS), params)
            for name in part.columns:
                values = part[name].to_numpy()
                columns.setdefault(name, np.empty(len(frame), dtype=values.dtype))[rows] = values
        return pd.DataFrame(columns, index=frame.index)

    return in_blocks


def _block_context(ctx: GroupBuildContext, rows: np.ndarray, assets: np.ndarray, first: int) -> GroupBuildContext:
    """``ctx`` with the securities from ``first`` on, the benchmark, and the anchor ``rows`` of these securities."""
    stores = ctx.stores
    last = min(first + BLOCK_ASSETS, len(stores.prices.data))
    frame = stores.anchors.frame.iloc[rows].copy()
    frame["asset_idx"] = np.where(assets >= 0, assets - first, -1).astype(frame["asset_idx"].dtype)
    events = copy.copy(stores.events)
    events.asset_offsets = stores.events.asset_offsets[first : last + 1]
    block = copy.copy(ctx)
    block.stores = replace(
        stores,
        prices=_price_block(stores.prices, first, last),
        anchors=replace(stores.anchors, frame=frame),
        events=events,
    )
    return block


def _price_block(prices: PriceStore, first: int, last: int) -> PriceStore:
    """Securities ``[first, last)`` in memory, and the benchmark's row after them."""
    bench = prices.benchmark_idx
    shape = prices.data.shape
    data = np.empty((last - first + 1, *shape[1:]), dtype=prices.data.dtype)
    data[:-1] = prices.data[first:last]
    data[-1] = prices.data[bench]
    return PriceStore(
        data,
        assets=(*prices.assets[first:last], prices.assets[bench]),
        sessions=prices.sessions,
        benchmark_idx=last - first,
        channels=prices.channels,
    )
