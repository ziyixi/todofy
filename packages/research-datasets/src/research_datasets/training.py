"""Server pre-materialized training bundles, streaming prefetch, and zero-leakage JAX views.

Implements the two-layer preprocessing architecture (DATA-AND-MODEL-SPEC v2.9 §0.6 & §3.6):
- Tier 1 (Server-frozen, single-date stateless): physical domain clipping, Type-B raw level drops,
  EV multiple inversion, full-universe GaussRank (Type A1), and FF12 industry-conditional
  GaussRank (Type A2) per single ``signal_session`` with zero cross-date coupling.
- Tier 2 (Client in-memory, < 50 ms): hard ``<= as_of`` anchor/store truncation, independent
  per-horizon label maturity masking (``exit_session_H <= as_of``), ``<= fit_end`` sparse/binary
  scaling & causal expanding macro Z-scoring, and static TPU-MXU-aligned JAX/XLA tensors.
"""

from __future__ import annotations

import gc
import hashlib
import json
import math
import shutil
import sys
import time
import warnings
from collections.abc import Callable, Collection, Mapping, Sequence
from concurrent.futures import Future
from dataclasses import dataclass, field, replace
from datetime import date
from functools import partial
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd
import pyarrow as pa
import pyarrow.parquet as pq

from . import candidates, clocks, risk, side_process
from .cells import object_cells
from .client import DatasetError
from .feature_groups import FEATURE_GROUPS, ensure_builtin_groups_loaded, group_columns
from .group_parts import Beside
from .labels import (
    RESIDUAL_FORWARD_SUFFIXES,
    _weight_basis,
    attach_residual_labels,
    gauss_rank_cross_section,
    norm_ppf_vec,
    residual_label_columns,
)
from .materialize import (
    MaterializedDataset,
    _compute_labels,
    _order_by_dependencies,
    materialize,
    recipe_sec_clock,
    sec_clock_version,
    validate_recipe,
)
from .splits import (
    _rows_mask,
    causal_train_mask,
    label_uniqueness_weights,
    staggered_non_overlapping_folds,
)
from .stores import PRICE_CHANNELS, Anchors, MacroStore, PriceStore, Stores, compute_anchor_order_sha256
from .training_reuse import (
    DEFAULT_REUSE_TAIL_SESSIONS,
    PrefixHasher,
    PrefixReusePlan,
    ReuseSchemaChanged,
    compute_config_fingerprint,
    compute_group_signatures,
    compute_whole_bundle_fingerprint,
    finalize_reuse_index,
    load_prior_prefix_mask,
    merge_parquet_parts_by_mask,
    plan_prefix_reuse,
    precompute_session_checkpoints,
    try_reuse_whole_bundle,
    write_reuse_index,
)
from .training_tail import (
    REQUIRE_SERVER_BUNDLE_ENV,
    load_server_prospective_tail,
    prospective_tail_file_items,
    server_bundle_required,
    validate_tail_alignment,
    write_prospective_tail_shards,
)

TRAINING_BUNDLE_SCHEMA_VERSION = 1
TRAINING_FEATURE_SEMANTICS_VERSION = 2
DEFAULT_JAX_HORIZONS: tuple[int, ...] = (5, 10, 21, 63)
DEFAULT_PAD_TO = 1280
# Keep every server training shard safely below collector/StorageRPC MAX_OBJECT_BYTES (32 MiB).
MAX_TRAINING_SHARD_BYTES = 28 * 1024 * 1024
SEQ_PRICE_CHANNELS: tuple[str, ...] = (
    "ret_1d",
    "overnight_ret",
    "intraday_ret",
    "log_dollar_volume",
    "hl_range_ratio",
    "open_close_ratio",
)

# Type B: raw USD/share levels & redundant age columns dropped before model matrices.
_TYPE_B_DROP_COLS: frozenset[str] = frozenset(
    {
        "revenue_q_value",
        "revenue_ttm_value",
        "revenue_fy_value",
        "gross_profit_q_value",
        "gross_profit_ttm_value",
        "gross_profit_fy_value",
        "operating_income_q_value",
        "operating_income_ttm_value",
        "operating_income_fy_value",
        "net_income_q_value",
        "net_income_ttm_value",
        "net_income_fy_value",
        "operating_cash_flow_q_value",
        "operating_cash_flow_ttm_value",
        "operating_cash_flow_fy_value",
        "capex_q_value",
        "capex_ttm_value",
        "capex_fy_value",
        "ebitda_q_value",
        "ebitda_ttm_value",
        "ebitda_fy_value",
        "fcf_q_value",
        "fcf_ttm_value",
        "fcf_fy_value",
        "cash_value",
        "total_assets_value",
        "total_liabilities_value",
        "equity_value",
        "total_debt_value",
        "shares_outstanding_value",
        "diluted_eps_q_value",
        "diluted_eps_ttm_value",
        "diluted_eps_fy_value",
        "val_market_cap_issuer",
        "val_enterprise_value",
        "si_shares",
        "ins_buy_value_90d",
        "ins_sell_value_90d",
        "ins_buy_value_180d",
        "ins_sell_value_180d",
    }
)

_INVERT_MULTIPLES: Mapping[str, str] = {
    "val_ev_to_sales": "val_sales_to_ev",
    "val_ev_to_ebit": "val_ebit_to_ev",
}

# Type A2: sector-conditional (FF12) cross-sectional GaussRank features.
_TYPE_A2_EXACT: frozenset[str] = frozenset(
    {
        "val_earnings_yield",
        "val_fcf_yield",
        "val_book_to_market",
        "val_sales_yield",
        "val_ebit_to_ev",
        "val_sales_to_ev",
        "val_dividend_yield",
    }
)
_TYPE_A2_PREFIXES: tuple[str, ...] = (
    "roe_",
    "roa_",
    "gross_margin_",
    "operating_margin_",
    "net_margin_",
    "fcf_margin_",
    "debt_to_",
    "cash_to_",
    "accruals_",
    "asset_growth_",
    "revenue_q_yoy",
    "revenue_ttm_yoy",
    "net_income_q_yoy",
    "net_income_ttm_yoy",
    "eps_diluted_q_yoy",
    "eps_diluted_ttm_yoy",
    "gross_profit_to_assets",
    "operating_profitability",
)

# Type C binary / indicator / low-cardinality flags preserved in [0, 1].
_TYPE_C_BINARY_EXACT: frozenset[str] = frozenset(
    {
        "earn_ear_pending",
        "earn_next_overdue",
        "si_split_flag",
        "restate_any_downward_4q",
        "restate_sec_non_reliance_365d",
        "buyback_authorized",
        "dividend_announced",
        "guidance_issued",
        "guidance_raised",
        "guidance_lowered",
        "guidance_maintained",
        "guidance_withdrawn",
        "guidance_revenue_raised",
        "guidance_revenue_lowered",
        "guidance_revenue_reaffirmed",
        "guidance_revenue_initiated",
        "guidance_revenue_withdrawn",
        "guidance_eps_raised",
        "guidance_eps_lowered",
        "guidance_eps_reaffirmed",
        "guidance_eps_initiated",
        "guidance_eps_withdrawn",
        "ins_opp_classifiable",
        "ins_opp_csuite_buy_90d",
    }
)

# Type C sparse/count/event features scaled via <= fit_end median + 4*tanh(sign*log1p(|x|/s)/4).
_TYPE_C_SPARSE_EXACT: frozenset[str] = frozenset(
    {
        "earn_days_since",
        "earn_sessions_since",
        "earn_candidates_in_period",
        "earn_days_until_next_est",
        "earn_sue_age_days",
        "fund_visible_quarters",
        "fund_age_days",
        "si_age_sessions",
        "txt_age_days",
        "restate_ni_assets",
        "restate_rev_assets",
        "restate_ni_count_4q",
        "restate_rev_count_4q",
        "restate_sec_amendment_365d",
        "sec_events_1d",
        "sec_events_5d",
        "sec_events_21d",
        "sec_events_63d",
        "release_sessions_since",
        "emb_rel_n_peers",
    }
)
_TYPE_C_SPARSE_PREFIXES: tuple[str, ...] = (
    "ev_unexplained_",
    "sec_shock_",
    "mac_panic_",
    "ins_buy_filings_",
    "ins_buyers_",
    "ins_sellers_",
    "ins_net_ratio_",
    "ins_net_value_mcap_",
    "ins_officer_buy_",
    "ins_opp_",
    "ins_routine_",
    "guidance_",
    "buyback_",
    "dividend_",
    "release_",
    "ev8k_",
    "alpaca_news_events_",
    "finnhub_news_events_",
    "news_decay_",
)

# Physical source gate: unverified news counts/ranks are blocked from training bundles by default
# unless `allow_unverified_news=True` or `news_intensity.verified_delisted_coverage: true`.
_UNVERIFIED_NEWS_PREFIXES: tuple[str, ...] = (
    "alpaca_news_events_",
    "finnhub_news_events_",
    "news_decay_",
    "news_21d_rank",
)


def _is_blocked_unverified_news(name: str, *, allow_unverified_news: bool) -> bool:
    return (not allow_unverified_news) and str(name).startswith(_UNVERIFIED_NEWS_PREFIXES)


# Type D market-wide regime features (identical across all stocks on a given date).
_TYPE_D_PREFIXES: tuple[str, ...] = ("ref_", "etf_", "crypto_")


def _is_sec_semantic_feature(name: str) -> bool:
    return name.startswith(("ev8k_", "diff_item1a_", "diff_mdna_")) or name == ("diff_substantive_chg_ratio")


def _classify_feature(name: str) -> str:
    if name == "ind_ff12_code":
        return "categorical"
    if name.startswith(_TYPE_D_PREFIXES):
        return "tier2_d_macro"
    if name in _TYPE_C_BINARY_EXACT or name.endswith(("_flag", "_pending", "_overdue")):
        return "tier2_c_binary"
    if name in _TYPE_C_SPARSE_EXACT or name.startswith(_TYPE_C_SPARSE_PREFIXES):
        return "tier2_c_sparse"
    if name in _TYPE_A2_EXACT or name.startswith(_TYPE_A2_PREFIXES):
        return "tier1_a2"
    return "tier1_a1"


def _clip_physical_domain(name: str, vals: np.ndarray) -> np.ndarray:
    arr = np.where(np.isfinite(vals), vals, np.nan).astype(np.float64, copy=False)
    if name.startswith(("txt_sim_", "txt_jac_")):
        return np.clip(arr, 0.0, 1.0)
    if name.startswith(
        (
            "pvol_rvol_",
            "pvol_parkinson_",
            "pvol_down_vol_",
            "pvol_up_vol_",
            "pvol_idio_",
        )
    ):
        return np.where(np.isfinite(arr), np.maximum(arr, 0.0), np.nan)
    if name.startswith("prange_dist_high_"):
        return np.where(np.isfinite(arr), np.minimum(arr, 0.0), np.nan)
    if name.startswith("prange_dist_low_"):
        return np.where(np.isfinite(arr), np.maximum(arr, 0.0), np.nan)
    if name.startswith("ins_net_ratio_"):
        return np.clip(arr, -1.0, 1.0)
    if name.endswith(("_days_since", "_age_days")) or name in {
        "earn_sessions_since",
        "release_sessions_since",
        "si_age_sessions",
    }:
        return np.clip(arr, 0.0, 365.0)
    return arr


def _sector_gauss_rank(
    values: np.ndarray,
    sessions: np.ndarray,
    ind_codes: np.ndarray,
    valid_mask: np.ndarray,
    *,
    min_sector_size: int = 15,
) -> np.ndarray:
    """Single-session FF12-conditional GaussRank falling back to full-universe when sector < 15."""
    full_gr = gauss_rank_cross_section(values, sessions, valid_mask)
    vals = np.asarray(values, dtype=np.float64)
    mask = np.asarray(valid_mask, dtype=bool) & np.isfinite(vals) & (ind_codes >= 0) & (ind_codes < 12)
    if not mask.any():
        return full_gr

    valid_idx = np.flatnonzero(mask)
    sub_v = vals[valid_idx]
    g_codes = sessions[valid_idx].astype(np.int64, copy=False) * 16 + ind_codes[valid_idx].astype(np.int64, copy=False)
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
    elem_g_len = np.repeat(g_lens, g_lens)

    keep = elem_g_len >= int(min_sector_size)
    if not keep.any():
        return full_gr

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

    u = np.clip(
        (avg_rank[keep] - 0.5) / elem_g_len[keep].astype(np.float64),
        1e-6,
        1.0 - 1e-6,
    )
    out = full_gr.copy()
    out[valid_idx[order[keep]]] = norm_ppf_vec(u)
    return out


def build_tier1_features(
    x_raw: pd.DataFrame,
    anchors_df: pd.DataFrame,
    *,
    allow_unverified_news: bool = False,
    preserve_columns: Collection[str] | None = None,
) -> tuple[pd.DataFrame, dict[str, list[str]]]:
    """Run Tier-1 stateless single-date preprocessing with zero cross-date coupling."""
    n = len(x_raw)
    if n == 0:
        return pd.DataFrame(index=x_raw.index), {
            "tier1_a1": [],
            "tier1_a2": [],
            "tier2_c_sparse": [],
            "tier2_c_binary": [],
            "tier2_d_macro": [],
            "categorical": [],
            "dropped": [],
        }

    sessions = np.array(
        [clocks.day(d).toordinal() for d in anchors_df["signal_session"]],
        dtype=np.int32,
    )
    in_uni = (
        anchors_df["in_universe"].fillna(True).to_numpy(dtype=bool)
        if "in_universe" in anchors_df.columns
        else np.ones(n, dtype=bool)
    )
    is_bench = (
        anchors_df["is_benchmark"].fillna(False).to_numpy(dtype=bool)
        if "is_benchmark" in anchors_df.columns
        else np.zeros(n, dtype=bool)
    )
    cs_mask = in_uni & ~is_bench

    if "ind_ff12_code" in x_raw.columns:
        raw_ind = pd.to_numeric(x_raw["ind_ff12_code"], errors="coerce").to_numpy(dtype=np.float64)
        ok_ind = np.isfinite(raw_ind) & (raw_ind >= 0) & (raw_ind < 12)
        ind_codes = np.where(ok_ind, np.nan_to_num(raw_ind, nan=12.0), 12.0).astype(np.int32)
    else:
        ind_codes = np.full(n, 12, dtype=np.int32)

    out_cols: dict[str, np.ndarray] = {}
    col_types: dict[str, list[str]] = {
        "tier1_a1": [],
        "tier1_a2": [],
        "tier2_c_sparse": [],
        "tier2_c_binary": [],
        "tier2_d_macro": [],
        "categorical": [],
        "dropped": [],
    }

    preserve_set = frozenset(preserve_columns) if preserve_columns is not None else None

    # Collapse redundant *_age_days columns from fundamentals_pit into one `fund_age_days`.
    fund_age_cols = [
        c
        for c in x_raw.columns
        if c.endswith("_age_days") and c not in {"earn_sue_age_days", "txt_age_days", "fund_age_days"}
    ]
    if fund_age_cols and (preserve_set is None or "fund_age_days" in preserve_set):
        age_mat = np.column_stack(
            [pd.to_numeric(x_raw[c], errors="coerce").to_numpy(dtype=np.float64) for c in fund_age_cols]
        )
        with np.errstate(invalid="ignore"):
            any_fin = np.any(np.isfinite(age_mat), axis=1)
            f_age = np.full(n, np.nan, dtype=np.float64)
            if any_fin.any():
                f_age[any_fin] = np.nanmin(age_mat[any_fin], axis=1)
        out_cols["fund_age_days"] = np.where(np.isfinite(f_age), np.maximum(f_age, 0.0), np.nan).astype(np.float32)
        col_types["tier2_c_sparse"].append("fund_age_days")

    for raw_name in x_raw.columns:
        if (
            raw_name in _TYPE_B_DROP_COLS
            or raw_name in fund_age_cols
            or _is_blocked_unverified_news(str(raw_name), allow_unverified_news=allow_unverified_news)
        ):
            col_types["dropped"].append(str(raw_name))
            continue

        arr = pd.to_numeric(x_raw[raw_name], errors="coerce").to_numpy(dtype=np.float64)
        out_name = _INVERT_MULTIPLES.get(str(raw_name), str(raw_name))
        if raw_name in _INVERT_MULTIPLES:
            with np.errstate(divide="ignore", invalid="ignore"):
                arr = np.where(np.isfinite(arr) & (np.abs(arr) > 1e-6), 1.0 / arr, np.nan)

        arr = _clip_physical_domain(out_name, arr)

        # Drop strictly empty (0% finite) placeholder columns unless aligning to a server bundle schema.
        if preserve_set is not None:
            if out_name != "ind_ff12_code" and out_name not in preserve_set:
                col_types["dropped"].append(out_name)
                continue
        elif out_name != "ind_ff12_code" and not _is_sec_semantic_feature(out_name) and not np.any(np.isfinite(arr)):
            col_types["dropped"].append(out_name)
            continue

        ctype = _classify_feature(out_name)
        if ctype == "categorical":
            out_cols["ind_ff12_code"] = ind_codes.astype(np.float32)
            col_types["categorical"].append("ind_ff12_code")
        elif ctype == "tier1_a1":
            gr = gauss_rank_cross_section(arr, sessions, cs_mask)
            out_cols[out_name] = np.where(np.isfinite(gr), gr, 0.0).astype(np.float32)
            if _is_sec_semantic_feature(out_name):
                out_cols[out_name][~np.isfinite(arr)] = np.nan
            col_types["tier1_a1"].append(out_name)
        elif ctype == "tier1_a2":
            gr = _sector_gauss_rank(arr, sessions, ind_codes, cs_mask)
            out_cols[out_name] = np.where(np.isfinite(gr), gr, 0.0).astype(np.float32)
            col_types["tier1_a2"].append(out_name)
        else:
            out_cols[out_name] = arr.astype(np.float32)
            col_types[ctype].append(out_name)

    if "ind_ff12_code" not in out_cols:
        out_cols["ind_ff12_code"] = ind_codes.astype(np.float32)
        col_types["categorical"].append("ind_ff12_code")

    return pd.DataFrame(out_cols, index=x_raw.index), col_types


def _compact_labels_frame(y_df: pd.DataFrame, horizons: Sequence[int]) -> pd.DataFrame:
    """Keep compact training/audit label columns with explicit exit_session per horizon."""
    wanted: list[str] = [
        "asset_id",
        "signal_session",
        "in_universe",
        "welch_beta_252d",
        "resid_vol_63d",
    ]
    for h in horizons:
        h_i = int(h)
        wanted.extend(
            [
                f"h{h_i}_exit_session",
                f"h{h_i}_asset_return",
                f"h{h_i}_benchmark_return",
                f"forward_excess_return_{h_i}d",
                f"h{h_i}_beta_adj_return",
                f"h{h_i}_ir_return",
                f"h{h_i}_gauss_rank",
                f"h{h_i}_fwd_rvol",
                f"h{h_i}_fwd_max_dd",
                f"h{h_i}_fwd_rel_dvol",
                f"trainable_{h_i}d",
            ]
        )
    cols = [c for c in wanted if c in y_df.columns]
    out = y_df[cols].copy()
    if "signal_session" in out.columns:
        out["signal_session"] = [clocks.day(v).isoformat() for v in out["signal_session"]]
    for h in horizons:
        ec = f"h{int(h)}_exit_session"
        if ec in out.columns:
            out[ec] = [clocks.day(v).isoformat() if pd.notna(v) and v is not None else "" for v in out[ec]]
    for col in out.columns:
        if pd.api.types.is_float_dtype(out[col].dtype):
            out[col] = out[col].astype(np.float32)
    return out


def _sha256_file(path: Path) -> tuple[str, int]:
    digest = hashlib.sha256()
    total = 0
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            digest.update(chunk)
            total += len(chunk)
    return digest.hexdigest(), total


def _write_parquet_table_bounded(
    tbl: pa.Table,
    out_dir: Path,
    prefix: str,
    *,
    start_row: int = 0,
    next_part_idx: int = 0,
    max_bytes: int = MAX_TRAINING_SHARD_BYTES,
) -> list[dict[str, Any]]:
    """Write ``tbl`` as one or more Zstd Parquet shards guaranteed ``<= max_bytes``."""
    out_dir.mkdir(parents=True, exist_ok=True)
    fname = f"{prefix}_part-{next_part_idx:05d}.parquet"
    fpath = out_dir / fname
    pq.write_table(tbl, fpath, compression="zstd", compression_level=6)
    sha, size = _sha256_file(fpath)
    n_rows = int(tbl.num_rows)
    if size <= max_bytes or n_rows <= 1:
        return [
            {
                "filename": fname,
                "start_row": int(start_row),
                "end_row": int(start_row + n_rows),
                "rows": n_rows,
                "sha256": sha,
                "size_bytes": size,
            }
        ]
    fpath.unlink(missing_ok=True)
    mid = n_rows // 2
    left = _write_parquet_table_bounded(
        tbl.slice(0, mid),
        out_dir,
        prefix,
        start_row=start_row,
        next_part_idx=next_part_idx,
        max_bytes=max_bytes,
    )
    right = _write_parquet_table_bounded(
        tbl.slice(mid, n_rows - mid),
        out_dir,
        prefix,
        start_row=start_row + mid,
        next_part_idx=next_part_idx + len(left),
        max_bytes=max_bytes,
    )
    return left + right


