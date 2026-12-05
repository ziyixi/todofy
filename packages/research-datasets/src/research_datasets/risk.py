"""Causal daily return panels and Yang-Zhang OHLC volatility from a PriceStore.

Both helpers read only the frozen price tensor (no new data source) and only sessions
on or before the requested ``as_of``. Missing or invalid days stay NaN and are flagged
in ``valid_mask``; nothing is ever zero-filled.
"""

from __future__ import annotations

import math
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import date

import numpy as np
import pandas as pd

from . import clocks
from .labels import _prefix_window_sums
from .stores import PriceStore

_CHUNK_ASSETS = 256


@dataclass(frozen=True)
class DailyReturnsPanel:
    """Sessions x assets daily total returns on or before ``as_of``.

    ``returns`` is float64 ``[T, K]`` with NaN wherever ``valid_mask`` is False (a
    missing level, a suspect total-return day or an invalid bar); it is never
    zero-filled. When the panel includes the benchmark it is column 0. Returns follow
    the store's ``ret_1d`` channel, whose basis the store picks per asset over its whole
    build horizon: total return from ``tr_index`` when the asset has any positive level,
    else vendor-adjusted closes. ``return_basis`` names the basis of each column's values
    in the window: ``"total_return"``, ``"vendor_adjusted"``, or ``"unavailable"`` when
    the column has no finite return on or before ``as_of`` (for example an asset whose
    total-return levels start after ``as_of``: its earlier returns are NaN, not
    vendor-adjusted, so it may be dropped for coverage). ``yang_zhang_vol`` holds daily
    (not annualized) Yang-Zhang volatility when requested.
    """

    returns: np.ndarray
    valid_mask: np.ndarray
    asset_ids: tuple[str, ...]
    sessions: tuple[date, ...]
    coverage_ratio: np.ndarray
    return_basis: tuple[str, ...]
    benchmark_asset_id: str | None
    dropped_asset_ids: tuple[str, ...]
    as_of: date
    min_obs_ratio: float
    yang_zhang_vol: np.ndarray | None = None

    def to_frame(self) -> pd.DataFrame:
        """Sessions x asset_ids DataFrame of ``returns`` with NaN kept."""
        return pd.DataFrame(
            self.returns,
            index=pd.Index(list(self.sessions), name="session"),
            columns=list(self.asset_ids),
            copy=True,
        )


def _validate_window(name: str, value: object, minimum: int) -> int:
    if isinstance(value, bool) or not isinstance(value, (int, np.integer)):
        raise TypeError(f"{name} must be an integer >= {minimum}")
    if int(value) < minimum:
        raise ValueError(f"{name} must be an integer >= {minimum}")
    return int(value)


def _channel64(
    price_store: PriceStore, name: str, rows: object, stop: int
) -> np.ndarray:
    return np.asarray(price_store.channel(name)[rows, :stop], dtype=np.float64)


def _yang_zhang_block(
    overnight: np.ndarray,
    open_: np.ndarray,
    high: np.ndarray,
    low: np.ndarray,
    close: np.ndarray,
    bar_invalid: np.ndarray,
    *,
    window: int,
    min_periods: int,
) -> np.ndarray:
    """Yang-Zhang (2000) daily volatility over trailing windows for ``[m, T]`` inputs."""
    with np.errstate(divide="ignore", invalid="ignore"):
        o = np.log1p(overnight)
        c = np.log(close / open_)
        u = np.log(high / open_)
        d = np.log(low / open_)
    u = np.maximum(np.maximum(u, c), 0.0)
    d = np.minimum(np.minimum(d, c), 0.0)
    bad_bar = np.isfinite(bar_invalid) & (bar_invalid > 0.5)
    valid = (
        np.isfinite(o)
        & np.isfinite(c)
        & np.isfinite(u)
        & np.isfinite(d)
        & (open_ > 0.0)
        & (close > 0.0)
        & (low > 0.0)
        & (high > 0.0)
        & ~bad_bar
    )
    o = np.where(valid, o, 0.0)
    c = np.where(valid, c, 0.0)
    rs = np.where(valid, u * (u - c) + d * (d - c), 0.0)
    n = _prefix_window_sums(valid.astype(np.float64), window)
    s_o = _prefix_window_sums(o, window)
    s_oo = _prefix_window_sums(o * o, window)
    s_c = _prefix_window_sums(c, window)
    s_cc = _prefix_window_sums(c * c, window)
    s_rs = _prefix_window_sums(rs, window)
    out = np.full(o.shape, np.nan, dtype=np.float64)
    ok = (n >= max(2, min_periods)) & (n >= 2)
    if ok.any():
        nn = n[ok]
        var_o = (s_oo[ok] - s_o[ok] * s_o[ok] / nn) / (nn - 1.0)
        var_c = (s_cc[ok] - s_c[ok] * s_c[ok] / nn) / (nn - 1.0)
        var_rs = s_rs[ok] / nn
        k = 0.34 / (1.34 + (nn + 1.0) / (nn - 1.0))
        out[ok] = np.sqrt(np.maximum(var_o + k * var_c + (1.0 - k) * var_rs, 0.0))
    return out


