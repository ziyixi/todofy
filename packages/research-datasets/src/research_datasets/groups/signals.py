"""Breadth signal feature groups: peer spillover, delayed-filing SEC shock & macro crisis."""

from __future__ import annotations

import importlib
import math
from collections.abc import Mapping
from typing import Any

import numpy as np
import pandas as pd

from .. import clocks
from ..constants import MCAP_BOUND_USD, MIN_PLAUSIBLE_MARKET_CAP_USD
from ..feature_groups import GroupBuildContext, register_feature_group
from .blocks import by_asset_blocks
from .price import _effective_level, _rolling_mean, _rolling_std, _select_at_anchors

_industry = importlib.import_module("research_datasets.industry")


def _clean_returns_and_dvol(
    ctx: GroupBuildContext,
    *,
    need_ovn: bool = True,
    need_dvol: bool = True,
) -> tuple[np.ndarray, np.ndarray | None, np.ndarray, np.ndarray | None]:
    """Return ``(ret_clean, ovn_clean, lvl_clean, dvol_clean)`` with ``bar_invalid`` masked."""
    prices = ctx.stores.prices
    ret = prices.channel("ret_1d").astype(np.float64)
    lvl = _effective_level(prices)
    inv_ch = prices.channel("bar_invalid").astype(np.float64)
    bad = np.isfinite(inv_ch) & (inv_ch > 0.5)
    del inv_ch
    ret[bad] = np.nan
    lvl[bad] = np.nan

    ovn: np.ndarray | None = None
    if need_ovn:
        ovn = prices.channel("overnight_ret").astype(np.float64)
        ovn[bad] = np.nan

    dvol: np.ndarray | None = None
    if need_dvol:
        close_r = prices.channel("close_raw").astype(np.float64)
        vol_r = prices.channel("volume_raw").astype(np.float64)
        ok_dv = (
            ~bad
            & np.isfinite(close_r)
            & (close_r > 0.0)
            & np.isfinite(vol_r)
            & (vol_r >= 0.0)
        )
        dvol = np.where(ok_dv, close_r * vol_r, np.nan)
        del close_r, vol_r, ok_dv
    del bad
    return ret, ovn, lvl, dvol


def _market_series(prices: Any, mat: np.ndarray) -> np.ndarray:
    b_idx = prices.benchmark_idx
    if 0 <= b_idx < mat.shape[0]:
        return mat[b_idx].astype(np.float64, copy=False)
    with np.errstate(invalid="ignore"):
        return np.nanmean(mat.astype(np.float64, copy=False), axis=0)


def _clean_channel(prices: Any, name: str) -> np.ndarray:
    """One price channel in memory, as float32 like the store, NaN where ``bar_invalid`` is set."""
    values = np.array(prices.channel(name))
    invalid = prices.channel("bar_invalid")
    values[np.isfinite(invalid) & (invalid > 0.5)] = np.nan
    return values


@by_asset_blocks
def _spillover_rows(ctx: GroupBuildContext, params: Mapping[str, Any]) -> pd.DataFrame:
    """Each anchor row's own 5d and 21d return over the market and 5d-vs-63d log dollar-volume shock (float64)."""
    del params
    prices = ctx.stores.prices
    _, _, lvl, dvol = _clean_returns_and_dvol(ctx, need_ovn=False)
    assert dvol is not None
    n_assets, n_sess = lvl.shape
    out: dict[str, np.ndarray] = {}
    mkt_lvl = _market_series(prices, lvl)
    for w in (5, 21):
        target = np.full((n_assets, n_sess), np.nan, dtype=np.float64)
        if n_sess > w:
            p1, p0 = lvl[:, w:], lvl[:, :-w]
            m1, m0 = mkt_lvl[w:], mkt_lvl[:-w]
            ok = (
                np.isfinite(p1)
                & np.isfinite(p0)
                & (p0 > 0)
                & np.isfinite(m1)[None, :]
                & np.isfinite(m0)[None, :]
                & (m0 > 0)[None, :]
            )
            with np.errstate(invalid="ignore", divide="ignore"):
                m_ret = np.broadcast_to((m1 / m0 - 1.0)[None, :], p1.shape)
                target[:, w:][ok] = (p1[ok] / p0[ok] - 1.0) - m_ret[ok]
        out[f"ret_{w}d"] = _select_at_anchors(target, ctx.stores.anchors, np.float64)

    dv5 = _rolling_mean(dvol, 5, min_periods=3)
    dv63 = _rolling_mean(dvol, 63, min_periods=20)
    with np.errstate(divide="ignore", invalid="ignore"):
        dv_shock = np.where(
            np.isfinite(dv5) & np.isfinite(dv63) & (dv5 > 0.0) & (dv63 > 0.0),
            np.log(dv5 / dv63),
            np.nan,
        )
    out["dvol_shock"] = _select_at_anchors(dv_shock, ctx.stores.anchors, np.float64)
    return pd.DataFrame(out, index=ctx.stores.anchors.frame.index)


def _rolling_ols_beta_1d(
    y: np.ndarray,
    x_1d: np.ndarray,
    window: int,
    min_periods: int,
) -> np.ndarray:
    """Fast O(N*T) causal rolling univariate OLS slope of ``y[N, T]`` on ``x_1d[T]`` (chunked)."""
    n_assets, n_sess = y.shape
    out = np.full((n_assets, n_sess), np.nan, dtype=np.float64)
    if n_assets == 0 or n_sess == 0 or window < 2:
        return out
    x = np.asarray(x_1d, dtype=np.float64)[:n_sess]
    x_fin = np.isfinite(x)[None, :]
    x_row = np.where(x_fin, x[None, :], 0.0)
    chunk = 256
    for a0 in range(0, n_assets, chunk):
        a1 = min(n_assets, a0 + chunk)
        m = a1 - a0
        sub_y = y[a0:a1]
        valid = np.isfinite(sub_y) & x_fin
        xv = np.where(valid, x_row, 0.0)
        yv = np.where(valid, sub_y, 0.0)
        vn = valid.astype(np.float64)

        def _wsum(a: np.ndarray, _m: int = m) -> np.ndarray:
            cs = np.zeros((_m, n_sess + 1), dtype=np.float64)
            np.cumsum(a, axis=1, out=cs[:, 1:])
            res = cs[:, 1:].copy()
            if n_sess > window:
                res[:, window:] -= cs[:, 1 : n_sess - window + 1]
            return res

        cnt = _wsum(vn)
        sx = _wsum(xv)
        sy = _wsum(yv)
        sxx = _wsum(xv * xv)
        sxy = _wsum(xv * yv)
        sub_out = np.full((m, n_sess), np.nan, dtype=np.float64)
        with np.errstate(invalid="ignore", divide="ignore"):
            denom = sxx - (sx * sx) / cnt
            numer = sxy - (sx * sy) / cnt
            ok = (cnt >= min_periods) & (denom > 1e-12)
            sub_out[ok] = numer[ok] / denom[ok]
        out[a0:a1] = sub_out
    return out


# ---------------------------------------------------------------------------
# 1. Peer spillover (short-window Bayesian-shrunk co-movement, >=20d IPO-ready)
# ---------------------------------------------------------------------------

_PEER_SPILLOVER_COLS: tuple[str, ...] = (
    "peer_spill_ret_5d_63w",
    "peer_spill_ret_21d_63w",
    "peer_spill_dvol_shock_5d_63w",
    "peer_spill_ovn_5d_63w",
    "peer_spill_max_corr_63w",
    "peer_spill_ret_5d_252w",
    "peer_spill_ret_21d_252w",
    "peer_spill_dvol_shock_5d_252w",
    "peer_spill_ovn_5d_252w",
    "peer_spill_ret_gap_5d_63w",
)