def _write_zstd_tensor_shards(
    arr: np.ndarray,
    output_dir: Path,
    *,
    prefix: str = "price_store",
    target_shard_bytes: int = 24 * 1024 * 1024,
) -> list[dict[str, Any]]:
    """Split ``arr`` along axis 0 into bounded Zstd-compressed float32 binary shards."""
    n0 = arr.shape[0]
    if n0 == 0:
        return []
    row_bytes = max(1, int(np.prod(arr.shape[1:])) * arr.dtype.itemsize)
    rows_per_shard = max(1, target_shard_bytes // row_bytes)
    shards: list[dict[str, Any]] = []
    for part_idx, start in enumerate(range(0, n0, rows_per_shard)):
        stop = min(n0, start + rows_per_shard)
        chunk_arr = np.ascontiguousarray(arr[start:stop], dtype=np.float32)
        raw_buf = pa.py_buffer(chunk_arr.tobytes(order="C"))
        comp_buf = pa.compress(raw_buf, codec="zstd", asbytes=True)
        fname = f"{prefix}_part-{part_idx:05d}.bin.zst"
        fpath = output_dir / fname
        fpath.write_bytes(comp_buf)
        sha, size = _sha256_file(fpath)
        shards.append(
            {
                "filename": fname,
                "start_asset": int(start),
                "end_asset": int(stop),
                "shape": [int(d) for d in chunk_arr.shape],
                "dtype": "float32",
                "codec": "zstd",
                "sha256": sha,
                "size_bytes": size,
            }
        )
    return shards


def _read_zstd_tensor_shards(
    shard_paths: Sequence[tuple[Path, Mapping[str, Any]]],
    full_shape: Sequence[int],
) -> np.ndarray:
    out = np.empty(tuple(int(d) for d in full_shape), dtype=np.float32)
    for path, meta in shard_paths:
        comp = path.read_bytes()
        shape = tuple(int(d) for d in meta["shape"])
        uncomp_size = int(np.prod(shape)) * 4
        raw = pa.decompress(comp, decompressed_size=uncomp_size, codec="zstd")
        arr = np.frombuffer(raw, dtype=np.float32).reshape(shape)
        out[int(meta["start_asset"]) : int(meta["end_asset"])] = arr
    return out


def _transform_tier1_column(
    raw_name: str,
    raw_series: pd.Series | np.ndarray,
    *,
    sessions: np.ndarray,
    ind_codes: np.ndarray,
    cs_mask: np.ndarray,
    allow_unverified_news: bool = False,
    preserve_set: frozenset[str] | None = None,
    prior_dropped_set: frozenset[str] | None = None,
    prior_first_finite: Mapping[str, str] | None = None,
    x_cutoff_session: str | None = None,
) -> tuple[str, str, np.ndarray | None, int]:
    """Run Tier-1 single-date transform on one raw feature column.

    Returns ``(out_name, col_type, float32_array_or_None, min_finite_session_ord)``.
    """
    if raw_name in _TYPE_B_DROP_COLS or _is_blocked_unverified_news(
        str(raw_name), allow_unverified_news=allow_unverified_news
    ):
        return str(raw_name), "dropped", None, 0

    arr = pd.to_numeric(raw_series, errors="coerce").to_numpy(dtype=np.float64)
    out_name = _INVERT_MULTIPLES.get(str(raw_name), str(raw_name))
    if raw_name in _INVERT_MULTIPLES:
        with np.errstate(divide="ignore", invalid="ignore"):
            arr = np.where(np.isfinite(arr) & (np.abs(arr) > 1e-6), 1.0 / arr, np.nan)

    arr = _clip_physical_domain(out_name, arr)

    fin_mask = np.isfinite(arr)
    has_finite = bool(fin_mask.any())
    min_fin_ord = int(sessions[fin_mask].min()) if has_finite else 0
    if preserve_set is not None:
        if out_name != "ind_ff12_code" and out_name not in preserve_set:
            if prior_dropped_set is not None and out_name in prior_dropped_set and has_finite:
                raise ReuseSchemaChanged(f"Column {out_name!r} gained finite values in tail")
            return out_name, "dropped", None, 0
        if (
            out_name != "ind_ff12_code"
            and not _is_sec_semantic_feature(out_name)
            and not has_finite
            and prior_first_finite is not None
            and x_cutoff_session is not None
        ):
            prior_first = prior_first_finite.get(out_name, "")
            if not prior_first or prior_first > x_cutoff_session:
                raise ReuseSchemaChanged(f"Column {out_name!r} lost all finite values after cutoff")
    elif out_name != "ind_ff12_code" and not _is_sec_semantic_feature(out_name) and not has_finite:
        return out_name, "dropped", None, 0

    ctype = _classify_feature(out_name)
    if ctype == "categorical":
        return "ind_ff12_code", "categorical", ind_codes.astype(np.float32), min_fin_ord
    if ctype == "tier1_a1":
        gr = gauss_rank_cross_section(arr, sessions, cs_mask)
        scaled = np.where(np.isfinite(gr), gr, 0.0).astype(np.float32)
        if _is_sec_semantic_feature(out_name):
            scaled[~fin_mask] = np.nan
        return out_name, "tier1_a1", scaled, min_fin_ord
    if ctype == "tier1_a2":
        gr = _sector_gauss_rank(arr, sessions, ind_codes, cs_mask)
        return out_name, "tier1_a2", np.where(np.isfinite(gr), gr, 0.0).astype(np.float32), min_fin_ord
    return out_name, ctype, arr.astype(np.float32), min_fin_ord


def _tier1_sample_axes(
    anchors_df: pd.DataFrame,
    ordered_groups: Sequence[tuple[str, str, Sequence[str]]],
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    n = len(anchors_df)
    sessions = np.array(
        [clocks.day(d).toordinal() for d in anchors_df["signal_session"]],
        dtype=np.int32,
    )
    in_uni = (
        anchors_df["in_universe"].fillna(True).to_numpy(dtype=bool)
        if "in_universe" in anchors_df.columns
        else np.ones(n, dtype=bool)
    )
    is_bench = (
        anchors_df["is_benchmark"].fillna(False).to_numpy(dtype=bool)
        if "is_benchmark" in anchors_df.columns
        else np.zeros(n, dtype=bool)
    )
    cs_mask = in_uni & ~is_bench

    # Resolve FF12 industry codes once before transforming any group.
    ind_codes = np.full(n, 12, dtype=np.int32)
    for _gname, p_path, kept_cols in ordered_groups:
        if "ind_ff12_code" in kept_cols:
            ind_tbl = pq.read_table(p_path, columns=["ind_ff12_code"])
            raw_ind = pd.to_numeric(ind_tbl.column(0).to_pandas(), errors="coerce").to_numpy(dtype=np.float64)
            ok_ind = np.isfinite(raw_ind) & (raw_ind >= 0) & (raw_ind < 12)
            ind_codes = np.where(ok_ind, np.nan_to_num(raw_ind, nan=12.0), 12.0).astype(np.int32)
            del ind_tbl, raw_ind
            break
    return sessions, cs_mask, ind_codes


def _fund_age_columns(
    ordered_groups: Sequence[tuple[str, str, Sequence[str]]],
) -> tuple[list[tuple[str, list[str]]], set[str]]:
    # Identify redundant *_age_days columns across groups to collapse into one `fund_age_days`.
    fund_age_sources: list[tuple[str, list[str]]] = []
    fund_age_set: set[str] = set()
    for _gname, p_path, kept_cols in ordered_groups:
        age_in_group = [
            c
            for c in kept_cols
            if c.endswith("_age_days") and c not in {"earn_sue_age_days", "txt_age_days", "fund_age_days"}
        ]
        if age_in_group:
            fund_age_sources.append((p_path, age_in_group))
            fund_age_set.update(age_in_group)
    return fund_age_sources, fund_age_set


def _write_fund_age(
    fund_age_sources: Sequence[tuple[str, list[str]]],
    sessions: np.ndarray,
    first_finite_session: dict[str, str],
    tmp_dir: Path,
    step: int,
) -> Path:
    n = len(sessions)
    f_age = np.full(n, np.nan, dtype=np.float64)
    for p_path, age_cols in fund_age_sources:
        age_tbl = pq.read_table(p_path, columns=age_cols)
        for col_i in range(age_tbl.num_columns):
            vals = pd.to_numeric(age_tbl.column(col_i).to_pandas(), errors="coerce").to_numpy(dtype=np.float64)
            fin = np.isfinite(vals)
            if fin.any():
                take = fin & (~np.isfinite(f_age) | (vals < f_age))
                f_age[take] = vals[take]
        del age_tbl
    f_age_fin = np.isfinite(f_age)
    if f_age_fin.any():
        first_finite_session["fund_age_days"] = date.fromordinal(int(sessions[f_age_fin].min())).isoformat()
    f_age_out = np.where(f_age_fin, np.maximum(f_age, 0.0), np.nan).astype(np.float32)
    age_tmp = tmp_dir / "g_000_fund_age.parquet"
    pq.write_table(
        pa.table({"fund_age_days": pa.array(f_age_out, type=pa.float32())}),
        age_tmp,
        row_group_size=step,
        compression="snappy",
    )
    return age_tmp


def _assemble_tier1_shards(
    temp_files: Sequence[Path],
    tier1_columns: Sequence[str],
    out_dir: Path,
    *,
    n: int,
    step: int,
    n_groups: int,
    n_shards: int,
    on_progress: Callable[[str, str, int, int], None] | None,
    cancel_check: Callable[[], bool] | None,
) -> list[dict[str, Any]]:
    # Assemble final Zstd-compressed x_tier1_part-*.parquet shards strictly <= MAX_TRAINING_SHARD_BYTES.
    x_parts: list[dict[str, Any]] = []
    readers = [pq.ParquetFile(p) for p in temp_files]
    for part_i, lo in enumerate(range(0, n, step)):
        if cancel_check is not None and cancel_check():
            raise RuntimeError("MATERIALIZE_CANCELLED")
        if on_progress is not None:
            on_progress(
                "writing_training_bundle",
                f"x_tier1_part-{len(x_parts):05d}.parquet",
                n_groups + part_i + 1,
                n_groups + n_shards,
            )
        col_arrays: dict[str, pa.ChunkedArray] = {}
        for rdr in readers:
            rg_tbl = rdr.read_row_group(part_i)
            for col_name, col_arr in zip(rg_tbl.schema.names, rg_tbl.columns, strict=True):
                col_arrays[col_name] = col_arr
            del rg_tbl
        ordered_names = [c for c in tier1_columns if c in col_arrays]
        chunk_tbl = pa.table([col_arrays[c] for c in ordered_names], names=ordered_names)
        written_parts = _write_parquet_table_bounded(
            chunk_tbl,
            out_dir,
            "x_tier1",
            start_row=int(lo),
            next_part_idx=len(x_parts),
            max_bytes=MAX_TRAINING_SHARD_BYTES,
        )
        x_parts.extend(written_parts)
        del col_arrays, chunk_tbl
        gc.collect()
        pa.default_memory_pool().release_unused()
    del readers
    return x_parts


def _write_empty_tier1_part(out_dir: Path) -> dict[str, Any]:
    empty_tbl = pa.table({})
    fname = "x_tier1_part-00000.parquet"
    fpath = out_dir / fname
    out_dir.mkdir(parents=True, exist_ok=True)
    pq.write_table(empty_tbl, fpath, compression="zstd", compression_level=6)
    sha, size = _sha256_file(fpath)
    return {"filename": fname, "start_row": 0, "end_row": 0, "rows": 0, "sha256": sha, "size_bytes": size}


def _stream_tier1_x_shards(
    ordered_groups: Sequence[tuple[str, str, Sequence[str]]],
    anchors_df: pd.DataFrame,
    out_dir: Path,
    *,
    x_rows_per_part: int,
    allow_unverified_news: bool = False,
    preserve_columns: Collection[str] | None = None,
    prior_dropped_columns: Collection[str] | None = None,
    prior_first_finite: Mapping[str, str] | None = None,
    x_cutoff_session: str | None = None,
    on_progress: Callable[[str, str, int, int], None] | None = None,
    cancel_check: Callable[[], bool] | None = None,
) -> tuple[list[dict[str, Any]], int, int, list[str], dict[str, list[str]], dict[str, str]]:
    """Stream per-group part Parquets into Zstd Tier-1 ``x_tier1_part-*.parquet`` shards.

    Holds only one feature group (~30 MB) during Tier-1 transforms and one row-slice
    (~220 MB for 200k rows) during shard assembly, producing output identical to
    ``build_tier1_features(mat.X, anchors_df)``.
    """
    n = len(anchors_df)
    preserve_set = frozenset(preserve_columns) if preserve_columns is not None else None
    prior_dropped_set = frozenset(prior_dropped_columns) if prior_dropped_columns is not None else None
    col_types: dict[str, list[str]] = {
        "tier1_a1": [],
        "tier1_a2": [],
        "tier2_c_sparse": [],
        "tier2_c_binary": [],
        "tier2_d_macro": [],
        "categorical": [],
        "dropped": [],
    }
    first_finite_session: dict[str, str] = {}
    step = max(1, int(x_rows_per_part))
    if n == 0:
        return (
            [_write_empty_tier1_part(out_dir)],
            0,
            0,
            [],
            col_types,
            first_finite_session,
        )

    sessions, cs_mask, ind_codes = _tier1_sample_axes(anchors_df, ordered_groups)
    fund_age_sources, fund_age_set = _fund_age_columns(ordered_groups)

    tmp_dir = out_dir / ".tier1_stream_tmp"
    if tmp_dir.exists():
        shutil.rmtree(tmp_dir)
    tmp_dir.mkdir(parents=True, exist_ok=True)
    temp_files: list[Path] = []
    tier1_columns: list[str] = []
    emitted_cols: set[str] = set()
    n_groups = len(ordered_groups)
    n_shards = (n + step - 1) // step

    try:
        # 1. Collapsed `fund_age_days` column (emitted first, matching build_tier1_features).
        if fund_age_sources and (preserve_set is None or "fund_age_days" in preserve_set):
            temp_files.append(_write_fund_age(fund_age_sources, sessions, first_finite_session, tmp_dir, step))
            tier1_columns.append("fund_age_days")
            emitted_cols.add("fund_age_days")
            col_types["tier2_c_sparse"].append("fund_age_days")

        # 2. Stream each feature group part through Tier-1 and flush as aligned row-groups.
        for g_idx, (gname, p_path, kept_cols) in enumerate(ordered_groups):
            if cancel_check is not None and cancel_check():
                raise RuntimeError("MATERIALIZE_CANCELLED")
            if on_progress is not None:
                on_progress("writing_training_bundle", f"tier1:{gname}", g_idx + 1, n_groups + n_shards)
            if not kept_cols:
                continue
            read_cols = [
                c
                for c in kept_cols
                if c not in _TYPE_B_DROP_COLS
                and c not in fund_age_set
                and not _is_blocked_unverified_news(str(c), allow_unverified_news=allow_unverified_news)
            ]
            if not read_cols:
                for raw_name in kept_cols:
                    col_types["dropped"].append(str(raw_name))
                continue
            part_tbl = pq.read_table(p_path, columns=read_cols)
            col_lookup = {name: i for i, name in enumerate(part_tbl.schema.names)}
            arrays_out: dict[str, pa.Array] = {}
            for raw_name in kept_cols:
                if (
                    raw_name in _TYPE_B_DROP_COLS
                    or raw_name in fund_age_set
                    or _is_blocked_unverified_news(str(raw_name), allow_unverified_news=allow_unverified_news)
                ):
                    col_types["dropped"].append(str(raw_name))
                    continue
                raw_s = part_tbl.column(col_lookup[raw_name]).to_pandas()
                out_name, ctype, out_arr, min_fin_ord = _transform_tier1_column(
                    str(raw_name),
                    raw_s,
                    sessions=sessions,
                    ind_codes=ind_codes,
                    cs_mask=cs_mask,
                    allow_unverified_news=allow_unverified_news,
                    preserve_set=preserve_set,
                    prior_dropped_set=prior_dropped_set,
                    prior_first_finite=prior_first_finite,
                    x_cutoff_session=x_cutoff_session,
                )
                del raw_s
                if out_arr is None:
                    col_types["dropped"].append(out_name)
                    continue
                if min_fin_ord > 0:
                    cand_iso = date.fromordinal(min_fin_ord).isoformat()
                    prev_iso = first_finite_session.get(out_name, "")
                    if not prev_iso or cand_iso < prev_iso:
                        first_finite_session[out_name] = cand_iso
                if out_name not in emitted_cols:
                    tier1_columns.append(out_name)
                    emitted_cols.add(out_name)
                    col_types[ctype].append(out_name)
                arrays_out[out_name] = pa.array(out_arr, type=pa.float32())
                del out_arr
            del part_tbl
            if arrays_out:
                g_tmp = tmp_dir / f"g_{g_idx + 1:03d}_{gname}.parquet"
                pq.write_table(pa.table(arrays_out), g_tmp, row_group_size=step, compression="snappy")
                temp_files.append(g_tmp)
            del arrays_out
            gc.collect()
            pa.default_memory_pool().release_unused()

        if "ind_ff12_code" not in emitted_cols:
            ind_tmp = tmp_dir / "g_999_ind.parquet"
            pq.write_table(
                pa.table({"ind_ff12_code": pa.array(ind_codes.astype(np.float32), type=pa.float32())}),
                ind_tmp,
                row_group_size=step,
                compression="snappy",
            )
            temp_files.append(ind_tmp)
            tier1_columns.append("ind_ff12_code")
            emitted_cols.add("ind_ff12_code")
            col_types["categorical"].append("ind_ff12_code")

        x_parts = _assemble_tier1_shards(
            temp_files,
            tier1_columns,
            out_dir,
            n=n,
            step=step,
            n_groups=n_groups,
            n_shards=n_shards,
            on_progress=on_progress,
            cancel_check=cancel_check,
        )
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)

    return x_parts, n, len(tier1_columns), tier1_columns, col_types, first_finite_session


TailParts = tuple[date, date, pd.DataFrame, pd.DataFrame, pd.DataFrame, np.ndarray]


def _prospective_tail(
    dataset: Any,
    stores: Stores,
    *,
    prospective_next_session: str | date | None,
    norm_yaml: str,
    cache_dir: str | Path | None,
    eff_benchmark: str | None,
    universe: str,
    horizons: tuple[int, ...],
) -> TailParts | None:
    """Materialize the single prospective final anchor on the server reusing in-memory Stores."""
    if prospective_next_session is None:
        return None
    mode, tail_day = _anchor_reuse_mode(
        dataset,
        str(stores.anchors.sampling),
        prospective_next_session,
        include_final_session=True,
    )
    if mode != "append_final_anchor" or tail_day is None:
        return None
    tail_mat = materialize(
        dataset,
        recipe_yaml=norm_yaml,
        cache_dir=cache_dir,
        start=tail_day,
        end=tail_day,
        benchmark=eff_benchmark,
        universe=universe,
        include_stores=True,
        include_labels=True,
        next_session=prospective_next_session,
        include_final_session=True,
        _preloaded_price_store=stores.prices,
        _preloaded_fund_store=stores.fundamentals,
        _preloaded_event_store=stores.events,
        _preloaded_macro_store=stores.macro,
    )
    assert tail_mat.y is not None and tail_mat.stores is not None
    tail_anc = tail_mat.anchors.frame.copy()
    if tail_anc.empty:
        return None
    return (
        tail_day,
        clocks.day(prospective_next_session),
        tail_anc,
        tail_mat.X.copy(),
        _compact_labels_frame(tail_mat.y, horizons),
        tail_mat.stores.macro.data[-1].copy(),
    )


def _prospective_tail_beside(dataset: Any, *, stores_dir: Path, settings: Mapping[str, Any]) -> TailParts | None:
    """The same in the side process, from the stores on disk."""
    ensure_builtin_groups_loaded()
    stores = side_process.once(f"tail {stores_dir}", partial(Stores.load, stores_dir, mmap=True))
    return _prospective_tail(dataset, stores, **settings)


def _finalize_prospective_tail(
    tail_raw: TailParts | None,
    *,
    tier1_columns: Sequence[str],
    eff_allow_news: bool,
    out_dir: Path,
) -> dict[str, Any] | None:
    if tail_raw is None:
        return None
    from .raw_diagnostics import frame_raw_missing

    tail_day, next_day, tail_anc, raw_x, tail_labels, macro_row = tail_raw
    tail_x, _ = build_tier1_features(
        raw_x,
        tail_anc,
        allow_unverified_news=eff_allow_news,
        preserve_columns=tier1_columns,
    )
    tail_missing = frame_raw_missing(raw_x, list(tier1_columns))
    return write_prospective_tail_shards(
        tail_day=tail_day,
        next_day=next_day,
        tail_anc=tail_anc,
        tail_x=tail_x,
        tail_labels=tail_labels,
        tail_missing=tail_missing,
        macro_row=macro_row,
        tier1_columns=tier1_columns,
        out_dir=out_dir,
    )


def _slice_anchors_after_session(anchors: Anchors, cutoff_session: str) -> Anchors:
    """Slice ``anchors`` to rows with ``signal_session > cutoff_session`` preserving exact order."""
    cutoff_ord = date.fromisoformat(cutoff_session).toordinal()
    af = anchors.frame
    mask = np.array([clocks.day(v).toordinal() > cutoff_ord for v in af["signal_session"]], dtype=bool)
    sub = af.loc[mask].reset_index(drop=True)
    sub["row_id"] = np.arange(len(sub), dtype=np.int64)
    return Anchors(
        frame=sub,
        order_sha256=compute_anchor_order_sha256(sub),
        assets=anchors.assets,
        sessions=anchors.sessions,
        time_policy=anchors.time_policy,
        sampling=anchors.sampling,
        benchmark_id=anchors.benchmark_id,
    )


def _write_labels_shards(
    y_compact: pd.DataFrame,
    out_dir: Path,
    *,
    label_step: int,
) -> list[dict[str, Any]]:
    labels_parts: list[dict[str, Any]] = []
    if len(y_compact) == 0:
        labels_parts.extend(
            _write_parquet_table_bounded(
                pa.Table.from_pandas(y_compact, preserve_index=False),
                out_dir,
                "labels",
                start_row=0,
                next_part_idx=0,
                max_bytes=MAX_TRAINING_SHARD_BYTES,
            )
        )
        return labels_parts
    for l_lo in range(0, len(y_compact), label_step):
        l_hi = min(len(y_compact), l_lo + label_step)
        l_tbl = pa.Table.from_pandas(y_compact.iloc[l_lo:l_hi], preserve_index=False)
        labels_parts.extend(
            _write_parquet_table_bounded(
                l_tbl,
                out_dir,
                "labels",
                start_row=l_lo,
                next_part_idx=len(labels_parts),
                max_bytes=MAX_TRAINING_SHARD_BYTES,
            )
        )
        del l_tbl
    return labels_parts


def _write_anchors_shards(anc_frame: pd.DataFrame, out_dir: Path) -> list[dict[str, Any]]:
    anc_df = anc_frame.copy()
    anc_df["asset_id"] = anc_df["asset_id"].astype(str)
    anc_df["signal_session"] = [clocks.day(v).isoformat() for v in anc_df["signal_session"]]
    anc_df["entry_session"] = [
        clocks.day(v).isoformat() if pd.notna(v) and v is not None else "" for v in anc_df["entry_session"]
    ]
    anc_tbl = pa.Table.from_pandas(anc_df, preserve_index=False)
    parts = _write_parquet_table_bounded(anc_tbl, out_dir, "anchors", max_bytes=MAX_TRAINING_SHARD_BYTES)
    del anc_df, anc_tbl
    return parts


def _build_labels_with_optional_reuse(
    sec_dataset: Any,
    anchors: Anchors,
    stores: Any,
    out_dir: Path,
    *,
    horizons: tuple[int, ...],
    eff_benchmark: str | None,
    universe: str,
    anc_time_policy: str,
    label_step: int,
    plan: PrefixReusePlan | None,
    on_progress: Callable[[str, str, int, int], None] | None = None,
    cancel_check: Callable[[], bool] | None = None,
) -> tuple[list[dict[str, Any]], list[str], int]:
    cal = candidates.calendar(sec_dataset, sec_dataset.calendar)
    if plan is not None and plan.label_cutoff_session is not None and plan.label_prior_paths:
        tail_anchors = _slice_anchors_after_session(anchors, plan.label_cutoff_session)
        bench_ok = bool(eff_benchmark) or (
            len(tail_anchors.frame) > 0
            and str(tail_anchors.frame["asset_id"].iloc[0]) == str(anchors.frame["asset_id"].iloc[0])
        )
        if bench_ok and plan.label_reused_rows + len(tail_anchors.frame) == len(anchors.frame):
            y_tail = _compute_labels(
                sec_dataset,
                tail_anchors,
                stores,
                cal=cal,
                horizons=horizons,
                benchmark=eff_benchmark,
                universe=universe,
                time_policy=anc_time_policy,
            )
            y_compact_tail = _compact_labels_frame(y_tail, horizons)
            del y_tail
            if list(y_compact_tail.columns) == list(plan.prior_label_columns):
                cutoff_ord = date.fromisoformat(plan.label_cutoff_session).toordinal()
                curr_mask = np.array(
                    [clocks.day(v).toordinal() <= cutoff_ord for v in anchors.frame["signal_session"]],
                    dtype=bool,
                )
                prior_mask = load_prior_prefix_mask(plan.prior_anchor_paths, plan.label_cutoff_session)
                tail_tbl = pa.Table.from_pandas(y_compact_tail, preserve_index=False)
                del y_compact_tail
                try:
                    merged_parts = merge_parquet_parts_by_mask(
                        curr_prefix_mask=curr_mask,
                        prior_paths=plan.label_prior_paths,
                        prior_prefix_mask=prior_mask,
                        tail_table=tail_tbl,
                        out_dir=out_dir,
                        prefix="labels",
                        rows_per_part=label_step,
                        write_bounded_fn=_write_parquet_table_bounded,
                        on_progress=on_progress,
                        cancel_check=cancel_check,
                    )
                    return merged_parts, list(plan.prior_label_columns), int(plan.label_reused_rows)
                except ReuseSchemaChanged:
                    for stale in out_dir.glob("labels_part-*.parquet"):
                        stale.unlink(missing_ok=True)
            else:
                del y_compact_tail

    y_full = _compute_labels(
        sec_dataset,
        anchors,
        stores,
        cal=cal,
        horizons=horizons,
        benchmark=eff_benchmark,
        universe=universe,
        time_policy=anc_time_policy,
    )
    y_compact = _compact_labels_frame(y_full, horizons)
    del y_full
    label_columns = list(y_compact.columns)
    parts = _write_labels_shards(y_compact, out_dir, label_step=label_step)
    del y_compact
    return parts, label_columns, 0


def _prepare_reuse_fingerprints(
    dataset: Any,
    recipe_dict: Mapping[str, Any],
    *,
    r_sha: str,
    horizons: tuple[int, ...],
    eff_benchmark: str | None,
    universe: str,
    eff_allow_news: bool,
    x_rows_per_part: int,
    price_shard_raw_bytes: int,
    prospective_next_session: str | date | None,
) -> tuple[str, str]:
    ensure_builtin_groups_loaded()
    sec_clock = recipe_sec_clock(recipe_dict)
    group_sigs = compute_group_signatures(
        recipe_dict,
        sec_clock=sec_clock,
        ordered_groups_fn=_order_by_dependencies,
        feature_groups=FEATURE_GROUPS,
        group_columns_fn=group_columns,
    )
    config_fp = compute_config_fingerprint(
        bundle_schema_version=TRAINING_BUNDLE_SCHEMA_VERSION,
        feature_semantics_version=TRAINING_FEATURE_SEMANTICS_VERSION,
        recipe_sha256=r_sha,
        sampling=str(recipe_dict.get("sampling", "weekly")),
        time_policy=str(recipe_dict.get("time_policy", "public_reconstructed")),
        sec_clock=sec_clock,
        horizons=horizons,
        benchmark=eff_benchmark,
        universe=universe,
        allow_unverified_news=eff_allow_news,
        x_rows_per_part=x_rows_per_part,
        max_training_shard_bytes=MAX_TRAINING_SHARD_BYTES,
        group_signatures=group_sigs,
    )
    whole_fp = compute_whole_bundle_fingerprint(
        dataset,
        config_fingerprint=config_fp,
        price_shard_raw_bytes=price_shard_raw_bytes,
        prospective_next_session=prospective_next_session,
    )
    return config_fp, whole_fp


def _materialize_bundle_stages(
    dataset: Any,
    out_dir: Path,
    *,
    norm_yaml: str,
    cache_dir: str | Path | None,
    eff_benchmark: str | None,
    universe: str,
    horizons: tuple[int, ...],
    label_step: int,
    use_reuse_flow: bool,
    config_fp: str,
    prior_bundle: Mapping[str, Any] | None,
    reuse_index_out: str | Path | None,
    reuse_tail_sessions: int,
    on_progress: Callable[[str, str, int, int], None] | None,
    cancel_check: Callable[[], bool] | None,
    beside: Beside,
) -> dict[str, Any]:
    if not use_reuse_flow:
        mat = materialize(
            dataset,
            recipe_yaml=norm_yaml,
            cache_dir=cache_dir,
            benchmark=eff_benchmark,
            universe=universe,
            include_stores=True,
            include_labels=True,
            return_matrix=False,
            on_progress=on_progress,
            cancel_check=cancel_check,
            _beside=beside,
        )
        assert mat.stores is not None and mat.y is not None
        if on_progress is not None:
            on_progress("writing_training_bundle", "anchors.parquet", 1, 4)
        anchors_parts = _write_anchors_shards(mat.anchors.frame, out_dir)
        if on_progress is not None:
            on_progress("writing_training_bundle", "labels.parquet", 2, 4)
        y_compact = _compact_labels_frame(mat.y, horizons)
        label_columns = list(y_compact.columns)
        labels_parts = _write_labels_shards(y_compact, out_dir, label_step=label_step)
        del y_compact
        mat.y = None
        stores = mat.stores
        mat.stores = None
        return {
            "stores": stores,
            "anchors": mat.anchors,
            "x_target_anchors": mat.anchors,
            "ordered_groups": list(mat.report.get("ordered_groups") or ()),
            "anchors_parts": anchors_parts,
            "labels_parts": labels_parts,
            "label_columns": label_columns,
            "plan": None,
            "reused_x_rows": 0,
            "reused_label_rows": 0,
            "x_checkpoints": [],
            "label_checkpoints": [],
        }

    prep = materialize(
        dataset,
        recipe_yaml=norm_yaml,
        cache_dir=cache_dir,
        benchmark=eff_benchmark,
        universe=universe,
        include_stores=True,
        include_labels=False,
        compute_features=False,
        return_matrix=False,
        on_progress=on_progress,
        cancel_check=cancel_check,
    )
    assert prep.stores is not None
    stores = prep.stores
    anchors = prep.anchors
    sec_dataset = sec_clock_version(dataset, prep.recipe)
    hasher = PrefixHasher(sec_dataset, stores, anchors, config_fingerprint=config_fp)
    plan = (
        plan_prefix_reuse(
            hasher,
            prior_bundle=prior_bundle,
            config_fingerprint=config_fp,
            reuse_tail_sessions=reuse_tail_sessions,
        )
        if prior_bundle is not None
        else None
    )
    if on_progress is not None:
        on_progress("writing_training_bundle", "anchors.parquet", 1, 4)
    anchors_parts = _write_anchors_shards(anchors.frame, out_dir)
    if on_progress is not None:
        on_progress("writing_training_bundle", "labels.parquet", 2, 4)
    labels_parts, label_columns, reused_label_rows = _build_labels_with_optional_reuse(
        sec_dataset,
        anchors,
        stores,
        out_dir,
        horizons=horizons,
        eff_benchmark=eff_benchmark,
        universe=universe,
        anc_time_policy=str(anchors.time_policy),
        label_step=label_step,
        plan=plan,
        on_progress=on_progress,
        cancel_check=cancel_check,
    )
    if plan is not None and plan.x_cutoff_session is not None:
        x_target_anchors = _slice_anchors_after_session(anchors, plan.x_cutoff_session)
        reused_x_rows = int(plan.x_reused_rows)
    else:
        x_target_anchors = anchors
        reused_x_rows = 0
    feat_mat = materialize(
        dataset,
        recipe_yaml=norm_yaml,
        cache_dir=cache_dir,
        benchmark=eff_benchmark,
        universe=universe,
        include_stores=False,
        include_labels=False,
        compute_features=True,
        return_matrix=False,
        on_progress=on_progress,
        cancel_check=cancel_check,
        _preloaded_price_store=stores.prices,
        _preloaded_fund_store=stores.fundamentals,
        _preloaded_event_store=stores.events,
        _preloaded_macro_store=stores.macro,
        _preloaded_anchors=x_target_anchors,
    )
    ordered_groups = list(feat_mat.report.get("ordered_groups") or ())
    x_checkpoints, label_checkpoints = (
        precompute_session_checkpoints(hasher, horizons=horizons, plan=plan)
        if reuse_index_out is not None
        else ([], [])
    )
    del hasher, feat_mat
    prep.stores = None
    return {
        "stores": stores,
        "anchors": anchors,
        "x_target_anchors": x_target_anchors,
        "ordered_groups": ordered_groups,
        "anchors_parts": anchors_parts,
        "labels_parts": labels_parts,
        "label_columns": label_columns,
        "plan": plan,
        "reused_x_rows": reused_x_rows,
        "reused_label_rows": reused_label_rows,
        "x_checkpoints": x_checkpoints,
        "label_checkpoints": label_checkpoints,
    }


def _emit_tier1_x_parts(
    ordered_groups: Sequence[tuple[str, str, Sequence[str]]],
    anc_frame: pd.DataFrame,
    x_target_frame: pd.DataFrame,
    out_dir: Path,
    *,
    x_rows_per_part: int,
    eff_allow_news: bool,
    plan: PrefixReusePlan | None,
    reused_x_rows: int,
    on_progress: Callable[[str, str, int, int], None] | None,
    cancel_check: Callable[[], bool] | None,
) -> tuple[list[dict[str, Any]], int, int, list[str], dict[str, list[str]], dict[str, str]]:
    if reused_x_rows <= 0 or plan is None or plan.x_cutoff_session is None:
        return _stream_tier1_x_shards(
            ordered_groups,
            anc_frame,
            out_dir,
            x_rows_per_part=x_rows_per_part,
            allow_unverified_news=eff_allow_news,
            on_progress=on_progress,
            cancel_check=cancel_check,
        )
    tail_dir = out_dir / ".tier1_tail_tmp"
    if tail_dir.exists():
        shutil.rmtree(tail_dir)
    tail_dir.mkdir(parents=True, exist_ok=True)
    try:
        tail_x_parts, tail_n_rows, _, tail_cols, _, tail_first_finite = _stream_tier1_x_shards(
            ordered_groups,
            x_target_frame,
            tail_dir,
            x_rows_per_part=x_rows_per_part,
            allow_unverified_news=eff_allow_news,
            preserve_columns=plan.prior_tier1_columns,
            prior_dropped_columns=plan.prior_col_types.get("dropped") or (),
            prior_first_finite=plan.prior_first_finite_session,
            x_cutoff_session=plan.x_cutoff_session,
            on_progress=on_progress,
            cancel_check=cancel_check,
        )
        if tail_cols != list(plan.prior_tier1_columns) or reused_x_rows + tail_n_rows != len(anc_frame):
            raise ReuseSchemaChanged("Tail Tier-1 schema or row count diverged from prior prefix")
        cutoff_ord = date.fromisoformat(plan.x_cutoff_session).toordinal()
        curr_mask = np.array([clocks.day(v).toordinal() <= cutoff_ord for v in anc_frame["signal_session"]], dtype=bool)
        prior_mask = load_prior_prefix_mask(plan.prior_anchor_paths, plan.x_cutoff_session)
        tail_paths = [tail_dir / str(p["filename"]) for p in tail_x_parts]
        merged_parts = merge_parquet_parts_by_mask(
            curr_prefix_mask=curr_mask,
            prior_paths=plan.x_prior_paths,
            prior_prefix_mask=prior_mask,
            tail_paths=tail_paths,
            out_dir=out_dir,
            prefix="x_tier1",
            rows_per_part=x_rows_per_part,
            write_bounded_fn=_write_parquet_table_bounded,
            on_progress=on_progress,
            cancel_check=cancel_check,
        )
    finally:
        shutil.rmtree(tail_dir, ignore_errors=True)

    merged_first_finite = dict(plan.prior_first_finite_session)
    for col, iso in tail_first_finite.items():
        prev = merged_first_finite.get(col, "")
        if not prev or (iso and iso < prev):
            merged_first_finite[col] = iso
    tier1_columns = list(plan.prior_tier1_columns)
    return (
        merged_parts,
        len(anc_frame),
        len(tier1_columns),
        tier1_columns,
        {k: list(v) for k, v in plan.prior_col_types.items()},
        merged_first_finite,
    )


def _write_store_shards(
    stores: Stores,
    out_dir: Path,
    *,
    price_shard_raw_bytes: int,
    on_progress: Callable[[str, str, int, int], None] | None,
) -> tuple[dict[str, Any], dict[str, Any]]:
    """The macro and price tensors: what the bundle says of them, and their files."""
    prices, macro = stores.prices, stores.macro
    if on_progress is not None:
        on_progress("writing_training_bundle", "macro_store.parquet", 3, 4)
    macro_sessions = [d.isoformat() for d in macro.sessions]
    macro_df = pd.DataFrame(macro.data.astype(np.float32, copy=False), columns=list(macro.columns))
    macro_df.insert(0, "session", macro_sessions)
    macro_path = out_dir / "macro_store.parquet"
    pq.write_table(
        pa.Table.from_pandas(macro_df, preserve_index=False),
        macro_path,
        compression="zstd",
        compression_level=6,
    )
    macro_sha256, macro_bytes = _sha256_file(macro_path)
    del macro_df

    if on_progress is not None:
        on_progress("writing_training_bundle", "price_store.bin.zst", 4, 4)
    price_shards = _write_zstd_tensor_shards(
        prices.data,
        out_dir,
        prefix="price_store",
        target_shard_bytes=price_shard_raw_bytes,
    )
    return {
        "price_shape": [int(d) for d in prices.data.shape],
        "price_channels": list(prices.channels),
        "price_assets": list(prices.assets),
        "price_sessions": [d.isoformat() for d in prices.sessions],
        "benchmark_idx": int(prices.benchmark_idx),
        "macro_columns": list(macro.columns),
        "macro_sessions": macro_sessions,
    }, {
        "macro_store": {"filename": macro_path.name, "sha256": macro_sha256, "size_bytes": macro_bytes},
        "price_shards": price_shards,
    }


def build_server_training_bundle(
    dataset: Any,
    output_dir: str | Path,
    *,
    recipe_yaml: str | Mapping[str, Any] | None = None,
    cache_dir: str | Path | None = None,
    benchmark: str = "SPY",
    universe: str = "pit",
    x_rows_per_part: int = 50_000,
    price_shard_raw_bytes: int = 24 * 1024 * 1024,
    allow_unverified_news: bool = False,
    prospective_next_session: str | date | None = None,
    prior_bundle: Mapping[str, Any] | None = None,
    reuse_index_out: str | Path | None = None,
    reuse_tail_sessions: int = DEFAULT_REUSE_TAIL_SESSIONS,
    on_progress: Callable[[str, str, int, int], None] | None = None,
    cancel_check: Callable[[], bool] | None = None,
) -> dict[str, Any]:
    """Materialize a frozen dataset and emit compact Zstd-compressed server ``training/`` shards."""
    out_dir = Path(output_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    recipe_dict, norm_yaml, r_sha = validate_recipe(
        recipe_yaml if recipe_yaml is not None else (dataset.recipe_yaml() if hasattr(dataset, "recipe_yaml") else None)
    )

    # Fallback gracefully if benchmark ETF (e.g. SPY) is absent in a tiny synthetic test fixture.
    eff_benchmark: str | None = benchmark
    if eff_benchmark:
        try:
            dataset.resolve(eff_benchmark)
        except (DatasetError, KeyError, ValueError):
            eff_benchmark = None

    use_reuse_flow = prior_bundle is not None or reuse_index_out is not None
    news_cfg = (recipe_dict.get("feature_groups") or {}).get("news_intensity") or {}
    eff_allow_news = bool(allow_unverified_news or news_cfg.get("verified_delisted_coverage", False))
    horizons = tuple(int(h) for h in recipe_dict.get("horizons_trading_days", DEFAULT_JAX_HORIZONS))
    label_step = max(1, min(int(x_rows_per_part), 100_000))
    config_fp, whole_fp = "", ""
    if use_reuse_flow:
        config_fp, whole_fp = _prepare_reuse_fingerprints(
            dataset,
            recipe_dict,
            r_sha=r_sha,
            horizons=horizons,
            eff_benchmark=eff_benchmark,
            universe=universe,
            eff_allow_news=eff_allow_news,
            x_rows_per_part=x_rows_per_part,
            price_shard_raw_bytes=price_shard_raw_bytes,
            prospective_next_session=prospective_next_session,
        )
        reused_whole = try_reuse_whole_bundle(
            dataset,
            out_dir,
            prior_bundle=prior_bundle,
            whole_bundle_fingerprint=whole_fp,
        )
        if reused_whole is not None:
            whole_meta, whole_index = reused_whole
            if reuse_index_out is not None:
                write_reuse_index(reuse_index_out, whole_index)
            return whole_meta

    tail_settings: dict[str, Any] = {
        "prospective_next_session": prospective_next_session,
        "norm_yaml": norm_yaml,
        "cache_dir": cache_dir,
        "eff_benchmark": eff_benchmark,
        "universe": universe,
        "horizons": horizons,
    }
    tails: list[Future[TailParts | None] | None] = []
    with side_process.SideProcess(dataset) as process:

        def _begin_tail(stores_dir: Path) -> None:
            if prospective_next_session is not None:
                tails.append(process.submit(_prospective_tail_beside, stores_dir=stores_dir, settings=tail_settings))

        staged = _materialize_bundle_stages(
            dataset,
            out_dir,
            norm_yaml=norm_yaml,
            cache_dir=cache_dir,
            eff_benchmark=eff_benchmark,
            universe=universe,
            horizons=horizons,
            label_step=label_step,
            use_reuse_flow=use_reuse_flow,
            config_fp=config_fp,
            prior_bundle=prior_bundle,
            reuse_index_out=reuse_index_out,
            reuse_tail_sessions=reuse_tail_sessions,
            on_progress=on_progress,
            cancel_check=cancel_check,
            beside=Beside(process, _begin_tail),
        )
        gc.collect()
        pa.default_memory_pool().release_unused()
        # 3. Write MacroStore & PriceStore shards BEFORE Tier-1 X and release all Stores
        # (PriceStore + FundStore + EventStore + MacroStore) to keep peak RSS well under 2 GiB.
        store_meta, store_artifacts = _write_store_shards(
            staged["stores"], out_dir, price_shard_raw_bytes=price_shard_raw_bytes, on_progress=on_progress
        )
        if on_progress is not None and prospective_next_session is not None:
            on_progress("writing_training_bundle", "prospective_tail", 0, 0)
        done, tail_raw = side_process.settle(tails[0] if tails else None)
        if not done:
            tail_raw = _prospective_tail(dataset, staged["stores"], **tail_settings)
    anchors = staged["anchors"]
    staged["stores"] = None
    gc.collect()
    pa.default_memory_pool().release_unused()

    # 4. Streaming per-group Tier-1 X shards (never materializes full monolithic X in RAM)
    try:
        x_parts, n_rows, n_features_tier1, tier1_columns, col_types, first_finite_session = _emit_tier1_x_parts(
            staged["ordered_groups"],
            anchors.frame,
            staged["x_target_anchors"].frame,
            out_dir,
            x_rows_per_part=x_rows_per_part,
            eff_allow_news=eff_allow_news,
            plan=staged["plan"],
            reused_x_rows=staged["reused_x_rows"],
            on_progress=on_progress,
            cancel_check=cancel_check,
        )
    except ReuseSchemaChanged:
        shutil.rmtree(out_dir, ignore_errors=True)
        out_dir.mkdir(parents=True, exist_ok=True)
        return build_server_training_bundle(
            dataset,
            out_dir,
            recipe_yaml=norm_yaml,
            cache_dir=cache_dir,
            benchmark=benchmark,
            universe=universe,
            x_rows_per_part=x_rows_per_part,
            price_shard_raw_bytes=price_shard_raw_bytes,
            allow_unverified_news=allow_unverified_news,
            prospective_next_session=prospective_next_session,
            prior_bundle=None,
            reuse_index_out=reuse_index_out,
            reuse_tail_sessions=reuse_tail_sessions,
            on_progress=on_progress,
            cancel_check=cancel_check,
        )

    prospective_tail_meta = _finalize_prospective_tail(
        tail_raw,
        tier1_columns=tier1_columns,
        eff_allow_news=eff_allow_news,
        out_dir=out_dir,
    )
    del tail_raw

    bundle_id = f"tb-v{TRAINING_FEATURE_SEMANTICS_VERSION}-{r_sha[:12]}"
    bundle_meta: dict[str, Any] = {
        "schema_version": TRAINING_BUNDLE_SCHEMA_VERSION,
        "feature_semantics_version": TRAINING_FEATURE_SEMANTICS_VERSION,
        "bundle_id": bundle_id,
        "dataset_id": str(dataset.id),
        "recipe_sha256": r_sha,
        "anchor_order_sha256": str(anchors.order_sha256),
        "sampling": str(anchors.sampling),
        "time_policy": str(anchors.time_policy),
        "horizons": list(horizons),
        "n_rows": int(n_rows),
        "n_features_tier1": n_features_tier1,
        "tier1_columns": tier1_columns,
        "column_types": col_types,
        "label_columns": staged["label_columns"],
        **store_meta,
        "artifacts": {
            "anchors_parts": staged["anchors_parts"],
            "x_tier1_parts": x_parts,
            "labels_parts": staged["labels_parts"],
            **store_artifacts,
        },
        **({"prospective_tail": prospective_tail_meta} if prospective_tail_meta is not None else {}),
    }
    bundle_json_path = out_dir / "bundle.json"
    bundle_json_path.write_text(
        json.dumps(bundle_meta, separators=(",", ":"), sort_keys=True) + "\n",
        encoding="utf-8",
    )
    b_sha, b_size = _sha256_file(bundle_json_path)
    bundle_meta["bundle_json"] = {
        "filename": "bundle.json",
        "sha256": b_sha,
        "size_bytes": b_size,
    }
    if reuse_index_out is not None:
        reuse_doc = finalize_reuse_index(
            dataset,
            bundle_meta=bundle_meta,
            config_fingerprint=config_fp,
            whole_bundle_fingerprint=whole_fp,
            x_checkpoints=staged["x_checkpoints"],
            label_checkpoints=staged["label_checkpoints"],
            first_finite_session=first_finite_session,
            plan=staged["plan"],
            reused_x_rows=staged["reused_x_rows"],
            reused_label_rows=staged["reused_label_rows"],
        )
        write_reuse_index(reuse_index_out, reuse_doc)
    return bundle_meta


# ---------------------------------------------------------------------------
# Streaming prefetch with tqdm.auto progress bar (stdlib fallback if absent)
# ---------------------------------------------------------------------------


class _StdlibProgressBar:
    """Minimal byte progress fallback when `tqdm` is not installed."""

    def __init__(self, total: int, desc: str) -> None:
        self.total = max(1, int(total))
        self.desc = desc
        self.done = 0
        self.postfix = ""
        self._last_print = 0.0

    def set_postfix_str(self, text: str) -> None:
        self.postfix = text

    def update(self, n: int) -> None:
        self.done += int(n)
        now = time.monotonic()
        if now - self._last_print >= 0.5 or self.done >= self.total:
            pct = min(100.0, 100.0 * self.done / self.total)
            mb_done = self.done / (1024 * 1024)
            mb_tot = self.total / (1024 * 1024)
            sys.stderr.write(f"\r{self.desc}: {pct:5.1f}% ({mb_done:.1f}/{mb_tot:.1f} MiB) {self.postfix}")
            sys.stderr.flush()
            self._last_print = now

    def close(self) -> None:
        sys.stderr.write("\n")
        sys.stderr.flush()


def _open_progress_bar(total_bytes: int, desc: str) -> Any:
    try:
        from tqdm.auto import tqdm

        return tqdm(
            total=total_bytes,
            unit="B",
            unit_scale=True,
            unit_divisor=1024,
            desc=desc,
            leave=True,
        )
    except (ImportError, OSError, RuntimeError):
        return _StdlibProgressBar(total_bytes, desc)


def training_bundle_descriptor(manifest: Mapping[str, Any]) -> Mapping[str, Any] | None:
    """Return the manifest's pre-materialized training bundle descriptor, if present."""
    direct = manifest.get("training_bundle")
    if isinstance(direct, Mapping) and direct.get("bundle_json"):
        return direct
    rr = manifest.get("research_recipe")
    if isinstance(rr, Mapping):
        nested = rr.get("training_bundle")
        if isinstance(nested, Mapping) and nested.get("bundle_json"):
            return nested
    return None


def _bundle_file_items(bundle_meta: Mapping[str, Any], key_prefix: str) -> list[dict[str, Any]]:
    arts = bundle_meta["artifacts"]
    items: list[dict[str, Any]] = []

    def _entry(obj: Mapping[str, Any]) -> dict[str, Any]:
        key = str(obj.get("key") or f"{key_prefix}/{obj['filename']}")
        return {
            "key": key,
            "sha256": str(obj["sha256"]),
            "size_bytes": int(obj["size_bytes"]),
        }

    if "anchors_parts" in arts:
        for p in arts["anchors_parts"]:
            items.append(_entry(p))
    elif "anchors" in arts:
        items.append(_entry(arts["anchors"]))
    for p in arts.get("x_tier1_parts", ()):
        items.append(_entry(p))
    if "labels_parts" in arts:
        for p in arts["labels_parts"]:
            items.append(_entry(p))
    elif "labels" in arts:
        items.append(_entry(arts["labels"]))
    items.append(_entry(arts["macro_store"]))
    for p in arts.get("price_shards", ()):
        items.append(_entry(p))
    items.extend(prospective_tail_file_items(bundle_meta, key_prefix))
    return items


def prefetch_training_bundle(
    dataset: Any,
    *,
    progress: bool = True,
) -> dict[str, Any] | None:
    """Download all uncached pre-materialized training shards to local SSD cache with SHA-256 checks."""
    desc = training_bundle_descriptor(dataset.manifest)
    if desc is None:
        return None
    client = dataset._client
    bundle_json_item = desc["bundle_json"]
    bundle_json_path = client._artifact(bundle_json_item)
    bundle_meta = json.loads(bundle_json_path.read_text(encoding="utf-8"))
    key_prefix = str(bundle_json_item["key"]).rsplit("/", 1)[0]
    items = _bundle_file_items(bundle_meta, key_prefix)

    missing: list[dict[str, Any]] = []
    cached_count = 0
    for item in items:
        if hasattr(client, "_artifact_cached") and client._artifact_cached(item):
            cached_count += 1
        else:
            missing.append(item)

    if not missing:
        return {
            "bundle_id": bundle_meta["bundle_id"],
            "shards_total": len(items),
            "shards_cached": cached_count,
            "shards_downloaded": 0,
            "bytes_downloaded": 0,
        }

    total_bytes = sum(int(it["size_bytes"]) for it in missing)
    bar = (
        _open_progress_bar(total_bytes, f"research_datasets {str(dataset.id)[:8]} training bundle")
        if progress
        else None
    )
    downloaded_bytes = 0
    try:

        def _on_chunk(n_bytes: int, _bar: Any = bar) -> None:
            nonlocal downloaded_bytes
            downloaded_bytes += n_bytes
            if _bar is not None:
                _bar.update(n_bytes)

        batch = getattr(client, "_artifacts", None)
        if callable(batch) and len(missing) > 1:
            batch(missing, on_chunk=_on_chunk)
        else:
            for item in missing:
                short = str(item["key"]).rsplit("/", 1)[-1]
                if bar is not None:
                    bar.set_postfix_str(short)
                client._artifact(item, on_chunk=_on_chunk)
    finally:
        if bar is not None:
            bar.close()

    return {
        "bundle_id": bundle_meta["bundle_id"],
        "shards_total": len(items),
        "shards_cached": cached_count,
        "shards_downloaded": len(missing),
        "bytes_downloaded": downloaded_bytes,
    }


# ---------------------------------------------------------------------------
# Warm RAM Training Bundle & <50 ms Zero-Leakage Tier-2 Slicer + JAX Tensors
# ---------------------------------------------------------------------------


@dataclass
class _LoadedTrainingBundle:
    dataset_id: str
    bundle_id: str
    anchors_df: pd.DataFrame
    sig_ordinals: np.ndarray  # [N] int32, non-decreasing
    asset_idx: np.ndarray  # [N] int32
    session_idx: np.ndarray  # [N] int32
    in_universe: np.ndarray  # [N] bool
    is_benchmark: np.ndarray  # [N] bool
    x_cols_np: dict[str, np.ndarray]  # col -> [N] float32 (excluding ind_ff12_code)
    x_tier1_cols: tuple[str, ...]
    ind_ff12: np.ndarray  # [N] int32 (0..11, 12=unknown)
    col_types: dict[str, list[str]]
    labels_cols_np: dict[str, np.ndarray]  # col -> [N] array
    labels_cols_order: tuple[str, ...]
    horizons: tuple[int, ...]
    label_exit_ords: dict[int, np.ndarray]  # horizon -> [N] int32 (0 if missing)
    price_store: PriceStore
    macro_store: MacroStore
    session_ordinals: np.ndarray  # [T_sessions] int32
    macro_causal_z: dict[str, np.ndarray]  # col -> [T_sessions] float32 (strictly causal)
    sparse_csr: dict[str, tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]] = field(
        default_factory=dict
    )  # col -> (nz_idx int32, abs_nz float32, sign_nz float32, nz_fit_ok bool)
    binary_prefix: dict[str, tuple[np.ndarray, np.ndarray]] = field(
        default_factory=dict
    )  # col -> (pos_csum int32 [N+1], fin_csum int32 [N+1])
    seq_prefix: dict[str, tuple[np.ndarray, np.ndarray, np.ndarray]] = field(
        default_factory=dict
    )  # ch -> (cnt_csum float64 [T+1], s1_csum float64 [T+1], s2_csum float64 [T+1])
    sparse_fit_cache: dict[tuple[str, int], tuple[float, np.ndarray]] = field(default_factory=dict, repr=False)
    feature_semantics_version: int = TRAINING_FEATURE_SEMANTICS_VERSION
    recipe_sha256: str | None = None
    sampling: str | None = None
    # Opt-in derived labels (residual labels), computed lazily once per horizon and kept
    # out of labels_cols_order so the bundle's own label set never changes.
    derived_labels_np: dict[str, np.ndarray] = field(default_factory=dict, repr=False)
    # Where pre-transform values can be re-read on request (raw_missing_mask, raw diagnostics):
    # {"kind": "bundle_tier1" | "raw_parts", ...}; empty when unknown. Never read by default.
    # An appended forecast tail adds "tail_start", "tail_rows", "tail_missing" and
    # "tail_values" (see _raw_source_with_tail).
    raw_source: dict[str, Any] = field(default_factory=dict, repr=False)
    server_bundle_meta: Mapping[str, Any] | None = field(default=None, repr=False)
    server_bundle_key_prefix: str | None = field(default=None, repr=False)
    derived_label_meta: dict[str, Any] = field(default_factory=dict, repr=False)


def _residual_horizon_list(loaded: _LoadedTrainingBundle, horizons: Sequence[int]) -> tuple[int, ...]:
    if isinstance(horizons, (int, np.integer)) and not isinstance(horizons, bool):
        horizons = (int(horizons),)
    out: list[int] = []
    for h in horizons:
        if isinstance(h, bool) or not isinstance(h, (int, np.integer)) or h < 1:
            raise ValueError("residual_horizons must be positive integers")
        if int(h) not in loaded.horizons:
            raise ValueError(
                f"RESIDUAL_HORIZON_UNAVAILABLE: horizon {int(h)} is not in the bundle horizons {list(loaded.horizons)}"
            )
        if int(h) not in out:
            out.append(int(h))
    return tuple(out)


def _ensure_residual_labels(loaded: _LoadedTrainingBundle, horizons: Sequence[int]) -> tuple[int, ...]:
    """Compute residual labels once per missing horizon on the whole loaded bundle."""
    wanted = _residual_horizon_list(loaded, horizons)
    done = loaded.derived_label_meta.setdefault("residual_labels", {})
    missing = [h for h in wanted if str(h) not in done.get("per_horizon", {})]
    if not missing:
        return wanted
    anchors = loaded.anchors_df
    size_score = None
    if "market_cap_usd" not in anchors.columns:
        size_score = loaded.x_cols_np.get("val_log_market_cap")
    cols, meta = attach_residual_labels(
        loaded.labels_cols_np,
        anchors,
        loaded.price_store,
        loaded.ind_ff12,
        horizons=missing,
        sig_ordinals=loaded.sig_ordinals,
        size_score=size_score,
    )
    loaded.derived_labels_np.update(cols)
    per_h = dict(done.get("per_horizon", {}))
    per_h.update(meta["per_horizon"])
    done.update({k: v for k, v in meta.items() if k not in {"horizons", "per_horizon"}})
    done["per_horizon"] = per_h
    done["horizons"] = sorted(int(h) for h in per_h)
    for key in ("sessions_skipped", "sector_fallback_rows", "mcap_invalid_rows"):
        done[key] = int(sum(int(v.get(key, 0)) for v in per_h.values()))
    done["weights"] = _weight_basis(per_h)
    if "market_cap_usd" not in anchors.columns:
        done["size_exposure"] = "val_log_market_cap" if size_score is not None else "unavailable"
    return wanted


def _compute_causal_macro_z(macro_store: MacroStore) -> dict[str, np.ndarray]:
    """Precompute strictly causal expanding Z-score + 4*tanh(z/4) along MacroStore sessions."""
    n_s = macro_store.data.shape[0]
    out: dict[str, np.ndarray] = {}
    if n_s == 0:
        return out
    for c_idx, col_name in enumerate(macro_store.columns):
        raw = macro_store.data[:, c_idx].astype(np.float64)
        fin = np.isfinite(raw)
        vals = np.where(fin, raw, 0.0)
        cnt = np.cumsum(fin.astype(np.float64))
        s1 = np.cumsum(vals)
        s2 = np.cumsum(vals * vals)
        with np.errstate(invalid="ignore", divide="ignore"):
            mean = np.where(cnt >= 21.0, s1 / cnt, np.nan)
            var = np.where(
                cnt >= 21.0,
                np.maximum((s2 - (s1 * s1) / cnt) / (cnt - 1.0), 1e-12),
                np.nan,
            )
            std = np.sqrt(var)
            z = np.where(fin & np.isfinite(mean) & (std > 1e-8), (raw - mean) / std, 0.0)
        out[str(col_name)] = (4.0 * np.tanh(z / 4.0)).astype(np.float32)
    return out


def _extract_exit_ordinals(labels_df: pd.DataFrame, horizons: Sequence[int]) -> dict[int, np.ndarray]:
    n = len(labels_df)
    out: dict[int, np.ndarray] = {}
    for h in horizons:
        h_i = int(h)
        ec = f"h{h_i}_exit_session"
        arr = np.zeros(n, dtype=np.int32)
        if ec in labels_df.columns:
            raw_vals = labels_df[ec].tolist()
            for i, v in enumerate(raw_vals):
                if v is not None and v != "" and pd.notna(v):
                    try:
                        arr[i] = clocks.day(v).toordinal()
                    except (TypeError, ValueError):
                        arr[i] = 0
        out[h_i] = arr
    return out


def _anchor_reuse_mode(
    dataset: Any,
    sampling: str,
    next_session: str | date,
    *,
    include_final_session: bool = False,
) -> tuple[str, date | None]:
    """Classify how next_session affects sampled anchors relative to the frozen bundle."""
    cal_base = candidates.calendar(dataset, dataset.calendar, next_session=None)
    cal_next = candidates.calendar(dataset, dataset.calendar, next_session=next_session)
    pos_base = candidates.sample_positions(cal_base.days, sampling, None)
    pos_next = candidates.sample_positions(
        cal_next.days,
        sampling,
        cal_next.next_session,
        include_final_session=include_final_session,
    )
    if np.array_equal(pos_base, pos_next):
        if len(pos_next) == 0 or int(pos_next[-1]) < len(cal_next.days) - 1:
            return "exact", None
        return "fallback", None
    if (
        sampling in {"weekly", "monthly"}
        and len(pos_next) == len(pos_base) + 1
        and np.array_equal(pos_next[:-1], pos_base)
        and int(pos_next[-1]) == len(cal_next.days) - 1
    ):
        return "append_final_anchor", cal_next.days[-1]
    return "fallback", None


def _bundle_reuse_mode(
    dataset: Any,
    meta: Mapping[str, Any],
    *,
    recipe_yaml: str | Mapping[str, Any] | None,
    next_session: str | date | None,
    include_final_session: bool = False,
) -> tuple[str, date | None]:
    """Classify server bundle reuse against verified bundle metadata."""
    if recipe_yaml is None and next_session is None:
        return "exact", None
    if int(meta.get("feature_semantics_version", 1)) < TRAINING_FEATURE_SEMANTICS_VERSION:
        return "fallback", None
    if recipe_yaml is not None:
        _, _, requested_sha = validate_recipe(recipe_yaml)
        if meta.get("recipe_sha256") != requested_sha:
            return "fallback", None
    if next_session is not None:
        sampling = str(meta.get("sampling") or "weekly")
        return _anchor_reuse_mode(
            dataset,
            sampling,
            next_session,
            include_final_session=include_final_session,
        )
    return "exact", None


def _bundle_matches_request(
    dataset: Any,
    meta: Mapping[str, Any],
    *,
    recipe_yaml: str | Mapping[str, Any] | None,
    next_session: str | date | None,
) -> bool:
    """Return True only when the pre-materialized bundle matches the request identically."""
    mode, _ = _bundle_reuse_mode(dataset, meta, recipe_yaml=recipe_yaml, next_session=next_session)
    return mode == "exact"


def _prefilter_reuse_mode(
    dataset: Any,
    desc: Mapping[str, Any] | None,
    *,
    recipe_yaml: str | Mapping[str, Any] | None,
    next_session: str | date | None,
    include_final_session: bool = False,
) -> tuple[str, date | None, str | None, str]:
    """Zero-I/O prefilter before reading bundle.json."""
    if desc is None:
        return "fallback", None, None, "weekly"
    if recipe_yaml is None and next_session is None:
        return "exact", None, None, str(desc.get("sampling") or "weekly")
    req_recipe: Mapping[str, Any] | None = None
    requested_sha: str | None = None
    if recipe_yaml is not None:
        req_recipe, _, requested_sha = validate_recipe(recipe_yaml)
        desc_sha = desc.get("recipe_sha256")
        if isinstance(desc_sha, str) and desc_sha and desc_sha != requested_sha:
            return "fallback", None, requested_sha, "weekly"
    sampling = str(desc.get("sampling") or (req_recipe.get("sampling") if req_recipe is not None else None) or "weekly")
    if next_session is not None:
        mode, tail_day = _anchor_reuse_mode(
            dataset,
            sampling,
            next_session,
            include_final_session=include_final_session,
        )
        return mode, tail_day, requested_sha, sampling
    return "exact", None, requested_sha, sampling


def _resolve_default_benchmark(dataset: Any) -> str | None:
    eff_bench: str | None = "SPY"
    try:
        dataset.resolve(eff_bench)
    except (DatasetError, KeyError, ValueError):
        eff_bench = None
    return eff_bench


def _materialize_final_anchor_tail(
    dataset: Any,
    *,
    last_day: date,
    recipe_yaml: str | Mapping[str, Any] | None,
    next_session: str | date,
    include_final_session: bool = False,
    price_store: PriceStore,
    macro_store: MacroStore,
    horizons: tuple[int, ...],
    preserve_columns: Collection[str] | None = None,
) -> tuple[pd.DataFrame, pd.DataFrame, pd.DataFrame, dict[str, np.ndarray], MacroStore]:
    """Materialize the final forecast anchor and return its clock-aligned macro store.

    The fourth item is the tail's exact pre-transform missingness per Tier-1 column (read
    only by the on-request ``raw_missing_mask``; X and labels never use it).
    """
    from .raw_diagnostics import frame_raw_missing

    tail_mat = materialize(
        dataset,
        recipe_yaml=recipe_yaml,
        start=last_day,
        end=last_day,
        benchmark=_resolve_default_benchmark(dataset),
        include_stores=True,
        include_labels=True,
        next_session=next_session,
        include_final_session=include_final_session,
        _preloaded_price_store=price_store,
        _preloaded_macro_store=macro_store,
    )
    assert tail_mat.y is not None and tail_mat.stores is not None
    tail_anc = tail_mat.anchors.frame.copy()
    news_cfg = (tail_mat.recipe.get("feature_groups") or {}).get("news_intensity") or {}
    tail_x, _ = build_tier1_features(
        tail_mat.X,
        tail_anc,
        allow_unverified_news=bool(news_cfg.get("verified_delisted_coverage", False)),
        preserve_columns=preserve_columns,
    )
    tail_labels = _compact_labels_frame(tail_mat.y, horizons)
    if "signal_session" in tail_labels.columns:
        tail_labels["signal_session"] = pd.Series(
            [clocks.day(v) for v in tail_labels["signal_session"]],
            index=tail_labels.index,
            dtype=object,
        )
    tail_missing = frame_raw_missing(tail_mat.X, list(tail_x.columns))
    return tail_anc, tail_x, tail_labels, tail_missing, tail_mat.stores.macro


def _raw_source_with_tail(
    raw_source: Mapping[str, Any],
    *,
    tail_start: int,
    tail_x: pd.DataFrame,
    tail_missing: Mapping[str, np.ndarray] | None,
    binary_cols: Sequence[str],
) -> dict[str, Any]:
    """A new ``raw_source`` that also covers appended forecast-tail rows.

    Rows ``tail_start + k`` read ``tail_missing`` (exact pre-transform missingness) and the
    Tier-1 binary values before zero fill, so the on-request raw accessors treat the live
    row like the bundle's own rows. The base dict is never mutated.
    """
    out = dict(raw_source)
    if not out:
        return out
    out["tail_start"] = int(tail_start)
    out["tail_rows"] = len(tail_x)
    out["tail_missing"] = {str(c): np.asarray(m, dtype=bool) for c, m in (tail_missing or {}).items()}
    out["tail_values"] = {
        str(c): pd.to_numeric(tail_x[c], errors="coerce").to_numpy(dtype=np.float64)
        for c in binary_cols
        if c in tail_x.columns
    }
    return out


def _appended_feature_columns(
    base: _LoadedTrainingBundle,
    tail_x: pd.DataFrame,
    *,
    tier1_set: set[str],
    bin_set: set[str],
    sparse_set: set[str],
    macro_set: set[str],
    ok_s_tail: np.ndarray | None,
    ok_s_any: bool,
    n_base: int,
    n_tail: int,
    tail_si: np.ndarray,
    tail_fit_ok: np.ndarray,
) -> tuple[
    dict[str, np.ndarray],
    dict[str, tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]],
    dict[str, tuple[np.ndarray, np.ndarray]],
]:
    """The feature columns, sparse columns and binary prefix sums of a bundle with the tail rows appended."""
    x_cols_np: dict[str, np.ndarray] = {}
    sparse_csr: dict[str, tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]] = {}
    binary_prefix: dict[str, tuple[np.ndarray, np.ndarray]] = {}
    for col in base.x_tier1_cols:
        arr = np.ascontiguousarray(tail_x[col].to_numpy(dtype=np.float32, copy=True))
        if col in tier1_set:
            if _is_sec_semantic_feature(col):
                arr[~np.isfinite(arr)] = np.nan
            else:
                np.nan_to_num(arr, copy=False, nan=0.0, posinf=4.0, neginf=-4.0)
        elif col in macro_set:
            cz = base.macro_causal_z.get(col)
            if cz is not None and ok_s_tail is not None:
                out_m = np.zeros(n_tail, dtype=np.float32)
                if ok_s_any:
                    out_m[ok_s_tail] = cz[tail_si[ok_s_tail]]
                arr = out_m
            else:
                np.nan_to_num(arr, copy=False, nan=0.0, posinf=4.0, neginf=-4.0)
        elif col in bin_set:
            fin_fit = np.isfinite(arr) & tail_fit_ok
            pos_fit = fin_fit & (arr > 0.5)
            base_pos, base_fin = base.binary_prefix[col]
            pos_csum = np.empty(n_base + n_tail + 1, dtype=np.int32)
            fin_csum = np.empty(n_base + n_tail + 1, dtype=np.int32)
            pos_csum[: n_base + 1] = base_pos
            fin_csum[: n_base + 1] = base_fin
            pos_csum[n_base + 1 :] = base_pos[-1] + np.cumsum(pos_fit, dtype=np.int32)
            fin_csum[n_base + 1 :] = base_fin[-1] + np.cumsum(fin_fit, dtype=np.int32)
            binary_prefix[col] = (pos_csum, fin_csum)
            np.nan_to_num(arr, copy=False, nan=0.0, posinf=1.0, neginf=0.0)
        elif col in sparse_set:
            nz_mask = np.isfinite(arr) & (arr != 0.0)
            nz_rel = np.flatnonzero(nz_mask).astype(np.int32)
            nz_v = np.ascontiguousarray(arr[nz_rel], dtype=np.float32)
            b_idx, b_abs, b_sign, b_ok = base.sparse_csr[col]
            sparse_csr[col] = (
                np.ascontiguousarray(np.concatenate([b_idx, nz_rel + n_base])),
                np.ascontiguousarray(np.concatenate([b_abs, np.abs(nz_v)])),
                np.ascontiguousarray(np.concatenate([b_sign, np.sign(nz_v)])),
                np.ascontiguousarray(np.concatenate([b_ok, tail_fit_ok[nz_rel]])),
            )
        else:
            np.nan_to_num(arr, copy=False, nan=0.0, posinf=4.0, neginf=-4.0)
        x_cols_np[col] = np.ascontiguousarray(np.concatenate([base.x_cols_np[col], arr]))
    return x_cols_np, sparse_csr, binary_prefix


