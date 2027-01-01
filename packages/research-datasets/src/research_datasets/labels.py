"""Forward-return labels from the entry session's open to the exit session's close.

One implementation for every horizon. With the frozen ``daily_returns`` family both legs
are total-return levels (``close = tr_index``, ``open = tr_index * open_raw /
close_raw``) and an exit inside the window ends the asset leg at its terminal row;
versions without it use vendor-adjusted prices (``return_basis="vendor_adjusted"``).
After an exit, cash is held flat and stock consideration follows the successor's total
return when the successor is frozen (else flat, ``post_exit_basis="cash_proxy"``); the
benchmark leg always spans the whole window.
"""

from __future__ import annotations

import math
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass
from datetime import date
from typing import Any, TypeIs

import numpy as np
import pandas as pd

from . import clocks
from .cells import object_cells
from .constants import (
    DEFAULT_TERMINAL_POLICY,
    EXIT_TYPES,
    KEYS,
    MAX_HORIZON,
    MCAP_BOUND_USD,
    NEUTRAL_MIN_GROUP,
    SIZE_GROUPS,
)

DAILY_RETURN_COLUMNS = (
    "asset_id",
    "date",
    "row_kind",
    "open_raw",
    "close_raw",
    "tr_index",
    "tr_status",
    "terminal_basis",
    "cash_amount",
)
DELISTING_COLUMNS = (
    "asset_id",
    "exit_type",
    "successor_asset_id",
    "observation_sequence",
)
# Terminal values held flat after the exit, with the post-exit basis they report.
FLAT_EXITS = {
    "cash": "cash",
    "worthless": "worthless",
    "last_close_proxy": "cash_proxy",
}
# Stock consideration follows the successor's total return after the exit.
STOCK_EXITS = {
    "acquirer_close": "successor",
    "cash_and_acquirer_close": "cash_and_successor",
}
CATEGORY_COLUMNS = (
    "return_basis",
    "return_status",
    "exit_type",
    "terminal_basis",
    "post_exit_basis",
)
MASKS = (
    "horizon_beyond_material",
    "entry_price_missing",
    "exit_price_missing",
    "benchmark_missing",
    "disputed_return",
    "terminal_unknown",
    "not_in_universe",
)


@dataclass(frozen=True)
class ReturnSeries:
    """Sessions x securities price levels and per-security exits of one return basis."""

    basis: str  # "total_return" | "vendor_adjusted"
    assets: tuple[str, ...]
    open: np.ndarray  # n x m levels at the open, NaN when missing
    close: np.ndarray  # n x m levels at the close
    missing: np.ndarray  # (n + 1) x m cumulative sessions without a close
    vendor: np.ndarray  # (n + 1) x m cumulative sessions with tr_status "vendor"
    disputed: np.ndarray  # (n + 1) x m cumulative sessions with tr_status "disputed"
    exit_index: np.ndarray  # exit session position per security, -1 when none
    exit_level: np.ndarray  # terminal level at the exit session, NaN when unknown
    exit_basis: np.ndarray  # collector terminal basis
    exit_type: np.ndarray  # delisting type ("" when unknown)
    cash_share: np.ndarray  # cash part of a mixed consideration's value
    successor: np.ndarray  # successor column, -1 when not frozen

    def columns(self, asset_ids: Iterable[Any]) -> np.ndarray:
        position = {asset: index for index, asset in enumerate(self.assets)}
        codes, uniques = pd.factorize(pd.Series(list(asset_ids), dtype=object))
        found = np.array([position[str(asset)] for asset in uniques], dtype=np.int64)
        return found[codes]


def terminal_policy(overrides: Mapping[str, Any] | None = None) -> dict[str, Any]:
    """Default terminal assumptions updated by ``overrides``: a return from the last
    close per exit type, or None to mask the label."""
    unknown_types = set(overrides or {}) - EXIT_TYPES
    if unknown_types:
        raise ValueError(
            f"terminal_policy keys must be exit types {sorted(EXIT_TYPES)}, not {sorted(map(str, unknown_types))}"
        )
    policy = {**DEFAULT_TERMINAL_POLICY, **(overrides or {})}
    for kind, value in policy.items():
        if value is not None and (
            isinstance(value, bool) or not isinstance(value, (int, float)) or not -1.0 <= float(value) <= 1.0
        ):
            raise ValueError(f"terminal_policy[{kind!r}] must be None or in [-1, 1]")
    return policy


def _single_horizon(value: int | Iterable[int]) -> TypeIs[int]:
    """Whether ``value`` is one horizon: an int (NumPy's too) that is not a bool; a bool goes to list() and fails."""
    return isinstance(value, (int, np.integer)) and not isinstance(value, bool)


def horizons(value: int | Iterable[int]) -> tuple[list[int], bool]:
    """Validated horizons and whether a single int was given."""
    single = _single_horizon(value)
    found = [value] if _single_horizon(value) else list(value)
    if not found or any(
        isinstance(item, bool) or not isinstance(item, (int, np.integer)) or not 1 <= item <= MAX_HORIZON
        for item in found
    ):
        raise ValueError(f"horizons must be integers in [1, {MAX_HORIZON}]")
    return [int(item) for item in dict.fromkeys(found)], single


def _cumulative(flags: np.ndarray) -> np.ndarray:
    result = np.zeros((flags.shape[0] + 1, flags.shape[1]), dtype=np.int32)
    result[1:] = np.cumsum(flags, axis=0)
    return result


def _day_keys(values: Any) -> np.ndarray:
    series = pd.Series(values)
    if pd.api.types.is_datetime64_any_dtype(series.dtype):
        return object_cells(series.dt.strftime("%Y-%m-%d"))
    codes, uniques = pd.factorize(series.astype(object))
    keys = np.array([clocks.day(value).isoformat() for value in uniques] + [""])
    return keys[codes].astype(object)