def _overlap_shrunk_topk_spillover(
    block: np.ndarray,
    *,
    ciks: list[str],
    min_overlap: int,
    shrink_k: float,
    top_k: int,
    ret_5d: np.ndarray,
    ret_21d: np.ndarray,
    dvol_shock: np.ndarray,
) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """Compute overlap-exact Bayesian-shrunk Top-K peer weighted signals for one session."""
    m = block.shape[0]
    nan_vec = np.full(m, np.nan, dtype=np.float64)
    if m < 2 or block.shape[1] < min_overlap:
        return nan_vec.copy(), nan_vec.copy(), nan_vec.copy(), nan_vec.copy()

    finite = np.isfinite(block)
    valid_f = finite.astype(np.float32)
    n_ov = valid_f @ valid_f.T  # [M, M]

    # Row-wise mean over valid entries, then zero-fill missing
    row_cnt = finite.sum(axis=1, keepdims=True)
    with np.errstate(invalid="ignore", divide="ignore"):
        row_sum = np.where(finite, block, 0.0).sum(axis=1, keepdims=True)
        row_mean = np.where(row_cnt > 0, row_sum / np.maximum(row_cnt, 1), 0.0)
    centered = np.where(finite, block - row_mean, 0.0).astype(np.float32)

    num = centered @ centered.T
    ss_a = (centered * centered) @ valid_f.T
    denom = np.sqrt(np.maximum(ss_a * ss_a.T, 1e-12))
    corr = np.clip(num / denom, -1.0, 1.0)
    shrunk = corr * (n_ov / (n_ov + np.float32(shrink_k)))

    np.fill_diagonal(shrunk, -1.0)
    shrunk[n_ov < float(min_overlap)] = -1.0

    # Exclude same-CIK share-class siblings from peers
    cik_buckets: dict[str, list[int]] = {}
    for i, c in enumerate(ciks):
        if c:
            cik_buckets.setdefault(c, []).append(i)
    for idxs in cik_buckets.values():
        if len(idxs) > 1:
            for a in idxs:
                for b in idxs:
                    shrunk[a, b] = -1.0

    out_r5 = np.full(m, np.nan, dtype=np.float64)
    out_r21 = np.full(m, np.nan, dtype=np.float64)
    out_dv = np.full(m, np.nan, dtype=np.float64)
    out_mc = np.full(m, np.nan, dtype=np.float64)

    k_eff = min(max(1, int(top_k)), m - 1)
    for i in range(m):
        row = shrunk[i]
        if k_eff < m:
            top_idx = np.argpartition(row, -k_eff)[-k_eff:]
        else:
            top_idx = np.arange(m)
        w = row[top_idx].astype(np.float64)
        pos = w > 0.0
        if not pos.any():
            continue
        p_idx = top_idx[pos]
        w_pos = w[pos]
        out_mc[i] = float(np.mean(w_pos))

        for target_vec, out_vec in (
            (ret_5d, out_r5),
            (ret_21d, out_r21),
            (dvol_shock, out_dv),
        ):
            vals = target_vec[p_idx]
            ok = np.isfinite(vals)
            if ok.any():
                wk = w_pos[ok]
                out_vec[i] = float(np.dot(wk, vals[ok]) / np.sum(wk))
    return out_r5, out_r21, out_dv, out_mc


@register_feature_group(
    "peer_spillover",
    columns=_PEER_SPILLOVER_COLS,
    default_params={"top_k": 10, "shrinkage_days": 20.0},
    description="Bayesian-shrunk 63d (>=20d IPO-ready) and 252d residual & overnight peer spillover.",
)
def build_peer_spillover(
    ctx: GroupBuildContext, params: Mapping[str, Any]
) -> pd.DataFrame:
    af = ctx.stores.anchors.frame
    prices = ctx.stores.prices
    n = len(af)
    data = {col: np.full(n, np.nan, dtype=np.float32) for col in _PEER_SPILLOVER_COLS}
    if n == 0 or prices.data.shape[0] < 2 or prices.data.shape[1] < 20:
        return pd.DataFrame(data, index=af.index)

    top_k = int(params.get("top_k", 10))
    shrink_k = float(params.get("shrinkage_days", 20.0))

    # Market-residualized daily returns & overnight gaps, taken from these two for one window at a time
    ret = _clean_channel(prices, "ret_1d")
    ovn = _clean_channel(prices, "overnight_ret")
    n_assets, n_sess = ret.shape
    mkt_ret = _market_series(prices, ret)
    mkt_ovn = _market_series(prices, ovn)

    def _residuals(daily: np.ndarray, market: np.ndarray, assets: np.ndarray, window: slice) -> np.ndarray:
        return daily[assets, window].astype(np.float64) - market[None, window]

    # Trailing 5d / 21d excess returns and 5d-vs-63d log dollar-volume shock
    own = _spillover_rows(ctx, {})
    ret_5d, ret_21d, dv_shock = (own[c].to_numpy() for c in ("ret_5d", "ret_21d", "dvol_shock"))

    # PIT FF12 industry & CIK per anchor row
    ind_df = _industry.industry(ctx.version, ctx.samples, time_policy=ctx.time_policy)
    ff12_arr = (
        ind_df["ff12"].astype(object).fillna("").astype(str).to_numpy()
        if "ff12" in ind_df.columns
        else np.full(n, "", dtype=object)
    )
    ciks_arr = ctx.ciks.astype(object).fillna("").astype(str).to_numpy()

    ai = af["asset_idx"].to_numpy(dtype=np.int64, copy=False)
    si = af["session_idx"].to_numpy(dtype=np.int64, copy=False)

    # Group anchor rows by unique session_idx
    order = np.argsort(si, kind="mergesort")
    si_s = si[order]
    diffs = np.flatnonzero(np.diff(si_s)) + 1
    starts = np.concatenate(([0], diffs))
    ends = np.concatenate((diffs, [n]))

    for b_idx in range(len(starts)):
        s_pos = int(starts[b_idx])
        e_pos = int(ends[b_idx])
        s = int(si_s[s_pos])
        if s < 19 or s >= n_sess:
            continue
        rows = order[s_pos:e_pos]
        a_sub = ai[rows]
        ok_a = (a_sub >= 0) & (a_sub < n_assets)
        if ok_a.sum() < 2:
            continue
        rows = rows[ok_a]
        a_sub = a_sub[ok_a]
        c_sub = ciks_arr[rows].tolist()
        f_sub = ff12_arr[rows]

        r5_sub = ret_5d[rows]
        r21_sub = ret_21d[rows]
        dv_sub = dv_shock[rows]

        def _industry_demean(
            block_in: np.ndarray, ind_codes: np.ndarray = f_sub
        ) -> np.ndarray:
            blk = block_in.copy()
            ind_groups: dict[str, list[int]] = {}
            for idx_i, ind_code in enumerate(ind_codes):
                if ind_code:
                    ind_groups.setdefault(str(ind_code), []).append(idx_i)
            for members in ind_groups.values():
                if len(members) >= 3:
                    sub_b = blk[members]
                    col_any = np.any(np.isfinite(sub_b), axis=0)
                    if col_any.any():
                        ind_mean = np.full(
                            (1, sub_b.shape[1]), np.nan, dtype=np.float64
                        )
                        ind_mean[0, col_any] = np.nanmean(sub_b[:, col_any], axis=0)
                        blk[members] = np.where(
                            np.isfinite(ind_mean), sub_b - ind_mean, sub_b
                        )
            return blk

        # 63d window (min 20d overlap -> supports newly listed IPOs)
        win63 = slice(max(0, s - 62), s + 1)
        blk_r63 = _industry_demean(_residuals(ret, mkt_ret, a_sub, win63))
        blk_o63 = _industry_demean(_residuals(ovn, mkt_ovn, a_sub, win63))
        sr5_63, sr21_63, sdv_63, smc_63 = _overlap_shrunk_topk_spillover(
            blk_r63,
            ciks=c_sub,
            min_overlap=20,
            shrink_k=shrink_k,
            top_k=top_k,
            ret_5d=r5_sub,
            ret_21d=r21_sub,
            dvol_shock=dv_sub,
        )
        sovn_63, _, _, _ = _overlap_shrunk_topk_spillover(
            blk_o63,
            ciks=c_sub,
            min_overlap=20,
            shrink_k=shrink_k,
            top_k=top_k,
            ret_5d=r5_sub,
            ret_21d=r21_sub,
            dvol_shock=dv_sub,
        )
        data["peer_spill_ret_5d_63w"][rows] = sr5_63.astype(np.float32)
        data["peer_spill_ret_21d_63w"][rows] = sr21_63.astype(np.float32)
        data["peer_spill_dvol_shock_5d_63w"][rows] = sdv_63.astype(np.float32)
        data["peer_spill_ovn_5d_63w"][rows] = sovn_63.astype(np.float32)
        data["peer_spill_max_corr_63w"][rows] = smc_63.astype(np.float32)
        data["peer_spill_ret_gap_5d_63w"][rows] = (r5_sub - sr5_63).astype(np.float32)

        # 252d window (min 126d overlap)
        if s >= 125:
            win252 = slice(max(0, s - 251), s + 1)
            blk_r252 = _industry_demean(_residuals(ret, mkt_ret, a_sub, win252))
            blk_o252 = _industry_demean(_residuals(ovn, mkt_ovn, a_sub, win252))
            sr5_252, sr21_252, sdv_252, _ = _overlap_shrunk_topk_spillover(
                blk_r252,
                ciks=c_sub,
                min_overlap=126,
                shrink_k=shrink_k,
                top_k=top_k,
                ret_5d=r5_sub,
                ret_21d=r21_sub,
                dvol_shock=dv_sub,
            )
            sovn_252, _, _, _ = _overlap_shrunk_topk_spillover(
                blk_o252,
                ciks=c_sub,
                min_overlap=126,
                shrink_k=shrink_k,
                top_k=top_k,
                ret_5d=r5_sub,
                ret_21d=r21_sub,
                dvol_shock=dv_sub,
            )
            data["peer_spill_ret_5d_252w"][rows] = sr5_252.astype(np.float32)
            data["peer_spill_ret_21d_252w"][rows] = sr21_252.astype(np.float32)
            data["peer_spill_dvol_shock_5d_252w"][rows] = sdv_252.astype(np.float32)
            data["peer_spill_ovn_5d_252w"][rows] = sovn_252.astype(np.float32)

    # Blend PIT Qwen3-Embedding-4B Item 1 cosine peers when `sec_item1_embeddings` is present
    emb_blend = float(params.get("embedding_blend", 0.5))
    if "sec_item1_embeddings" in ctx.families and 0.0 < emb_blend <= 1.0:
        emb_df = build_embedding_peer_spillover(ctx, {"top_k": top_k})
        for ret_col, emb_col in (
            ("peer_spill_ret_5d_63w", "emb_peer_ret_5d"),
            ("peer_spill_ret_21d_63w", "emb_peer_ret_21d"),
            ("peer_spill_dvol_shock_5d_63w", "emb_peer_dvol_shock_5d"),
        ):
            r_arr = data[ret_col]
            e_arr = emb_df[emb_col].to_numpy(dtype=np.float32, copy=False)
            both_ok = np.isfinite(r_arr) & np.isfinite(e_arr)
            only_e = (~np.isfinite(r_arr)) & np.isfinite(e_arr)
            if both_ok.any():
                r_arr[both_ok] = (
                    (1.0 - emb_blend) * r_arr[both_ok] + emb_blend * e_arr[both_ok]
                ).astype(np.float32)
            if only_e.any():
                r_arr[only_e] = e_arr[only_e]

    return pd.DataFrame(data, index=af.index)