def _append_final_anchor_to_loaded(
    base: _LoadedTrainingBundle,
    tail_anc: pd.DataFrame,
    tail_x: pd.DataFrame,
    tail_labels: pd.DataFrame,
    *,
    next_session: str | date,
    tail_missing: Mapping[str, np.ndarray] | None = None,
) -> _LoadedTrainingBundle | None:
    """Return a new _LoadedTrainingBundle with one strictly later anchor appended."""
    if tail_anc.empty:
        return None
    tail_sig_ords = np.array([clocks.day(d).toordinal() for d in tail_anc["signal_session"]], dtype=np.int32)
    tail_a_idx = tail_anc["asset_idx"].to_numpy(dtype=np.int32, copy=True)
    if len(base.sig_ordinals) > 0 and int(tail_sig_ords.min()) <= int(base.sig_ordinals[-1]):
        return None
    if len(tail_sig_ords) > 1:
        order = np.lexsort((tail_a_idx, tail_sig_ords))
        tail_anc = tail_anc.iloc[order].reset_index(drop=True)
        tail_x = tail_x.iloc[order].reset_index(drop=True)
        tail_labels = tail_labels.iloc[order].reset_index(drop=True)
        tail_sig_ords = tail_sig_ords[order]
        tail_a_idx = tail_a_idx[order]
        if tail_missing:
            tail_missing = {c: np.asarray(m, dtype=bool)[order] for c, m in tail_missing.items()}

    expected_x = set(base.x_tier1_cols)
    actual_x = {c for c in tail_x.columns if c != "ind_ff12_code"}
    if actual_x != expected_x or not set(base.labels_cols_order).issubset(tail_labels.columns):
        return None

    tail_anc_aligned = tail_anc.copy()
    if "row_id" in base.anchors_df.columns:
        tail_anc_aligned["row_id"] = np.arange(
            len(base.anchors_df),
            len(base.anchors_df) + len(tail_anc_aligned),
            dtype=np.int64,
        )
    for col in base.anchors_df.columns:
        if col not in tail_anc_aligned.columns:
            return None
    anc_df = pd.concat(
        [base.anchors_df, tail_anc_aligned[list(base.anchors_df.columns)]],
        ignore_index=True,
    )

    if "ind_ff12_code" in tail_x.columns:
        raw_ind = pd.to_numeric(tail_x["ind_ff12_code"], errors="coerce").to_numpy(dtype=np.float64)
        tail_ind = np.where(
            np.isfinite(raw_ind) & (raw_ind >= 0) & (raw_ind < 12),
            raw_ind.astype(np.int32),
            12,
        )
    else:
        tail_ind = np.full(len(tail_anc_aligned), 12, dtype=np.int32)
    ind_ff12 = np.ascontiguousarray(np.concatenate([base.ind_ff12, tail_ind]))

    tail_si = tail_anc_aligned["session_idx"].to_numpy(dtype=np.int32, copy=True)
    tail_in_uni = tail_anc_aligned["in_universe"].fillna(True).to_numpy(dtype=bool, copy=True)
    tail_is_bench = tail_anc_aligned["is_benchmark"].fillna(False).to_numpy(dtype=bool, copy=True)
    tail_fit_ok = tail_in_uni & (~tail_is_bench)

    tier1_set = set(base.col_types.get("tier1_a1", ())) | set(base.col_types.get("tier1_a2", ()))
    bin_set = set(base.col_types.get("tier2_c_binary", ()))
    sparse_set = set(base.col_types.get("tier2_c_sparse", ()))
    macro_set = set(base.col_types.get("tier2_d_macro", ()))
    n_macro = base.macro_store.data.shape[0]
    ok_s_tail = (tail_si >= 0) & (tail_si < n_macro) if n_macro > 0 else None
    ok_s_any = bool(ok_s_tail.any()) if ok_s_tail is not None else False
    n_base = len(base.anchors_df)
    n_tail = len(tail_anc_aligned)

    x_cols_np, sparse_csr, binary_prefix = _appended_feature_columns(
        base,
        tail_x,
        tier1_set=tier1_set,
        bin_set=bin_set,
        sparse_set=sparse_set,
        macro_set=macro_set,
        ok_s_tail=ok_s_tail,
        ok_s_any=ok_s_any,
        n_base=n_base,
        n_tail=n_tail,
        tail_si=tail_si,
        tail_fit_ok=tail_fit_ok,
    )

    labels_cols_np: dict[str, np.ndarray] = {}
    for col in base.labels_cols_order:
        ser = tail_labels[col]
        if col.startswith("trainable_"):
            tail_arr = np.ascontiguousarray(ser.fillna(False).to_numpy(dtype=bool, copy=True))
        elif pd.api.types.is_float_dtype(ser.dtype) or np.issubdtype(base.labels_cols_np[col].dtype, np.floating):
            tail_arr = np.ascontiguousarray(pd.to_numeric(ser, errors="coerce").to_numpy(dtype=np.float32, copy=True))
        else:
            tail_arr = ser.to_numpy(copy=True)
        labels_cols_np[col] = np.ascontiguousarray(np.concatenate([base.labels_cols_np[col], tail_arr]))

    tail_exits = _extract_exit_ordinals(tail_labels, base.horizons)
    label_exit_ords = {
        h: np.ascontiguousarray(np.concatenate([base.label_exit_ords[h], tail_exits[h]])) for h in base.horizons
    }
    return _LoadedTrainingBundle(
        dataset_id=base.dataset_id,
        bundle_id=f"{base.bundle_id}-next-{clocks.day(next_session).isoformat()}",
        anchors_df=anc_df,
        sig_ordinals=np.ascontiguousarray(np.concatenate([base.sig_ordinals, tail_sig_ords])),
        asset_idx=np.ascontiguousarray(np.concatenate([base.asset_idx, tail_a_idx])),
        session_idx=np.ascontiguousarray(np.concatenate([base.session_idx, tail_si])),
        in_universe=np.ascontiguousarray(np.concatenate([base.in_universe, tail_in_uni])),
        is_benchmark=np.ascontiguousarray(np.concatenate([base.is_benchmark, tail_is_bench])),
        x_cols_np=x_cols_np,
        x_tier1_cols=base.x_tier1_cols,
        ind_ff12=ind_ff12,
        col_types=base.col_types,
        labels_cols_np=labels_cols_np,
        labels_cols_order=base.labels_cols_order,
        horizons=base.horizons,
        label_exit_ords=label_exit_ords,
        price_store=base.price_store,
        macro_store=base.macro_store,
        session_ordinals=base.session_ordinals,
        macro_causal_z=base.macro_causal_z,
        sparse_csr=sparse_csr,
        binary_prefix=binary_prefix,
        seq_prefix=base.seq_prefix,
        feature_semantics_version=base.feature_semantics_version,
        recipe_sha256=base.recipe_sha256,
        sampling=base.sampling,
        raw_source=_raw_source_with_tail(
            base.raw_source,
            tail_start=n_base,
            tail_x=tail_x,
            tail_missing=tail_missing,
            binary_cols=sorted(bin_set),
        ),
    )


