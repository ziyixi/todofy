"""Opt-in routine versus opportunistic insider trading group (off in the default recipe)."""

from __future__ import annotations

import gc
from collections.abc import Mapping
from typing import Any

import numpy as np
import pandas as pd
import pyarrow as pa

from .. import insider_opportunistic as _opp
from ..feature_groups import GroupBuildContext, register_feature_group


@register_feature_group(
    "insider_opportunistic",
    columns=_opp.INSIDER_OPP_COLUMNS,
    description="PIT routine vs opportunistic Form 4 insiders (3-year month pattern), "
    "opportunistic buyers, C-suite buys, mcap-scaled value and net ratio.",
)
def build_insider_opportunistic(
    ctx: GroupBuildContext, params: Mapping[str, Any]
) -> pd.DataFrame:
    del params
    af = ctx.stores.anchors.frame
    n = len(af)
    data = {
        col: np.full(n, np.nan, dtype=np.float32) for col in _opp.INSIDER_OPP_COLUMNS
    }
    if n == 0 or "insider_transactions" not in ctx.families:
        return pd.DataFrame(data, index=af.index)
    fund_df = ctx.shares_and_mcap()
    samples = ctx.samples
    for _chunk_assets, pos in ctx.asset_batches():
        part = _opp.insider_opportunistic_features(
            ctx.version,
            samples.iloc[pos],
            time_policy=ctx.time_policy,
            fundamentals=fund_df.iloc[pos] if fund_df is not None else None,
        )
        for col in _opp.INSIDER_OPP_COLUMNS:
            if col in part.columns:
                data[col][pos] = pd.to_numeric(part[col], errors="coerce").to_numpy(
                    dtype=np.float32
                )
        del part
        if hasattr(ctx.version, "clear_cache"):
            ctx.version.clear_cache()
        gc.collect()
        pa.default_memory_pool().release_unused()
    return pd.DataFrame(data, index=af.index)