_EMB_PEER_COLS: tuple[str, ...] = (
    "emb_peer_ret_5d",
    "emb_peer_ret_21d",
    "emb_peer_dvol_shock_5d",
    "emb_peer_max_cos",
    "emb_self_yoy_cos",
)


def _decode_embedding_blob(
    raw_val: Any, expected_dim: int | None = None
) -> np.ndarray | None:
    """Decode float16/float32 bytes or sequence into an L2-normalized 1D float32 vector."""
    arr: np.ndarray | None = None
    if isinstance(raw_val, (bytes, bytearray, memoryview)):
        b_len = len(raw_val)
        if b_len == 0:
            return None
        if expected_dim and b_len == expected_dim * 2:
            arr = np.frombuffer(raw_val, dtype=np.float16).astype(np.float32)
        elif expected_dim and b_len == expected_dim * 4:
            arr = np.frombuffer(raw_val, dtype=np.float32).copy()
        elif b_len % 2 == 0:
            arr = np.frombuffer(raw_val, dtype=np.float16).astype(np.float32)
    elif isinstance(raw_val, (list, tuple, np.ndarray)):
        arr = np.asarray(raw_val, dtype=np.float32)
    if arr is None or arr.ndim != 1 or arr.size == 0 or not np.all(np.isfinite(arr)):
        return None
    norm = float(np.linalg.norm(arr))
    if norm <= 1e-8:
        return None
    return (arr / norm).astype(np.float32, copy=False)