def _resolve_append_tail(
    dataset: Any,
    *,
    meta: Mapping[str, Any] | None,
    key_prefix: str | None,
    tail_day: date,
    recipe_yaml: str | Mapping[str, Any] | None,
    next_session: str | date,
    include_final_session: bool,
    price_store: PriceStore,
    macro_store: MacroStore,
    horizons: tuple[int, ...],
    expected_x_cols: Sequence[str],
    strict_server: bool,
) -> tuple[pd.DataFrame, pd.DataFrame, pd.DataFrame, dict[str, np.ndarray], MacroStore]:
    """Load the server-cached prospective tail, or materialize locally only when permitted."""
    if meta is not None and key_prefix is not None:
        cached_tail = load_server_prospective_tail(
            meta,
            client=dataset._client,
            key_prefix=key_prefix,
            tail_day=tail_day,
            next_session=next_session,
        )
        if cached_tail is not None:
            # Never mutate the cached historical bundle when appending a forecast.
            data = macro_store.data.copy()
            data[-1] = meta["prospective_tail"]["macro_row"]
            aligned = MacroStore(
                data,
                columns=macro_store.columns,
                sessions=macro_store.sessions,
                time_policy=macro_store.time_policy,
                next_session=clocks.day(next_session),
            )
            return (*cached_tail, aligned)
    if strict_server:
        raise DatasetError(
            "TRAINING_BUNDLE_REQUIRED",
            f"Server training bundle lacks a precomputed prospective tail for "
            f"signal={tail_day.isoformat()} next_session={clocks.day(next_session).isoformat()}; "
            f"local feature recomputation is forbidden ({REQUIRE_SERVER_BUNDLE_ENV}=1).",
        )
    return _materialize_final_anchor_tail(
        dataset,
        last_day=tail_day,
        recipe_yaml=recipe_yaml,
        next_session=next_session,
        include_final_session=include_final_session,
        price_store=price_store,
        macro_store=macro_store,
        horizons=horizons,
        preserve_columns=expected_x_cols,
    )