def _cells(
    frame: pd.DataFrame, days: Sequence[date], assets: Sequence[str]
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Calendar rows, security columns and the rows that fall on the grid."""
    day_position = {value.isoformat(): index for index, value in enumerate(days)}
    asset_position = {asset: index for index, asset in enumerate(assets)}
    rows = pd.Series(_day_keys(frame["date"])).map(day_position)
    cols = frame["asset_id"].astype(str).map(asset_position).reset_index(drop=True)
    keep = (rows.notna() & cols.notna()).to_numpy()
    return (
        rows.fillna(-1).to_numpy(np.int64),
        cols.fillna(-1).to_numpy(np.int64),
        keep,
    )


def _numbers(frame: pd.DataFrame, column: str) -> np.ndarray:
    return pd.to_numeric(frame[column], errors="coerce").to_numpy(dtype=float)


def _counts(values: np.ndarray, unknown: np.ndarray) -> pd.arrays.IntegerArray:
    return pd.arrays.IntegerArray(np.where(unknown, 0, values).astype(np.int16), unknown.copy())


def _float(value: Any) -> float:
    try:
        return float(value)
    except (TypeError, ValueError):
        return float("nan")


def _no_exits(count: int) -> dict[str, np.ndarray]:
    return {
        "exit_index": np.full(count, -1, dtype=np.int64),
        "exit_level": np.full(count, np.nan),
        "exit_basis": np.full(count, "", dtype=object),
        "exit_type": np.full(count, "", dtype=object),
        "cash_share": np.full(count, np.nan),
        "successor": np.full(count, -1, dtype=np.int64),
    }


def vendor_series(prices: pd.DataFrame, days: Sequence[date], assets: Sequence[str]) -> ReturnSeries:
    """Vendor-adjusted opens and closes (normalized price rows); no exit handling."""
    shape = (len(days), len(assets))
    open_, close = np.full(shape, np.nan), np.full(shape, np.nan)
    if not prices.empty:
        rows, cols, keep = _cells(prices, days, assets)
        for target, column in ((open_, "open"), (close, "close")):
            values = _numbers(prices, column)[keep]
            target[rows[keep], cols[keep]] = np.where(values > 0, values, np.nan)
    zero = np.zeros((shape[0] + 1, shape[1]), dtype=np.int32)
    return ReturnSeries(
        "vendor_adjusted",
        tuple(assets),
        open_,
        close,
        _cumulative(~np.isfinite(close)),
        zero,
        zero,
        **_no_exits(len(assets)),
    )


def successors(delistings: pd.DataFrame | None) -> dict[str, str]:
    """Latest delisting observation per security: its successor, when one is named."""
    latest = _latest_exits(delistings)
    return {
        asset: str(row["successor_asset_id"])
        for asset, row in latest.iterrows()
        if isinstance(row["successor_asset_id"], str) and row["successor_asset_id"]
    }


def _latest_exits(delistings: pd.DataFrame | None) -> pd.DataFrame:
    if delistings is None or delistings.empty:
        return pd.DataFrame(columns=["exit_type", "successor_asset_id"])
    missing = set(DELISTING_COLUMNS) - set(delistings.columns)
    if missing:
        raise ValueError(f"delistings lacks columns: {sorted(missing)}")
    return (
        delistings.assign(asset_id=delistings["asset_id"].astype(str))
        .sort_values("observation_sequence", kind="stable")
        .drop_duplicates("asset_id", keep="last")
        .set_index("asset_id")[["exit_type", "successor_asset_id"]]
    )


def total_return_series(
    daily: pd.DataFrame,
    days: Sequence[date],
    assets: Sequence[str],
    delistings: pd.DataFrame | None = None,
) -> ReturnSeries:
    """Total-return levels from ``daily_returns`` rows and one exit per security from its
    terminal row (type and successor from the latest ``delistings`` observation)."""
    missing = set(DAILY_RETURN_COLUMNS) - set(daily.columns)
    if missing and not daily.empty:
        raise ValueError(f"daily_returns lacks columns: {sorted(missing)}")
    shape = (len(days), len(assets))
    open_, close = np.full(shape, np.nan), np.full(shape, np.nan)
    vendor, disputed = np.zeros(shape, dtype=bool), np.zeros(shape, dtype=bool)
    exits = _no_exits(len(assets))
    if not daily.empty:
        daily = daily.reset_index(drop=True)
        rows, cols, keep = _cells(daily, days, assets)
        terminal = daily["row_kind"].astype(str).to_numpy() == "terminal"
        level = _numbers(daily, "tr_index")
        raw_open, raw_close = _numbers(daily, "open_raw"), _numbers(daily, "close_raw")
        session = keep & ~terminal
        cells = rows[session] * shape[1] + cols[session]
        if len(np.unique(cells)) != len(cells):
            raise ValueError("Duplicate security/session total-return rows")
        r, c = rows[session], cols[session]
        level_s, open_s, close_s = level[session], raw_open[session], raw_close[session]
        ok = np.isfinite(level_s) & (level_s > 0) & (close_s > 0)
        close[r, c] = np.where(ok, level_s, np.nan)
        ok &= open_s > 0
        open_[r, c] = np.where(ok, level_s * open_s / np.where(ok, close_s, 1.0), np.nan)
        status = daily["tr_status"].astype(str).to_numpy()[session]
        vendor[r, c], disputed[r, c] = status == "vendor", status == "disputed"
        raw_last = pd.Series(close_s, index=cells)
        _terminal_exits(
            exits,
            daily[keep & terminal],
            rows[keep & terminal],
            cols[keep & terminal],
            close,
            raw_last=raw_last,
        )
    latest = _latest_exits(delistings)
    position = {asset: index for index, asset in enumerate(assets)}
    for asset, row in latest.iterrows():
        if asset in position:
            kind = row["exit_type"]
            exits["exit_type"][position[asset]] = kind if isinstance(kind, str) else ""
            heir = row["successor_asset_id"]
            exits["successor"][position[asset]] = position.get(heir, -1)
    return ReturnSeries(
        "total_return",
        tuple(assets),
        open_,
        close,
        _cumulative(~np.isfinite(close)),
        _cumulative(vendor),
        _cumulative(disputed),
        **exits,
    )


def _terminal_exits(
    exits: dict[str, np.ndarray],
    rows: pd.DataFrame,
    positions: np.ndarray,
    cols: np.ndarray,
    close: np.ndarray,
    *,
    raw_last: pd.Series,
) -> None:
    """Fill one exit per security from its latest terminal row."""
    width = close.shape[1]
    order = np.argsort(positions, kind="stable")
    for index in order:  # later terminal rows of a security win
        col, at = cols[index], positions[index]
        row = rows.iloc[index]
        value = _float(row["tr_index"])
        basis = row["terminal_basis"]
        exits["exit_index"][col] = at
        exits["exit_level"][col] = value if np.isfinite(value) and value >= 0 else np.nan
        exits["exit_basis"][col] = basis if isinstance(basis, str) and basis else "unknown"
        cash = _float(row["cash_amount"])
        previous = close[at - 1, col] if at > 0 else np.nan
        raw = raw_last.get((at - 1) * width + col, np.nan) if at > 0 else np.nan
        # Value of the whole consideration per share: V / tr_index(L) * close_raw(L).
        worth = value / previous * raw if previous > 0 else np.nan
        share = cash / worth if np.isfinite(worth) and worth > 0 else np.nan
        # A mixed consideration has a cash and a stock part: a share outside (0, 1),
        # e.g. an unset cash amount, is unknown and the exit value is held flat.
        exits["cash_share"][col] = share if 0.0 < share < 1.0 else np.nan


def horizon_labels(
    series: ReturnSeries,
    asset: np.ndarray,
    signal: np.ndarray,
    horizon: int,
    *,
    benchmark: int,
    cal: clocks.Calendar,
    last: int,
    policy: Mapping[str, Any],
) -> dict[str, Any]:
    """Label arrays for rows (security column, signal position) at one horizon.

    Entry is the open of session ``signal + 1``, exit the close of ``signal + horizon``
    (the last usable session is ``last``). Interior sessions without a close are counted,
    never masking; a missing entry or exit price masks the pair. ``disputed_sessions``
    and ``return_status`` cover every leg: the asset until its exit, the successor it
    follows after the exit and the benchmark.
    """
    n = len(cal)
    entry, end = signal + 1, signal + horizon
    beyond = end > last
    entry_known = entry <= last
    tc, ec = np.minimum(entry, n - 1), np.minimum(end, n - 1)
    start_level = series.open[tc, asset]
    entry_ok = entry_known & np.isfinite(start_level) & (start_level > 0)
    level = series.close[ec, asset].copy()
    exit_ok = np.isfinite(level) & (level > 0)
    exit_at = series.exit_index[asset]
    delisted = ~beyond & (exit_at > entry) & (exit_at <= end)
    basis = series.exit_basis[asset]
    value = series.exit_level[asset]
    terminal = np.where(delisted, basis, "").astype(object)
    post = np.full(len(asset), "", dtype=object)
    known = delisted & np.isfinite(value)
    flat = known & np.isin(basis, list(FLAT_EXITS))
    level[flat] = value[flat]
    post[flat] = [FLAT_EXITS[item] for item in basis[flat]]
    stock = known & np.isin(basis, list(STOCK_EXITS))
    heir = series.successor[asset]
    xc = np.clip(exit_at, 0, n - 1)
    heir_from = series.close[xc, np.maximum(heir, 0)]
    heir_to = series.close[ec, np.maximum(heir, 0)]
    share = np.where(basis == "acquirer_close", 0.0, series.cash_share[asset])
    follow = stock & (heir >= 0) & (heir_from > 0) & (heir_to > 0) & np.isfinite(share)
    level[stock] = value[stock]
    post[stock] = "cash_proxy"
    growth = heir_to[follow] / heir_from[follow]
    level[follow] = value[follow] * (share[follow] + (1 - share[follow]) * growth)
    post[follow] = [STOCK_EXITS[item] for item in basis[follow]]
    # Exits without a stored terminal value take the reader's policy, or mask.
    assumed = delisted & ~flat & ~stock
    kinds = series.exit_type[asset]
    codes, uniques = pd.factorize(pd.Series(kinds, dtype=object))
    rates = [policy.get(kind, policy.get("unknown")) for kind in uniques]
    rate = np.array([np.nan if item is None else item for item in [*rates, None]])
    rate = rate.astype(float)[codes]
    last_close = series.close[np.clip(exit_at - 1, 0, n - 1), asset]
    applied = assumed & np.isfinite(rate) & (last_close > 0)
    level[applied] = last_close[applied] * (1 + rate[applied])
    terminal[applied], post[applied] = "policy", "cash_proxy"
    terminal_unknown = assumed & ~applied
    asset_ok = entry_ok & ~beyond & np.where(delisted, ~terminal_unknown, exit_ok)
    exit_missing = ~beyond & ~delisted & ~exit_ok
    bench_ok = np.zeros(len(asset), dtype=bool)
    bench_start = bench_end = np.full(len(asset), np.nan)
    if benchmark >= 0:
        bench_start, bench_end = series.open[tc, benchmark], series.close[ec, benchmark]
        bench_ok = (bench_start > 0) & (bench_end > 0)
    benchmark_missing = ~beyond & ~bench_ok
    pair_valid = ~beyond & entry_ok & ~exit_missing & ~benchmark_missing
    pair_valid &= ~terminal_unknown
    with np.errstate(invalid="ignore", divide="ignore"):
        asset_return = np.where(asset_ok, level / start_level - 1, np.nan)
        benchmark_return = np.where(~beyond & bench_ok, bench_end / bench_start - 1, np.nan)
    stop = np.where(delisted, exit_at, end)
    sc = np.clip(stop, 0, n - 1)
    interior = series.missing[sc, asset] - series.missing[tc, asset]

    def sessions(flags: np.ndarray) -> np.ndarray:
        """Flagged sessions of every leg: the asset over (t, stop], the successor it
        follows over (x, e] and the benchmark over (t, e]."""
        total = flags[sc + 1, asset] - flags[tc + 1, asset]
        hc = np.maximum(heir, 0)
        total += np.where(follow, flags[ec + 1, hc] - flags[xc + 1, hc], 0)
        if benchmark >= 0:
            bench = flags[ec + 1, benchmark] - flags[tc + 1, benchmark]
            total += np.where(asset != benchmark, bench, 0)
        return total

    disputed, vendor = sessions(series.disputed), sessions(series.vendor)
    if series.basis == "total_return":
        status = np.select([disputed > 0, vendor > 0], ["disputed", "vendor"], "ok")
        status = np.where(beyond, "", status)
    else:
        status = np.full(len(asset), "", dtype=object)
    days = np.array([*cal.days, None], dtype=object)
    return {
        "entry_session": days[np.minimum(entry, n)],
        "exit_session": days[np.minimum(end, n)],
        "label_start": clocks.utc(np.where(entry_known, cal.opens[tc], clocks.NAT)),
        "label_end": clocks.utc(np.where(beyond, clocks.NAT, cal.closes[ec])),
        "asset_return": asset_return,
        "benchmark_return": benchmark_return,
        "excess_return": np.where(pair_valid, asset_return - benchmark_return, np.nan),
        "return_basis": np.full(len(asset), series.basis, dtype=object),
        "return_status": status,
        "horizon_beyond_material": beyond,
        "entry_price_missing": entry_known & ~entry_ok,
        "exit_price_missing": exit_missing,
        "benchmark_missing": benchmark_missing,
        "interior_missing_sessions": _counts(interior, beyond),
        "disputed_sessions": _counts(disputed, beyond),
        "delisted_in_window": delisted,
        "exit_type": np.where(delisted, kinds, "").astype(object),
        "terminal_basis": terminal,
        "terminal_unknown": terminal_unknown,
        "post_exit_basis": post,
        "post_exit_sessions": pd.array(np.where(delisted, end - exit_at, 0), dtype="Int16"),
        "return_reliable": pair_valid & (disputed == 0) & (post != "cash_proxy"),
        "pair_valid": pair_valid,
    }


def label_frame(
    samples: pd.DataFrame,
    series: ReturnSeries,
    cal: clocks.Calendar,
    *,
    horizon_list: Sequence[int],
    single: bool,
    benchmark_id: str,
    cutoff: date,
    policy: Mapping[str, Any],
    in_universe: pd.arrays.BooleanArray,
    static: bool,
) -> pd.DataFrame:
    """Labels for ``samples`` rows (order kept): standard columns for one int horizon,
    ``h{H}_`` prefixes for several, plus ``forward_excess_return_{H}d`` and
    ``trainable_{H}d = pair_valid & member & ~terminal_unknown & no disputed session``
    (membership NA counts as member only for a static universe)."""
    signal = cal.positions(samples["signal_session"])
    asset = series.columns(samples["asset_id"].astype(str))
    position = {asset: index for index, asset in enumerate(series.assets)}
    last = int(np.searchsorted(np.array(cal.days, dtype=object), cutoff, "right")) - 1
    member = np.asarray(in_universe.fillna(static), dtype=bool)
    result = samples[KEYS].reset_index(drop=True).copy()
    for horizon in horizon_list:
        values = horizon_labels(
            series,
            asset,
            signal,
            horizon,
            benchmark=position.get(benchmark_id, -1),
            cal=cal,
            last=last,
            policy=policy,
        )
        for name in CATEGORY_COLUMNS:
            values[name] = pd.Categorical(values[name])
        prefix = "" if single else f"h{horizon}_"
        part = pd.DataFrame({f"{prefix}{key}": item for key, item in values.items()})
        result = pd.concat([result, part], axis=1)
        result[f"forward_excess_return_{horizon}d"] = values["excess_return"]
        result[f"trainable_{horizon}d"] = (
            values["pair_valid"]
            & member
            & ~values["terminal_unknown"]
            & (values["disputed_sessions"].fillna(1).to_numpy(int) == 0)
        )
    result["in_universe"] = in_universe
    return result


def mask_counts(
    frame: pd.DataFrame,
    horizon_list: Sequence[int],
    single: bool,
    static: bool,
    dropped: int = 0,
) -> dict[str, Any]:
    """Masks per horizon: price gaps, disputed windows, unknown exits, non-members
    (the frame's rows outside the universe plus ``dropped`` rows removed before)."""
    member = np.asarray(frame["in_universe"].fillna(static), dtype=bool)
    result: dict[str, Any] = {}
    for horizon in horizon_list:
        prefix = "" if single else f"h{horizon}_"
        counts = {name: int(frame[f"{prefix}{name}"].sum()) for name in MASKS if f"{prefix}{name}" in frame}
        counts["disputed_return"] = int((frame[f"{prefix}disputed_sessions"].fillna(0) > 0).sum())
        counts["not_in_universe"] = int((~member).sum()) + dropped
        counts["pair_valid"] = int(frame[f"{prefix}pair_valid"].sum())
        counts["trainable"] = int(frame[f"trainable_{horizon}d"].sum())
        counts["return_unreliable"] = int((frame[f"{prefix}pair_valid"] & ~frame[f"{prefix}return_reliable"]).sum())
        result[str(horizon)] = counts
    return result


def label_overlap(signal: np.ndarray, horizon_list: Sequence[int]) -> dict[str, float]:
    """H / median sessions between consecutive sampled signals (1 when there is one)."""
    steps = np.diff(np.unique(signal))
    step = float(np.median(steps)) if len(steps) else 1.0
    return {str(horizon): horizon / step for horizon in horizon_list}


def split_membership(
    frame: pd.DataFrame,
    *,
    train_end: date | str,
    validation_end: date | str,
    cal: clocks.Calendar,
    embargo_sessions: int = 0,
) -> pd.DataFrame:
    """Chronological train/validation/test membership. A row of an earlier split is
    purged when its label ends at or after the first decision of any later split (or
    has no end), and embargoed when its signal is within ``embargo_sessions`` sessions
    before the first signal of the nearest later split that has rows."""
    if isinstance(embargo_sessions, bool) or not isinstance(embargo_sessions, int):
        raise TypeError("embargo_sessions must be a non-negative integer")
    if embargo_sessions < 0:
        raise ValueError("embargo_sessions must be a non-negative integer")
    train_end, validation_end = clocks.day(train_end), clocks.day(validation_end)
    if not train_end < validation_end:
        raise ValueError("Require train_end < validation_end")
    result = frame[[*KEYS, "decision_at", "label_end"]].reset_index(drop=True).copy()
    signal = cal.positions(result["signal_session"])
    days = np.array(cal.days, dtype=object)[signal]
    order = np.select([days <= train_end, days <= validation_end], [0, 1], 2)
    result["split"] = np.array(["train", "validation", "test"], dtype=object)[order]
    result["purged"] = False
    result["purge_reason"] = ""
    # Each split is purged against every later one: an empty middle split must not
    # let train labels run into the test period.
    for split in (0, 1):
        later = order > split
        earlier = order == split
        if not later.any():
            continue
        next_decision = result.loc[later, "decision_at"].min()
        if pd.notna(next_decision):
            purge = earlier & (result["label_end"].isna() | (result["label_end"] >= next_decision)).to_numpy()
            result.loc[purge, "purged"] = True
            result.loc[purge, "purge_reason"] = "label_end_not_before_next_split"
        first = signal[later].min()
        embargo = earlier & ~result["purged"].to_numpy() & (signal >= first - embargo_sessions)
        result.loc[embargo, "purged"] = True
        result.loc[embargo, "purge_reason"] = "embargo"
    return result


def neutral_groups(frame: pd.DataFrame, name: str, universe_rows: Mapping[str, Mapping[str, Any]]) -> pd.Series:
    """Group labels per row: ``size`` quintiles per signal session (market cap, else
    21-session or one-session dollar volume), a column of ``frame``, or a (non point-in-
    time) field of the universe entries."""
    if name == "size":
        for column in (
            "market_cap_issuer_value",
            "market_cap",
            "dollar_volume_21d_log",
            "raw_dollar_volume",
        ):
            if column in frame:
                ranks = frame.groupby("signal_session", sort=False)[column].rank(pct=True)
                return np.ceil(ranks * SIZE_GROUPS).clip(1, SIZE_GROUPS)
        raise ValueError("size neutralization needs a size column in the samples")
    if name in frame:
        col = frame[name]
        if pd.api.types.is_object_dtype(col) or pd.api.types.is_string_dtype(col):
            return col.map(lambda v: None if v == "" else v)
        return col
    values = [universe_rows.get(str(asset), {}).get(name) for asset in frame["asset_id"]]
    if all(value is None for value in values):
        raise ValueError(f"No neutralization group {name!r} in samples or universe")
    return pd.Series(values, index=frame.index, dtype=object)


def neutralize(
    labels: pd.DataFrame,
    groups: Mapping[str, pd.Series],
    horizon_list: Sequence[int],
    eligible: np.ndarray,
) -> pd.DataFrame:
    """``excess_return_{H}d_{group}``: excess return minus the mean over trainable,
    non-benchmark rows of the same signal session and group; groups with fewer than
    NEUTRAL_MIN_GROUP such rows use the session mean (``neutral_fallback_{H}d_{group}``).
    """
    result = labels
    for horizon in horizon_list:
        excess = labels[f"forward_excess_return_{horizon}d"]
        population = eligible & labels[f"trainable_{horizon}d"].to_numpy(bool)
        population &= np.isfinite(excess.to_numpy(float))
        session = labels["signal_session"]
        base = excess.where(population)
        session_mean = base.groupby(session).transform("mean")
        for name, group in groups.items():
            keys = [session, group.reset_index(drop=True)]
            group_mean = base.groupby(keys, dropna=False).transform("mean")
            group_size = base.groupby(keys, dropna=False).transform("count")
            fallback = (group_size < NEUTRAL_MIN_GROUP) | group.isna().to_numpy()
            mean = group_mean.where(~fallback, session_mean)
            result[f"excess_return_{horizon}d_{name}"] = excess - mean
            result[f"neutral_fallback_{horizon}d_{name}"] = fallback.to_numpy(bool) & (excess.notna().to_numpy())
    return result


def limitations(universe_basis: str, return_basis: str, universe_groups: Sequence[str] = ()) -> list[str]:
    lines = [
        (
            "Labels run from the entry session's open to the exit session's close at "
            "its frozen close time (16:00 New York when the version has none); "
            "interior sessions without a close are counted, a missing entry or exit "
            "price masks the label."
        )
    ]
    if return_basis == "total_return":
        lines.append(
            "Total-return labels follow daily_returns; after an exit inside the window "
            "cash is held flat and stock consideration follows the successor when it is "
            "frozen (else flat, cash_proxy); exits without a stored terminal value use "
            "terminal_policy (performance delistings -30 % from the last close by "
            "default, unknown exits masked); a disputed session of the asset, the "
            "successor it follows or the benchmark excludes the label from training."
        )
    else:
        lines.append(
            "Labels use vendor-adjusted prices (this version has no daily_returns): "
            "delistings inside the window mask the label."
        )
    if universe_basis == "static":
        lines.append(
            "Universe basis static: candidates are the frozen securities, not a "
            "point-in-time membership, so labels carry survivorship bias."
        )
    else:
        lines.append(
            "Universe basis pit: a row is a member when the monthly membership of its entry session's month says so."
        )
    if universe_groups:
        lines.append(
            f"Neutralization groups {', '.join(universe_groups)} use the frozen "
            "universe entries' current values, not point-in-time values."
        )
    return lines


def _prefix_window_sums(arr: np.ndarray, window: int) -> np.ndarray:
    """Causal rolling sum over ``[t - window + 1 .. t]`` along axis=1 for ``[N, T]``."""
    n_assets, n_sess = arr.shape
    csum = np.zeros((n_assets, n_sess + 1), dtype=np.float64)
    np.cumsum(arr, axis=1, out=csum[:, 1:])
    if window <= 1 or n_sess == 0:
        return arr.astype(np.float64, copy=True)
    left = np.zeros((n_assets, n_sess), dtype=np.float64)
    if n_sess > window:
        left[:, window:] = csum[:, 1 : n_sess - window + 1]
    return csum[:, 1:] - left


def welch_beta_252d(
    ret: np.ndarray,
    mkt_ret: np.ndarray,
    rf_daily: np.ndarray | None = None,
    *,
    bar_invalid: np.ndarray | None = None,
    window: int = 252,
    min_periods: int = 200,
) -> np.ndarray:
    """Causal Welch (2022) slope-winsorized 252d market beta without extra shrinkage.

    Clips each stock's daily excess return to ``[min(-2 r_m, 4 r_m), max(-2 r_m, 4 r_m)]``
    before regressing on ``r_m``. Sessions with ``< min_periods`` valid bars fall back to
    the same-day cross-sectional median beta.
    """
    beta = _welch_slopes(ret, mkt_ret, rf_daily, bar_invalid=bar_invalid, window=window, min_periods=min_periods)
    _fill_with_day_median(beta)
    return beta


def _welch_slopes(
    ret: np.ndarray,
    mkt_ret: np.ndarray,
    rf_daily: np.ndarray | None,
    *,
    bar_invalid: np.ndarray | None,
    window: int,
    min_periods: int,
) -> np.ndarray:
    """Each security's own Welch beta, NaN where it has too few valid bars."""
    r_arr = np.asarray(ret, dtype=np.float64)
    n_assets, n_sess = r_arr.shape
    out = np.full((n_assets, n_sess), np.nan, dtype=np.float64)
    if n_assets == 0 or n_sess == 0:
        return out
    mkt = np.asarray(mkt_ret, dtype=np.float64)[:n_sess]
    rf = (
        np.where(np.isfinite(rf_daily[:n_sess]), rf_daily[:n_sess], 0.0).astype(np.float64)
        if rf_daily is not None
        else np.zeros(n_sess, dtype=np.float64)
    )
    rm = mkt - rf
    lo = np.minimum(-2.0 * rm, 4.0 * rm)
    hi = np.maximum(-2.0 * rm, 4.0 * rm)
    rm_fin = np.isfinite(rm)[None, :]
    rm_row = np.where(rm_fin, rm[None, :], 0.0)
    w = int(window)
    mp = max(2, int(min_periods))
    chunk = 256
    for a0 in range(0, n_assets, chunk):
        a1 = min(n_assets, a0 + chunk)
        ri = r_arr[a0:a1] - rf[None, :]
        if bar_invalid is not None:
            bsub = bar_invalid[a0:a1]
            bad = np.isfinite(bsub) & (bsub > 0.5)
            ri = np.where(bad, np.nan, ri)
        valid = np.isfinite(ri) & rm_fin
        ri_w = np.where(valid, np.clip(ri, lo[None, :], hi[None, :]), 0.0)
        x = np.where(valid, rm_row, 0.0)
        v_num = valid.astype(np.float64)
        cnt = _prefix_window_sums(v_num, w)
        sx = _prefix_window_sums(x, w)
        sy = _prefix_window_sums(ri_w, w)
        sxx = _prefix_window_sums(x * x, w)
        sxy = _prefix_window_sums(x * ri_w, w)
        sub_out = np.full((a1 - a0, n_sess), np.nan, dtype=np.float64)
        with np.errstate(invalid="ignore", divide="ignore"):
            denom = sxx - (sx * sx) / cnt
            numer = sxy - (sx * sy) / cnt
            ok = (cnt >= mp) & (denom > 1e-12)
            sub_out[ok] = numer[ok] / denom[ok]
        out[a0:a1] = sub_out
    return out


def _fill_with_day_median(beta: np.ndarray) -> None:
    """Cross-sectional median fallback per day for newly listed / <min_periods stocks, in place."""
    for t in range(beta.shape[1]):
        col = beta[:, t]
        fin = np.isfinite(col)
        if fin.any() and not fin.all():
            beta[~fin, t] = float(np.median(col[fin]))


def residual_vol_63d(
    ret: np.ndarray,
    mkt_ret: np.ndarray,
    beta: np.ndarray,
    rf_daily: np.ndarray | None = None,
    *,
    bar_invalid: np.ndarray | None = None,
    window: int = 63,
    min_periods: int = 42,
    floor_quantile: float = 0.10,
) -> np.ndarray:
    """Causal 63d daily residual return volatility with cross-sectional floor protection."""
    vol = _residual_vols(ret, mkt_ret, beta, rf_daily, bar_invalid=bar_invalid, window=window, min_periods=min_periods)
    _raise_to_day_quantile(vol, floor_quantile)
    return vol


def _residual_vols(
    ret: np.ndarray,
    mkt_ret: np.ndarray,
    beta: np.ndarray,
    rf_daily: np.ndarray | None,
    *,
    bar_invalid: np.ndarray | None,
    window: int,
    min_periods: int,
) -> np.ndarray:
    """Each security's own residual volatility, before the day's floor."""
    r_arr = np.asarray(ret, dtype=np.float64)
    b_arr = np.asarray(beta, dtype=np.float64)
    n_assets, n_sess = r_arr.shape
    out = np.full((n_assets, n_sess), np.nan, dtype=np.float64)
    if n_assets == 0 or n_sess == 0:
        return out
    mkt = np.asarray(mkt_ret, dtype=np.float64)[:n_sess]
    rf = (
        np.where(np.isfinite(rf_daily[:n_sess]), rf_daily[:n_sess], 0.0).astype(np.float64)
        if rf_daily is not None
        else np.zeros(n_sess, dtype=np.float64)
    )
    rm = mkt - rf
    rm_fin = np.isfinite(rm)[None, :]
    rm_row = np.where(rm_fin, rm[None, :], 0.0)
    w = int(window)
    mp = max(2, int(min_periods))
    chunk = 256
    for a0 in range(0, n_assets, chunk):
        a1 = min(n_assets, a0 + chunk)
        ri = r_arr[a0:a1] - rf[None, :]
        if bar_invalid is not None:
            bsub = bar_invalid[a0:a1]
            bad = np.isfinite(bsub) & (bsub > 0.5)
            ri = np.where(bad, np.nan, ri)
        valid = np.isfinite(ri) & rm_fin
        x = np.where(valid, rm_row, 0.0)
        y = np.where(valid, ri, 0.0)
        v_num = valid.astype(np.float64)
        cnt = _prefix_window_sums(v_num, w)
        sx = _prefix_window_sums(x, w)
        sy = _prefix_window_sums(y, w)
        sxx = _prefix_window_sums(x * x, w)
        syy = _prefix_window_sums(y * y, w)
        sxy = _prefix_window_sums(x * y, w)
        b_sub = b_arr[a0:a1]
        sub_out = np.full((a1 - a0, n_sess), np.nan, dtype=np.float64)
        with np.errstate(invalid="ignore", divide="ignore"):
            dof = cnt - 1.0
            v_xx = (sxx - (sx * sx) / cnt) / dof
            v_yy = (syy - (sy * sy) / cnt) / dof
            c_xy = (sxy - (sx * sy) / cnt) / dof
            ok = (cnt >= mp) & np.isfinite(b_sub)
            resid_var = np.maximum(0.0, v_yy - 2.0 * b_sub * c_xy + (b_sub**2) * v_xx)
            sub_out[ok] = np.sqrt(resid_var[ok])
        out[a0:a1] = sub_out
    return out


def _raise_to_day_quantile(vol: np.ndarray, quantile: float) -> None:
    """Lift every positive volatility to at least that day's ``quantile`` over all securities, in place."""
    if not 0.0 < quantile < 1.0:
        return
    for t in range(vol.shape[1]):
        col = vol[:, t]
        fin = np.isfinite(col) & (col > 0.0)
        if fin.any():
            vol[fin, t] = np.maximum(col[fin], float(np.quantile(col[fin], quantile)))


def norm_ppf_vec(p: np.ndarray) -> np.ndarray:
    """Vectorized Acklam rational approximation of Phi^-1(p) (max abs error < 1.15e-9)."""
    a = (
        -3.969683028665376e01,
        2.209460984245205e02,
        -2.759285104469687e02,
        1.383577518672690e02,
        -3.066479806614716e01,
        2.506628277459239e00,
    )
    b = (
        -5.447609879822406e01,
        1.615858368580409e02,
        -1.556989798598866e02,
        6.680131188771972e01,
        -1.328068155288572e01,
    )
    c = (
        -7.784894002430293e-03,
        -3.223964580411365e-01,
        -2.400758277161838e00,
        -2.549732539343734e00,
        4.374664141464968e00,
        2.938163982698783e00,
    )
    d = (
        7.784695709041462e-03,
        3.224671290700398e-01,
        2.445134137142996e00,
        3.754408661907416e00,
    )
    plow = 0.02425
    phigh = 1.0 - plow
    p_arr = np.asarray(p, dtype=np.float64)
    out = np.empty_like(p_arr)
    low = p_arr < plow
    high = p_arr > phigh
    mid = (~low) & (~high)
    if low.any():
        q = np.sqrt(-2.0 * np.log(p_arr[low]))
        out[low] = (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / (
            (((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1.0
        )
    if mid.any():
        q = p_arr[mid] - 0.5
        r = q * q
        out[mid] = ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) / (
            ((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1.0
        )
    if high.any():
        q = np.sqrt(-2.0 * np.log(1.0 - p_arr[high]))
        out[high] = -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / (
            (((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1.0
        )
    return out


def gauss_rank_cross_section(
    values: np.ndarray,
    sessions: np.ndarray,
    valid_mask: np.ndarray,
) -> np.ndarray:
    """Cross-sectional GaussRank ``Phi^-1((rank - 0.5) / M)`` per signal session."""
    vals = np.asarray(values, dtype=np.float64)
    sess = np.asarray(sessions)
    mask = np.asarray(valid_mask, dtype=bool) & np.isfinite(vals)
    out = np.full(len(vals), np.nan, dtype=np.float64)
    if not mask.any():
        return out
    valid_idx = np.flatnonzero(mask)
    sub_v = vals[valid_idx]
    sub_s = sess[valid_idx]
    if np.issubdtype(sub_s.dtype, np.integer):
        g_codes = sub_s.astype(np.int64, copy=False)
    else:
        g_codes = pd.factorize(sub_s, sort=False)[0].astype(np.int64, copy=False)

    k = len(valid_idx)
    order = np.lexsort((sub_v, g_codes))
    g_s = g_codes[order]
    v_s = sub_v[order]

    g_change = np.empty(k + 1, dtype=bool)
    g_change[0] = True
    g_change[k] = True
    if k > 1:
        g_change[1:k] = g_s[1:] != g_s[:-1]
    g_starts = np.flatnonzero(g_change[:-1])
    g_ends = np.flatnonzero(g_change[1:]) + 1
    g_lens = g_ends - g_starts
    elem_g_start = np.repeat(g_starts, g_lens)
    elem_g_len = np.repeat(g_lens, g_lens).astype(np.float64)
    ord_rank = (np.arange(k, dtype=np.float64) - elem_g_start) + 1.0

    t_change = np.empty(k + 1, dtype=bool)
    t_change[0] = True
    t_change[k] = True
    if k > 1:
        t_change[1:k] = (g_s[1:] != g_s[:-1]) | (v_s[1:] != v_s[:-1])
    t_starts = np.flatnonzero(t_change[:-1])
    t_ends = np.flatnonzero(t_change[1:]) + 1
    t_lens = t_ends - t_starts
    avg_rank = np.repeat(0.5 * (ord_rank[t_starts] + ord_rank[t_ends - 1]), t_lens)

    u = np.clip((avg_rank - 0.5) / elem_g_len, 1e-6, 1.0 - 1e-6)
    out[valid_idx[order]] = norm_ppf_vec(u)
    return out


def _returns_and_invalid(price_store: Any, assets: slice) -> tuple[np.ndarray, np.ndarray]:
    """Daily returns and the ``bar_invalid`` channel of a few securities, as float64 in memory."""
    return (
        price_store.channel("ret_1d")[assets].astype(np.float64),
        price_store.channel("bar_invalid")[assets].astype(np.float64),
    )


def _bad_bars(bar_invalid: np.ndarray) -> np.ndarray:
    return np.isfinite(bar_invalid) & (bar_invalid > 0.5)


def _beta_and_residual_vol(
    price_store: Any, mkt_ret: np.ndarray, rf_arr: np.ndarray, sessions: np.ndarray
) -> tuple[np.ndarray, np.ndarray]:
    """Floored Welch beta and residual volatility ``[N_assets, len(sessions)]`` at the session positions only.

    A security's own part needs its whole history, which is read for ``_CHUNK`` securities at a time. The day's median
    and floor need all securities, but only on the days that are asked for.
    """
    n_assets, n_sess = price_store.data.shape[:2]
    chunks = [slice(a0, min(n_assets, a0 + _CHUNK)) for a0 in range(0, n_assets, _CHUNK)]
    beta = np.empty((n_assets, len(sessions)), dtype=np.float64)
    for assets in chunks:
        ret, invalid = _returns_and_invalid(price_store, assets)
        slopes = _welch_slopes(ret, mkt_ret, rf_arr, bar_invalid=invalid, window=252, min_periods=200)
        beta[assets] = slopes[:, sessions]
    _fill_with_day_median(beta)
    vol = np.empty_like(beta)
    for assets in chunks:
        ret, invalid = _returns_and_invalid(price_store, assets)
        daily_beta = np.full((len(ret), n_sess), np.nan, dtype=np.float64)
        daily_beta[:, sessions] = beta[assets]
        own = _residual_vols(ret, mkt_ret, daily_beta, rf_arr, bar_invalid=invalid, window=63, min_periods=42)
        vol[assets] = own[:, sessions]
    _raise_to_day_quantile(vol, 0.10)
    return beta, vol


def _excess_return_prefixes(
    ret: np.ndarray, mkt_ret: np.ndarray, rf_arr: np.ndarray, bad_mask: np.ndarray
) -> tuple[np.ndarray, ...]:
    """Prefix sums of daily excess returns & market excess returns."""
    rm = mkt_ret - rf_arr
    rm_fin = np.isfinite(rm)[None, :]
    ri = np.where(bad_mask, np.nan, ret - rf_arr[None, :])
    rv_ok = np.isfinite(ri) & rm_fin
    rx = np.where(rv_ok, np.where(rm_fin, rm[None, :], 0.0), 0.0)
    ry = np.where(rv_ok, ri, 0.0)
    return _prefix_sums(rv_ok.astype(np.int32)), *(_prefix_sums(v) for v in (rx, ry, rx * rx, ry * ry, rx * ry))


def _prefix_sums(values: np.ndarray) -> np.ndarray:
    """``out[:, t]`` is the sum of the first ``t`` sessions."""
    out = np.zeros((values.shape[0], values.shape[1] + 1), dtype=values.dtype)
    np.cumsum(values, axis=1, out=out[:, 1:])
    return out


def _volume_and_levels(
    price_store: Any, assets: slice, bad_mask: np.ndarray
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Prefix counts and sums of dollar volume, and the clean level matrix, of a few securities."""
    close = price_store.channel("close_raw")[assets].astype(np.float64)
    volume = price_store.channel("volume_raw")[assets].astype(np.float64)
    ok_dv = ~bad_mask & np.isfinite(close) & (close > 0.0) & np.isfinite(volume) & (volume >= 0.0)
    # Clean level matrix (float32 suffices for drawdown ratios, 50% smaller)
    tr = price_store.channel("tr_index")[assets]
    has_tr = np.any(np.isfinite(tr) & (tr > 0.0), axis=1, keepdims=True)
    lvl = np.where(has_tr, tr, price_store.channel("close_adj")[assets])
    bad_l = bad_mask | ~(np.isfinite(lvl) & (lvl > 0.0))
    return (
        _prefix_sums(ok_dv.astype(np.int32)),
        _prefix_sums(np.where(ok_dv, close * volume, 0.0)),
        np.where(bad_l, np.nan, lvl).astype(np.float32),
    )


def _forward_risk_targets(
    h_int: int,
    ai: np.ndarray,
    si: np.ndarray,
    beta_row: np.ndarray,
    *,
    entry: np.ndarray,
    end: np.ndarray,
    in_cut: np.ndarray,
    excess_prefixes: tuple[np.ndarray, ...],
    volume_and_levels: tuple[np.ndarray, np.ndarray, np.ndarray],
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    n_rows = len(in_cut)
    rc_csum, rx_csum, ry_csum, rxx_csum, ryy_csum, rxy_csum = excess_prefixes
    dv_cnt_csum, dv_sum_csum, lvl = volume_and_levels
    # Cutoff-clamped dense forward risk targets over [entry .. end]
    fwd_rvol = np.full(n_rows, np.nan, dtype=np.float64)
    fwd_rel_dvol = np.full(n_rows, np.nan, dtype=np.float64)
    fwd_max_dd = np.full(n_rows, np.nan, dtype=np.float64)

    req_days = max(3, int(0.75 * h_int))
    if in_cut.any():
        ic_pos = np.flatnonzero(in_cut)
        a_ic = ai[ic_pos]
        e_ic = entry[ic_pos]
        x_ic = end[ic_pos]
        s_ic = si[ic_pos]
        b_ic = beta_row[ic_pos]

        c_w = (rc_csum[a_ic, x_ic + 1] - rc_csum[a_ic, e_ic]).astype(np.float64)
        sx_w = rx_csum[a_ic, x_ic + 1] - rx_csum[a_ic, e_ic]
        sy_w = ry_csum[a_ic, x_ic + 1] - ry_csum[a_ic, e_ic]
        sxx_w = rxx_csum[a_ic, x_ic + 1] - rxx_csum[a_ic, e_ic]
        syy_w = ryy_csum[a_ic, x_ic + 1] - ryy_csum[a_ic, e_ic]
        sxy_w = rxy_csum[a_ic, x_ic + 1] - rxy_csum[a_ic, e_ic]
        with np.errstate(invalid="ignore", divide="ignore"):
            dof_w = c_w - 1.0
            vxx_w = (sxx_w - (sx_w * sx_w) / c_w) / dof_w
            vyy_w = (syy_w - (sy_w * sy_w) / c_w) / dof_w
            cxy_w = (sxy_w - (sx_w * sy_w) / c_w) / dof_w
            ok_rv = (c_w >= req_days) & np.isfinite(b_ic)
            rvar_w = np.maximum(0.0, vyy_w - 2.0 * b_ic * cxy_w + (b_ic**2) * vxx_w)
            fwd_rvol[ic_pos[ok_rv]] = np.sqrt(rvar_w[ok_rv])

        # Forward mean dollar volume vs trailing 21d mean dollar volume
        f_cnt = dv_cnt_csum[a_ic, x_ic + 1] - dv_cnt_csum[a_ic, e_ic]
        f_sum = dv_sum_csum[a_ic, x_ic + 1] - dv_sum_csum[a_ic, e_ic]
        t_lo = np.maximum(0, s_ic - 20)
        t_cnt = dv_cnt_csum[a_ic, s_ic + 1] - dv_cnt_csum[a_ic, t_lo]
        t_sum = dv_sum_csum[a_ic, s_ic + 1] - dv_sum_csum[a_ic, t_lo]
        ok_dv_h = (f_cnt >= req_days) & (t_cnt >= 15) & (f_sum > 0.0) & (t_sum > 0.0)
        if ok_dv_h.any():
            f_mean = f_sum[ok_dv_h] / f_cnt[ok_dv_h]
            t_mean = t_sum[ok_dv_h] / t_cnt[ok_dv_h]
            fwd_rel_dvol[ic_pos[ok_dv_h]] = np.log(f_mean / t_mean)

        # Max peak-to-trough drawdown over [entry .. end]
        for j in range(len(ic_pos)):
            seg = lvl[a_ic[j], e_ic[j] : x_ic[j] + 1]
            fin = seg[np.isfinite(seg) & (seg > 0.0)]
            if len(fin) >= 2:
                run_max = np.maximum.accumulate(fin)
                fwd_max_dd[ic_pos[j]] = float(np.min(fin / run_max - 1.0))
    return fwd_rvol, fwd_rel_dvol, fwd_max_dd


def _risk_targets(
    price_store: Any,
    ai: np.ndarray,
    si: np.ndarray,
    in_cut: Mapping[int, np.ndarray],
    *,
    beta_row: np.ndarray,
    mkt_ret: np.ndarray,
    rf_arr: np.ndarray,
) -> dict[int, tuple[np.ndarray, ...]]:
    """Forward risk targets of every horizon in ``in_cut``, read for ``_CHUNK`` securities at a time."""
    out = {h: tuple(np.full(len(ai), np.nan, dtype=np.float64) for _ in range(3)) for h in in_cut}
    used = np.flatnonzero(np.logical_or.reduce(list(in_cut.values()))) if in_cut else np.zeros(0, dtype=np.int64)
    used = used[np.argsort(ai[used] // _CHUNK, kind="stable")]
    for rows in np.split(used, np.flatnonzero(np.diff(ai[used] // _CHUNK)) + 1):
        if not len(rows):
            continue
        first = int(ai[rows[0]]) // _CHUNK * _CHUNK
        assets = slice(first, first + _CHUNK)
        ret, invalid = _returns_and_invalid(price_store, assets)
        bad_mask = _bad_bars(invalid)
        excess_prefixes = _excess_return_prefixes(ret, mkt_ret, rf_arr, bad_mask)
        volume_and_levels = _volume_and_levels(price_store, assets, bad_mask)
        for h, inside in in_cut.items():
            found = _forward_risk_targets(
                h,
                ai[rows] - first,
                si[rows],
                beta_row[rows],
                entry=si[rows] + 1,
                end=si[rows] + h,
                in_cut=inside[rows],
                excess_prefixes=excess_prefixes,
                volume_and_levels=volume_and_levels,
            )
            for whole, part in zip(out[h], found, strict=True):
                whole[rows] = part
    return out


def _market_returns(price_store: Any, benchmark_idx: int) -> np.ndarray:
    """The benchmark's daily returns, or without one the mean of all securities, over valid bars."""
    if 0 <= benchmark_idx < len(price_store.data):
        ret, invalid = _returns_and_invalid(price_store, slice(benchmark_idx, benchmark_idx + 1))
        return np.where(_bad_bars(invalid), np.nan, ret)[0]
    ret, invalid = _returns_and_invalid(price_store, slice(None))
    with np.errstate(invalid="ignore"):
        return np.nanmean(np.where(_bad_bars(invalid), np.nan, ret), axis=0)


def attach_risk_adjusted_labels(
    labels_df: pd.DataFrame,
    anchors_frame: pd.DataFrame,
    price_store: Any,
    *,
    cal: clocks.Calendar,
    horizons: Sequence[int],
    rf_daily: Sequence[float] | np.ndarray | None = None,
    cutoff_date: date | None = None,
    benchmark_idx: int | None = None,
) -> pd.DataFrame:
    """Attach Welch 252d beta-adjusted IR / GaussRank labels and cutoff-clamped dense risk targets."""
    result = labels_df.copy()
    n_rows = len(result)
    if n_rows == 0 or price_store is None or price_store.data.shape[1] == 0:
        return result

    n_assets, n_sess = price_store.data.shape[0], price_store.data.shape[1]
    b_idx = price_store.benchmark_idx if benchmark_idx is None else int(benchmark_idx)
    mkt_ret = _market_returns(price_store, b_idx)

    rf_arr = np.zeros(n_sess, dtype=np.float64)
    if rf_daily is not None:
        raw_rf = np.asarray(rf_daily, dtype=np.float64)
        k_rf = min(len(raw_rf), n_sess)
        rf_arr[:k_rf] = np.where(np.isfinite(raw_rf[:k_rf]), raw_rf[:k_rf], 0.0)

    ai = anchors_frame["asset_idx"].to_numpy(dtype=np.int64, copy=False)
    si = anchors_frame["session_idx"].to_numpy(dtype=np.int64, copy=False)
    in_bounds = (ai >= 0) & (ai < n_assets) & (si >= 0) & (si < n_sess)

    beta_row = np.full(n_rows, np.nan, dtype=np.float64)
    rvol_row = np.full(n_rows, np.nan, dtype=np.float64)
    signal_sessions, signal_pos = np.unique(si[in_bounds], return_inverse=True)
    beta, rvol = _beta_and_residual_vol(price_store, mkt_ret, rf_arr, signal_sessions)
    beta_row[in_bounds] = beta[ai[in_bounds], signal_pos]
    rvol_row[in_bounds] = rvol[ai[in_bounds], signal_pos]
    del beta, rvol
    result["welch_beta_252d"] = beta_row
    result["resid_vol_63d"] = rvol_row

    last_idx = n_sess - 1
    if cutoff_date is not None and len(cal.days):
        last_idx = min(
            last_idx,
            int(np.searchsorted(np.array(cal.days, dtype=object), cutoff_date, side="right")) - 1,
        )

    # Prefix log(1 + rf) for O(1) compounded horizon risk-free return over [entry .. end]
    log_rf_csum = np.zeros(n_sess + 1, dtype=np.float64)
    np.cumsum(np.log1p(np.clip(rf_arr, -0.5, 1.0)), out=log_rf_csum[1:])

    entry = si + 1
    in_cut = {int(h): in_bounds & (entry >= 0) & (si + int(h) <= last_idx) for h in horizons}
    risk = _risk_targets(price_store, ai, si, in_cut, beta_row=beta_row, mkt_ret=mkt_ret, rf_arr=rf_arr)

    is_bench = (
        anchors_frame["is_benchmark"].fillna(False).to_numpy(dtype=bool)
        if "is_benchmark" in anchors_frame.columns
        else np.zeros(n_rows, dtype=bool)
    )
    sessions_col = result["signal_session"].to_numpy()

    for h in horizons:
        h_int = int(h)
        src_prefix = f"h{h_int}_" if f"h{h_int}_asset_return" in result.columns else ""
        a_ret = pd.to_numeric(result.get(f"{src_prefix}asset_return"), errors="coerce").to_numpy(dtype=np.float64)
        b_ret = pd.to_numeric(result.get(f"{src_prefix}benchmark_return"), errors="coerce").to_numpy(dtype=np.float64)
        pair_ok = (
            result[f"{src_prefix}pair_valid"].fillna(False).to_numpy(dtype=bool)
            if f"{src_prefix}pair_valid" in result.columns
            else (np.isfinite(a_ret) & np.isfinite(b_ret))
        )
        trainable = (
            result[f"trainable_{h_int}d"].fillna(False).to_numpy(dtype=bool)
            if f"trainable_{h_int}d" in result.columns
            else pair_ok
        )

        inside = in_cut[h_int]
        rf_h = np.full(n_rows, np.nan, dtype=np.float64)
        if inside.any():
            rf_h[inside] = np.expm1(log_rf_csum[si[inside] + h_int + 1] - log_rf_csum[entry[inside]])

        beta_adj = np.where(
            pair_ok & inside & np.isfinite(beta_row) & np.isfinite(rf_h),
            (a_ret - rf_h) - beta_row * (b_ret - rf_h),
            np.nan,
        )
        sigma_h = rvol_row * math.sqrt(float(h_int))
        ir_ret = np.where(
            np.isfinite(beta_adj) & np.isfinite(sigma_h) & (sigma_h > 1e-8),
            beta_adj / sigma_h,
            np.nan,
        )
        gr_rank = gauss_rank_cross_section(ir_ret, sessions_col, trainable & ~is_bench & inside)

        fwd_rvol, fwd_rel_dvol, fwd_max_dd = risk[h_int]
        result[f"h{h_int}_rf_return"] = rf_h
        result[f"h{h_int}_beta_adj_return"] = beta_adj
        result[f"h{h_int}_ir_return"] = ir_ret
        result[f"h{h_int}_gauss_rank"] = gr_rank
        result[f"h{h_int}_fwd_rvol"] = fwd_rvol
        result[f"h{h_int}_fwd_max_dd"] = fwd_max_dd
        result[f"h{h_int}_fwd_rel_dvol"] = fwd_rel_dvol

    return result


# ---------------------------------------------------------------------------
# Multi-horizon residual labels (opt-in; computed from training bundle contents)
# ---------------------------------------------------------------------------

RESIDUAL_LABEL_VERSION = "residual-labels-v1"
# Forward targets ``h{H}_<suffix>``: they read returns after the signal session and are
# masked by label maturity in training views.
RESIDUAL_FORWARD_SUFFIXES: tuple[str, ...] = (
    "sector_beta_adj_return",
    "sector_beta_gauss_rank",
    "barra_resid_return",
    "barra_resid_gauss_rank",
    "fwd_capm_resid_vol",
    "fwd_sector_resid_vol",
)
# Trailing causal inputs ``<prefix>_{H}d``: they read returns up to the signal session
# only. The name ``resid_vol_{H}d`` is deliberately not used: ``resid_vol_63d`` already
# names the floored daily-unit residual volatility of the compact labels.
RESIDUAL_TRAILING_PREFIXES: tuple[str, ...] = ("capm_resid_vol", "sector_resid_vol")
RESIDUAL_LIMITATIONS: tuple[str, ...] = (
    "FF12 sectors come from SIC codes, which may not be point in time.",
    "Daily residual volatilities ignore the risk-free rate (about 1e-6 per day).",
    ("Inputs are float32 price channels; assets without total-return levels use vendor-adjusted closes."),
    (
        "Barra-style residuals use one weighted least-squares fit per signal session "
        "(no pooling across sessions, no Huber weights)."
    ),
)
FF12_UNKNOWN = 12
MCAP_MIN_USD = 1e6
_RESIDUAL_TRAILING_MIN_WINDOW = 63
_CHUNK = 256


def residual_label_columns(horizon: int) -> tuple[tuple[str, ...], tuple[str, ...]]:
    """``(forward, trailing)`` residual label column names for one horizon."""
    h = int(horizon)
    forward = tuple(f"h{h}_{suffix}" for suffix in RESIDUAL_FORWARD_SUFFIXES)
    trailing = tuple(f"{prefix}_{h}d" for prefix in RESIDUAL_TRAILING_PREFIXES)
    return forward, trailing


def _session_codes(values: Any) -> np.ndarray:
    arr = np.asarray(values)
    if np.issubdtype(arr.dtype, np.integer):
        return arr.astype(np.int64, copy=False)
    return pd.factorize(pd.Series(arr, dtype=object), sort=True)[0].astype(np.int64)


def _ff12_codes(values: Any, n: int) -> np.ndarray:
    if values is None:
        return np.full(n, FF12_UNKNOWN, dtype=np.int64)
    raw = pd.to_numeric(pd.Series(np.asarray(values).reshape(-1)), errors="coerce")
    arr = raw.to_numpy(dtype=np.float64)
    ok = np.isfinite(arr) & (arr >= 0) & (arr < FF12_UNKNOWN)
    return np.where(ok, np.nan_to_num(arr), FF12_UNKNOWN).astype(np.int64)


def _session_groups(codes: np.ndarray, rows: np.ndarray) -> list[np.ndarray]:
    """Row indices of ``rows`` grouped by session code (ascending)."""
    if len(rows) == 0:
        return []
    sub = codes[rows]
    order = np.argsort(sub, kind="stable")
    ordered = rows[order]
    breaks = np.flatnonzero(sub[order][1:] != sub[order][:-1]) + 1
    return np.split(ordered, breaks)


def _robust_mean(values: np.ndarray) -> float:
    """Mean after clipping to median +/- 3 * 1.4826 * MAD (no clipping when MAD is 0)."""
    med = float(np.median(values))
    scale = 1.4826 * float(np.median(np.abs(values - med)))
    if scale > 0.0:
        values = np.clip(values, med - 3.0 * scale, med + 3.0 * scale)
    return float(np.mean(values))


def sector_beta_adjusted(
    base: np.ndarray,
    session_codes: Any,
    ff12: Any,
    population: np.ndarray,
    *,
    min_group: int = NEUTRAL_MIN_GROUP,
) -> tuple[np.ndarray, np.ndarray]:
    """``base`` minus its FF12 sector's robust mean within each signal session.

    The robust mean clips to median +/- 3 MAD-sigmas and averages with equal weights,
    over ``population`` rows only. A sector with fewer than ``min_group`` rows, and the
    unknown sector (code 12), use the session's robust mean over the whole population
    instead (flagged in the second array). Rows outside the population are NaN.
    """
    vals = np.asarray(base, dtype=np.float64)
    n = len(vals)
    codes = _session_codes(session_codes)
    sectors = _ff12_codes(ff12, n)
    pop = np.asarray(population, dtype=bool) & np.isfinite(vals)
    adj = np.full(n, np.nan, dtype=np.float64)
    fallback = np.zeros(n, dtype=bool)
    for rows in _session_groups(codes, np.flatnonzero(pop)):
        sec = sectors[rows]
        means = np.full(len(rows), _robust_mean(vals[rows]), dtype=np.float64)
        used_session = np.ones(len(rows), dtype=bool)
        for code in np.unique(sec):
            if code >= FF12_UNKNOWN:
                continue
            members = sec == code
            if int(members.sum()) >= int(min_group):
                means[members] = _robust_mean(vals[rows[members]])
                used_session[members] = False
        adj[rows] = vals[rows] - means
        fallback[rows] = used_session
    return adj, fallback


def _clip_pct(values: np.ndarray, pct: tuple[float, float]) -> np.ndarray:
    lo, hi = np.percentile(values, [float(pct[0]), float(pct[1])])
    return np.clip(values, lo, hi)


def _weighted_zscore(raw: np.ndarray, weights: np.ndarray) -> np.ndarray:
    """``(x - weighted mean) / equal-weight std`` clipped to +/-3; missing becomes 0."""
    out = np.zeros(len(raw), dtype=np.float64)
    fin = np.isfinite(raw)
    if int(fin.sum()) < 2:
        return out
    x = raw[fin]
    w = weights[fin]
    mean = float(np.sum(w * x) / np.sum(w)) if np.sum(w) > 0 else float(np.mean(x))
    std = float(np.std(x, ddof=1))
    if not np.isfinite(std) or std <= 1e-12:
        return out
    out[fin] = np.clip((x - mean) / std, -3.0, 3.0)
    return out


def barra_residuals(
    y: np.ndarray,
    session_codes: Any,
    ff12: Any,
    beta: np.ndarray,
    mcap_usd: np.ndarray | None,
    *,
    rvol63: np.ndarray | None,
    population: np.ndarray,
    min_group: int = NEUTRAL_MIN_GROUP,
    winsor_pct: tuple[float, float] = (1.0, 99.0),
    mcap_bound_usd: float = MCAP_BOUND_USD,
    min_obs: int = 30,
    size_score: np.ndarray | None = None,
) -> tuple[np.ndarray, dict[str, Any]]:
    """Per-session weighted least-squares residuals on same-day causal exposures.

    Exposures per signal session: Welch beta (clipped to the session's ``winsor_pct``
    percentiles), size and volatility scores (log market cap and log trailing 63-day
    volatility, centred on the weighted mean, divided by the equal-weight std, clipped
    to +/-3, missing set to 0) and FF12 sector dummies. Sectors with fewer than
    ``min_group`` rows share one pooled dummy. There is no intercept because the
    dummies span it, so a session constant (benchmark leg, risk-free rate) does not
    change the residual. Weights are ``sqrt(market cap)`` after bounding market cap to
    ``[1e6, mcap_bound_usd]`` and winsorizing it to the session percentiles; a missing
    market cap takes the median weight and a session without any uses equal weights
    (``size_score`` then supplies the size exposure when given). The fit uses ``y``
    winsorized to the session percentiles; the residual is the raw ``y`` minus the
    fitted value. Sessions with fewer than ``max(min_obs, 3 * columns)`` rows stay NaN.
    Huber weighting and cross-session pooling are out of scope.
    """
    yv_all = np.asarray(y, dtype=np.float64)
    n = len(yv_all)
    codes = _session_codes(session_codes)
    sectors = _ff12_codes(ff12, n)
    beta_all = np.asarray(beta, dtype=np.float64)
    mcap_all = None if mcap_usd is None else np.asarray(mcap_usd, dtype=np.float64).copy()
    rvol_all = None if rvol63 is None else np.asarray(rvol63, dtype=np.float64)
    size_all = None if size_score is None else np.asarray(size_score, dtype=np.float64)
    pop = np.asarray(population, dtype=bool) & np.isfinite(yv_all) & np.isfinite(beta_all)
    resid = np.full(n, np.nan, dtype=np.float64)
    meta: dict[str, Any] = {
        "sessions_total": 0,
        "sessions_fitted": 0,
        "sessions_skipped": 0,
        "sessions_equal_weight": 0,
        "mcap_invalid_rows": 0,
        "rows_fitted": 0,
    }
    for rows in _session_groups(codes, np.flatnonzero(pop)):
        meta["sessions_total"] += 1
        m = len(rows)
        yv = yv_all[rows]
        if mcap_all is not None:
            mc = mcap_all[rows]
            with np.errstate(invalid="ignore"):
                mc_ok = np.isfinite(mc) & (mc >= MCAP_MIN_USD) & (mc <= mcap_bound_usd)
            meta["mcap_invalid_rows"] += int((~mc_ok).sum())
        else:
            mc = np.full(m, np.nan)
            mc_ok = np.zeros(m, dtype=bool)
        size_raw = np.full(m, np.nan, dtype=np.float64)
        if mc_ok.any():
            mc_w = _clip_pct(mc[mc_ok], winsor_pct)
            w = np.empty(m, dtype=np.float64)
            w[mc_ok] = np.sqrt(mc_w)
            w[~mc_ok] = float(np.median(w[mc_ok]))
            size_raw[mc_ok] = np.log(mc_w)
        else:
            w = np.ones(m, dtype=np.float64)
            meta["sessions_equal_weight"] += 1
            if size_all is not None:
                size_raw = size_all[rows].copy()
        exposures = [
            _clip_pct(beta_all[rows], winsor_pct),
            _weighted_zscore(size_raw, w),
        ]
        if rvol_all is not None:
            rv = rvol_all[rows]
            with np.errstate(divide="ignore", invalid="ignore"):
                log_rv = np.where(np.isfinite(rv) & (rv > 0.0), np.log(rv), np.nan)
            exposures.append(_weighted_zscore(log_rv, w))
        columns = [col for col in exposures if float(np.var(col)) >= 1e-12]
        sec = sectors[rows]
        pooled = np.ones(m, dtype=bool)
        for code in range(FF12_UNKNOWN + 1):
            members = sec == code
            if int(members.sum()) >= int(min_group):
                columns.append(members.astype(np.float64))
                pooled &= ~members
        if pooled.any():
            columns.append(pooled.astype(np.float64))
        design = np.column_stack(columns)
        if m < max(int(min_obs), 3 * design.shape[1]):
            meta["sessions_skipped"] += 1
            continue
        y_fit = _clip_pct(yv, winsor_pct)
        sw = np.sqrt(w)
        coef = np.linalg.lstsq(sw[:, None] * design, sw * y_fit, rcond=None)[0]
        resid[rows] = yv - design @ coef
        meta["sessions_fitted"] += 1
        meta["rows_fitted"] += m
    return resid, meta


def sector_factor_residuals(
    ret: np.ndarray,
    rm: np.ndarray,
    beta_mat: np.ndarray,
    sector_map: np.ndarray,
    member_map: np.ndarray,
    *,
    min_group: int = NEUTRAL_MIN_GROUP,
) -> np.ndarray:
    """Leave-one-out FF12 sector mean of daily CAPM residuals, float64 ``[N, T]``.

    The daily residual is ``e[b, d] = r[b, d] - beta[b, d - 1] * rm[d]`` (yesterday's
    beta). A name counts on day ``d`` when it is a member with a known sector (< 12) and
    a finite residual. A counted name's value excludes its own residual; a sector with
    fewer than ``min_group`` other names, and the unknown sector, use the market-wide
    mean of the other counted names instead.
    """
    r_all = np.asarray(ret, dtype=np.float64)
    n_assets, n_sess = r_all.shape
    out = np.full((n_assets, n_sess), np.nan, dtype=np.float64)
    if n_assets == 0 or n_sess == 0:
        return out
    rm_row = np.asarray(rm, dtype=np.float64)[:n_sess][None, :]
    beta_all = np.asarray(beta_mat, dtype=np.float64)
    sec_all = np.asarray(sector_map)
    mem_all = np.asarray(member_map, dtype=bool)
    day = np.arange(n_sess, dtype=np.int64)[None, :]

    def residuals(a0: int, a1: int) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
        prev = np.full((a1 - a0, n_sess), np.nan, dtype=np.float64)
        prev[:, 1:] = beta_all[a0:a1, :-1]
        e = r_all[a0:a1] - prev * rm_row
        sec = sec_all[a0:a1].astype(np.int64)
        known = (sec >= 0) & (sec < FF12_UNKNOWN)
        counted = mem_all[a0:a1] & known & np.isfinite(e)
        return e, np.where(known, sec, 0), counted

    sums = np.zeros(FF12_UNKNOWN * n_sess, dtype=np.float64)
    counts = np.zeros(FF12_UNKNOWN * n_sess, dtype=np.float64)
    for a0 in range(0, n_assets, _CHUNK):
        a1 = min(n_assets, a0 + _CHUNK)
        e, sec, counted = residuals(a0, a1)
        flat = (sec * n_sess + day)[counted]
        sums += np.bincount(flat, weights=e[counted], minlength=len(sums))
        counts += np.bincount(flat, minlength=len(counts)).astype(np.float64)
    sums = sums.reshape(FF12_UNKNOWN, n_sess)
    counts = counts.reshape(FF12_UNKNOWN, n_sess)
    sum_all = sums.sum(axis=0)[None, :]
    count_all = counts.sum(axis=0)[None, :]
    for a0 in range(0, n_assets, _CHUNK):
        a1 = min(n_assets, a0 + _CHUNK)
        e, sec, counted = residuals(a0, a1)
        known = (sec_all[a0:a1] >= 0) & (sec_all[a0:a1] < FF12_UNKNOWN)
        own = np.where(counted, e, 0.0)
        mine = counted.astype(np.float64)
        n_sector = counts[sec, day] - mine
        n_market = count_all - mine
        with np.errstate(invalid="ignore", divide="ignore"):
            sector_mean = (sums[sec, day] - own) / n_sector
            market_mean = np.where(n_market >= 1.0, (sum_all - own) / n_market, np.nan)
        out[a0:a1] = np.where(known & (n_sector >= float(min_group)), sector_mean, market_mean)
    return out


def _window_moment(c: np.ndarray, sa: np.ndarray, sb: np.ndarray, sab: np.ndarray) -> np.ndarray:
    return (sab - sa * sb / c) / (c - 1.0)


def _prefix(arr: np.ndarray) -> np.ndarray:
    pre = np.zeros((arr.shape[0], arr.shape[1] + 1), dtype=np.float64)
    np.cumsum(arr, axis=1, out=pre[:, 1:])
    return pre


def _moment_prefixes(y: np.ndarray, x_row: np.ndarray, z: np.ndarray) -> dict[str, np.ndarray]:
    """Per-asset prefix sums for CAPM (``c*``) and CAPM + sector (``s*``) moments."""
    ok_c = np.isfinite(y) & np.isfinite(x_row)
    ok_s = ok_c & np.isfinite(z)
    sums: dict[str, np.ndarray] = {}
    for tag, ok in (("c", ok_c), ("s", ok_s)):
        xv = np.where(ok, x_row, 0.0)
        yv = np.where(ok, y, 0.0)
        sums[f"{tag}n"] = _prefix(ok.astype(np.float64))
        sums[f"{tag}x"] = _prefix(xv)
        sums[f"{tag}y"] = _prefix(yv)
        sums[f"{tag}xx"] = _prefix(xv * xv)
        sums[f"{tag}yy"] = _prefix(yv * yv)
        sums[f"{tag}xy"] = _prefix(xv * yv)
        if tag == "s":
            zv = np.where(ok, z, 0.0)
            sums["sz"] = _prefix(zv)
            sums["szz"] = _prefix(zv * zv)
            sums["syz"] = _prefix(yv * zv)
            sums["sxz"] = _prefix(xv * zv)
    return sums


def _window_vols(
    sums: Mapping[str, np.ndarray],
    loc: np.ndarray,
    lo: np.ndarray,
    hi: np.ndarray,
    beta: np.ndarray,
    *,
    rows_ok: np.ndarray,
    need: float,
    horizon: int,
) -> tuple[np.ndarray, np.ndarray]:
    """CAPM and sector residual std over inclusive windows ``[lo, hi]``, times sqrt(H)."""
    capm = np.full(len(lo), np.nan, dtype=np.float64)
    sector = np.full(len(lo), np.nan, dtype=np.float64)
    if not rows_ok.any():
        return capm, sector
    loc_k, lo_k, hi_k, b = loc[rows_ok], lo[rows_ok], hi[rows_ok], beta[rows_ok]

    def win(name: str) -> np.ndarray:
        pre = sums[name]
        return pre[loc_k, hi_k + 1] - pre[loc_k, lo_k]

    with np.errstate(invalid="ignore", divide="ignore"):
        cn, cx, cy = win("cn"), win("cx"), win("cy")
        var_c = (
            _window_moment(cn, cy, cy, win("cyy"))
            + b**2 * _window_moment(cn, cx, cx, win("cxx"))
            - 2.0 * b * _window_moment(cn, cx, cy, win("cxy"))
        )
        sn, sx, sy, sz = win("sn"), win("sx"), win("sy"), win("sz")
        var_s = (
            _window_moment(sn, sy, sy, win("syy"))
            + b**2 * _window_moment(sn, sx, sx, win("sxx"))
            - 2.0 * b * _window_moment(sn, sx, sy, win("sxy"))
            + _window_moment(sn, sz, sz, win("szz"))
            - 2.0 * _window_moment(sn, sy, sz, win("syz"))
            + 2.0 * b * _window_moment(sn, sx, sz, win("sxz"))
        )
    scale = math.sqrt(float(horizon))
    good_c = np.isfinite(b) & (cn >= need) & (cn >= 2.0)
    good_s = np.isfinite(b) & (sn >= need) & (sn >= 2.0)
    capm_k = np.full(len(lo_k), np.nan, dtype=np.float64)
    sector_k = np.full(len(lo_k), np.nan, dtype=np.float64)
    capm_k[good_c] = np.sqrt(np.maximum(var_c[good_c], 0.0)) * scale
    sector_k[good_s] = np.sqrt(np.maximum(var_s[good_s], 0.0)) * scale
    capm[rows_ok] = capm_k
    sector[rows_ok] = sector_k
    return capm, sector


def residual_vol_labels(
    ret: np.ndarray,
    rm: np.ndarray,
    bar_invalid: np.ndarray | None,
    sr_loo: np.ndarray,
    *,
    asset_idx: np.ndarray,
    session_idx: np.ndarray,
    beta_row: np.ndarray,
    horizons: Sequence[int],
    last_idx: int,
    exit_known: Mapping[int, np.ndarray] | None = None,
) -> dict[str, np.ndarray]:
    """CAPM and CAPM + sector residual volatilities per row, scaled to ``sqrt(H)``.

    With ``y`` the asset's daily return, ``x`` the benchmark's and ``z`` the asset's
    leave-one-out sector residual mean, and ``b`` the row's Welch beta::

        var_capm   = Var(y) + b^2 Var(x) - 2 b Cov(x, y)
        var_sector = var_capm + Var(z) - 2 Cov(y, z) + 2 b Cov(x, z)

    (sample moments, ddof=1). CAPM moments use days with finite ``x`` and ``y``; sector
    moments also need a finite ``z``. ``h{H}_fwd_capm_resid_vol`` and
    ``h{H}_fwd_sector_resid_vol`` read the forward window ``[s + 1, s + H]`` (it must end
    by ``last_idx`` and hold ``max(3, int(0.75 H))`` valid days, the rule of
    ``h{H}_fwd_rvol``). ``capm_resid_vol_{H}d`` and ``sector_resid_vol_{H}d`` read the
    trailing window ``[s - W + 1, s]`` with ``W = max(H, 63)`` and need
    ``ceil(0.75 W)`` valid days. Every value is ``std * sqrt(H)``.
    """
    r_all = np.asarray(ret, dtype=np.float64)
    n_assets, n_sess = r_all.shape
    ai = np.asarray(asset_idx, dtype=np.int64)
    si = np.asarray(session_idx, dtype=np.int64)
    b_row = np.asarray(beta_row, dtype=np.float64)
    n_rows = len(ai)
    horizon_list = [int(h) for h in horizons]
    out: dict[str, np.ndarray] = {}
    for h in horizon_list:
        fwd, trail = residual_label_columns(h)
        for name in (fwd[4], fwd[5], *trail):
            out[name] = np.full(n_rows, np.nan, dtype=np.float64)
    in_bounds = (ai >= 0) & (ai < n_assets) & (si >= 0) & (si < n_sess)
    if n_rows == 0 or n_sess == 0 or not in_bounds.any():
        return out
    x_row = np.asarray(rm, dtype=np.float64)[:n_sess][None, :]
    z_all = np.asarray(sr_loo, dtype=np.float64)
    inv = None if bar_invalid is None else np.asarray(bar_invalid, dtype=np.float64)
    rows_all = np.flatnonzero(in_bounds)
    rows_all = rows_all[np.argsort(ai[rows_all], kind="stable")]
    row_assets = ai[rows_all]
    end_cap = min(int(last_idx), n_sess - 1)
    for a0 in range(0, n_assets, _CHUNK):
        a1 = min(n_assets, a0 + _CHUNK)
        lo_r, hi_r = np.searchsorted(row_assets, [a0, a1])
        if lo_r == hi_r:
            continue
        rows = rows_all[lo_r:hi_r]
        loc = ai[rows] - a0
        s = si[rows]
        b = b_row[rows]
        y = r_all[a0:a1]
        if inv is not None:
            y = np.where(np.isfinite(inv[a0:a1]) & (inv[a0:a1] > 0.5), np.nan, y)
        sums = _moment_prefixes(y, x_row, z_all[a0:a1])
        for h in horizon_list:
            fwd, trail = residual_label_columns(h)
            f_ok = s + h <= end_cap
            if exit_known is not None and h in exit_known:
                f_ok &= np.asarray(exit_known[h], dtype=bool)[rows]
            capm_f, sector_f = _window_vols(
                sums,
                loc,
                np.minimum(s + 1, n_sess - 1),
                np.minimum(s + h, n_sess - 1),
                b,
                rows_ok=f_ok,
                need=float(max(3, int(0.75 * h))),
                horizon=h,
            )
            out[fwd[4]][rows] = capm_f
            out[fwd[5]][rows] = sector_f
            w = max(h, _RESIDUAL_TRAILING_MIN_WINDOW)
            capm_t, sector_t = _window_vols(
                sums,
                loc,
                np.maximum(0, s - w + 1),
                s,
                b,
                rows_ok=np.ones(len(rows), dtype=bool),
                need=float(math.ceil(0.75 * w)),
                horizon=h,
            )
            out[trail[0]][rows] = capm_t
            out[trail[1]][rows] = sector_t
        del sums
    return out


def rolling_std_causal(arr: np.ndarray, window: int, min_periods: int) -> np.ndarray:
    """Trailing sample std (ddof=1) along axis 1 over finite values, 256-row chunks."""
    a = np.asarray(arr, dtype=np.float64)
    out = np.full(a.shape, np.nan, dtype=np.float64)
    mp = max(2, int(min_periods))
    for a0 in range(0, a.shape[0], _CHUNK):
        sub = a[a0 : a0 + _CHUNK]
        fin = np.isfinite(sub)
        vals = np.where(fin, sub, 0.0)
        cnt = _prefix_window_sums(fin.astype(np.float64), int(window))
        s1 = _prefix_window_sums(vals, int(window))
        s2 = _prefix_window_sums(vals * vals, int(window))
        with np.errstate(invalid="ignore", divide="ignore"):
            var = (s2 - s1 * s1 / cnt) / (cnt - 1.0)
        ok = cnt >= mp
        block = np.full(sub.shape, np.nan, dtype=np.float64)
        block[ok] = np.sqrt(np.maximum(var[ok], 0.0))
        out[a0 : a0 + _CHUNK] = block
    return out


def _residual_horizons(values: Iterable[int]) -> list[int]:
    found, _ = horizons(list(values))
    return found


def _weight_basis(per_horizon: Mapping[str, Mapping[str, Any]]) -> str:
    total = sum(int(v.get("sessions_total", 0)) for v in per_horizon.values())
    equal = sum(int(v.get("sessions_equal_weight", 0)) for v in per_horizon.values())
    if equal == 0:
        return "sqrt_market_cap"
    return "equal" if equal == total else "mixed"


def _label_array(labels: Any, name: str) -> np.ndarray | None:
    if isinstance(labels, pd.DataFrame):
        return labels[name].to_numpy() if name in labels.columns else None
    value = labels.get(name) if isinstance(labels, Mapping) else None
    return None if value is None else np.asarray(value)


def _exit_known(values: np.ndarray) -> np.ndarray:
    return np.array(
        [v is not None and not (isinstance(v, float) and math.isnan(v)) and v != "" for v in values.tolist()],
        dtype=bool,
    )


def sector_membership_maps(
    anchors: pd.DataFrame, ind_ff12: Any, shape: tuple[int, int]
) -> tuple[np.ndarray, np.ndarray]:
    """``(sector_map int8 [N, T], member_map bool [N, T])`` forward-filled from anchors.

    A member is an in-universe, non-benchmark anchor row; its FF12 code (12 = unknown)
    holds from its signal session for at most twice the median sampling step in
    sessions, so a name that leaves the anchors is not kept forever. Only anchors on or
    before a day decide that day's value.
    """
    n_assets, n_sess = shape
    ai = anchors["asset_idx"].to_numpy(dtype=np.int64)
    si = anchors["session_idx"].to_numpy(dtype=np.int64)
    in_uni = (
        anchors["in_universe"].fillna(True).to_numpy(dtype=bool)
        if "in_universe" in anchors.columns
        else np.ones(len(ai), dtype=bool)
    )
    bench = (
        anchors["is_benchmark"].fillna(False).to_numpy(dtype=bool)
        if "is_benchmark" in anchors.columns
        else np.zeros(len(ai), dtype=bool)
    )
    codes = _ff12_codes(ind_ff12, len(ai))
    ok = (ai >= 0) & (ai < n_assets) & (si >= 0) & (si < n_sess)
    steps = np.diff(np.unique(si[ok])) if ok.any() else np.array([], dtype=np.int64)
    limit = 2 * max(1, int(np.median(steps))) if len(steps) else 2
    value = np.full((n_assets, n_sess), -1, dtype=np.int8)
    value[ai[ok], si[ok]] = np.where(in_uni[ok] & ~bench[ok], codes[ok], FF12_UNKNOWN + 1).astype(np.int8)
    day = np.arange(n_sess, dtype=np.int32)[None, :]
    last = np.where(value >= 0, day, -1).astype(np.int32)
    np.maximum.accumulate(last, axis=1, out=last)
    filled = np.take_along_axis(value, np.maximum(last, 0), axis=1)
    fresh = (last >= 0) & (day - last <= limit)
    member = fresh & (filled >= 0) & (filled <= FF12_UNKNOWN)
    sector = np.where(member & (filled < FF12_UNKNOWN), filled, FF12_UNKNOWN)
    return sector.astype(np.int8), member


def attach_residual_labels(
    labels: Mapping[str, np.ndarray] | pd.DataFrame,
    anchors: pd.DataFrame,
    price_store: Any,
    ind_ff12: Any,
    *,
    horizons: Sequence[int],
    sig_ordinals: np.ndarray | None = None,
    size_score: np.ndarray | None = None,
    min_obs: int = 30,
) -> tuple[dict[str, np.ndarray], dict[str, Any]]:
    """Sector-adjusted, Barra-style and residual-volatility labels per horizon.

    Returns float32 columns aligned with ``anchors`` and a metadata dict. For each
    ``H`` in ``horizons`` (the compact labels must hold ``h{H}_exit_session``,
    ``forward_excess_return_{H}d``, ``h{H}_beta_adj_return`` and ``trainable_{H}d``):

    - ``h{H}_sector_beta_adj_return``: ``h{H}_beta_adj_return`` minus the robust mean of
      its FF12 sector in the same signal session (session mean when the sector has fewer
      than 5 names); ``h{H}_sector_beta_gauss_rank`` ranks that raw value, whereas
      ``h{H}_gauss_rank`` ranks the beta-adjusted return divided by its volatility.
    - ``h{H}_barra_resid_return`` / ``h{H}_barra_resid_gauss_rank``: the per-session
      weighted least-squares residual of ``forward_excess_return_{H}d`` on same-day
      exposures (see :func:`barra_residuals`).
    - ``h{H}_fwd_capm_resid_vol`` / ``h{H}_fwd_sector_resid_vol`` (forward) and
      ``capm_resid_vol_{H}d`` / ``sector_resid_vol_{H}d`` (trailing): see
      :func:`residual_vol_labels`.

    Leakage: every cross-sectional statistic is computed within one signal session and
    label maturity is uniform within a session (the exit is the H-th session after the
    signal), so computing once on a whole bundle and masking immature rows per
    ``as_of`` reads nothing after ``as_of``. Daily inputs (betas, sector residual means,
    membership) at day ``d`` use days up to ``d`` only.
    """
    horizon_list = _residual_horizons(horizons)
    n = len(anchors)
    ai = anchors["asset_idx"].to_numpy(dtype=np.int64)
    si = anchors["session_idx"].to_numpy(dtype=np.int64)
    in_uni = (
        anchors["in_universe"].fillna(True).to_numpy(dtype=bool)
        if "in_universe" in anchors.columns
        else np.ones(n, dtype=bool)
    )
    bench = (
        anchors["is_benchmark"].fillna(False).to_numpy(dtype=bool)
        if "is_benchmark" in anchors.columns
        else np.zeros(n, dtype=bool)
    )
    codes = si if sig_ordinals is None else np.asarray(sig_ordinals)
    required: dict[int, dict[str, np.ndarray]] = {}
    for h in horizon_list:
        found = {}
        for name in (
            f"h{h}_exit_session",
            f"forward_excess_return_{h}d",
            f"h{h}_beta_adj_return",
            f"trainable_{h}d",
        ):
            arr = _label_array(labels, name)
            if arr is None or len(arr) != n:
                raise ValueError(f"RESIDUAL_HORIZON_UNAVAILABLE: {name} is missing for horizon {h}")
            found[name] = arr
        required[h] = found

    data = price_store.data
    n_assets, n_sess = int(data.shape[0]), int(data.shape[1])
    bar_inv = np.asarray(price_store.channel("bar_invalid"), dtype=np.float64)
    bad = np.isfinite(bar_inv) & (bar_inv > 0.5)
    del bar_inv
    ret = np.asarray(price_store.channel("ret_1d"), dtype=np.float64)
    ret[bad] = np.nan
    del bad
    b_idx = int(getattr(price_store, "benchmark_idx", -1))
    if 0 <= b_idx < n_assets:
        rm = ret[b_idx].copy()
    else:
        with np.errstate(invalid="ignore"):
            rm = np.nanmean(ret, axis=0) if n_assets else np.zeros(n_sess)
    in_bounds = (ai >= 0) & (ai < n_assets) & (si >= 0) & (si < n_sess)

    beta_mat = welch_beta_252d(ret, rm, None, window=252, min_periods=200)
    beta_label = _label_array(labels, "welch_beta_252d")
    beta_row = np.full(n, np.nan, dtype=np.float64)
    if beta_label is not None and len(beta_label) == n:
        beta_row = pd.to_numeric(pd.Series(beta_label), errors="coerce").to_numpy(dtype=np.float64)
    else:
        beta_row[in_bounds] = beta_mat[ai[in_bounds], si[in_bounds]]

    rvol_row = np.full(n, np.nan, dtype=np.float64)
    rvol_mat = rolling_std_causal(ret, 63, 50)
    rvol_row[in_bounds] = rvol_mat[ai[in_bounds], si[in_bounds]]
    del rvol_mat

    sector_map, member_map = sector_membership_maps(anchors, ind_ff12, (n_assets, n_sess))
    sr_loo = sector_factor_residuals(ret, rm, beta_mat, sector_map, member_map)
    del beta_mat, sector_map, member_map

    exit_known = {h: _exit_known(required[h][f"h{h}_exit_session"]) for h in horizon_list}
    vols = residual_vol_labels(
        ret,
        rm,
        None,
        sr_loo,
        asset_idx=ai,
        session_idx=si,
        beta_row=beta_row,
        horizons=horizon_list,
        last_idx=n_sess - 1,
        exit_known=exit_known,
    )
    del sr_loo, ret

    mcap = (
        pd.to_numeric(anchors["market_cap_usd"], errors="coerce").to_numpy(dtype=np.float64)
        if "market_cap_usd" in anchors.columns
        else None
    )
    out: dict[str, np.ndarray] = {}
    per_h: dict[str, dict[str, Any]] = {}
    for h in horizon_list:
        cols = required[h]
        fwd, trail = residual_label_columns(h)
        trainable = pd.Series(cols[f"trainable_{h}d"]).fillna(False).to_numpy(dtype=bool)
        base_pop = trainable & in_uni & ~bench & in_bounds & exit_known[h]
        beta_adj = pd.to_numeric(pd.Series(cols[f"h{h}_beta_adj_return"]), errors="coerce").to_numpy(dtype=np.float64)
        excess = pd.to_numeric(pd.Series(cols[f"forward_excess_return_{h}d"]), errors="coerce").to_numpy(
            dtype=np.float64
        )
        sec_adj, fallback = sector_beta_adjusted(beta_adj, codes, ind_ff12, base_pop)
        sec_pop = base_pop & np.isfinite(sec_adj)
        sec_rank = gauss_rank_cross_section(sec_adj, codes, sec_pop)
        barra, barra_meta = barra_residuals(
            excess,
            codes,
            ind_ff12,
            beta_row,
            mcap,
            rvol63=rvol_row,
            population=base_pop,
            size_score=size_score,
            min_obs=min_obs,
        )
        barra_rank = gauss_rank_cross_section(barra, codes, base_pop & np.isfinite(barra))
        out[fwd[0]] = sec_adj.astype(np.float32)
        out[fwd[1]] = sec_rank.astype(np.float32)
        out[fwd[2]] = barra.astype(np.float32)
        out[fwd[3]] = barra_rank.astype(np.float32)
        out[fwd[4]] = vols[fwd[4]].astype(np.float32)
        out[fwd[5]] = vols[fwd[5]].astype(np.float32)
        out[trail[0]] = vols[trail[0]].astype(np.float32)
        out[trail[1]] = vols[trail[1]].astype(np.float32)
        per_h[str(h)] = {
            **barra_meta,
            "sector_fallback_rows": int((fallback & sec_pop).sum()),
            "sector_rows": int(sec_pop.sum()),
        }
    meta: dict[str, Any] = {
        "version": RESIDUAL_LABEL_VERSION,
        "horizons": list(horizon_list),
        "weights": _weight_basis(per_h),
        "sessions_skipped": int(sum(v["sessions_skipped"] for v in per_h.values())),
        "sector_fallback_rows": int(sum(v["sector_fallback_rows"] for v in per_h.values())),
        "mcap_invalid_rows": int(sum(v["mcap_invalid_rows"] for v in per_h.values())),
        "per_horizon": per_h,
        "limitations": list(RESIDUAL_LIMITATIONS),
    }
    return out, meta