@register_feature_group(
    "embedding_peer_spillover",
    columns=_EMB_PEER_COLS,
    default_params={"top_k": 10, "min_cosine": 0.25},
    description="PIT Qwen3-Embedding-4B 10-K Item 1 dynamic cosine peer spillover & YoY business drift.",
)
def build_embedding_peer_spillover(
    ctx: GroupBuildContext, params: Mapping[str, Any]
) -> pd.DataFrame:
    af = ctx.stores.anchors.frame
    prices = ctx.stores.prices
    n = len(af)
    data = {col: np.full(n, np.nan, dtype=np.float32) for col in _EMB_PEER_COLS}
    if (
        n == 0
        or "sec_item1_embeddings" not in ctx.families
        or prices.data.shape[0] < 2
        or prices.data.shape[1] < 6
    ):
        return pd.DataFrame(data, index=af.index)

    emb_raw = (
        ctx.version.family("sec_item1_embeddings")
        if hasattr(ctx.version, "family")
        else None
    )
    if emb_raw is None or emb_raw.empty or "cik" not in emb_raw.columns:
        return pd.DataFrame(data, index=af.index)

    acc_col = (
        "accepted_at"
        if "accepted_at" in emb_raw.columns
        else ("available_at" if "available_at" in emb_raw.columns else "filing_date")
    )
    pub_ns = clocks.instants(emb_raw[acc_col].to_numpy(dtype=object))
    if ctx.time_policy == "observed_content" and "observed_at" in emb_raw.columns:
        obs_ns = clocks.instants(emb_raw["observed_at"].to_numpy(dtype=object))
        avail_ns = clocks.available_at(
            pub_ns, pub_ns == clocks.NAT, "observed_content", [obs_ns]
        )
    else:
        avail_ns = pub_ns

    vec_col = (
        "vector_f16_blob"
        if "vector_f16_blob" in emb_raw.columns
        else ("embedding" if "embedding" in emb_raw.columns else None)
    )
    if vec_col is None:
        return pd.DataFrame(data, index=af.index)

    # Index sorted PIT embeddings per 10-digit CIK: (avail_ns, vec_f32, self_yoy_cos)
    by_cik_raw: dict[str, list[tuple[int, np.ndarray]]] = {}
    dims_col = (
        pd.to_numeric(emb_raw["dim"], errors="coerce").fillna(0).astype(int).tolist()
        if "dim" in emb_raw.columns
        else [0] * len(emb_raw)
    )
    ciks_list = emb_raw["cik"].astype(str).str.strip().str.zfill(10).tolist()
    blobs_list = emb_raw[vec_col].tolist()
    for av_i, cik_s, dim_i, blob in zip(
        avail_ns.tolist(), ciks_list, dims_col, blobs_list, strict=True
    ):
        if av_i == clocks.NAT or not cik_s.isdigit():
            continue
        vec = _decode_embedding_blob(blob, dim_i if dim_i > 0 else None)
        if vec is not None:
            by_cik_raw.setdefault(cik_s, []).append((int(av_i), vec))

    if not by_cik_raw:
        return pd.DataFrame(data, index=af.index)

    by_cik: dict[str, tuple[np.ndarray, list[np.ndarray], np.ndarray]] = {}
    target_dim: int | None = None
    for cik_s, items in by_cik_raw.items():
        items.sort(key=lambda pair: pair[0])
        filtered: list[tuple[int, np.ndarray]] = []
        for av_i, v in items:
            if target_dim is None:
                target_dim = int(v.size)
            if int(v.size) == target_dim:
                filtered.append((av_i, v))
        if not filtered:
            continue
        av_arr = np.array([it[0] for it in filtered], dtype=np.int64)
        vecs = [it[1] for it in filtered]
        yoy = np.full(len(vecs), np.nan, dtype=np.float32)
        for j in range(1, len(vecs)):
            yoy[j] = np.float32(np.clip(float(np.dot(vecs[j], vecs[j - 1])), -1.0, 1.0))
        by_cik[cik_s] = (av_arr, vecs, yoy)

    if target_dim is None or not by_cik:
        return pd.DataFrame(data, index=af.index)

    n_assets, n_sess = prices.data.shape[:2]
    own = _spillover_rows(ctx, {})
    ret_5d, ret_21d, dv_shock = (own[c].to_numpy() for c in ("ret_5d", "ret_21d", "dvol_shock"))

    top_k = max(1, int(params.get("top_k", 10)))
    min_cos = float(params.get("min_cosine", 0.25))
    ciks_arr = ctx.ciks.astype(object).fillna("").astype(str).to_numpy()
    ai = af["asset_idx"].to_numpy(dtype=np.int64, copy=False)
    si = af["session_idx"].to_numpy(dtype=np.int64, copy=False)
    dec_ns = clocks.instants(af["decision_at"].to_numpy(dtype=object))

    order = np.argsort(si, kind="mergesort")
    si_s = si[order]
    diffs = np.flatnonzero(np.diff(si_s)) + 1
    starts = np.concatenate(([0], diffs))
    ends = np.concatenate((diffs, [n]))

    for b_idx in range(len(starts)):
        s_pos, e_pos = int(starts[b_idx]), int(ends[b_idx])
        s = int(si_s[s_pos])
        if s < 5 or s >= n_sess:
            continue
        rows = order[s_pos:e_pos]
        emb_rows: list[int] = []
        emb_vecs: list[np.ndarray] = []
        emb_ciks: list[str] = []
        for r_i in rows.tolist():
            a_i = int(ai[r_i])
            d_i = int(dec_ns[r_i])
            c_s = str(ciks_arr[r_i]).strip()
            c_pad = c_s.zfill(10) if c_s.isdigit() else ""
            if a_i < 0 or a_i >= n_assets or d_i == clocks.NAT or c_pad not in by_cik:
                continue
            av_arr, vec_list, yoy_arr = by_cik[c_pad]
            pos_v = int(np.searchsorted(av_arr, d_i, side="right")) - 1
            if pos_v < 0:
                continue
            data["emb_self_yoy_cos"][r_i] = yoy_arr[pos_v]
            emb_rows.append(r_i)
            emb_vecs.append(vec_list[pos_v])
            emb_ciks.append(c_pad)

        m = len(emb_rows)
        if m < 2:
            continue
        mat_e = np.vstack(emb_vecs)  # [m, D], L2-normalized
        sim_mat = mat_e @ mat_e.T
        np.fill_diagonal(sim_mat, -np.inf)
        for i1 in range(m):
            for i2 in range(i1 + 1, m):
                if emb_ciks[i1] == emb_ciks[i2]:
                    sim_mat[i1, i2] = -np.inf
                    sim_mat[i2, i1] = -np.inf

        r5_v = ret_5d[emb_rows]
        r21_v = ret_21d[emb_rows]
        dv_v = dv_shock[emb_rows]
        k_eff = min(top_k, m - 1)
        for i_loc, r_idx in enumerate(emb_rows):
            sims = sim_mat[i_loc]
            if k_eff < len(sims):
                cand = np.argpartition(sims, -k_eff)[-k_eff:]
            else:
                cand = np.arange(len(sims))
            good = cand[np.isfinite(sims[cand]) & (sims[cand] >= min_cos)]
            if not len(good):
                continue
            w = sims[good].astype(np.float64)
            data["emb_peer_max_cos"][r_idx] = np.float32(np.max(w))
            for src_v, dst_col in (
                (r5_v, "emb_peer_ret_5d"),
                (r21_v, "emb_peer_ret_21d"),
                (dv_v, "emb_peer_dvol_shock_5d"),
            ):
                pv = src_v[good]
                ok = np.isfinite(pv)
                if ok.any():
                    wk = w[ok]
                    data[dst_col][r_idx] = np.float32(np.dot(wk, pv[ok]) / np.sum(wk))

    return pd.DataFrame(data, index=af.index)


# ---------------------------------------------------------------------------
# 2. Delayed-filing-aware SEC shock interaction
# ---------------------------------------------------------------------------

_EXEC_KINDS = frozenset({"officer_director_change", "control_change"})
_DISTRESS_KINDS = frozenset(
    {
        "non_reliance",
        "bankruptcy",
        "debt_acceleration",
        "listing_deficiency",
        "auditor_change",
        "late_filing_notice",
        "impairment",
        "exit_costs",
    }
)
_CAPITAL_KINDS = frozenset(
    {"prospectus_supplement", "unregistered_equity_sale", "shelf_registration"}
)
_DEAL_KINDS = frozenset(
    {
        "material_agreement",
        "agreement_termination",
        "acquisition_or_disposition_completed",
        "merger_registration",
        "merger_proxy",
        "third_party_tender_offer",
        "activist_stake",
    }
)
_HIGH_SENS_KINDS = _EXEC_KINDS | _DISTRESS_KINDS | _CAPITAL_KINDS | _DEAL_KINDS

_SEC_SHOCK_COLS: tuple[str, ...] = (
    "ev_unexplained_jump_1d",
    "ev_unexplained_jump_5d_max",
    "ev_unexplained_vol_spike_1d",
    "sec_shock_any_ret",
    "sec_shock_any_z",
    "sec_shock_any_vol_peak",
    "sec_shock_any_recovery",
    "sec_shock_any_delay_days",
    "sec_shock_exec_z",
    "sec_shock_exec_recovery",
    "sec_shock_distress_z",
    "sec_shock_capital_z",
    "sec_shock_deal_z",
    "sec_shock_high_sens_count_63d",
)