def _read_bundle_meta(dataset: Any, desc: Mapping[str, Any] | None) -> tuple[Mapping[str, Any] | None, str | None]:
    if desc is None:
        return None, None
    b_path = dataset._client._artifact(desc["bundle_json"])
    key_prefix = str(desc["bundle_json"]["key"]).rsplit("/", 1)[0]
    return json.loads(b_path.read_text(encoding="utf-8")), key_prefix


def _read_training_artifacts(
    dataset: Any, desc: Mapping[str, Any], meta: Mapping[str, Any]
) -> tuple[str, pd.DataFrame, pd.DataFrame, pd.DataFrame, dict[str, Any], MacroStore, PriceStore]:
    client = dataset._client
    key_prefix = str(desc["bundle_json"]["key"]).rsplit("/", 1)[0]
    arts = meta["artifacts"]

    def _get_path(obj: Mapping[str, Any]) -> Path:
        item = {
            "key": str(obj.get("key") or f"{key_prefix}/{obj['filename']}"),
            "sha256": str(obj["sha256"]),
            "size_bytes": int(obj["size_bytes"]),
        }
        return client._artifact(item)

    if "anchors_parts" in arts:
        anc_frames = [pd.read_parquet(_get_path(p)) for p in arts["anchors_parts"]]
        anc_df = pd.concat(anc_frames, ignore_index=True) if anc_frames else pd.DataFrame()
    else:
        anc_df = pd.read_parquet(_get_path(arts["anchors"]))
    # Objects, as materialization builds them (pandas 3 would read the stored text as ``str``).
    anc_df["asset_id"] = pd.Series(object_cells(anc_df["asset_id"]), index=anc_df.index, dtype=object)
    anc_df["signal_session"] = pd.Series(
        [clocks.day(v) for v in anc_df["signal_session"]],
        index=anc_df.index,
        dtype=object,
    )
    anc_df["entry_session"] = pd.Series(
        [clocks.day(v) if isinstance(v, str) and v else None for v in anc_df["entry_session"]],
        index=anc_df.index,
        dtype=object,
    )
    anc_df["decision_at"] = pd.to_datetime(anc_df["decision_at"], utc=True).dt.as_unit("ns")

    x_paths = [_get_path(p) for p in arts.get("x_tier1_parts", ())]
    x_frames = [pd.read_parquet(p) for p in x_paths]
    x_df = pd.concat(x_frames, ignore_index=True) if x_frames else pd.DataFrame()
    raw_source = {
        "kind": "bundle_tier1",
        "x_tier1_paths": [str(p) for p in x_paths],
        "rows": len(x_df),
    }
    if "labels_parts" in arts:
        lbl_frames = [pd.read_parquet(_get_path(p)) for p in arts["labels_parts"]]
        labels_df = pd.concat(lbl_frames, ignore_index=True) if lbl_frames else pd.DataFrame()
    else:
        labels_df = pd.read_parquet(_get_path(arts["labels"]))
    if "signal_session" in labels_df.columns:
        labels_df["signal_session"] = pd.Series(
            [clocks.day(v) for v in labels_df["signal_session"]],
            index=labels_df.index,
            dtype=object,
        )

    macro_df = pd.read_parquet(_get_path(arts["macro_store"]))
    m_sessions = [clocks.day(d) for d in macro_df["session"].tolist()]
    m_cols = [c for c in macro_df.columns if c != "session"]
    m_arr = (
        macro_df[m_cols].to_numpy(dtype=np.float32, copy=True)
        if m_cols
        else np.empty((len(m_sessions), 0), dtype=np.float32)
    )
    macro_store = MacroStore(
        m_arr,
        columns=m_cols,
        sessions=m_sessions,
        time_policy=str(meta["time_policy"]),
    )

    p_shard_paths = [(_get_path(p), p) for p in arts.get("price_shards", ())]
    p_arr = _read_zstd_tensor_shards(p_shard_paths, meta["price_shape"])
    p_sessions = [clocks.day(d) for d in meta["price_sessions"]]
    price_store = PriceStore(
        p_arr,
        assets=meta["price_assets"],
        sessions=p_sessions,
        benchmark_idx=int(meta.get("benchmark_idx", -1)),
        channels=meta.get("price_channels", PRICE_CHANNELS),
    )
    return key_prefix, anc_df, x_df, labels_df, raw_source, macro_store, price_store