def yang_zhang_volatility(
    price_store: PriceStore,
    *,
    window: int = 21,
    min_periods: int | None = None,
    stop: int | None = None,
    asset_rows: Sequence[int] | np.ndarray | None = None,
) -> np.ndarray:
    """Causal Yang-Zhang (2000) OHLC volatility, float64 ``[N_assets, T]`` in daily units.

    The overnight term uses the split- and dividend-adjusted ``overnight_ret`` channel
    (derived from the total-return ``ret_1d``); the open-to-close, high and low terms use
    same-day raw price ratios, which are split invariant. Over each trailing window
    ending at ``t`` (inclusive) with ``n`` valid days::

        k = 0.34 / (1.34 + (n + 1) / (n - 1))
        sigma^2 = var(overnight) + k * var(open_to_close) + (1 - k) * mean(RS)

    where both variances are sample variances and ``RS = u (u - c) + d (d - c)`` is the
    Rogers-Satchell term. A day is valid when every term is finite, the open, high, low
    and close are positive and the bar is not invalid. Values are NaN below
    ``min_periods`` valid days (default ``max(10, ceil(0.8 * window))``). ``stop`` limits
    the sessions read to ``[0, stop)``; ``asset_rows`` limits the assets (in that order).
    """
    w = _validate_window("window", window, 2)
    mp = (
        max(10, math.ceil(0.8 * w))
        if min_periods is None
        else _validate_window("min_periods", min_periods, 2)
    )
    n_sess = price_store.data.shape[1]
    t_stop = n_sess if stop is None else max(0, min(int(stop), n_sess))
    rows = (
        np.arange(price_store.data.shape[0], dtype=np.int64)
        if asset_rows is None
        else np.asarray(asset_rows, dtype=np.int64).reshape(-1)
    )
    out = np.full((len(rows), t_stop), np.nan, dtype=np.float64)
    if len(rows) == 0 or t_stop == 0:
        return out
    for a0 in range(0, len(rows), _CHUNK_ASSETS):
        sub = rows[a0 : a0 + _CHUNK_ASSETS]
        out[a0 : a0 + len(sub)] = _yang_zhang_block(
            _channel64(price_store, "overnight_ret", sub, t_stop),
            _channel64(price_store, "open_raw", sub, t_stop),
            _channel64(price_store, "high_raw", sub, t_stop),
            _channel64(price_store, "low_raw", sub, t_stop),
            _channel64(price_store, "close_raw", sub, t_stop),
            _channel64(price_store, "bar_invalid", sub, t_stop),
            window=w,
            min_periods=mp,
        )
    return out


def _resolve_columns(
    price_store: PriceStore,
    asset_ids: Sequence[str] | None,
    *,
    include_benchmark: bool,
) -> tuple[list[int], str | None]:
    bench = int(price_store.benchmark_idx)
    n_assets = len(price_store.assets)
    has_bench = 0 <= bench < n_assets
    if asset_ids is None:
        cols = [i for i in range(n_assets) if i != bench]
    else:
        if isinstance(asset_ids, str):
            asset_ids = [asset_ids]
        unknown = [str(a) for a in asset_ids if str(a) not in price_store._asset_pos]
        if unknown:
            raise ValueError(f"UNKNOWN_ASSET_IDS: {', '.join(sorted(set(unknown)))}")
        cols = list(dict.fromkeys(price_store._asset_pos[str(a)] for a in asset_ids))
    bench_id: str | None = None
    if include_benchmark:
        if not has_bench:
            raise ValueError("BENCHMARK_UNAVAILABLE: the price store has no benchmark")
        cols = [bench, *(i for i in cols if i != bench)]
        bench_id = str(price_store.assets[bench])
    return cols, bench_id