@register_feature_group(
    "sec_shock_interaction",
    columns=_SEC_SHOCK_COLS,
    default_params={"lookback_sessions": 21},
    description="Unexplained jump detector + delayed-filing-aware SEC 8-K retrospective shock & recovery.",
)
@by_asset_blocks
def build_sec_shock_interaction(
    ctx: GroupBuildContext, params: Mapping[str, Any]
) -> pd.DataFrame:
    af = ctx.stores.anchors.frame
    prices = ctx.stores.prices
    ev_store = ctx.stores.events
    n = len(af)
    data = {col: np.full(n, np.nan, dtype=np.float32) for col in _SEC_SHOCK_COLS}
    if n == 0 or prices.data.shape[1] == 0:
        return pd.DataFrame(data, index=af.index)

    lookback = max(5, int(params.get("lookback_sessions", 21)))
    ret, _, lvl, dvol = _clean_returns_and_dvol(ctx, need_ovn=False, need_dvol=True)
    assert dvol is not None
    n_assets, n_sess = ret.shape
    mkt_ret = _market_series(prices, ret)
    mkt_lvl = _market_series(prices, lvl)
    resid = ret - mkt_ret[None, :]
    rvol = _rolling_std(resid, 63, min_periods=20)
    dv21 = _rolling_mean(dvol, 21, min_periods=10)

    with np.errstate(invalid="ignore", divide="ignore"):
        z_mat = np.where(np.isfinite(rvol) & (rvol > 1e-6), resid / rvol, np.nan)
        vol_ratio = np.where(
            np.isfinite(dvol) & np.isfinite(dv21) & (dv21 > 0.0),
            dvol / dv21,
            np.nan,
        )

    sess_ords = np.array([d.toordinal() for d in prices.sessions], dtype=np.int32)
    cal = ctx.calendar
    cal_closes = cal.closes[:n_sess]

    # Map kind_code -> category bitmask
    kind_cats = np.zeros(len(ev_store.kinds), dtype=np.uint8)
    for k_idx, k_name in enumerate(ev_store.kinds):
        mask_b = 0
        if k_name in _EXEC_KINDS:
            mask_b |= 1
        if k_name in _DISTRESS_KINDS:
            mask_b |= 2
        if k_name in _CAPITAL_KINDS:
            mask_b |= 4
        if k_name in _DEAL_KINDS:
            mask_b |= 8
        kind_cats[k_idx] = mask_b

    ai = af["asset_idx"].to_numpy(dtype=np.int64, copy=False)
    si = af["session_idx"].to_numpy(dtype=np.int64, copy=False)
    dec_ns = clocks.instants(af["decision_at"].to_numpy(dtype=object))

    # Process grouped by asset_idx
    order = np.argsort(ai, kind="mergesort")
    ai_s = ai[order]
    diffs = np.flatnonzero(np.diff(ai_s)) + 1
    starts = np.concatenate(([0], diffs))
    ends = np.concatenate((diffs, [n]))

    for b_idx in range(len(starts)):
        s_pos = int(starts[b_idx])
        e_pos = int(ends[b_idx])
        a_i = int(ai_s[s_pos])
        if a_i < 0 or a_i >= n_assets:
            continue
        rows = order[s_pos:e_pos]

        # Extract SEC events for asset a_i
        if a_i + 1 < len(ev_store.asset_offsets):
            e0 = int(ev_store.asset_offsets[a_i])
            e1 = int(ev_store.asset_offsets[a_i + 1])
        else:
            e0 = e1 = 0

        sec_av = np.empty(0, dtype=np.int64)
        sec_ord = np.empty(0, dtype=np.int32)
        sec_cat = np.empty(0, dtype=np.uint8)
        sec_t_idx = np.empty(0, dtype=np.int32)
        if e1 > e0:
            srcs = ev_store.source_id[e0:e1]
            av_a = ev_store.available_at_ns[e0:e1]
            is_sec = (srcs == 0) & (av_a != clocks.NAT)
            if is_sec.any():
                sub_idx = np.flatnonzero(is_sec) + e0
                av_v = ev_store.available_at_ns[sub_idx]
                perm = np.argsort(av_v, kind="mergesort")
                sub_idx = sub_idx[perm]
                sec_av = ev_store.available_at_ns[sub_idx]
                sec_ord = ev_store.event_date_ordinals[sub_idx]
                kc = ev_store.kind_code[sub_idx]
                sec_cat = np.where(
                    (kc >= 0) & (kc < len(kind_cats)),
                    kind_cats[np.clip(kc, 0, max(0, len(kind_cats) - 1))],
                    0,
                ).astype(np.uint8)
                sec_t_idx = np.clip(
                    np.searchsorted(cal_closes, sec_av, side="left"),
                    0,
                    max(0, n_sess - 1),
                ).astype(np.int32)

        z_a = z_mat[a_i]
        r_a = resid[a_i]
        vr_a = vol_ratio[a_i]
        lvl_a = lvl[a_i]

        def _retro_shock(
            ev_t: int,
            ev_ord_val: int,
            s_now: int,
            *,
            _z_a: np.ndarray = z_a,
            _r_a: np.ndarray = r_a,
            _vr_a: np.ndarray = vr_a,
            _lvl_a: np.ndarray = lvl_a,
        ) -> tuple[float, float, float, float, float]:
            """Causal retrospective peak residual shock & recovery strictly inside [win_lo .. min(s_now, ev_t+1)]."""
            ev_d_idx = ev_t
            delay_d = float("nan")
            if ev_ord_val > 0 and len(sess_ords):
                cand_idx = int(np.searchsorted(sess_ords, ev_ord_val, side="left"))
                if cand_idx >= n_sess:
                    cand_idx = n_sess - 1
                if cand_idx <= ev_t:
                    ev_d_idx = max(ev_t - 10, cand_idx)
                    delay_d = float(np.clip(int(sess_ords[ev_t]) - ev_ord_val, 0, 30))
                else:
                    delay_d = 0.0
            win_lo = max(0, min(ev_d_idx, ev_t) - 5)
            win_hi = min(s_now, ev_t + 1)
            if win_lo > win_hi:
                return 0.0, 0.0, 0.0, 0.0, delay_d

            seg_z = _z_a[win_lo : win_hi + 1]
            seg_r = _r_a[win_lo : win_hi + 1]
            seg_vr = _vr_a[win_lo : win_hi + 1]
            fin_r = np.isfinite(seg_r)
            if not fin_r.any():
                return 0.0, 0.0, 0.0, 0.0, delay_d

            abs_r = np.where(fin_r, np.abs(seg_r), -1.0)
            rel_peak = int(np.argmax(abs_r))
            peak_idx = win_lo + rel_peak
            shock_ret = float(seg_r[rel_peak])
            shock_z = float(seg_z[rel_peak]) if np.isfinite(seg_z[rel_peak]) else 0.0
            fin_vr = seg_vr[np.isfinite(seg_vr) & (seg_vr > 0.0)]
            vol_peak = float(np.log(np.max(fin_vr))) if len(fin_vr) else 0.0

            rec_ratio = 0.0
            if (
                peak_idx < s_now
                and abs(shock_ret) > 0.01
                and np.isfinite(_lvl_a[peak_idx])
                and _lvl_a[peak_idx] > 0.0
                and np.isfinite(_lvl_a[s_now])
                and _lvl_a[s_now] > 0.0
            ):
                cum_after = float(_lvl_a[s_now] / _lvl_a[peak_idx] - 1.0)
                if (
                    np.isfinite(mkt_lvl[peak_idx])
                    and mkt_lvl[peak_idx] > 0.0
                    and np.isfinite(mkt_lvl[s_now])
                    and mkt_lvl[s_now] > 0.0
                ):
                    cum_after -= float(mkt_lvl[s_now] / mkt_lvl[peak_idx] - 1.0)
                rec_ratio = float(np.clip(-cum_after / shock_ret, -2.0, 2.0))
            return shock_ret, shock_z, vol_peak, rec_ratio, delay_d

        for row_i in rows.tolist():
            s = int(si[row_i])
            d_ns = int(dec_ns[row_i])
            if s < 0 or s >= n_sess or d_ns == clocks.NAT:
                continue

            # Visible SEC events up to decision_at
            n_vis = (
                int(np.searchsorted(sec_av, d_ns, side="right")) if len(sec_av) else 0
            )
            vis_t = sec_t_idx[:n_vis]

            # Leg 1: Unexplained jump (>3 sigma residual with no SEC filing in [d-2 .. d])
            if np.isfinite(z_a[s]):
                has_sec_2d = bool(
                    len(vis_t) and np.any((vis_t >= s - 2) & (vis_t <= s))
                )
                vr_s = float(vr_a[s]) if np.isfinite(vr_a[s]) and vr_a[s] > 0.0 else 1.0
                if abs(z_a[s]) > 3.0 and not has_sec_2d:
                    data["ev_unexplained_jump_1d"][row_i] = np.float32(
                        z_a[s] * math.log1p(vr_s)
                    )
                    data["ev_unexplained_vol_spike_1d"][row_i] = np.float32(
                        math.log(max(vr_s, 1e-6))
                    )
                else:
                    data["ev_unexplained_jump_1d"][row_i] = np.float32(0.0)
                    data["ev_unexplained_vol_spike_1d"][row_i] = np.float32(0.0)

                best_j = 0.0
                for d_off in range(max(0, s - 4), s + 1):
                    if not np.isfinite(z_a[d_off]) or abs(z_a[d_off]) <= 3.0:
                        continue
                    has_sec_d = bool(
                        len(vis_t) and np.any((vis_t >= d_off - 2) & (vis_t <= d_off))
                    )
                    if has_sec_d:
                        continue
                    vr_d = (
                        float(vr_a[d_off])
                        if np.isfinite(vr_a[d_off]) and vr_a[d_off] > 0.0
                        else 1.0
                    )
                    cand_j = float(z_a[d_off] * math.log1p(vr_d))
                    if abs(cand_j) > abs(best_j):
                        best_j = cand_j
                data["ev_unexplained_jump_5d_max"][row_i] = np.float32(best_j)

            # Leg 2: High-sensitivity SEC filing retrospective shock & recovery
            data["sec_shock_any_ret"][row_i] = np.float32(0.0)
            data["sec_shock_any_z"][row_i] = np.float32(0.0)
            data["sec_shock_any_vol_peak"][row_i] = np.float32(0.0)
            data["sec_shock_any_recovery"][row_i] = np.float32(0.0)
            data["sec_shock_exec_z"][row_i] = np.float32(0.0)
            data["sec_shock_exec_recovery"][row_i] = np.float32(0.0)
            data["sec_shock_distress_z"][row_i] = np.float32(0.0)
            data["sec_shock_capital_z"][row_i] = np.float32(0.0)
            data["sec_shock_deal_z"][row_i] = np.float32(0.0)

            if n_vis == 0:
                data["sec_shock_high_sens_count_63d"][row_i] = np.float32(0.0)
                continue

            vis_cat = sec_cat[:n_vis]
            vis_ord = sec_ord[:n_vis]
            hs_63 = (vis_cat > 0) & (vis_t >= s - 62) & (vis_t <= s)
            data["sec_shock_high_sens_count_63d"][row_i] = np.float32(int(hs_63.sum()))

            hs_recent = np.flatnonzero(
                (vis_cat > 0) & (vis_t >= s - lookback + 1) & (vis_t <= s)
            )
            if len(hs_recent):
                last_ev = int(hs_recent[-1])
                s_ret, s_z, s_vp, s_rec, s_del = _retro_shock(
                    int(vis_t[last_ev]), int(vis_ord[last_ev]), s
                )
                data["sec_shock_any_ret"][row_i] = np.float32(s_ret)
                data["sec_shock_any_z"][row_i] = np.float32(s_z)
                data["sec_shock_any_vol_peak"][row_i] = np.float32(s_vp)
                data["sec_shock_any_recovery"][row_i] = np.float32(s_rec)
                if math.isfinite(s_del):
                    data["sec_shock_any_delay_days"][row_i] = np.float32(s_del)

            for bit, win_cat, z_col, rec_col in (
                (1, lookback, "sec_shock_exec_z", "sec_shock_exec_recovery"),
                (2, 63, "sec_shock_distress_z", None),
                (4, lookback, "sec_shock_capital_z", None),
                (8, lookback, "sec_shock_deal_z", None),
            ):
                cat_idx = np.flatnonzero(
                    ((vis_cat & bit) != 0) & (vis_t >= s - win_cat + 1) & (vis_t <= s)
                )
                if len(cat_idx):
                    last_c = int(cat_idx[-1])
                    _, c_z, _, c_rec, _ = _retro_shock(
                        int(vis_t[last_c]), int(vis_ord[last_c]), s
                    )
                    data[z_col][row_i] = np.float32(c_z)
                    if rec_col is not None:
                        data[rec_col][row_i] = np.float32(c_rec)

    return pd.DataFrame(data, index=af.index)