def _training_feature_arrays(
    x_df: pd.DataFrame,
    feat_cols: Sequence[str],
    col_types: Mapping[str, list[str]],
    *,
    si_all: np.ndarray,
    fit_ok_all: np.ndarray,
    macro_causal_z: Mapping[str, np.ndarray],
    n_macro: int,
) -> tuple[
    dict[str, np.ndarray],
    dict[str, tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]],
    dict[str, tuple[np.ndarray, np.ndarray]],
]:
    tier1_set = set(col_types.get("tier1_a1", ())) | set(col_types.get("tier1_a2", ()))
    bin_set = set(col_types.get("tier2_c_binary", ()))
    sparse_set = set(col_types.get("tier2_c_sparse", ()))
    macro_set = set(col_types.get("tier2_d_macro", ()))
    ok_s_all = (si_all >= 0) & (si_all < n_macro) if n_macro > 0 else None
    ok_s_any = bool(ok_s_all.any()) if ok_s_all is not None else False

    x_cols_np: dict[str, np.ndarray] = {}
    sparse_csr: dict[str, tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]] = {}
    binary_prefix: dict[str, tuple[np.ndarray, np.ndarray]] = {}
    n_all = len(si_all)
    for col in feat_cols:
        arr = np.ascontiguousarray(x_df[col].to_numpy(dtype=np.float32, copy=True))
        if col in tier1_set:
            if _is_sec_semantic_feature(col):
                arr[~np.isfinite(arr)] = np.nan
            else:
                np.nan_to_num(arr, copy=False, nan=0.0, posinf=4.0, neginf=-4.0)
            x_cols_np[col] = arr
        elif col in macro_set:
            # Strictly causal expanding Z-score depends only on <= t: precompute once for 0-copy slicing
            cz = macro_causal_z.get(col)
            if cz is not None and ok_s_all is not None:
                out_m = np.zeros(n_all, dtype=np.float32)
                if ok_s_any:
                    out_m[ok_s_all] = cz[si_all[ok_s_all]]
                x_cols_np[col] = out_m
            else:
                np.nan_to_num(arr, copy=False, nan=0.0, posinf=4.0, neginf=-4.0)
                x_cols_np[col] = arr
        elif col in bin_set:
            fin_fit = np.isfinite(arr) & fit_ok_all
            pos_fit = fin_fit & (arr > 0.5)
            pos_csum = np.zeros(n_all + 1, dtype=np.int32)
            fin_csum = np.zeros(n_all + 1, dtype=np.int32)
            np.cumsum(pos_fit, dtype=np.int32, out=pos_csum[1:])
            np.cumsum(fin_fit, dtype=np.int32, out=fin_csum[1:])
            binary_prefix[col] = (pos_csum, fin_csum)
            np.nan_to_num(arr, copy=False, nan=0.0, posinf=1.0, neginf=0.0)
            x_cols_np[col] = arr
        elif col in sparse_set:
            x_cols_np[col] = arr
            nz_mask = np.isfinite(arr) & (arr != 0.0)
            nz_idx = np.flatnonzero(nz_mask).astype(np.int32)
            nz_v = np.ascontiguousarray(arr[nz_idx], dtype=np.float32)
            sparse_csr[col] = (
                nz_idx,
                np.ascontiguousarray(np.abs(nz_v), dtype=np.float32),
                np.ascontiguousarray(np.sign(nz_v), dtype=np.float32),
                np.ascontiguousarray(fit_ok_all[nz_idx], dtype=bool),
            )
        else:
            np.nan_to_num(arr, copy=False, nan=0.0, posinf=4.0, neginf=-4.0)
            x_cols_np[col] = arr
    return x_cols_np, sparse_csr, binary_prefix


def _sequence_prefixes(price_store: PriceStore) -> dict[str, tuple[np.ndarray, np.ndarray, np.ndarray]]:
    seq_prefix: dict[str, tuple[np.ndarray, np.ndarray, np.ndarray]] = {}
    if price_store.data.shape[0] > 0 and price_store.data.shape[1] > 0:
        n_t = price_store.data.shape[1]
        inv_ch = price_store._channel_pos["bar_invalid"]
        inv_all = price_store.data[:, :, inv_ch]
        good_all = (~np.isfinite(inv_all)) | (inv_all <= 0.5)
        for cname in SEQ_PRICE_CHANNELS:
            ch_i = price_store._channel_pos[cname]
            vals = price_store.data[:, :, ch_i]
            ok = good_all & np.isfinite(vals)
            v64 = np.where(ok, vals, 0.0).astype(np.float64)
            cnt_c = np.zeros(n_t + 1, dtype=np.float64)
            s1_c = np.zeros(n_t + 1, dtype=np.float64)
            s2_c = np.zeros(n_t + 1, dtype=np.float64)
            np.cumsum(ok.sum(axis=0, dtype=np.float64), out=cnt_c[1:])
            np.cumsum(v64.sum(axis=0, dtype=np.float64), out=s1_c[1:])
            np.cumsum((v64 * v64).sum(axis=0, dtype=np.float64), out=s2_c[1:])
            seq_prefix[cname] = (cnt_c, s1_c, s2_c)
    return seq_prefix


def _assemble_loaded_bundle(
    dataset: Any,
    anc_df: pd.DataFrame,
    x_df: pd.DataFrame,
    labels_df: pd.DataFrame,
    *,
    price_store: PriceStore,
    macro_store: MacroStore,
    col_types: dict[str, list[str]],
    horizons: tuple[int, ...],
    bundle_id: str,
    feature_semantics_version: int,
    bundle_recipe_sha: str | None,
    bundle_sampling: str | None,
    raw_source: dict[str, Any],
    meta: Mapping[str, Any] | None,
    meta_prefix: str | None,
) -> _LoadedTrainingBundle:
    sig_ords = np.array([clocks.day(d).toordinal() for d in anc_df["signal_session"]], dtype=np.int32)
    a_idx = anc_df["asset_idx"].to_numpy(dtype=np.int32, copy=True)
    # Sort once by (signal_session, asset_idx) so Tier-2 <= as_of / <= fit_end slicing is O(1) contiguous!
    if len(sig_ords) > 1 and not bool(np.all(sig_ords[1:] >= sig_ords[:-1])):
        order = np.lexsort((a_idx, sig_ords))
        anc_df = anc_df.iloc[order].reset_index(drop=True)
        x_df = x_df.iloc[order].reset_index(drop=True)
        labels_df = labels_df.iloc[order].reset_index(drop=True)
        sig_ords = sig_ords[order]
        a_idx = a_idx[order]

    if "ind_ff12_code" in x_df.columns:
        raw_ind = pd.to_numeric(x_df["ind_ff12_code"], errors="coerce").to_numpy(dtype=np.float64)
        ind_ff12 = np.where(
            np.isfinite(raw_ind) & (raw_ind >= 0) & (raw_ind < 12),
            raw_ind.astype(np.int32),
            12,
        )
    else:
        ind_ff12 = np.full(len(anc_df), 12, dtype=np.int32)

    feat_cols = tuple(c for c in x_df.columns if c != "ind_ff12_code")
    si_all = anc_df["session_idx"].to_numpy(dtype=np.int32, copy=True)
    in_uni_all = anc_df["in_universe"].fillna(True).to_numpy(dtype=bool, copy=True)
    is_bench_all = anc_df["is_benchmark"].fillna(False).to_numpy(dtype=bool, copy=True)
    fit_ok_all = in_uni_all & (~is_bench_all)
    macro_causal_z = _compute_causal_macro_z(macro_store)
    n_macro = macro_store.data.shape[0]
    x_cols_np, sparse_csr, binary_prefix = _training_feature_arrays(
        x_df,
        feat_cols,
        col_types,
        si_all=si_all,
        fit_ok_all=fit_ok_all,
        macro_causal_z=macro_causal_z,
        n_macro=n_macro,
    )

    labels_cols_order = tuple(str(c) for c in labels_df.columns)
    labels_cols_np: dict[str, np.ndarray] = {}
    for col in labels_cols_order:
        ser = labels_df[col]
        if col.startswith("trainable_"):
            labels_cols_np[col] = np.ascontiguousarray(ser.fillna(False).to_numpy(dtype=bool, copy=True))
        elif pd.api.types.is_float_dtype(ser.dtype):
            labels_cols_np[col] = np.ascontiguousarray(ser.to_numpy(dtype=np.float32, copy=True))
        else:
            labels_cols_np[col] = ser.to_numpy(copy=True)

    sess_ords = np.array([d.toordinal() for d in price_store.sessions], dtype=np.int32)
    seq_prefix = _sequence_prefixes(price_store)
    return _LoadedTrainingBundle(
        dataset_id=str(dataset.id),
        bundle_id=bundle_id,
        anchors_df=anc_df,
        sig_ordinals=sig_ords,
        asset_idx=a_idx,
        session_idx=si_all,
        in_universe=in_uni_all,
        is_benchmark=is_bench_all,
        x_cols_np=x_cols_np,
        x_tier1_cols=feat_cols,
        ind_ff12=ind_ff12,
        col_types=col_types,
        labels_cols_np=labels_cols_np,
        labels_cols_order=labels_cols_order,
        horizons=horizons,
        label_exit_ords=_extract_exit_ordinals(labels_df, horizons),
        price_store=price_store,
        macro_store=macro_store,
        session_ordinals=sess_ords,
        macro_causal_z=macro_causal_z,
        sparse_csr=sparse_csr,
        binary_prefix=binary_prefix,
        seq_prefix=seq_prefix,
        feature_semantics_version=feature_semantics_version,
        recipe_sha256=bundle_recipe_sha,
        sampling=bundle_sampling,
        raw_source=raw_source,
        server_bundle_meta=meta,
        server_bundle_key_prefix=meta_prefix,
    )


def load_training_bundle(
    dataset: Any,
    *,
    progress: bool = True,
    recipe_yaml: str | Mapping[str, Any] | None = None,
    next_session: str | date | None = None,
    include_final_session: bool = False,
    require_server_bundle: bool | None = None,
) -> _LoadedTrainingBundle:
    """Load pre-materialized server training shards (or local materialize fallback) into RAM."""
    strict_server = server_bundle_required(require_server_bundle)
    desc = training_bundle_descriptor(dataset.manifest)
    prefilter_mode, prefilter_tail_day, requested_sha, prefilter_sampling = _prefilter_reuse_mode(
        dataset,
        desc,
        recipe_yaml=recipe_yaml,
        next_session=next_session,
        include_final_session=include_final_session,
    )
    meta: Mapping[str, Any] | None = None
    meta_prefix: str | None = None
    if prefilter_mode == "append_final_anchor" and next_session is not None:
        assert prefilter_tail_day is not None
        cached_base = getattr(dataset, "_training_bundle_cache", {}).get("__default__")
        if (
            isinstance(cached_base, _LoadedTrainingBundle)
            and cached_base.feature_semantics_version >= TRAINING_FEATURE_SEMANTICS_VERSION
            and (requested_sha is None or cached_base.recipe_sha256 == requested_sha)
            and (cached_base.sampling is None or cached_base.sampling == prefilter_sampling)
        ):
            meta = cached_base.server_bundle_meta
            meta_prefix = cached_base.server_bundle_key_prefix
            if meta is None:
                meta, meta_prefix = _read_bundle_meta(dataset, desc)
            expected_cached_x = [*cached_base.x_tier1_cols, "ind_ff12_code"]
            tail_anc, tail_x, tail_labels, tail_missing, aligned_macro = _resolve_append_tail(
                dataset,
                meta=meta,
                key_prefix=meta_prefix,
                tail_day=prefilter_tail_day,
                recipe_yaml=recipe_yaml,
                next_session=next_session,
                include_final_session=include_final_session,
                price_store=cached_base.price_store,
                macro_store=cached_base.macro_store,
                horizons=cached_base.horizons,
                expected_x_cols=expected_cached_x,
                strict_server=strict_server,
            )
            validate_tail_alignment(
                tail_anc=tail_anc,
                tail_x=tail_x,
                tail_labels=tail_labels,
                expected_x_cols=expected_cached_x,
                expected_label_cols=cached_base.labels_cols_order,
                expected_anchor_cols=list(cached_base.anchors_df.columns),
            )
            combined = _append_final_anchor_to_loaded(
                replace(cached_base, macro_store=aligned_macro, macro_causal_z=_compute_causal_macro_z(aligned_macro)),
                tail_anc,
                tail_x,
                tail_labels,
                next_session=next_session,
                tail_missing=tail_missing,
            )
            if combined is not None:
                return combined

    reuse_mode = "fallback"
    tail_day: date | None = None
    if prefilter_mode != "fallback":
        assert desc is not None
        if meta is None:
            meta, meta_prefix = _read_bundle_meta(dataset, desc)
        assert meta is not None
        reuse_mode, tail_day = _bundle_reuse_mode(
            dataset,
            meta,
            recipe_yaml=recipe_yaml,
            next_session=next_session,
            include_final_session=include_final_session,
        )
    if strict_server and (desc is None or meta is None or reuse_mode == "fallback"):
        raise DatasetError(
            "TRAINING_BUNDLE_REQUIRED",
            f"Server training bundle cannot satisfy request (has_bundle={desc is not None}, "
            f"reuse_mode={reuse_mode}); cold materialization is forbidden ({REQUIRE_SERVER_BUNDLE_ENV}=1).",
        )
    bundle_recipe_sha: str | None = None
    bundle_sampling: str | None = None
    raw_source: dict[str, Any] = {}
    loaded_from_server = False
    if (
        desc is not None
        and meta is not None
        and reuse_mode
        in {
            "exact",
            "append_final_anchor",
        }
    ):
        prefetch_training_bundle(dataset, progress=progress)
        key_prefix, anc_df, x_df, labels_df, raw_source, macro_store, price_store = _read_training_artifacts(
            dataset, desc, meta
        )
        horizons = tuple(int(h) for h in meta["horizons"])
        col_types = {k: list(v) for k, v in meta["column_types"].items()}
        bundle_id = str(meta["bundle_id"])
        if next_session is not None:
            bundle_id += f"-next-{clocks.day(next_session).isoformat()}"
        feature_semantics_version = int(meta.get("feature_semantics_version", 1))
        bundle_recipe_sha = str(meta["recipe_sha256"]) if meta.get("recipe_sha256") else None
        bundle_sampling = str(meta["sampling"]) if meta.get("sampling") else None
        loaded_from_server = True
        if feature_semantics_version < 2 and any(_is_sec_semantic_feature(str(c)) for c in x_df.columns):
            warnings.warn(
                "Legacy training bundle has unknown_provenance SEC missingness; "
                "its precomputed zeros cannot be repaired from X. Pass recipe_yaml "
                "to training() to rebuild from the frozen source families.",
                UserWarning,
                stacklevel=2,
            )
        if reuse_mode == "append_final_anchor" and next_session is not None:
            assert tail_day is not None
            tail_anc, tail_x, tail_labels, tail_missing, macro_store = _resolve_append_tail(
                dataset,
                meta=meta,
                key_prefix=key_prefix,
                tail_day=tail_day,
                recipe_yaml=recipe_yaml,
                next_session=next_session,
                include_final_session=include_final_session,
                price_store=price_store,
                macro_store=macro_store,
                horizons=horizons,
                expected_x_cols=list(x_df.columns),
                strict_server=strict_server,
            )
            validate_tail_alignment(
                tail_anc=tail_anc,
                tail_x=tail_x,
                tail_labels=tail_labels,
                expected_x_cols=list(x_df.columns),
                expected_label_cols=list(labels_df.columns),
                expected_anchor_cols=list(anc_df.columns),
            )
            if "row_id" in anc_df.columns:
                # Tail rows are found by row_id, which survives the sort below.
                raw_source = _raw_source_with_tail(
                    raw_source,
                    tail_start=len(anc_df),
                    tail_x=tail_x,
                    tail_missing=tail_missing,
                    binary_cols=col_types.get("tier2_c_binary", ()),
                )
            tail_anc_aligned = tail_anc.copy()
            if "row_id" in anc_df.columns:
                tail_anc_aligned["row_id"] = np.arange(len(anc_df), len(anc_df) + len(tail_anc_aligned), dtype=np.int64)
            anc_df = pd.concat([anc_df, tail_anc_aligned[list(anc_df.columns)]], ignore_index=True)
            x_df = pd.concat([x_df, tail_x[list(x_df.columns)]], ignore_index=True)
            labels_df = pd.concat([labels_df, tail_labels[list(labels_df.columns)]], ignore_index=True)
    if not loaded_from_server:
        if strict_server:
            raise DatasetError(
                "TRAINING_BUNDLE_REQUIRED",
                f"Cold materialization is forbidden when {REQUIRE_SERVER_BUNDLE_ENV}=1.",
            )
        # Fallback for datasets without server pre-materialized bundles or custom recipes.
        mat: MaterializedDataset = materialize(
            dataset,
            recipe_yaml=recipe_yaml,
            benchmark=_resolve_default_benchmark(dataset),
            include_stores=True,
            include_labels=True,
            next_session=next_session,
            include_final_session=include_final_session,
        )
        assert mat.stores is not None and mat.y is not None
        anc_df = mat.anchors.frame.copy()
        news_cfg_local = (mat.recipe.get("feature_groups") or {}).get("news_intensity") or {}
        x_df, col_types = build_tier1_features(
            mat.X,
            anc_df,
            allow_unverified_news=bool(news_cfg_local.get("verified_delisted_coverage", False)),
        )
        horizons = tuple(int(h) for h in mat.recipe.get("horizons_trading_days", DEFAULT_JAX_HORIZONS))
        labels_df = _compact_labels_frame(mat.y, horizons)
        labels_df["signal_session"] = pd.Series(
            [clocks.day(v) for v in labels_df["signal_session"]],
            index=labels_df.index,
            dtype=object,
        )
        price_store = mat.stores.prices
        macro_store = mat.stores.macro
        bundle_id = f"local-v{TRAINING_FEATURE_SEMANTICS_VERSION}-{mat.recipe_sha256[:12]}"
        if next_session is not None:
            bundle_id += f"-next-{clocks.day(next_session).isoformat()}"
        feature_semantics_version = TRAINING_FEATURE_SEMANTICS_VERSION
        bundle_recipe_sha = mat.recipe_sha256
        bundle_sampling = str(mat.anchors.sampling)
        raw_source = {
            "kind": "raw_parts",
            "ordered_groups": list(mat.report.get("ordered_groups") or ()),
            "rows": len(mat.anchors.frame),
        }

    return _assemble_loaded_bundle(
        dataset,
        anc_df,
        x_df,
        labels_df,
        price_store=price_store,
        macro_store=macro_store,
        col_types=col_types,
        horizons=horizons,
        bundle_id=bundle_id,
        feature_semantics_version=feature_semantics_version,
        bundle_recipe_sha=bundle_recipe_sha,
        bundle_sampling=bundle_sampling,
        raw_source=raw_source,
        meta=meta if loaded_from_server else None,
        meta_prefix=meta_prefix if loaded_from_server else None,
    )