def daily_returns_panel(
    price_store: PriceStore,
    *,
    as_of: date | str,
    lookback_sessions: int = 504,
    asset_ids: Sequence[str] | None = None,
    include_benchmark: bool = True,
    min_obs_ratio: float = 0.70,
    yang_zhang_window: int | None = None,
) -> DailyReturnsPanel:
    """Causal ``[T, K]`` daily total-return panel over the last ``lookback_sessions``.

    Only sessions ``<= as_of`` of the store are read. The store chose each asset's return
    basis over its whole build horizon, so an asset whose total-return levels begin after
    ``as_of`` has NaN returns before then (``return_basis == "unavailable"`` when none are
    left) and may be dropped for coverage. ``asset_ids`` defaults to every non-benchmark
    asset of the store. With ``include_benchmark`` the benchmark (for the default
    stores, SPY) is column 0 and is always kept; a store without a benchmark raises
    ``BENCHMARK_UNAVAILABLE``. Other columns whose share of valid days in the window is
    below ``min_obs_ratio`` move to ``dropped_asset_ids``. Compounding ``1 + returns``
    over a gap-free window reproduces the total-return level ratio of
    ``labels.total_return_series`` (float32 storage keeps the error near 1e-7).
    """
    lookback = _validate_window("lookback_sessions", lookback_sessions, 2)
    if isinstance(min_obs_ratio, bool) or not isinstance(
        min_obs_ratio, (int, float, np.floating)
    ):
        raise TypeError("min_obs_ratio must be a number in [0, 1]")
    ratio = float(min_obs_ratio)
    if not 0.0 <= ratio <= 1.0:
        raise ValueError("min_obs_ratio must be in [0, 1]")
    yz_window = (
        None
        if yang_zhang_window is None
        else _validate_window("yang_zhang_window", yang_zhang_window, 2)
    )
    as_of_d = clocks.day(as_of)
    ords = np.array([d.toordinal() for d in price_store.sessions], dtype=np.int64)
    end = int(np.searchsorted(ords, as_of_d.toordinal(), side="right"))
    if end == 0:
        raise ValueError("NO_SESSIONS_BEFORE_AS_OF")
    start = max(0, end - lookback)
    cols, bench_id = _resolve_columns(
        price_store, asset_ids, include_benchmark=include_benchmark
    )
    col_idx = np.asarray(cols, dtype=np.int64)
    ret = np.asarray(
        price_store.channel("ret_1d")[col_idx, start:end], dtype=np.float64
    ).T
    inv = np.asarray(
        price_store.channel("bar_invalid")[col_idx, start:end], dtype=np.float64
    ).T
    valid = np.isfinite(ret) & ~(np.isfinite(inv) & (inv > 0.5))
    returns = np.where(valid, ret, np.nan)
    n_t = end - start
    coverage = valid.sum(axis=0, dtype=np.float64) / float(n_t)

    keep = coverage >= ratio
    if bench_id is not None:
        keep[0] = True
    # A finite ret_1d at t < end on the total-return basis needs tr_index[t] > 0, so the
    # levels read up to as_of name the basis of every column that has a finite return;
    # a column without one cannot be attributed from data up to as_of.
    tr = np.asarray(price_store.channel("tr_index")[col_idx, :end], dtype=np.float64)
    has_tr = np.any(np.isfinite(tr) & (tr > 0.0), axis=1)
    has_ret = np.any(np.isfinite(ret), axis=0)
    basis = np.where(
        has_ret,
        np.where(has_tr, "total_return", "vendor_adjusted"),
        "unavailable",
    )
    ids = [str(price_store.assets[i]) for i in cols]
    dropped = tuple(a for a, k in zip(ids, keep, strict=True) if not k)

    yz: np.ndarray | None = None
    if yz_window is not None:
        lo = max(0, start - yz_window + 1)
        kept_rows = col_idx[keep]
        full = np.full((len(kept_rows), end), np.nan, dtype=np.float64)
        if len(kept_rows):
            sub_store = PriceStore(
                price_store.data[:, lo:end, :],
                assets=price_store.assets,
                sessions=price_store.sessions[lo:end],
                benchmark_idx=price_store.benchmark_idx,
                channels=price_store.channels,
            )
            full[:, lo:end] = yang_zhang_volatility(
                sub_store, window=yz_window, asset_rows=kept_rows
            )
        yz = np.ascontiguousarray(full[:, start:end].T)

    return DailyReturnsPanel(
        returns=np.ascontiguousarray(returns[:, keep]),
        valid_mask=np.ascontiguousarray(valid[:, keep]),
        asset_ids=tuple(a for a, k in zip(ids, keep, strict=True) if k),
        sessions=tuple(price_store.sessions[start:end]),
        coverage_ratio=np.ascontiguousarray(coverage[keep]),
        return_basis=tuple(str(b) for b, k in zip(basis, keep, strict=True) if k),
        benchmark_asset_id=bench_id,
        dropped_asset_ids=dropped,
        as_of=as_of_d,
        min_obs_ratio=ratio,
        yang_zhang_vol=yz,
    )