# ---------------------------------------------------------------------------
# 3. Zero-parameter macro shock sensitivity & crisis interaction
# ---------------------------------------------------------------------------

_MACRO_SENS_COLS: tuple[str, ...] = (
    "mac_beta_d10y_252d",
    "mac_beta_slope_252d",
    "mac_beta_credit_252d",
    "mac_beta_oil_252d",
    "mac_beta_gold_252d",
    "mac_beta_usd_252d",
    "mac_beta_vix_252d",
    "mac_beta_qqq_spy_252d",
    "mac_beta_iwm_spy_252d",
    "mac_beta_iwf_iwd_252d",
    "mac_beta_btc_63d",
    "mac_panic_inversion",
    "mac_panic_oversold_x",
    "mac_panic_qqq_x",
    "mac_panic_vix_x",
    "mac_panic_credit_x",
)


def _daily_diff(arr: np.ndarray) -> np.ndarray:
    out = np.full(len(arr), np.nan, dtype=np.float64)
    if len(arr) > 1:
        out[1:] = arr[1:] - arr[:-1]
    return out


def _daily_log_ret(arr: np.ndarray) -> np.ndarray:
    out = np.full(len(arr), np.nan, dtype=np.float64)
    if len(arr) > 1:
        a1, a0 = arr[1:], arr[:-1]
        ok = np.isfinite(a1) & np.isfinite(a0) & (a1 > 0.0) & (a0 > 0.0)
        out[1:][ok] = np.log(a1[ok] / a0[ok])
    return out