@dataclass
class JaxTrainingBatch:
    """Static TPU-MXU-aligned tensor view (default ``pad_to=1280``, multiple of 128)."""

    x_tab: Any  # [T_weeks, pad_to, D_tab] float32
    ind_id: Any  # [T_weeks, pad_to] int32
    valid_mask: Any  # [T_weeks, pad_to] bool
    y_ret: Any  # [T_weeks, pad_to, H] float32
    trainable_mask: Any  # [T_weeks, pad_to, H] bool
    y_risk: Any  # [T_weeks, pad_to, 4] float32
    risk_mask: Any  # [T_weeks, pad_to, 4] bool
    asset_idx: Any  # [T_weeks, pad_to] int32
    session_idx: Any  # [T_weeks] int32
    signal_sessions: tuple[date, ...]
    feature_names: tuple[str, ...]
    horizons: tuple[int, ...]
    pad_to: int
    x_macro: Any = None  # [T_weeks, D_macro] float32
    macro_feature_names: tuple[str, ...] = ()
    y_max_dd: Any = None  # [T_weeks, pad_to, H] float32
    max_dd_mask: Any = None  # [T_weeks, pad_to, H] bool
    _price_store: PriceStore | None = field(default=None, repr=False)
    _seq_stats: Mapping[str, tuple[float, float]] = field(default_factory=dict, repr=False)

    def seq_window_batch(
        self,
        week_indices: Sequence[int] | np.ndarray,
        *,
        window: int = 250,
        as_jax: bool = False,
    ) -> dict[str, Any]:
        """Extract ``[B, pad_to, window, 7]``: six features and one aggregate invalid-step indicator."""
        if self._price_store is None:
            raise ValueError("PriceStore is unavailable on this training view")
        w_idx = np.asarray(week_indices, dtype=np.int64)
        b_size = len(w_idx)
        n_ch = len(SEQ_PRICE_CHANNELS) + 1
        out = np.zeros((b_size, self.pad_to, int(window), n_ch), dtype=np.float32)
        p_data = self._price_store.data
        ch_indices = [self._price_store._channel_pos[c] for c in SEQ_PRICE_CHANNELS]
        inv_ch = self._price_store._channel_pos["bar_invalid"]
        means = np.array(
            [self._seq_stats.get(c, (0.0, 1.0))[0] for c in SEQ_PRICE_CHANNELS],
            dtype=np.float32,
        )
        stds = np.array(
            [max(self._seq_stats.get(c, (0.0, 1.0))[1], 1e-6) for c in SEQ_PRICE_CHANNELS],
            dtype=np.float32,
        )

        a_mat = np.asarray(self.asset_idx)
        s_vec = np.asarray(self.session_idx)
        v_mat = np.asarray(self.valid_mask)
        for bi, wi in enumerate(w_idx.tolist()):
            s_end = int(s_vec[wi])
            s_lo = max(0, s_end - int(window) + 1)
            seg_len = s_end - s_lo + 1
            pad_left = int(window) - seg_len
            active = np.flatnonzero(v_mat[wi])
            if not len(active) or seg_len <= 0:
                continue
            a_ids = a_mat[wi, active]
            ok = (a_ids >= 0) & (a_ids < p_data.shape[0])
            if not ok.any():
                continue
            act_ok = active[ok]
            a_ok = a_ids[ok]
            raw_seg = p_data[a_ok, s_lo : s_end + 1, :][:, :, ch_indices].astype(np.float32, copy=False)
            inv_seg = p_data[a_ok, s_lo : s_end + 1, inv_ch].astype(np.float32, copy=False)
            bad = (~np.isfinite(inv_seg)) | (inv_seg > 0.5)
            norm_seg = (raw_seg - means[None, None, :]) / stds[None, None, :]
            norm_seg = np.where(np.isfinite(norm_seg) & (~bad[:, :, None]), norm_seg, 0.0)
            norm_seg = np.clip(norm_seg, -8.0, 8.0)
            out[bi, act_ok, pad_left:, : len(SEQ_PRICE_CHANNELS)] = norm_seg
            # A missing modeled channel can outlive the invalid price bar (for
            # example the next return still needs yesterday's missing close).
            step_bad = bad | (~np.isfinite(raw_seg)).any(axis=-1)
            out[bi, act_ok, pad_left:, len(SEQ_PRICE_CHANNELS)] = step_bad.astype(np.float32)

        result: dict[str, Any] = {
            "x_seq": out,
            "valid_mask": np.asarray(self.valid_mask)[w_idx],
            "session_idx": s_vec[w_idx],
        }
        if as_jax:
            import jax.numpy as jnp

            return {k: jnp.asarray(v) for k, v in result.items()}
        return result


@dataclass
class TrainingView:
    """Zero-leakage, cutoff-truncated, Tier-2-scaled training view (< 50 ms RAM slice)."""

    dataset_id: str
    bundle_id: str
    as_of: date
    fit_end: date
    pad_to: int
    anchors: pd.DataFrame
    X: pd.DataFrame
    y: pd.DataFrame
    ind_ff12: np.ndarray
    horizons: tuple[int, ...]
    column_types: dict[str, list[str]]
    transform_state: dict[str, Any]
    price_store: PriceStore | None
    macro_store: MacroStore | None
    macro_X: pd.DataFrame = field(default_factory=pd.DataFrame)
    macro_state: pd.DataFrame = field(default_factory=pd.DataFrame)
    _x_cols_np: dict[str, np.ndarray] = field(default_factory=dict, repr=False)
    _x_cols_order: tuple[str, ...] = field(default=(), repr=False)
    _macro_cols_np: dict[str, np.ndarray] = field(default_factory=dict, repr=False)
    _macro_cols_order: tuple[str, ...] = field(default=(), repr=False)
    _jax_cache: dict[tuple[Any, ...], JaxTrainingBatch] = field(default_factory=dict, repr=False)
    # Trading sessions up to as_of (kept even when include_stores=False).
    _sessions: tuple[date, ...] = field(default=(), repr=False)
    # The loaded bundle this view was sliced from; read only by the on-request raw accessors.
    _source_bundle: Any = field(default=None, repr=False, compare=False)
    _raw_cache: dict[str, Any] = field(default_factory=dict, repr=False, compare=False)

    def raw_missing_mask(self, *, packed: bool = False) -> np.ndarray:
        """Missingness of ``X`` before GaussRank, sparse scaling and zero fill (on request).

        Boolean ``[len(X), len(X.columns)]``, row- and column-aligned with ``X``; ``packed``
        returns ``np.packbits(mask, axis=1, bitorder="little")``. Computing it never changes
        ``X``, labels or anchors. ``raw_missing_summary()`` names each column's basis.
        """
        from .raw_diagnostics import pack_missing_mask, training_view_raw_missing

        mask, _ = training_view_raw_missing(self)
        return pack_missing_mask(mask) if packed else mask

    def raw_missing_summary(self) -> pd.DataFrame:
        """Per-column raw missing rate (all view rows and rows ``<= fit_end``) and its basis."""
        from .raw_diagnostics import training_view_raw_missing

        return training_view_raw_missing(self)[1]

    def raw_diagnostics(self, dataset: Any = None, *, columns: Sequence[str] | None = None) -> pd.DataFrame:
        """Unranked diagnostic columns aligned with ``X``; never part of ``X`` (on request).

        Without ``dataset`` only the bundle-backed columns are filled; pass the dataset to
        compute the event, earnings and issuer columns point-in-time for these rows, under
        the time policy the bundle was built with (also when the view has no stores). A
        dataset with another id raises ``RAW_DIAGNOSTICS_DATASET_MISMATCH``.
        """
        from .raw_diagnostics import training_view_raw_diagnostics

        return training_view_raw_diagnostics(self, dataset, columns=columns)

    def _jax_horizon_targets(
        self,
        eff_h: Sequence[int],
    ) -> tuple[list[np.ndarray], list[np.ndarray], list[np.ndarray], list[np.ndarray]]:
        # Pre-extract target arrays once across all kept rows
        y_gr_cols = []
        y_tr_cols = []
        y_dd_cols = []
        y_dd_ok_cols = []
        for h in eff_h:
            gr_c = f"h{h}_gauss_rank"
            tr_c = f"trainable_{h}d"
            dd_c = f"h{h}_fwd_max_dd"
            gr_v = (
                pd.to_numeric(self.y[gr_c], errors="coerce").to_numpy(dtype=np.float32)
                if gr_c in self.y.columns
                else np.full(len(self.y), np.nan, dtype=np.float32)
            )
            tr_v = (
                self.y[tr_c].fillna(False).to_numpy(dtype=bool)
                if tr_c in self.y.columns
                else np.zeros(len(self.y), dtype=bool)
            )
            dd_v = (
                pd.to_numeric(self.y[dd_c], errors="coerce").to_numpy(dtype=np.float32)
                if dd_c in self.y.columns
                else np.full(len(self.y), np.nan, dtype=np.float32)
            )
            y_gr_cols.append(gr_v)
            y_tr_cols.append(tr_v & np.isfinite(gr_v))
            y_dd_cols.append(dd_v)
            y_dd_ok_cols.append(tr_v & np.isfinite(dd_v))
        return y_gr_cols, y_tr_cols, y_dd_cols, y_dd_ok_cols

    def _jax_risk_targets(self) -> tuple[np.ndarray, np.ndarray]:
        risk_specs = (
            ("h21_fwd_rvol", True),
            ("h63_fwd_rvol", True),
            ("h21_fwd_rel_dvol", False),
            ("h63_fwd_rel_dvol", False),
        )
        risk_vals_all = np.zeros((len(self.y), 4), dtype=np.float32)
        risk_ok_all = np.zeros((len(self.y), 4), dtype=bool)
        for r_i, (r_col, use_log) in enumerate(risk_specs):
            if r_col not in self.y.columns:
                continue
            rv = pd.to_numeric(self.y[r_col], errors="coerce").to_numpy(dtype=np.float64)
            if use_log:
                ok = np.isfinite(rv) & (rv > 1e-8)
                risk_vals_all[ok, r_i] = np.log(rv[ok]).astype(np.float32)
                risk_ok_all[:, r_i] = ok
            else:
                ok = np.isfinite(rv)
                risk_vals_all[ok, r_i] = rv[ok].astype(np.float32)
                risk_ok_all[:, r_i] = ok
        return risk_vals_all, risk_ok_all

    def to_jax(
        self,
        *,
        pad_to: int | None = None,
        horizons: Sequence[int] | None = None,
        as_jax: bool = False,
    ) -> JaxTrainingBatch:
        """Pack static TPU-MXU-aligned ``[T_weeks, pad_to, ...]`` tensors."""
        eff_pad = int(self.pad_to if pad_to is None else pad_to)
        if eff_pad <= 0:
            raise ValueError("pad_to must be positive")
        eff_h = tuple(
            int(h)
            for h in (
                horizons
                if horizons is not None
                else [h for h in DEFAULT_JAX_HORIZONS if h in self.horizons] or list(self.horizons)
            )
        )
        cache_key = (eff_pad, eff_h, bool(as_jax))
        if cache_key in self._jax_cache:
            return self._jax_cache[cache_key]

        af = self.anchors
        in_uni = af["in_universe"].fillna(True).to_numpy(dtype=bool)
        is_bench = af["is_benchmark"].fillna(False).to_numpy(dtype=bool)
        keep = in_uni & ~is_bench
        keep_idx = np.flatnonzero(keep)

        d_tab = len(self._x_cols_order)
        d_mac = len(self._macro_cols_order)
        n_h = len(eff_h)
        if len(keep_idx) == 0:
            empty_batch = JaxTrainingBatch(
                x_tab=np.zeros((0, eff_pad, d_tab), dtype=np.float32),
                ind_id=np.full((0, eff_pad), 12, dtype=np.int32),
                valid_mask=np.zeros((0, eff_pad), dtype=bool),
                y_ret=np.zeros((0, eff_pad, n_h), dtype=np.float32),
                trainable_mask=np.zeros((0, eff_pad, n_h), dtype=bool),
                y_risk=np.zeros((0, eff_pad, 4), dtype=np.float32),
                risk_mask=np.zeros((0, eff_pad, 4), dtype=bool),
                asset_idx=np.full((0, eff_pad), -1, dtype=np.int32),
                session_idx=np.zeros(0, dtype=np.int32),
                signal_sessions=(),
                feature_names=self._x_cols_order,
                horizons=eff_h,
                pad_to=eff_pad,
                x_macro=np.zeros((0, d_mac), dtype=np.float32),
                macro_feature_names=self._macro_cols_order,
                y_max_dd=np.zeros((0, eff_pad, n_h), dtype=np.float32),
                max_dd_mask=np.zeros((0, eff_pad, n_h), dtype=bool),
                _price_store=self.price_store,
                _seq_stats=self.transform_state.get("seq_stats", {}),
            )
            self._jax_cache[cache_key] = empty_batch
            return empty_batch

        si_all = af["session_idx"].to_numpy(dtype=np.int32, copy=False)[keep_idx]
        ai_all = af["asset_idx"].to_numpy(dtype=np.int32, copy=False)[keep_idx]
        sig_days_all = object_cells(af["signal_session"])[keep_idx]

        order = np.lexsort((ai_all, si_all))
        rows_ord = keep_idx[order]
        si_ord = si_all[order]
        ai_ord = ai_all[order]
        sig_ord = sig_days_all[order]

        diffs = np.flatnonzero(np.diff(si_ord)) + 1
        starts = np.concatenate(([0], diffs))
        ends = np.concatenate((diffs, [len(rows_ord)]))
        t_weeks = len(starts)
        max_w = int(np.max(ends - starts))
        if max_w > eff_pad:
            raise ValueError(
                f"Cross-section size {max_w} exceeds pad_to={eff_pad}; "
                f"pass a larger pad_to (e.g. {((max_w + 127) // 128) * 128})."
            )

        x_tab = np.zeros((t_weeks, eff_pad, d_tab), dtype=np.float32)
        ind_id = np.full((t_weeks, eff_pad), 12, dtype=np.int32)
        valid_mask = np.zeros((t_weeks, eff_pad), dtype=bool)
        y_ret = np.zeros((t_weeks, eff_pad, n_h), dtype=np.float32)
        trainable_mask = np.zeros((t_weeks, eff_pad, n_h), dtype=bool)
        y_max_dd = np.zeros((t_weeks, eff_pad, n_h), dtype=np.float32)
        max_dd_mask = np.zeros((t_weeks, eff_pad, n_h), dtype=bool)
        y_risk = np.zeros((t_weeks, eff_pad, 4), dtype=np.float32)
        risk_mask = np.zeros((t_weeks, eff_pad, 4), dtype=bool)
        asset_mat = np.full((t_weeks, eff_pad), -1, dtype=np.int32)
        sess_vec = np.zeros(t_weeks, dtype=np.int32)
        x_macro = np.zeros((t_weeks, d_mac), dtype=np.float32)
        sig_sessions: list[date] = []

        y_gr_cols, y_tr_cols, y_dd_cols, y_dd_ok_cols = self._jax_horizon_targets(eff_h)
        risk_vals_all, risk_ok_all = self._jax_risk_targets()

        # Vectorized scatter indices: week_id[k], slot_id[k] for every kept row k
        w_lens = ends - starts
        w_ids = np.repeat(np.arange(t_weeks, dtype=np.int64), w_lens)
        slot_ids = np.arange(len(rows_ord), dtype=np.int64) - np.repeat(starts, w_lens)
        for c_i, col in enumerate(self._x_cols_order):
            x_tab[w_ids, slot_ids, c_i] = self._x_cols_np[col][rows_ord]
        ind_id[w_ids, slot_ids] = self.ind_ff12[rows_ord]
        valid_mask[w_ids, slot_ids] = True
        asset_mat[w_ids, slot_ids] = ai_ord
        for h_i in range(n_h):
            tm = y_tr_cols[h_i][rows_ord]
            gv = y_gr_cols[h_i][rows_ord]
            trainable_mask[w_ids, slot_ids, h_i] = tm
            y_ret[w_ids, slot_ids, h_i] = np.where(tm, gv, 0.0)
            dd_m = y_dd_ok_cols[h_i][rows_ord]
            dd_v_ord = y_dd_cols[h_i][rows_ord]
            max_dd_mask[w_ids, slot_ids, h_i] = dd_m
            y_max_dd[w_ids, slot_ids, h_i] = np.where(dd_m, dd_v_ord, 0.0)
        rk_ok = risk_ok_all[rows_ord]
        risk_mask[w_ids, slot_ids, :] = rk_ok
        y_risk[w_ids, slot_ids, :] = np.where(rk_ok, risk_vals_all[rows_ord], 0.0)
        sess_vec = si_ord[starts].astype(np.int32, copy=False)
        first_rows = rows_ord[starts]
        for m_i, m_col in enumerate(self._macro_cols_order):
            x_macro[:, m_i] = self._macro_cols_np[m_col][first_rows]
        sig_sessions = [clocks.day(sig_ord[int(s0)]) for s0 in starts]

        if as_jax:
            import jax.numpy as jnp

            batch = JaxTrainingBatch(
                x_tab=jnp.asarray(x_tab),
                ind_id=jnp.asarray(ind_id),
                valid_mask=jnp.asarray(valid_mask),
                y_ret=jnp.asarray(y_ret),
                trainable_mask=jnp.asarray(trainable_mask),
                y_risk=jnp.asarray(y_risk),
                risk_mask=jnp.asarray(risk_mask),
                asset_idx=jnp.asarray(asset_mat),
                session_idx=jnp.asarray(sess_vec),
                signal_sessions=tuple(sig_sessions),
                feature_names=tuple(self.X.columns),
                horizons=eff_h,
                pad_to=eff_pad,
                x_macro=jnp.asarray(x_macro),
                macro_feature_names=self._macro_cols_order,
                y_max_dd=jnp.asarray(y_max_dd),
                max_dd_mask=jnp.asarray(max_dd_mask),
                _price_store=self.price_store,
                _seq_stats=self.transform_state.get("seq_stats", {}),
            )
        else:
            batch = JaxTrainingBatch(
                x_tab=x_tab,
                ind_id=ind_id,
                valid_mask=valid_mask,
                y_ret=y_ret,
                trainable_mask=trainable_mask,
                y_risk=y_risk,
                risk_mask=risk_mask,
                asset_idx=asset_mat,
                session_idx=sess_vec,
                signal_sessions=tuple(sig_sessions),
                feature_names=tuple(self.X.columns),
                horizons=eff_h,
                pad_to=eff_pad,
                x_macro=x_macro,
                macro_feature_names=self._macro_cols_order,
                y_max_dd=y_max_dd,
                max_dd_mask=max_dd_mask,
                _price_store=self.price_store,
                _seq_stats=self.transform_state.get("seq_stats", {}),
            )
        self._jax_cache[cache_key] = batch
        return batch

    @property
    def jax(self) -> JaxTrainingBatch:
        return self.to_jax(pad_to=self.pad_to, as_jax=False)

    def _check_as_of(self, value: date | str | None, name: str) -> date:
        found = self.as_of if value is None else clocks.day(value)
        if found > self.as_of:
            raise ValueError(f"LEAKAGE_GUARD: {name} ({found}) cannot exceed view as_of ({self.as_of})")
        return found

    def _require_prices(self) -> PriceStore:
        if self.price_store is None:
            raise ValueError("PriceStore is unavailable on this training view")
        return self.price_store

    def daily_returns_panel(
        self,
        *,
        as_of: date | str | None = None,
        lookback_sessions: int = 504,
        asset_ids: Sequence[str] | None = None,
        include_benchmark: bool = True,
        min_obs_ratio: float = 0.70,
        yang_zhang_window: int | None = None,
    ) -> risk.DailyReturnsPanel:
        """Causal daily total-return panel on or before ``as_of`` (default: the view's).

        Default assets are the in-universe, non-benchmark rows of the latest anchor
        session on or before ``as_of``; with ``include_benchmark`` the benchmark is
        column 0. See :func:`research_datasets.risk.daily_returns_panel`.
        """
        as_of_d = self._check_as_of(as_of, "as_of")
        prices = self._require_prices()
        if asset_ids is None:
            af = self.anchors
            sig = np.array(
                [clocks.day(v).toordinal() for v in af["signal_session"]],
                dtype=np.int64,
            )
            upto = sig <= as_of_d.toordinal()
            ids: list[str] = []
            if upto.any():
                latest = upto & (sig == int(sig[upto].max()))
                keep = (
                    latest
                    & af["in_universe"].fillna(True).to_numpy(dtype=bool)
                    & ~af["is_benchmark"].fillna(False).to_numpy(dtype=bool)
                )
                a_idx = af["asset_idx"].to_numpy(dtype=np.int64)[keep]
                ids = [str(prices.assets[i]) for i in sorted(set(a_idx.tolist())) if 0 <= i < len(prices.assets)]
            asset_ids = ids
        return risk.daily_returns_panel(
            prices,
            as_of=as_of_d,
            lookback_sessions=lookback_sessions,
            asset_ids=asset_ids,
            include_benchmark=include_benchmark,
            min_obs_ratio=min_obs_ratio,
            yang_zhang_window=yang_zhang_window,
        )

    def yang_zhang_at_anchors(self, *, window: int = 21, min_periods: int | None = None) -> np.ndarray:
        """Causal Yang-Zhang daily volatility at each anchor row (float64, NaN if unknown)."""
        prices = self._require_prices()
        ai = self.anchors["asset_idx"].to_numpy(dtype=np.int64)
        si = self.anchors["session_idx"].to_numpy(dtype=np.int64)
        out = np.full(len(ai), np.nan, dtype=np.float64)
        ok = (ai >= 0) & (ai < prices.data.shape[0]) & (si >= 0) & (si < prices.data.shape[1])
        if not ok.any():
            return out
        uniq, pos = np.unique(ai[ok], return_inverse=True)
        vol = risk.yang_zhang_volatility(prices, window=window, min_periods=min_periods, asset_rows=uniq)
        out[ok] = vol[pos, si[ok]]
        return out

    def causal_train_mask(
        self,
        *,
        horizon: int,
        train_end: date | str,
        embargo_sessions: int = 5,
    ) -> np.ndarray:
        """Rows whose ``H``-session labels end ``embargo_sessions`` before ``train_end``.

        Uses the view's trading calendar; see
        :func:`research_datasets.splits.causal_train_mask`.
        """
        end_d = self._check_as_of(train_end, "train_end")
        if end_d > self.fit_end:
            warnings.warn(
                f"train_end ({end_d}) is after the view fit_end ({self.fit_end}); "
                "Tier-2 scaling was fitted on an earlier window.",
                UserWarning,
                stacklevel=2,
            )
        return causal_train_mask(
            self.anchors,
            self.y,
            horizon=horizon,
            train_end=end_d,
            embargo_sessions=embargo_sessions,
            calendar=self._sessions or None,
        )

    def staggered_folds(self, *, horizon: int, rows: np.ndarray | Sequence[int] | None = None) -> list[np.ndarray]:
        """Row indices of staggered folds whose ``H``-session labels never overlap.

        Folds step over the sampled signal sessions ``ceil(H / step)`` apart, where
        ``step`` is the median sampling step in sessions (5 for weekly anchors), and
        strict mode drops a member that starts fewer than ``H`` sessions after the
        previous one. ``rows`` (a boolean mask or row indices) restricts the rows used.
        """
        if isinstance(horizon, bool) or not isinstance(horizon, (int, np.integer)):
            raise TypeError("horizon must be a positive integer")
        if int(horizon) < 1:
            raise ValueError("horizon must be a positive integer")
        si = self.anchors["session_idx"].to_numpy(dtype=np.int64)
        if rows is None:
            chosen = np.arange(len(si), dtype=np.int64)
        else:
            arr = np.asarray(rows)
            chosen = np.flatnonzero(arr) if arr.dtype == bool else arr.astype(np.int64).reshape(-1)
        steps = np.diff(np.unique(si))
        step = max(1, int(np.median(steps))) if len(steps) else 1
        sessions = np.unique(si[chosen])
        folds = staggered_non_overlapping_folds(
            sessions.tolist(),
            horizon_weeks=max(1, math.ceil(int(horizon) / step)),
            horizon_sessions=int(horizon),
            calendar=self._sessions,
        )
        return [chosen[np.isin(si[chosen], sessions[fold])] for fold in folds]

    def label_uniqueness_weights(
        self,
        *,
        horizon: int,
        train_end: date | str | None = None,
        embargo_sessions: int = 5,
        rows: np.ndarray | Sequence[int] | None = None,
    ) -> np.ndarray:
        """Average uniqueness weights of the view's rows for horizon ``H``.

        With ``train_end`` only ``causal_train_mask(horizon=H, train_end=train_end,
        embargo_sessions=...)`` rows count (the same leakage guard and ``fit_end`` warning
        apply) and every other row gets 0, so the weights of a walk-forward fit never read
        label validity known only after ``train_end``. ``rows`` (a boolean mask or row
        indices) restricts the rows further. Without either, every eligible view row counts.
        """
        mask: np.ndarray | None = None
        if train_end is not None:
            mask = self.causal_train_mask(
                horizon=horizon,
                train_end=train_end,
                embargo_sessions=embargo_sessions,
            )
        if rows is not None:
            chosen = _rows_mask(rows, len(self.anchors))
            mask = chosen if mask is None else (mask & chosen)
        return label_uniqueness_weights(self.anchors, self.y, horizon=horizon, rows=mask)