@register_feature_group(
    "macro_sensitivity_crisis",
    columns=_MACRO_SENS_COLS,
    default_params={"window": 252},
    description="Causal 252d stock sensitivities to rates/credit/commodities/VIX/style + zero-param crisis crosses.",
)
@by_asset_blocks
def build_macro_sensitivity_crisis(
    ctx: GroupBuildContext, params: Mapping[str, Any]
) -> pd.DataFrame:
    af = ctx.stores.anchors.frame
    prices = ctx.stores.prices
    mstore = ctx.stores.macro
    n = len(af)
    data = {col: np.full(n, np.nan, dtype=np.float32) for col in _MACRO_SENS_COLS}
    if n == 0 or prices.data.shape[1] == 0 or mstore.data.shape[0] == 0:
        return pd.DataFrame(data, index=af.index)

    win = max(63, int(params.get("window", 252)))
    mp = max(42, win // 2)
    ret, _, lvl, _ = _clean_returns_and_dvol(ctx, need_ovn=False, need_dvol=False)
    n_assets, n_sess = ret.shape
    mkt_ret = _market_series(prices, ret)
    resid = ret - mkt_ret[None, :]
    del ret

    m_cols = {c: idx for idx, c in enumerate(mstore.columns)}
    m_len = min(n_sess, mstore.data.shape[0])

    def _mcol(name: str) -> np.ndarray:
        out = np.full(n_sess, np.nan, dtype=np.float64)
        idx = m_cols.get(name)
        if idx is not None and m_len > 0:
            out[:m_len] = mstore.data[:m_len, idx].astype(np.float64)
        return out

    dgs10 = _mcol("raw_dgs10") / 100.0
    dgs2 = _mcol("raw_dgs2") / 100.0
    baa = _mcol("raw_baa10y") / 100.0
    oil = _mcol("raw_dcoilwtico")
    usd = _mcol("raw_dtwexbgs")
    vix = _mcol("raw_vixcls")
    if not np.any(np.isfinite(vix)):
        vix = _mcol("ref_vix")
    vxv = _mcol("raw_vxvcls")
    baa_pct = _mcol("raw_baa10y")
    if not np.any(np.isfinite(baa_pct)):
        baa_pct = _mcol("ref_credit_baa") * 100.0

    spy_1d = _mcol("etf_ret_1d_spy")
    qqq_1d = _mcol("etf_ret_1d_qqq")
    gld_1d = _mcol("etf_ret_1d_gld")
    iwm_1d = _mcol("etf_ret_1d_iwm")
    iwf_1d = _mcol("etf_ret_1d_iwf")
    iwd_1d = _mcol("etf_ret_1d_iwd")

    shocks: dict[str, np.ndarray] = {
        "mac_beta_d10y_252d": _daily_diff(dgs10),
        "mac_beta_slope_252d": _daily_diff(dgs10 - dgs2),
        "mac_beta_credit_252d": _daily_diff(baa),
        "mac_beta_oil_252d": _daily_log_ret(oil),
        "mac_beta_gold_252d": gld_1d,
        "mac_beta_usd_252d": _daily_log_ret(usd),
        "mac_beta_vix_252d": _daily_log_ret(vix),
        "mac_beta_qqq_spy_252d": qqq_1d - spy_1d,
        "mac_beta_iwm_spy_252d": iwm_1d - spy_1d,
        "mac_beta_iwf_iwd_252d": iwf_1d - iwd_1d,
    }
    for col_name, shock_arr in shocks.items():
        if np.isfinite(shock_arr).sum() >= mp:
            b_mat = _rolling_ols_beta_1d(resid, shock_arr, win, mp)
            data[col_name] = _select_at_anchors(b_mat, ctx.stores.anchors)
            del b_mat

    # 63d causal rolling stock beta to 7x24 BTC daily log return (min_periods=30)
    btc_1d = _mcol("crypto_ret_1d_btc")
    if np.isfinite(btc_1d).sum() >= 30:
        b_btc = _rolling_ols_beta_1d(resid, btc_1d, 63, 30)
        data["mac_beta_btc_63d"] = _select_at_anchors(b_btc, ctx.stores.anchors)
        del b_btc
    del resid

    # Zero-parameter explicit crisis interactions (dormant=0 in calm markets)
    with np.errstate(invalid="ignore", divide="ignore"):
        vix_ratio = np.where(
            np.isfinite(vix) & np.isfinite(vxv) & (vix > 0.0) & (vxv > 0.0),
            np.log(vix / vxv),
            np.nan,
        )
        panic_inv = np.where(
            np.isfinite(vix) & np.isfinite(vix_ratio),
            np.maximum(0.0, vix - 25.0) * np.maximum(0.0, vix_ratio),
            np.nan,
        )
        panic_high = np.where(np.isfinite(vix), np.maximum(0.0, vix - 30.0), np.nan)
        credit_stress = np.where(
            np.isfinite(baa_pct), np.maximum(0.0, baa_pct - 2.5), np.nan
        )

    ret_21d = np.full((n_assets, n_sess), np.nan, dtype=np.float64)
    if n_sess > 21:
        p1, p0 = lvl[:, 21:], lvl[:, :-21]
        ok = np.isfinite(p1) & np.isfinite(p0) & (p0 > 0.0)
        ret_21d[:, 21:][ok] = p1[ok] / p0[ok] - 1.0

    si = af["session_idx"].to_numpy(dtype=np.int64, copy=False)
    valid_s = (si >= 0) & (si < n_sess)
    p_inv_row = np.full(n, np.nan, dtype=np.float64)
    p_hi_row = np.full(n, np.nan, dtype=np.float64)
    c_str_row = np.full(n, np.nan, dtype=np.float64)
    p_inv_row[valid_s] = panic_inv[si[valid_s]]
    p_hi_row[valid_s] = panic_high[si[valid_s]]
    c_str_row[valid_s] = credit_stress[si[valid_s]]

    r21_row = _select_at_anchors(ret_21d, ctx.stores.anchors).astype(np.float64)
    b_qqq = data["mac_beta_qqq_spy_252d"].astype(np.float64)
    b_vix = data["mac_beta_vix_252d"].astype(np.float64)
    b_crd = data["mac_beta_credit_252d"].astype(np.float64)

    data["mac_panic_inversion"] = p_inv_row.astype(np.float32)
    data["mac_panic_oversold_x"] = np.where(
        np.isfinite(p_inv_row) & (p_inv_row == 0.0),
        0.0,
        p_inv_row * (-r21_row),
    ).astype(np.float32)
    data["mac_panic_qqq_x"] = np.where(
        np.isfinite(p_hi_row) & (p_hi_row == 0.0),
        0.0,
        p_hi_row * b_qqq,
    ).astype(np.float32)
    data["mac_panic_vix_x"] = np.where(
        np.isfinite(p_hi_row) & (p_hi_row == 0.0),
        0.0,
        p_hi_row * (-b_vix),
    ).astype(np.float32)
    data["mac_panic_credit_x"] = np.where(
        np.isfinite(c_str_row) & (c_str_row == 0.0),
        0.0,
        c_str_row * (-b_crd),
    ).astype(np.float32)

    return pd.DataFrame(data, index=af.index)


_STOCK_MACRO_IX_COLS: tuple[str, ...] = (
    "ix_beta_x_vix_shock",
    "ix_lev_x_credit_chg",
    "ix_duration_x_rate_chg",
    "ix_btc_beta_x_weekend_gap",
    "ix_size_x_small_spread",
    "ix_mom_x_mkt_vol",
)


def _demean_by_session(values: np.ndarray, session_idx: np.ndarray) -> np.ndarray:
    """Cross-sectionally demean finite values within each session so mean == 0 per date."""
    out = np.full(len(values), np.nan, dtype=np.float64)
    fin = np.flatnonzero(np.isfinite(values))
    if not len(fin):
        return out
    s_sub = session_idx[fin]
    ord_s = np.argsort(s_sub, kind="mergesort")
    fin_s = fin[ord_s]
    ss = s_sub[ord_s]
    diffs = np.flatnonzero(np.diff(ss)) + 1
    starts = np.concatenate(([0], diffs))
    ends = np.concatenate((diffs, [len(fin_s)]))
    for s0, e0 in zip(starts.tolist(), ends.tolist(), strict=True):
        sl = fin_s[s0:e0]
        v = values[sl]
        sd = float(np.std(v))
        mu = float(np.mean(v))
        out[sl] = (v - mu) / sd if sd > 1e-8 else 0.0
    return out


def _macro_column(mstore: Any, name: str, n_sess: int) -> np.ndarray:
    """One macro series over the price sessions, NaN where the store lacks it."""
    out = np.full(n_sess, np.nan, dtype=np.float64)
    if name in mstore.columns:
        k = min(n_sess, mstore.data.shape[0])
        out[:k] = mstore.data[:k, list(mstore.columns).index(name)].astype(np.float64)
    return out


@by_asset_blocks
def _stock_macro_rows(ctx: GroupBuildContext, params: Mapping[str, Any]) -> pd.DataFrame:
    """Each anchor row's own market, rate and 63d BTC beta, 126d momentum and mean 21d dollar volume."""
    prices, mstore, anchors = ctx.stores.prices, ctx.stores.macro, ctx.stores.anchors
    win = int(params.get("window", 252))
    mp = max(20, min(60, win // 2))
    ret, _, lvl, dvol = _clean_returns_and_dvol(ctx, need_ovn=False)
    assert dvol is not None
    n_assets, n_sess = ret.shape
    mkt_ret = _market_series(prices, ret)
    resid = ret - mkt_ret[None, :]
    own: dict[str, np.ndarray] = {
        "mkt_beta": _select_at_anchors(_rolling_ols_beta_1d(ret, mkt_ret, min(win, n_sess), mp), anchors)
    }
    del ret

    dgs10 = _macro_column(mstore, "raw_dgs10", n_sess) / 100.0
    d10y_1d = np.full(n_sess, np.nan, dtype=np.float64)
    if n_sess > 1:
        d10y_1d[1:] = dgs10[1:] - dgs10[:-1]
    btc_1d = _macro_column(mstore, "crypto_ret_1d_btc", n_sess)
    for name, shock, window, periods in (
        ("rate_beta", d10y_1d, min(win, n_sess), mp),
        ("btc_beta", btc_1d, 63, 30),
    ):
        if np.isfinite(shock).sum() >= periods:
            own[name] = _select_at_anchors(_rolling_ols_beta_1d(resid, shock, window, periods), anchors)
        else:
            own[name] = np.full(len(anchors.frame), np.nan, dtype=np.float32)
    del resid

    mom_126 = np.full((n_assets, n_sess), np.nan, dtype=np.float64)
    w_mom = min(126, max(21, n_sess - 1))
    if n_sess > w_mom:
        p1, p0 = lvl[:, w_mom:], lvl[:, :-w_mom]
        ok = np.isfinite(p1) & np.isfinite(p0) & (p0 > 0.0)
        mom_126[:, w_mom:][ok] = p1[ok] / p0[ok] - 1.0
    own["momentum"] = _select_at_anchors(mom_126, anchors)
    own["dollar_volume"] = _select_at_anchors(_rolling_mean(dvol, 21, min_periods=10), anchors)
    return pd.DataFrame(own, index=anchors.frame.index)


@register_feature_group(
    "stock_macro_interactions",
    columns=_STOCK_MACRO_IX_COLS,
    default_params={"window": 252},
    description="Orthogonalized cross-sectional Stock x Macro interaction features.",
)
def build_stock_macro_interactions(
    ctx: GroupBuildContext, params: Mapping[str, Any]
) -> pd.DataFrame:
    af = ctx.stores.anchors.frame
    prices = ctx.stores.prices
    mstore = ctx.stores.macro
    fstore = ctx.stores.fundamentals
    n = len(af)
    data = {col: np.full(n, np.nan, dtype=np.float32) for col in _STOCK_MACRO_IX_COLS}
    if n == 0 or prices.data.shape[1] < 22 or mstore.data.shape[0] == 0:
        return pd.DataFrame(data, index=af.index)

    n_sess = prices.data.shape[1]
    own = _stock_macro_rows(ctx, params).astype(np.float64)
    mkt_beta, rate_beta, btc_beta, mom_row = (
        own[c].to_numpy() for c in ("mkt_beta", "rate_beta", "btc_beta", "momentum")
    )
    ldv_row = np.log1p(np.maximum(own["dollar_volume"].to_numpy(), 0.0))

    def _mvec(name: str) -> np.ndarray:
        return _macro_column(mstore, name, n_sess)

    dgs10 = _mvec("raw_dgs10") / 100.0

    # PIT net leverage = (total_debt - cash) / total_assets & negative FCF/Assets duration proxy from FundStore
    si = af["session_idx"].to_numpy(dtype=np.int64, copy=False)
    snap_ids = af["fund_snap_id"].to_numpy(dtype=np.int32, copy=False)
    net_lev = np.full(n, np.nan, dtype=np.float64)
    neg_cf_dur = np.full(n, np.nan, dtype=np.float64)
    if len(fstore.snap_offsets) > 1:
        # FUND_CHANNELS indices: fcf=8, cash=9, total_assets=10, total_debt=13
        for r_i in range(n):
            sp = int(snap_ids[r_i])
            if sp < 0 or sp + 1 >= len(fstore.snap_offsets):
                continue
            q0, q1 = int(fstore.snap_offsets[sp]), int(fstore.snap_offsets[sp + 1])
            if q1 <= q0:
                continue
            qv = fstore.quarter_values[q0:q1]
            ta_idx = np.flatnonzero(np.isfinite(qv[:, 10]) & (qv[:, 10] > 0.0))
            if not len(ta_idx):
                continue
            ta = float(qv[int(ta_idx[-1]), 10])
            cash_idx = np.flatnonzero(np.isfinite(qv[:, 9]))
            debt_idx = np.flatnonzero(np.isfinite(qv[:, 13]))
            cash_v = float(qv[int(cash_idx[-1]), 9]) if len(cash_idx) else 0.0
            debt_v = float(qv[int(debt_idx[-1]), 13]) if len(debt_idx) else 0.0
            net_lev[r_i] = np.clip((debt_v - cash_v) / ta, -2.0, 2.0)
            fcf_vals = qv[max(0, len(qv) - 4) :, 8]
            if np.isfinite(fcf_vals).any():
                neg_cf_dur[r_i] = np.clip(-float(np.nansum(fcf_vals)) / ta, -1.5, 1.5)

    dur_proxy = np.where(
        np.isfinite(neg_cf_dur) & np.isfinite(rate_beta),
        0.5 * neg_cf_dur - 0.5 * rate_beta,
        np.where(np.isfinite(neg_cf_dur), neg_cf_dur, -rate_beta),
    )
    if "market_cap_usd" in af.columns:
        mc_raw = pd.to_numeric(af["market_cap_usd"], errors="coerce").to_numpy(
            dtype=np.float64
        )
        valid_cap = np.isfinite(mc_raw) & (mc_raw >= MIN_PLAUSIBLE_MARKET_CAP_USD) & (mc_raw <= MCAP_BOUND_USD)
        size_char = np.log(mc_raw, where=valid_cap, out=np.asarray(ldv_row, dtype=np.float64).copy())
    else:
        size_char = ldv_row

    # Causal macro state vectors aligned to anchor session_idx
    valid_s = (si >= 0) & (si < n_sess)
    dvix_21 = _mvec("ref_dvix_21d")
    if not np.any(np.isfinite(dvix_21)):
        vix_l = _mvec("raw_vixcls")
        if n_sess > 21:
            dvix_21[21:] = vix_l[21:] - vix_l[:-21]

    baa_l = _mvec("ref_credit_baa")
    if not np.any(np.isfinite(baa_l)):
        baa_l = _mvec("raw_baa10y") / 100.0
    d_credit_21 = np.full(n_sess, np.nan, dtype=np.float64)
    if n_sess > 21:
        d_credit_21[21:] = baa_l[21:] - baa_l[:-21]

    d10y_21 = _mvec("ref_d10y_21d")
    if not np.any(np.isfinite(d10y_21)) and n_sess > 21:
        d10y_21[21:] = dgs10[21:] - dgs10[:-21]

    wgap_btc = _mvec("crypto_weekend_gap_btc")
    small_sp = _mvec("etf_size_ret_63d")
    spy_rvol = _mvec("etf_rvol_21d_spy")

    def _row_macro(m_arr: np.ndarray) -> np.ndarray:
        out_r = np.full(n, np.nan, dtype=np.float64)
        out_r[valid_s] = m_arr[si[valid_s]]
        return out_r

    # Orthogonalize stock characteristics per session BEFORE multiplying by causal macro shock
    z_beta = _demean_by_session(mkt_beta, si)
    z_lev = _demean_by_session(net_lev, si)
    z_dur = _demean_by_session(dur_proxy, si)
    z_btc = _demean_by_session(btc_beta, si)
    z_size = _demean_by_session(-size_char, si)  # positive for smaller-cap names
    z_mom = _demean_by_session(mom_row, si)

    for col_name, z_stock, m_shock in (
        ("ix_beta_x_vix_shock", z_beta, _row_macro(dvix_21)),
        ("ix_lev_x_credit_chg", z_lev, _row_macro(d_credit_21) * 100.0),
        ("ix_duration_x_rate_chg", z_dur, _row_macro(d10y_21) * 100.0),
        ("ix_btc_beta_x_weekend_gap", z_btc, _row_macro(wgap_btc) * 10.0),
        ("ix_size_x_small_spread", z_size, _row_macro(small_sp) * 10.0),
        ("ix_mom_x_mkt_vol", z_mom, _row_macro(spy_rvol) * 100.0),
    ):
        prod = np.where(
            np.isfinite(z_stock) & np.isfinite(m_shock),
            np.clip(z_stock * m_shock, -8.0, 8.0),
            np.nan,
        )
        data[col_name] = prod.astype(np.float32)

    return pd.DataFrame(data, index=af.index)