def _fit_feature_slice(
    loaded: _LoadedTrainingBundle,
    n_cut: int,
    n_fit: int,
) -> tuple[dict[str, np.ndarray], dict[str, float], dict[str, float]]:
    fit_valid = loaded.in_universe[:n_fit] & (~loaded.is_benchmark[:n_fit])
    # Tier-2 split-aware scaling strictly fitted on <= fit_end;
    # Tier-1 A1/A2, binary, and causal macro columns are zero-copy contiguous views!
    x_out_cols: dict[str, np.ndarray] = {col: loaded.x_cols_np[col][:n_cut] for col in loaded.x_tier1_cols}
    sparse_scales: dict[str, float] = {}
    n_total = len(loaded.sig_ordinals)
    for col in loaded.col_types.get("tier2_c_sparse", ()):
        if col not in x_out_cols:
            continue
        csr = loaded.sparse_csr.get(col)
        if csr is not None:
            cache_k = (col, n_fit)
            cached_sp = loaded.sparse_fit_cache.get(cache_k)
            if cached_sp is not None:
                scale, full_scaled = cached_sp
                sparse_scales[col] = scale
                x_out_cols[col] = full_scaled[:n_cut]
                continue
            nz_idx, abs_nz, sign_nz, nz_fit_ok = csr
            k_fit = int(np.searchsorted(nz_idx, n_fit, side="left"))
            if k_fit > 0:
                fit_abs = abs_nz[:k_fit][nz_fit_ok[:k_fit]]
                if len(fit_abs) > 8192:
                    stride = len(fit_abs) // 8192
                    scale = float(np.median(fit_abs[::stride]))
                elif len(fit_abs) > 0:
                    scale = float(np.median(fit_abs))
                else:
                    scale = 1.0
            else:
                scale = 1.0
            if not math.isfinite(scale) or scale <= 1e-8:
                scale = 1.0
            sparse_scales[col] = scale
            inv_s = np.float32(1.0 / scale)
            full_scaled = np.zeros(n_total, dtype=np.float32)
            if _is_sec_semantic_feature(col):
                full_scaled[~np.isfinite(loaded.x_cols_np[col])] = np.nan
            if len(nz_idx) > 0:
                buf = abs_nz * inv_s
                np.log1p(buf, out=buf)
                buf *= sign_nz
                buf *= np.float32(0.25)
                np.tanh(buf, out=buf)
                buf *= np.float32(4.0)
                full_scaled[nz_idx] = buf
            if len(loaded.sparse_fit_cache) > 512:
                loaded.sparse_fit_cache.clear()
            loaded.sparse_fit_cache[cache_k] = (scale, full_scaled)
            x_out_cols[col] = full_scaled[:n_cut]
        else:
            vals = loaded.x_cols_np[col][:n_cut]
            fit_v = vals[:n_fit][fit_valid]
            nz = np.abs(fit_v[np.isfinite(fit_v) & (fit_v != 0.0)])
            scale = float(np.median(nz)) if len(nz) > 0 else 1.0
            if not math.isfinite(scale) or scale <= 1e-8:
                scale = 1.0
            sparse_scales[col] = scale
            fin = np.isfinite(vals)
            scaled = np.full(
                n_cut,
                np.nan if _is_sec_semantic_feature(col) else 0.0,
                dtype=np.float32,
            )
            if fin.any():
                vf = vals[fin]
                inv_s = np.float32(1.0 / scale)
                scaled[fin] = np.float32(4.0) * np.tanh((np.sign(vf) * np.log1p(np.abs(vf) * inv_s)) * np.float32(0.25))
            x_out_cols[col] = scaled

    binary_rates: dict[str, float] = {}
    for col in loaded.col_types.get("tier2_c_binary", ()):
        if col not in x_out_cols:
            continue
        pref = loaded.binary_prefix.get(col)
        if pref is not None:
            pos_csum, fin_csum = pref
            denom = int(fin_csum[n_fit])
            binary_rates[col] = float(pos_csum[n_fit]) / denom if denom > 0 else 0.0
        else:
            vals = loaded.x_cols_np[col][:n_cut]
            fit_v = vals[:n_fit][fit_valid]
            fin_fit = fit_v[np.isfinite(fit_v)]
            binary_rates[col] = float(np.mean(fin_fit > 0.5)) if len(fin_fit) else 0.0
    return x_out_cols, sparse_scales, binary_rates


def _mature_label_slice(
    loaded: _LoadedTrainingBundle, n_cut: int, max_s_idx: int, as_of_ord: int, residual_list: tuple[int, ...]
) -> pd.DataFrame:
    si_cut = loaded.session_idx[:n_cut]
    # Per-horizon label maturity masking: exit_session_H <= as_of AND session_idx + H <= max_s_idx
    y_out_cols: dict[str, np.ndarray] = {col: loaded.labels_cols_np[col][:n_cut] for col in loaded.labels_cols_order}
    for h_r in residual_list:
        fwd_cols, trail_cols = residual_label_columns(h_r)
        for col in (*fwd_cols, *trail_cols):
            y_out_cols[col] = loaded.derived_labels_np[col][:n_cut]
    for h in loaded.horizons:
        h_i = int(h)
        exit_ords = loaded.label_exit_ords[h_i][:n_cut]
        mature = (si_cut + h_i) <= max_s_idx
        has_exit = exit_ords > 0
        mature = mature & (~has_exit | (exit_ords <= as_of_ord))
        if not np.all(mature):
            immature = ~mature
            tr_col = f"trainable_{h_i}d"
            if tr_col in y_out_cols:
                tr_arr = y_out_cols[tr_col].copy()
                tr_arr[immature] = False
                y_out_cols[tr_col] = tr_arr
            for target_col in (
                f"h{h_i}_asset_return",
                f"h{h_i}_benchmark_return",
                f"forward_excess_return_{h_i}d",
                f"h{h_i}_beta_adj_return",
                f"h{h_i}_ir_return",
                f"h{h_i}_gauss_rank",
                f"h{h_i}_fwd_rvol",
                f"h{h_i}_fwd_max_dd",
                f"h{h_i}_fwd_rel_dvol",
                *(f"h{h_i}_{suffix}" for suffix in RESIDUAL_FORWARD_SUFFIXES),
            ):
                if target_col in y_out_cols:
                    col_arr = y_out_cols[target_col].copy()
                    col_arr[immature] = np.nan
                    y_out_cols[target_col] = col_arr
    return pd.DataFrame(y_out_cols, copy=False)


def _store_slice(
    loaded: _LoadedTrainingBundle,
    max_s_idx: int,
    fit_s_idx: int,
    include_stores: bool,
) -> tuple[PriceStore | None, MacroStore | None, dict[str, tuple[float, float]]]:
    # Zero-copy cutoff-truncated PriceStore & MacroStore views + <= fit_end seq stats
    p_cut: PriceStore | None = None
    m_cut: MacroStore | None = None
    seq_stats: dict[str, tuple[float, float]] = {}
    if include_stores:
        s_stop = max(0, max_s_idx + 1)
        p_cut = PriceStore(
            loaded.price_store.data[:, :s_stop, :],
            assets=loaded.price_store.assets,
            sessions=loaded.price_store.sessions[:s_stop],
            benchmark_idx=loaded.price_store.benchmark_idx,
            channels=loaded.price_store.channels,
        )
        m_stop = min(s_stop, loaded.macro_store.data.shape[0])
        m_cut = MacroStore(
            loaded.macro_store.data[:m_stop, :],
            columns=loaded.macro_store.columns,
            sessions=loaded.macro_store.sessions[:m_stop],
            time_policy=loaded.macro_store.time_policy,
            next_session=(
                loaded.macro_store.sessions[m_stop]
                if m_stop < len(loaded.macro_store.sessions)
                else loaded.macro_store.next_session
            ),
        )
        f_stop = max(0, min(fit_s_idx + 1, p_cut.data.shape[1]))
        if f_stop > 0 and loaded.seq_prefix:
            for cname in SEQ_PRICE_CHANNELS:
                seq_pref = loaded.seq_prefix.get(cname)
                if seq_pref is not None:
                    cnt_c, s1_c, s2_c = seq_pref
                    cnt = float(cnt_c[f_stop])
                    if cnt > 0.0:
                        mu = float(s1_c[f_stop]) / cnt
                        var = max(0.0, float(s2_c[f_stop]) / cnt - mu * mu)
                        sd = math.sqrt(var)
                        seq_stats[cname] = (mu, sd if sd > 1e-6 else 1.0)
                    else:
                        seq_stats[cname] = (0.0, 1.0)
                else:
                    seq_stats[cname] = (0.0, 1.0)
        elif f_stop > 0:
            a_step = max(1, p_cut.data.shape[0] // 512)
            s_step = max(1, f_stop // 512)
            inv_ch = p_cut._channel_pos["bar_invalid"]
            inv_sub = p_cut.data[::a_step, :f_stop:s_step, inv_ch]
            good_mask = (~np.isfinite(inv_sub)) | (inv_sub <= 0.5)
            for cname in SEQ_PRICE_CHANNELS:
                ch_i = p_cut._channel_pos[cname]
                vals = p_cut.data[::a_step, :f_stop:s_step, ch_i]
                ok = good_mask & np.isfinite(vals)
                if ok.any():
                    sub = vals[ok].astype(np.float64)
                    mu = float(np.mean(sub))
                    sd = float(np.std(sub))
                    seq_stats[cname] = (mu, sd if sd > 1e-6 else 1.0)
                else:
                    seq_stats[cname] = (0.0, 1.0)
    return p_cut, m_cut, seq_stats


def slice_training_view(
    loaded: _LoadedTrainingBundle,
    *,
    as_of: str | date | None = None,
    fit_end: str | date | None = None,
    pad_to: int = DEFAULT_PAD_TO,
    include_stores: bool = True,
    exclude_macro_from_X: bool = True,
    residual_horizons: Sequence[int] | None = None,
) -> TrainingView:
    """Execute Tier-2 causal slicing & <= fit_end fitting purely in RAM (< 50 ms).

    ``residual_horizons`` (opt-in) adds the residual labels of
    :func:`research_datasets.labels.attach_residual_labels` for those horizons to ``y``:
    computed once per loaded bundle and masked by label maturity like the other forward
    labels. Without it ``y`` is unchanged.
    """
    residual_list: tuple[int, ...] = ()
    if residual_horizons is not None:
        residual_list = _ensure_residual_labels(loaded, residual_horizons)
    max_sess_d = loaded.price_store.sessions[-1] if loaded.price_store.sessions else date(1970, 1, 1)
    as_of_d = clocks.day(as_of) if as_of is not None else max_sess_d
    fit_end_d = clocks.day(fit_end) if fit_end is not None else as_of_d
    if fit_end_d > as_of_d:
        raise ValueError(f"LEAKAGE_GUARD: fit_end ({fit_end_d}) cannot exceed as_of ({as_of_d})")

    as_of_ord = as_of_d.toordinal()
    fit_end_ord = fit_end_d.toordinal()

    # 1. Hard <= as_of O(1) contiguous prefix cutoff (bundle is sorted by signal_session)
    n_cut = int(np.searchsorted(loaded.sig_ordinals, as_of_ord, side="right"))
    n_fit = int(np.searchsorted(loaded.sig_ordinals, fit_end_ord, side="right"))
    max_s_idx = int(np.searchsorted(loaded.session_ordinals, as_of_ord, side="right")) - 1
    fit_s_idx = int(np.searchsorted(loaded.session_ordinals, fit_end_ord, side="right")) - 1

    anc_cut = loaded.anchors_df.iloc[:n_cut]
    ind_cut = loaded.ind_ff12[:n_cut]
    x_out_cols, sparse_scales, binary_rates = _fit_feature_slice(loaded, n_cut, n_fit)
    y_cut = _mature_label_slice(loaded, n_cut, max_s_idx, as_of_ord, residual_list)
    p_cut, m_cut, seq_stats = _store_slice(loaded, max_s_idx, fit_s_idx, include_stores)

    macro_col_set = set(loaded.col_types.get("tier2_d_macro", ()))
    macro_cols_order = tuple(col for col in loaded.x_tier1_cols if col in macro_col_set)
    macro_cols_np: dict[str, np.ndarray] = {col: x_out_cols[col] for col in macro_cols_order}
    macro_x_frame = pd.DataFrame(macro_cols_np, copy=False)

    s_stop_m = min(max(0, max_s_idx + 1), loaded.macro_store.data.shape[0])
    macro_state_cols: dict[str, np.ndarray] = {}
    for col in loaded.macro_store.columns:
        cz_vec = loaded.macro_causal_z.get(col)
        if cz_vec is not None:
            macro_state_cols[col] = cz_vec[:s_stop_m]
    macro_state_frame = pd.DataFrame(
        macro_state_cols,
        index=pd.Index(loaded.macro_store.sessions[:s_stop_m], name="session"),
        copy=False,
    )

    if exclude_macro_from_X:
        cs_cols_order = tuple(col for col in loaded.x_tier1_cols if col not in macro_col_set)
        cs_cols_np = {col: x_out_cols[col] for col in cs_cols_order}
    else:
        cs_cols_order = loaded.x_tier1_cols
        cs_cols_np = x_out_cols

    x_frame = pd.DataFrame(cs_cols_np, copy=False)
    transform_state = {
        "as_of": as_of_d.isoformat(),
        "fit_end": fit_end_d.isoformat(),
        "sparse_scales": sparse_scales,
        "binary_rates": binary_rates,
        "seq_stats": seq_stats,
        "max_session_idx": max_s_idx,
        "fit_session_idx": fit_s_idx,
        "exclude_macro_from_X": bool(exclude_macro_from_X),
        "feature_semantics_version": loaded.feature_semantics_version,
        "sec_semantics": ("preserved" if loaded.feature_semantics_version >= 2 else "unknown_provenance"),
    }
    if residual_list:
        res_meta = loaded.derived_label_meta.get("residual_labels", {})
        per_h_meta = {str(h): dict(res_meta.get("per_horizon", {}).get(str(h), {})) for h in residual_list}
        transform_state["residual_labels"] = {
            **{k: v for k, v in res_meta.items() if k != "per_horizon"},
            "horizons": list(residual_list),
            "per_horizon": per_h_meta,
            "weights": _weight_basis(per_h_meta),
            **{
                key: int(sum(int(v.get(key, 0)) for v in per_h_meta.values()))
                for key in (
                    "sessions_skipped",
                    "sector_fallback_rows",
                    "mcap_invalid_rows",
                )
            },
        }
    return TrainingView(
        dataset_id=loaded.dataset_id,
        bundle_id=loaded.bundle_id,
        as_of=as_of_d,
        fit_end=fit_end_d,
        pad_to=int(pad_to),
        anchors=anc_cut,
        X=x_frame,
        y=y_cut,
        ind_ff12=ind_cut,
        horizons=loaded.horizons,
        column_types=loaded.col_types,
        transform_state=transform_state,
        price_store=p_cut,
        macro_store=m_cut,
        macro_X=macro_x_frame,
        macro_state=macro_state_frame,
        _x_cols_np=cs_cols_np,
        _x_cols_order=cs_cols_order,
        _macro_cols_np=macro_cols_np,
        _macro_cols_order=macro_cols_order,
        _source_bundle=loaded,
        _sessions=tuple(loaded.price_store.sessions[: max(0, max_s_idx + 1)]),
    )
