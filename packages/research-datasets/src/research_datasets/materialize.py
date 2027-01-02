"""Declarative YAML recipe validation, incremental per-group cache, and audit gates."""

from __future__ import annotations

import ctypes
import gc
import hashlib
import json
import re
import sys
import time
from collections.abc import Callable, Mapping, Sequence
from contextlib import suppress
from dataclasses import dataclass, field
from datetime import date
from functools import partial
from importlib import resources
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd
import pyarrow as pa
import pyarrow.parquet as pq
import yaml

from . import candidates as _candidates
from . import clocks, issuer_pool
from . import fundamentals_derived as _fund
from . import labels as _labels
from . import valuation as _valuation
from .cells import object_cells
from .client import DatasetError
from .constants import DEFAULT_HORIZONS, KEYS, MCAP_BOUND_USD, MIN_PLAUSIBLE_MARKET_CAP_USD
from .extra_features import risk_free_daily as _risk_free_daily
from .feature_groups import (
    DERIVED_GROUPS,
    FEATURE_GROUPS,
    MCAP_GROUPS,
    GroupBuildContext,
    ensure_builtin_groups_loaded,
    group_columns,
)
from .panels import _return_inputs, _series
from .stores import (
    Anchors,
    EventStore,
    FundStore,
    PriceStore,
    Stores,
    build_event_store,
    build_fund_store,
    build_macro_store,
    build_price_store,
    compute_anchor_order_sha256,
)

EXCLUDED_FEATURE_TOKENS: tuple[str, ...] = (
    "size_usd",
    "size_basis",
    "rank_size",
    "rank_adv",
    "adv_usd",
    "issuer_key",
    "shares_basis",
    "band_state",
    "turnover",
    "no_cik",
    "has_cik",
    "size_imputed",
)

POINTER_COLUMNS: frozenset[str] = frozenset(
    {
        "row_id",
        "asset_idx",
        "session_idx",
        "fund_snap_id",
        "event_start_cursor",
        "event_end_cursor",
    }
)

INDICATOR_PATTERN = re.compile(
    r"(_missing|_is_missing|_was_missing|_isna|_isnull|_imputed|_indicator|_status"
    r"|_coverage|_coverage_basis|_observed)$|^(missing|isna|isnull)_"
)

FORBIDDEN_LEAKAGE_RE = re.compile(
    r"(?:^|_)(?:future|fwd|next|lead|post_event)_[a-z0-9_]*|"
    r"^(?:target_return|label_return|realized_return|y_true|future_return|forward_return)$|"
    r"^reaction_(?:1d|3d)(?:_return)?$|"
    r"^label_[a-z0-9_]+$",
    re.IGNORECASE,
)


def _load_default_recipe_yaml() -> str:
    return resources.files("research_datasets").joinpath("default_training_recipe.yaml").read_text(encoding="utf-8")


DEFAULT_TRAINING_RECIPE_YAML: str = _load_default_recipe_yaml()


def audit_features(columns: Sequence[str], frame: pd.DataFrame | None = None) -> pd.DataFrame:
    """Reject universe-ranking tokens, leakage names, indicators, and cursor pointers from X."""
    hits: list[dict[str, str]] = []
    for col in columns:
        name = str(col)
        delim = f"_{name.lower()}_"
        for tok in EXCLUDED_FEATURE_TOKENS:
            if f"_{tok.lower()}_" in delim or (tok == "turnover" and tok in name.lower()):
                hits.append({"feature": name, "rule": "excluded_universe_field", "match": tok})
        if name in POINTER_COLUMNS or name.endswith(("_idx", "_snap_id", "_cursor")) or name == "row_id":
            hits.append({"feature": name, "rule": "pointer_column", "match": name})
        if INDICATOR_PATTERN.search(name):
            hits.append({"feature": name, "rule": "missing_indicator", "match": name})
        if FORBIDDEN_LEAKAGE_RE.match(name):
            hits.append({"feature": name, "rule": "forbidden_leakage_name", "match": name})
    del frame
    return pd.DataFrame(hits, columns=["feature", "rule", "match"])


def _check_identifier_token(token: str, path: str) -> None:
    if not token:
        return
    if FORBIDDEN_LEAKAGE_RE.match(token) or INDICATOR_PATTERN.search(token):
        raise ValueError(f"RECIPE_FORBIDDEN_LEAKAGE_COLUMN: {path} references forbidden identifier {token!r}")
    delim = f"_{token.lower()}_"
    for bad in EXCLUDED_FEATURE_TOKENS:
        if f"_{bad.lower()}_" in delim or (bad == "turnover" and bad in token.lower()):
            raise ValueError(f"RECIPE_FORBIDDEN_LEAKAGE_COLUMN: {path} references excluded field {token!r}")
    if token in POINTER_COLUMNS or token.endswith(("_idx", "_snap_id", "_cursor")) or token == "row_id":
        raise ValueError(f"RECIPE_FORBIDDEN_LEAKAGE_COLUMN: {path} references pointer column {token!r}")


def _scan_recipe_tokens(value: Any, path: str) -> None:
    if isinstance(value, str):
        for tok in re.split(r"[\s,;/]+", value.strip()):
            _check_identifier_token(tok, path)
        return
    if isinstance(value, list):
        for idx, item in enumerate(value):
            _scan_recipe_tokens(item, f"{path}[{idx}]")
        return
    if isinstance(value, Mapping):
        for k, v in value.items():
            if not isinstance(k, str) or not k.strip():
                raise ValueError(f"RECIPE_INVALID_KEY: empty key at {path}")
            _check_identifier_token(k.strip(), f"{path}.{k}")
            _scan_recipe_tokens(v, f"{path}.{k}")


# Recipe `sec_clock`. `acceptance` (the default, as before 2.10) lets feature builders time an SEC filing family's rows
# by their raw `accepted_at`; `public` reads those families on the filing's public instant (contract research-clock-v1,
# `clocks.sec_public_instants`), so a filing accepted the evening before an EDGAR-closed NYSE session (Columbus Day,
# Veterans Day) is not read one session early.
SEC_CLOCKS = ("acceptance", "public")
# The frozen families whose rows are SEC filings timed by `accepted_at`; all but extraction_facts carry `filing_date`.
SEC_FILING_FAMILIES = frozenset(
    {"release_documents", "extraction_facts", "sec_item1_embeddings", "sec_8k_events", "sec_filing_diffs"}
)


class PublicSecFilings:
    """A dataset version whose SEC filing families hold each row's public instant in `accepted_at`.

    `accepted_at` becomes max(acceptance, 06:00 New York on `filing_date`), written as New York wall time with its
    offset (empty when unknown); a family without `filing_date` infers it from the acceptance by EDGAR's general rule.
    It applies to `family(name)` and to a reader named after the family (`extraction_facts()`); everything else is the
    wrapped version's.
    """

    def __init__(self, version: Any) -> None:
        self._version = version

    def __reduce__(self) -> tuple[Any, ...]:
        return PublicSecFilings, (self._version,)

    def __getattr__(self, name: str) -> Any:
        value = getattr(self._version, name)
        if name in SEC_FILING_FAMILIES and callable(value):
            return partial(self._public, name, value)
        return value

    def family(self, name: str, *args: Any, **kwargs: Any) -> Any:
        if name not in SEC_FILING_FAMILIES:
            return self._version.family(name, *args, **kwargs)
        return self._public(name, partial(self._version.family, name), *args, **kwargs)

    def _public(self, name: str, read: Callable[..., Any], *args: Any, **kwargs: Any) -> Any:
        columns = kwargs.get("columns")
        if columns is not None and "accepted_at" not in columns:
            return read(*args, **kwargs)
        added = columns is not None and "filing_date" not in columns and name != "extraction_facts"
        if added and columns is not None:
            kwargs["columns"] = [*list(columns), "filing_date"]
        frame = read(*args, **kwargs)
        if not isinstance(frame, pd.DataFrame) or "accepted_at" not in frame.columns:
            return frame
        filed = object_cells(frame["filing_date"]) if "filing_date" in frame.columns else None
        public = clocks.sec_public_instants(object_cells(frame["accepted_at"]), filed)
        frame = frame.drop(columns="filing_date") if added else frame.copy()
        frame["accepted_at"] = clocks.new_york_text(public)
        return frame


def recipe_sec_clock(recipe: Mapping[str, Any]) -> str:
    """The recipe's `sec_clock` (`acceptance` when absent); anything else is `RECIPE_INVALID_SEC_CLOCK`."""
    value = recipe.get("sec_clock", "acceptance")
    if value not in SEC_CLOCKS:
        raise ValueError(f"RECIPE_INVALID_SEC_CLOCK: sec_clock must be one of {', '.join(SEC_CLOCKS)}")
    return str(value)


def sec_clock_version(version: Any, recipe: Mapping[str, Any]) -> Any:
    """The version as the recipe's `sec_clock` reads it."""
    return PublicSecFilings(version) if recipe_sec_clock(recipe) == "public" else version


def _check_recipe_groups(groups: dict[Any, Any]) -> None:
    """Every group config of a recipe is a mapping with a bool enabled and valid windows, and one is enabled."""
    enabled_any = False
    for gname, gcfg in groups.items():
        if not isinstance(gcfg, dict):
            raise ValueError(  # noqa: TRY004
                f"RECIPE_INVALID_GROUP_CONFIG: {gname!r} must be a mapping"
            )
        if "enabled" in gcfg and not isinstance(gcfg["enabled"], bool):
            raise ValueError(f"RECIPE_INVALID_GROUP_CONFIG: {gname!r}.enabled must be bool")
        if "windows" in gcfg:
            wins = gcfg["windows"]
            if (
                not isinstance(wins, list)
                or not wins
                or any(isinstance(w, bool) or not isinstance(w, int) or w <= 0 or w > 2520 for w in wins)
            ):
                raise ValueError(f"RECIPE_INVALID_WINDOW: {gname!r}.windows must be ints in [1, 2520]")
        if gcfg.get("enabled", True):
            enabled_any = True
    if not enabled_any:
        raise ValueError("RECIPE_NO_ENABLED_GROUPS: at least one feature group must be enabled")


def validate_recipe(
    recipe_yaml: str | Mapping[str, Any] | None,
) -> tuple[dict[str, Any], str, str]:
    """Parse, normalize, and strictly validate a YAML training recipe."""
    ensure_builtin_groups_loaded()
    if recipe_yaml is None:
        raw_text = DEFAULT_TRAINING_RECIPE_YAML
    elif isinstance(recipe_yaml, Mapping):
        raw_text = yaml.safe_dump(dict(recipe_yaml), sort_keys=False)
    elif isinstance(recipe_yaml, str):
        raw_text = recipe_yaml.replace("\r\n", "\n").strip("\n") + "\n"
        if not raw_text.strip():
            raw_text = DEFAULT_TRAINING_RECIPE_YAML
    else:
        raise TypeError("recipe_yaml must be a YAML string, mapping, or None")

    try:
        parsed = yaml.safe_load(raw_text)
    except yaml.YAMLError as err:
        raise ValueError(f"RECIPE_YAML_SYNTAX_ERROR: {err}") from err
    if not isinstance(parsed, dict):
        raise ValueError(  # noqa: TRY004
            "RECIPE_INVALID_ROOT: recipe root must be a mapping"
        )
    schema_version = parsed.get("schema_version")
    if isinstance(schema_version, bool) or schema_version != 1:
        raise ValueError("RECIPE_INVALID_SCHEMA_VERSION: schema_version must be 1")

    _scan_recipe_tokens(parsed, "root")
    groups = parsed.get("feature_groups")
    if not isinstance(groups, dict) or not groups:
        raise ValueError("RECIPE_MISSING_FEATURE_GROUPS: non-empty feature_groups required")

    unknown = sorted(set(groups) - set(FEATURE_GROUPS))
    if unknown:
        raise ValueError(f"RECIPE_UNKNOWN_FEATURE_GROUP: {', '.join(unknown)}")

    _check_recipe_groups(groups)

    time_policy = str(parsed.get("time_policy", "public_reconstructed"))
    clocks.policy(time_policy)
    sampling = str(parsed.get("sampling", "weekly"))
    if sampling not in ("daily", "weekly", "monthly"):
        raise ValueError(f"RECIPE_INVALID_SAMPLING: unsupported sampling {sampling!r}")
    recipe_sec_clock(parsed)

    horizons = parsed.get("horizons_trading_days", list(DEFAULT_HORIZONS))
    if (
        not isinstance(horizons, list)
        or not horizons
        or any(isinstance(h, bool) or not isinstance(h, int) or h <= 0 or h > 756 for h in horizons)
    ):
        raise ValueError("RECIPE_INVALID_HORIZONS: horizons_trading_days must be ints in [1, 756]")

    exclude_cols = parsed.get("exclude_columns") or []
    if not isinstance(exclude_cols, list) or any(not isinstance(c, str) for c in exclude_cols):
        raise ValueError("RECIPE_INVALID_EXCLUDE: exclude_columns must be a list of strings")

    bridge_cols = parsed.get("bridge_columns") or []
    if not isinstance(bridge_cols, list) or any(not isinstance(c, str) for c in bridge_cols):
        raise ValueError("RECIPE_INVALID_BRIDGE: bridge_columns must be a list of strings")

    sha = hashlib.sha256(raw_text.encode("utf-8")).hexdigest()
    return parsed, raw_text, sha


@dataclass
class MaterializedDataset:
    """Decoupled stores + anchors + audited pure-numeric feature matrix X + labels y."""

    dataset_id: str
    manifest_sha256: str
    recipe_yaml: str
    recipe_sha256: str
    recipe: dict[str, Any]
    anchors: Anchors
    stores: Stores | None
    X: pd.DataFrame
    y: pd.DataFrame | None
    report: dict[str, Any] = field(default_factory=dict)


def _part_path(parts_dir: Path, group_name: str, op_hash: str) -> Path:
    return parts_dir / f"{group_name}__{op_hash[:16]}.parquet"


def _write_verified_part(
    part_path: Path,
    frame: pd.DataFrame,
    declared_cols: Sequence[str],
    *,
    anchor_order_sha256: str,
    manifest_sha256: str,
    time_policy: str,
    op_hash: str,
) -> None:
    part_path.parent.mkdir(parents=True, exist_ok=True)
    arrays = {col: pa.array(frame[col].to_numpy(dtype=np.float32), type=pa.float32()) for col in declared_cols}
    table = pa.table(arrays)
    existing_meta = dict(table.schema.metadata or {})
    existing_meta.update(
        {
            b"anchor_order_sha256": anchor_order_sha256.encode("utf-8"),
            b"manifest_sha256": manifest_sha256.encode("utf-8"),
            b"time_policy": time_policy.encode("utf-8"),
            b"operator_hash": op_hash.encode("utf-8"),
            b"declared_columns": json.dumps(list(declared_cols)).encode("utf-8"),
        }
    )
    table = table.replace_schema_metadata(existing_meta)
    tmp_path = part_path.with_suffix(".parquet.tmp")
    pq.write_table(table, tmp_path, compression="zstd")
    tmp_path.replace(part_path)


def _read_verified_part(
    part_path: Path,
    *,
    group_name: str,
    expected_rows: int,
    anchor_order_sha256: str,
    manifest_sha256: str,
    time_policy: str,
    op_hash: str,
    kept_columns: Sequence[str],
) -> pd.DataFrame:
    pf = pq.ParquetFile(part_path)
    if pf.metadata.num_rows != expected_rows:
        raise DatasetError(
            "INTEGRITY",
            f"ANCHOR_ORDER_MISMATCH: {group_name} part has {pf.metadata.num_rows} rows != anchors {expected_rows}",
        )
    meta = pf.schema_arrow.metadata or {}
    got_order = meta.get(b"anchor_order_sha256", b"").decode("utf-8")
    if got_order != anchor_order_sha256:
        raise DatasetError(
            "INTEGRITY",
            f"ANCHOR_ORDER_MISMATCH: {group_name} part anchor_order_sha256 {got_order[:12]} "
            f"!= {anchor_order_sha256[:12]}",
        )
    if meta.get(b"manifest_sha256", b"").decode("utf-8") != manifest_sha256:
        raise DatasetError("INTEGRITY", f"{group_name} part manifest_sha256 mismatch")
    if meta.get(b"time_policy", b"").decode("utf-8") != time_policy:
        raise DatasetError("INTEGRITY", f"{group_name} part time_policy mismatch")
    if meta.get(b"operator_hash", b"").decode("utf-8") != op_hash:
        raise DatasetError("INTEGRITY", f"{group_name} part operator_hash mismatch")
    if not kept_columns:
        return pd.DataFrame(index=pd.RangeIndex(expected_rows))
    table = pf.read(columns=list(kept_columns))
    return table.to_pandas()


def _clear_version_cache(version: Any) -> None:
    clear_fn = getattr(version, "clear_cache", None)
    if callable(clear_fn):
        clear_fn()


def _trailing_dvol_21d(
    price_store: PriceStore,
    asset_idxs: np.ndarray,
    sess_idxs: np.ndarray,
) -> np.ndarray:
    """Trailing 21-session mean dollar volume at each ``(asset_idx, session_idx)`` (chunked)."""
    n = len(asset_idxs)
    out = np.full(n, -1.0, dtype=np.float64)
    n_a, n_s = price_store.data.shape[0], price_store.data.shape[1]
    if n == 0 or n_s == 0 or n_a == 0:
        return out
    valid = (asset_idxs >= 0) & (asset_idxs < n_a) & (sess_idxs >= 0) & (sess_idxs < n_s)
    if not valid.any():
        return out
    close_ch = price_store.channel("close_raw")
    vol_ch = price_store.channel("volume_raw")
    inv_ch = price_store.channel("bar_invalid")
    chunk = 256
    for a0 in range(0, n_a, chunk):
        a1 = min(n_a, a0 + chunk)
        in_chunk = valid & (asset_idxs >= a0) & (asset_idxs < a1)
        if not in_chunk.any():
            continue
        m = a1 - a0
        close_r = close_ch[a0:a1].astype(np.float64)
        vol_r = vol_ch[a0:a1].astype(np.float64)
        inv_r = inv_ch[a0:a1].astype(np.float64)
        bad = np.isfinite(inv_r) & (inv_r > 0.5)
        ok = ~bad & np.isfinite(close_r) & (close_r > 0.0) & np.isfinite(vol_r) & (vol_r >= 0.0)
        dv = np.where(ok, close_r * vol_r, 0.0)
        csum = np.zeros((m, n_s + 1), dtype=np.float64)
        ccnt = np.zeros((m, n_s + 1), dtype=np.int32)
        np.cumsum(dv, axis=1, out=csum[:, 1:])
        np.cumsum(ok.astype(np.int32), axis=1, out=ccnt[:, 1:])
        va = asset_idxs[in_chunk] - a0
        vs = sess_idxs[in_chunk]
        lo = np.maximum(0, vs - 20)
        cnt = ccnt[va, vs + 1] - ccnt[va, lo]
        tot = csum[va, vs + 1] - csum[va, lo]
        pos = cnt > 0
        vals = np.full(len(va), -1.0, dtype=np.float64)
        vals[pos] = tot[pos] / cnt[pos]
        out[in_chunk] = vals
    return out


def _anchor_market_caps(
    price_store: PriceStore,
    fund_store: FundStore,
    cal: clocks.Calendar,
    *,
    snap_ids: np.ndarray,
    asset_idxs: np.ndarray,
    sess_idxs: np.ndarray,
    is_bench: np.ndarray,
    adv21_usd: np.ndarray,
) -> np.ndarray:
    n = len(snap_ids)
    # Exact PIT market_cap_usd = raw_close * split_adjusted_shares from FundStore + PriceStore
    mcap_usd = np.full(n, np.nan, dtype=np.float32)
    n_a, n_s = price_store.data.shape[0], price_store.data.shape[1]
    if n > 0 and n_a > 0 and n_s > 0 and len(fund_store.snap_offsets) > 1:
        close_raw_ch = price_store.channel("close_raw")
        close_adj_ch = price_store.channel("close_adj")
        split_ch = price_store.channel("split_index")
        sh_ch_idx = 14  # FUND_CHANNELS.index("shares_outstanding")
        cal_ords = np.array([d.toordinal() for d in cal.days], dtype=np.int32)
        snap_sh = np.full(len(fund_store.snap_epoch_ns), np.nan, dtype=np.float64)
        snap_s_idx = np.full(len(fund_store.snap_epoch_ns), -1, dtype=np.int32)
        for sp_i in range(len(fund_store.snap_epoch_ns)):
            q0 = int(fund_store.snap_offsets[sp_i])
            q1 = int(fund_store.snap_offsets[sp_i + 1])
            if q1 > q0:
                sh_vec = fund_store.quarter_values[q0:q1, sh_ch_idx]
                fin_q = np.flatnonzero(np.isfinite(sh_vec) & (sh_vec > 0.0))
                if len(fin_q):
                    snap_sh[sp_i] = float(sh_vec[int(fin_q[-1])])
                    ep_day = (
                        pd.Timestamp(int(fund_store.snap_epoch_ns[sp_i]), unit="ns", tz="UTC")
                        .tz_convert(clocks.NEW_YORK)
                        .date()
                    )
                    pos_s = int(np.searchsorted(cal_ords, ep_day.toordinal(), side="right")) - 1
                    snap_s_idx[sp_i] = max(0, min(pos_s, n_s - 1)) if len(cal_ords) else -1
        for i in range(n):
            if is_bench[i]:
                continue
            sp_id = int(snap_ids[i])
            a_i = int(asset_idxs[i])
            s_i = int(sess_idxs[i])
            if (
                sp_id < 0
                or sp_id >= len(snap_sh)
                or not np.isfinite(snap_sh[sp_id])
                or a_i < 0
                or a_i >= n_a
                or s_i < 0
                or s_i >= n_s
            ):
                continue
            px_r = float(close_raw_ch[a_i, s_i])
            if not (np.isfinite(px_r) and px_r > 0.0):
                continue
            ref_si = int(snap_s_idx[sp_id])
            split_mult = 1.0
            if 0 <= ref_si < s_i:
                sp_sig = float(split_ch[a_i, s_i])
                sp_ref = float(split_ch[a_i, ref_si])
                if np.isfinite(sp_sig) and np.isfinite(sp_ref) and sp_ref > 0.0:
                    split_mult = sp_sig / sp_ref
                else:
                    adj_sig = float(close_adj_ch[a_i, s_i])
                    adj_ref = float(close_adj_ch[a_i, ref_si])
                    raw_ref = float(close_raw_ch[a_i, ref_si])
                    if (
                        np.isfinite(adj_sig)
                        and np.isfinite(adj_ref)
                        and np.isfinite(raw_ref)
                        and adj_ref > 0.0
                        and raw_ref > 0.0
                    ):
                        cand_m = (adj_sig / px_r) / (adj_ref / raw_ref)
                        if np.isfinite(cand_m) and cand_m > 0.0 and not (0.8 <= cand_m <= 1.25):
                            split_mult = cand_m
            mc_val = snap_sh[sp_id] * split_mult * px_r
            if not MIN_PLAUSIBLE_MARKET_CAP_USD <= mc_val <= MCAP_BOUND_USD:
                continue
            adv = float(adv21_usd[i])
            if mc_val >= 5e10 and np.isfinite(adv) and adv > 0 and mc_val / max(adv, 1e5) > 10_000:
                continue
            mcap_usd[i] = np.float32(mc_val)
    return mcap_usd


def _build_anchors(
    version: Any,
    *,
    symbols: str | Sequence[str] | None,
    start: str | date | None,
    end: str | date | None,
    sampling: str,
    universe: str,
    benchmark: str | None,
    time_policy: str,
    cal: clocks.Calendar,
    assets: Sequence[str],
    price_store: PriceStore,
    fund_store: FundStore,
    event_store: EventStore,
    deduplicate_issuers: bool = True,
    include_final_session: bool = False,
) -> tuple[Anchors, int]:
    cands = _candidates.build_candidates(
        version,
        symbols,
        start=start,
        end=end,
        sampling=sampling,
        universe=universe,
        keep_non_members=False,
        benchmark=benchmark,
        next_session=cal.next_session,
        include_final_session=include_final_session,
    )
    if cands.empty:
        raise ValueError("No candidate rows: no selected security is a member in range")

    asset_list = list(map(str, assets))
    asset_pos = {aid: idx for idx, aid in enumerate(asset_list)}
    day_pos = {d: idx for idx, d in enumerate(cal.days)}
    aids = cands["asset_id"].astype(str).tolist()
    sig_days = [clocks.day(d) for d in cands["signal_session"].tolist()]
    asset_idxs = np.array([asset_pos.get(a, -1) for a in aids], dtype=np.int32)
    sess_idxs = np.array([day_pos.get(d, -1) for d in sig_days], dtype=np.int32)
    ciks_s = _fund.cik_at(version, aids, sig_days).astype(str).tolist()
    is_bench_raw = (
        cands["is_benchmark"].fillna(False).to_numpy(dtype=bool)
        if "is_benchmark" in cands.columns
        else np.zeros(len(cands), dtype=bool)
    )

    dedup_dropped = 0
    dv21 = _trailing_dvol_21d(price_store, asset_idxs, sess_idxs)
    if deduplicate_issuers and len(cands) > 1:
        best_by_key: dict[tuple[date, str], tuple[float, str, int]] = {}
        keep_mask = np.ones(len(cands), dtype=bool)
        for i in range(len(cands)):
            cik = ciks_s[i]
            if not cik or cik == "nan" or is_bench_raw[i]:
                continue
            key = (sig_days[i], cik)
            score = float(dv21[i])
            aid_i = aids[i]
            prev = best_by_key.get(key)
            if prev is None:
                best_by_key[key] = (score, aid_i, i)
            else:
                prev_score, prev_aid, prev_idx = prev
                # Higher 21d dollar volume wins; deterministic asset_id tie-breaker
                if (score > prev_score) or (score == prev_score and aid_i < prev_aid):
                    keep_mask[prev_idx] = False
                    best_by_key[key] = (score, aid_i, i)
                else:
                    keep_mask[i] = False
        dedup_dropped = int((~keep_mask).sum())
        if dedup_dropped > 0:
            cands = cands.loc[keep_mask].reset_index(drop=True)
            keep_list = np.flatnonzero(keep_mask).tolist()
            aids = [aids[i] for i in keep_list]
            sig_days = [sig_days[i] for i in keep_list]
            ciks_s = [ciks_s[i] for i in keep_list]
            asset_idxs = asset_idxs[keep_mask]
            sess_idxs = sess_idxs[keep_mask]
            dv21 = dv21[keep_mask]

    dec_ns = clocks.instants(object_cells(cands["decision_at"]))

    # PIT fund_snap_id & causal event cursors per anchor row
    n = len(cands)
    snap_ids = np.full(n, -1, dtype=np.int32)
    ev_starts = np.zeros(n, dtype=np.int64)
    ev_ends = np.zeros(n, dtype=np.int64)
    offsets = event_store.asset_offsets
    ev_avail = event_store.available_at_ns
    for i in range(n):
        d_ns = int(dec_ns[i])
        if ciks_s[i] and ciks_s[i] != "nan" and d_ns != clocks.NAT:
            snap_ids[i] = fund_store.lookup_snap_id(ciks_s[i], d_ns)
        a_i = int(asset_idxs[i])
        if 0 <= a_i < len(offsets) - 1 and d_ns != clocks.NAT:
            s0 = int(offsets[a_i])
            s1 = int(offsets[a_i + 1])
            ev_starts[i] = s0
            if s1 > s0:
                cnt = int(np.searchsorted(ev_avail[s0:s1], d_ns, side="right"))
                ev_ends[i] = s0 + cnt
            else:
                ev_ends[i] = s0

    entry_vals = cands["entry_session"].tolist() if "entry_session" in cands.columns else [None] * n
    in_uni = (
        cands["in_universe"].fillna(False).to_numpy(dtype=bool)
        if "in_universe" in cands.columns
        else np.ones(n, dtype=bool)
    )
    is_bench = (
        cands["is_benchmark"].fillna(False).to_numpy(dtype=bool)
        if "is_benchmark" in cands.columns
        else np.zeros(n, dtype=bool)
    )
    adv21_usd = np.where((dv21 >= 0.0) & (~is_bench), dv21, np.nan).astype(np.float32)

    mcap_usd = _anchor_market_caps(
        price_store,
        fund_store,
        cal,
        snap_ids=snap_ids,
        asset_idxs=asset_idxs,
        sess_idxs=sess_idxs,
        is_bench=is_bench,
        adv21_usd=adv21_usd,
    )

    df = pd.DataFrame(
        {
            "row_id": np.arange(n, dtype=np.int64),
            "asset_id": pd.Series(aids, dtype=object),
            "signal_session": pd.Series(sig_days, dtype=object),
            "entry_session": pd.Series(entry_vals, dtype=object),
            "decision_at": pd.to_datetime(cands["decision_at"], utc=True).dt.as_unit("ns"),
            "in_universe": in_uni,
            "is_benchmark": is_bench,
            "asset_idx": asset_idxs,
            "session_idx": sess_idxs,
            "fund_snap_id": snap_ids,
            "event_start_cursor": ev_starts,
            "event_end_cursor": ev_ends,
            "market_cap_usd": mcap_usd,
            "adv21_usd": adv21_usd,
        }
    )
    order_sha = compute_anchor_order_sha256(df)
    return (
        Anchors(
            frame=df,
            order_sha256=order_sha,
            assets=tuple(asset_list),
            sessions=tuple(cal.days),
            time_policy=time_policy,
            sampling=sampling,
            benchmark_id=None,
        ),
        dedup_dropped,
    )


def _compute_labels(
    version: Any,
    anchors: Anchors,
    stores: Stores,
    *,
    cal: clocks.Calendar,
    horizons: Sequence[int],
    benchmark: str | None,
    universe: str,
    time_policy: str,
    max_date: date | None = None,
) -> pd.DataFrame:
    af = anchors.frame
    horizon_list, single = _labels.horizons(horizons)
    policy = _labels.terminal_policy(None)
    rule = _candidates.membership_rule("universe_membership" in _candidates.families(version), universe, version)
    bench_id = str(version.resolve(benchmark)[0]) if benchmark else ""
    asset_ids = list(dict.fromkeys(af["asset_id"].astype(str)))
    signal_pos = cal.positions(af["signal_session"])
    n_cal = len(cal)
    first = cal.days[min(int(signal_pos.min()) + 1, n_cal - 1)] if len(signal_pos) else None
    last = cal.days[min(int(signal_pos.max()) + max(horizon_list), n_cal - 1)] if len(signal_pos) else None
    if max_date is not None and last is not None:
        last = min(last, max_date)
    inputs = _return_inputs(
        version,
        [*asset_ids, *([bench_id] if bench_id else [])],
        first,
        last,
    )
    series = _series(
        inputs,
        cal.days,
        list(dict.fromkeys([*asset_ids, *([bench_id] if bench_id else [])])),
    )
    del inputs
    _clear_version_cache(version)
    manifest_cutoff = clocks.day(version.manifest["cutoff_date"])
    eff_cutoff = min(manifest_cutoff, max_date) if max_date is not None else manifest_cutoff
    y_base = _labels.label_frame(
        af[[*KEYS, "decision_at"]],
        series,
        cal,
        horizon_list=horizon_list,
        single=single,
        benchmark_id=bench_id or asset_ids[0],
        cutoff=eff_cutoff,
        policy=policy,
        in_universe=af["in_universe"],
        static=rule is None,
    )
    del series
    _clear_version_cache(version)
    gc.collect()
    pa.default_memory_pool().release_unused()
    rf_arr: np.ndarray | None = None
    if "reference_series" in _candidates.families(version):
        rf_s = _risk_free_daily(version, series="DTB3", time_policy=time_policy).reindex(list(cal.days))
        if rf_s.isna().any():
            rf_alt = _risk_free_daily(version, series="DGS3MO", time_policy=time_policy).reindex(list(cal.days))
            rf_s = rf_s.combine_first(rf_alt)
        rf_arr = rf_s.to_numpy(dtype=np.float64)
    return _labels.attach_risk_adjusted_labels(
        y_base,
        af,
        stores.prices,
        cal=cal,
        horizons=horizon_list,
        rf_daily=rf_arr,
        cutoff_date=eff_cutoff,
        benchmark_idx=stores.prices.benchmark_idx,
    )


def _order_by_dependencies(
    items: Sequence[tuple[str, Any]],
) -> list[tuple[str, Any]]:
    """Keep recipe order, moving a group after the enabled groups it ``depends_on``."""
    names = {name for name, _ in items}
    placed: list[tuple[str, Any]] = []
    done: set[str] = set()
    pending = list(items)
    while pending:
        rest: list[tuple[str, Any]] = []
        for name, cfg in pending:
            deps = [d for d in FEATURE_GROUPS[name].depends_on if d in names and d != name]
            if all(d in done for d in deps):
                placed.append((name, cfg))
                done.add(name)
            else:
                rest.append((name, cfg))
        if len(rest) == len(pending):
            raise ValueError("RECIPE_GROUP_DEPENDENCY_CYCLE: " + ", ".join(name for name, _ in rest))
        pending = rest
    return placed


def _default_cache_root(version: Any, cache_dir: str | Path | None) -> Path:
    if cache_dir is not None:
        return Path(cache_dir)
    client = getattr(version, "_client", None)
    base = getattr(client, "cache_dir", None)
    if base is not None:
        return Path(base)
    return Path.home() / ".cache" / "research-datasets"


def _materialization_bounds(
    version: Any, max_date: str | date | None, next_session: str | date | None, end: str | date | None
) -> tuple[date | None, date | None, str | date | None]:
    max_d = clocks.day(max_date) if max_date is not None else None
    next_d = clocks.day(next_session) if next_session is not None else None
    if next_d is not None and max_d is not None and max_d < clocks.day(version.calendar[-1]):
        raise ValueError("next_session requires the latest frozen calendar, not an earlier max_date")
    eff_end: str | date | None = end
    if max_d is not None:
        eff_end = min(clocks.day(end), max_d) if end is not None else max_d
    return max_d, next_d, eff_end


def _compatible_stores(
    cal: clocks.Calendar,
    all_assets: list[str],
    *,
    max_d: date | None,
    eff_policy: str,
    bench_id: str | None,
    _preloaded_price_store: PriceStore | None,
    _preloaded_macro_store: Any | None,
    _preloaded_fund_store: FundStore | None,
    _preloaded_event_store: EventStore | None,
    _preloaded_anchors: Anchors | None,
) -> tuple[bool, bool, bool, bool, bool]:
    want_bench_idx = all_assets.index(bench_id) if bench_id in all_assets else -1
    use_preloaded_price = (
        _preloaded_price_store is not None
        and max_d is None
        and tuple(_preloaded_price_store.sessions) == tuple(cal.days)
        and list(_preloaded_price_store.assets) == all_assets
        and int(_preloaded_price_store.benchmark_idx) == want_bench_idx
    )
    use_preloaded_macro = (
        _preloaded_macro_store is not None
        and max_d is None
        and tuple(_preloaded_macro_store.sessions) == tuple(cal.days)
        and getattr(_preloaded_macro_store, "next_session", None) == cal.next_session
        and str(getattr(_preloaded_macro_store, "time_policy", "")) == eff_policy
    )
    use_preloaded_fund = _preloaded_fund_store is not None and max_d is None
    use_preloaded_event = _preloaded_event_store is not None and max_d is None
    use_preloaded_anchors = _preloaded_anchors is not None and max_d is None
    return use_preloaded_price, use_preloaded_macro, use_preloaded_fund, use_preloaded_event, use_preloaded_anchors


def _primary_cik_assets(
    version: Any, universe_records: Sequence[Mapping[str, Any]], pstore: PriceStore
) -> dict[str, int]:
    asset_pos = {aid: idx for idx, aid in enumerate(pstore.assets)}
    # Map each CIK to its primary active asset_idx for Event-Time Cross-Binding
    primary_cik_asset: dict[str, int] = {}
    for rec in universe_records:
        cik_raw = str(rec.get("cik") or "").strip()
        cik = cik_raw.zfill(10) if cik_raw.isdigit() else ""
        aid = str(rec.get("asset_id") or "")
        if cik and aid in asset_pos and cik not in primary_cik_asset:
            primary_cik_asset[cik] = asset_pos[aid]
    if "issuer_history" in _candidates.families(version):
        ih_df = version.family("issuer_history")
        if ih_df is not None and not ih_df.empty:
            for rec in ih_df.to_dict("records"):
                if str(rec.get("status") or "") != "verified":
                    continue
                cik_raw = str(rec.get("cik") or "").strip()
                cik = cik_raw.zfill(10) if cik_raw.isdigit() else ""
                aid = str(rec.get("asset_id") or "")
                if cik and aid in asset_pos and cik not in primary_cik_asset:
                    primary_cik_asset[cik] = asset_pos[aid]
        del ih_df
    return primary_cik_asset


def _build_store_components(
    version: Any,
    stores_dir: Path,
    cal: clocks.Calendar,
    *,
    all_assets: list[str],
    bench_id: str | None,
    universe_records: Sequence[Mapping[str, Any]],
    eff_policy: str,
    include_news_events: bool,
    max_d: date | None,
    _preloaded_price_store: PriceStore | None,
    _preloaded_fund_store: FundStore | None,
    _preloaded_event_store: EventStore | None,
    _preloaded_macro_store: Any | None,
    _check_cancel: Callable[[], None],
    _emit: Callable[[str, str, int, int], None],
) -> tuple[PriceStore, FundStore, EventStore, Any]:
    _check_cancel()
    _emit("building_stores", "PriceStore", 1, 5)
    if _preloaded_price_store is not None:
        pstore = _preloaded_price_store
    else:
        pstore = build_price_store(
            version, all_assets, cal.days, benchmark_id=bench_id, max_date=max_d, directory=stores_dir
        )
        # Persist PriceStore immediately and reopen it read-only and memory-mapped, so that
        # the FundStore and EventStore builds do not stack their memory on top of it.
        pstore.save(stores_dir)
        del pstore
        _clear_version_cache(version)
        gc.collect()
        pa.default_memory_pool().release_unused()
        pstore = PriceStore.load(stores_dir, mmap=True)

    primary_cik_asset = _primary_cik_assets(version, universe_records, pstore)
    all_ciks = sorted(primary_cik_asset)

    _check_cancel()
    _emit("building_stores", "FundStore", 2, 5)
    if _preloaded_fund_store is not None:
        fstore = _preloaded_fund_store
    else:
        fstore = build_fund_store(
            version,
            all_ciks,
            time_policy=eff_policy,
            cal=cal,
            price_store=pstore,
            primary_asset_of_cik=primary_cik_asset,
            max_date=max_d,
        )
        fstore.save(stores_dir)
        _clear_version_cache(version)
        gc.collect()
        pa.default_memory_pool().release_unused()

    _check_cancel()
    _emit("building_stores", "EventStore", 3, 5)
    if _preloaded_event_store is not None:
        estore = _preloaded_event_store
    else:
        estore = build_event_store(
            version,
            pstore.assets,
            time_policy=eff_policy,
            cal=cal,
            price_store=pstore,
            include_news=include_news_events,
            max_date=max_d,
        )
        estore.save(stores_dir)
        _clear_version_cache(version)
        gc.collect()
        pa.default_memory_pool().release_unused()

    _check_cancel()
    _emit("building_stores", "MacroStore", 4, 5)
    if _preloaded_macro_store is not None:
        mstore = _preloaded_macro_store
    else:
        mstore = build_macro_store(
            version,
            cal.days,
            time_policy=eff_policy,
            cal=cal,
            price_store=pstore,
            max_date=max_d,
        )
        mstore.save(stores_dir)
        _clear_version_cache(version)
        gc.collect()
        pa.default_memory_pool().release_unused()
    return pstore, fstore, estore, mstore


def _feature_group_plan(
    recipe: Mapping[str, Any], sec_clock: str, parts_dir: Path, exclude_set: set[str]
) -> tuple[
    list[tuple[str, Any, dict[str, Any], list[str], str, Path, list[str]]],
    list[str],
    dict[str, str],
    dict[str, list[str]],
    list[tuple[str, str, list[str]]],
]:
    part_paths: dict[str, str] = {}
    declared_by_group: dict[str, list[str]] = {}
    ordered_groups: list[tuple[str, str, list[str]]] = []

    active_specs: list[tuple[str, Any, dict[str, Any], list[str], str, Path, list[str]]] = []
    all_cols: list[str] = []
    op_hash_by_group: dict[str, str] = {}
    for gname, gcfg in _order_by_dependencies(
        [(g, c) for g, c in recipe["feature_groups"].items() if c.get("enabled", True)]
    ):
        spec = FEATURE_GROUPS[gname]
        merged_params = {
            **spec.default_params,
            **{k: v for k, v in gcfg.items() if k != "enabled"},
        }
        if sec_clock != "acceptance":
            # Builders ignore it; it keeps a part built on the public SEC clock apart from one built on acceptance.
            merged_params["_sec_clock"] = sec_clock
        if spec.depends_on:
            # A dependency's operator hash invalidates this group's cached part too.
            merged_params["_deps"] = {dep: op_hash_by_group.get(dep, "absent") for dep in spec.depends_on}
        declared = list(group_columns(gname, merged_params))
        op_hash = spec.operator_hash(merged_params)
        op_hash_by_group[gname] = op_hash
        p_path = _part_path(parts_dir, gname, op_hash)
        kept = [c for c in declared if c not in exclude_set]
        part_paths[gname] = str(p_path)
        declared_by_group[gname] = declared
        ordered_groups.append((gname, str(p_path), list(kept)))
        active_specs.append((gname, spec, merged_params, declared, op_hash, p_path, kept))
        all_cols.extend(kept)

    # Enforce hard physical barrier: pointer columns & forbidden tokens never enter X
    hits = audit_features(list(all_cols))
    if not hits.empty:
        raise DatasetError("INTEGRITY", f"特征矩阵审计未通过：{hits.to_dict('records')}")
    return active_specs, all_cols, part_paths, declared_by_group, ordered_groups


# The concepts that a group asks fiscal_quarters for.
_QUARTER_CONCEPTS = {
    "earnings_pead_sue": ("eps_diluted", "eps_basic", "revenue"),
    "llm_release_guidance": ("revenue",),
}


def _issuers_ahead(
    version: Any,
    stores: Stores,
    active_specs: Sequence[tuple[str, Any, dict[str, Any], list[str], str, Path, list[str]]],
    eff_policy: str,
) -> issuer_pool.IssuerPool:
    """Processes that derive the statement states the groups still to build will read, while others are built."""
    to_build = {name for name, *_, path, _kept in active_specs if not path.is_file()}
    wanted = to_build & (DERIVED_GROUPS | MCAP_GROUPS | _QUARTER_CONCEPTS.keys())
    if not wanted or "fundamentals" not in _candidates.families(version):
        return issuer_pool.IssuerPool(version, 0)
    used = {stores.anchors.assets[i] for i in np.unique(stores.anchors.frame["asset_idx"].to_numpy())}
    ciks = sorted(
        {
            str(record["cik"]).strip().zfill(10)
            for record in _candidates.records(version.universe)
            if str(record.get("asset_id") or "") in used and str(record.get("cik") or "").strip().isdigit()
        }
    )
    pool = issuer_pool.IssuerPool(version, len(ciks))
    view_sets = [
        tuple(_fund.DEFAULT_VIEWS),
        *(_valuation.STATE_VIEW_SETS if wanted - {"fundamentals_pit", "fundamental_quality"} else ()),
    ]
    ledgers = [concepts for name, concepts in _QUARTER_CONCEPTS.items() if name in to_build]
    pool.derive_ahead(
        ciks,
        _fund.state_cache_directory(version, time_policy=eff_policy),
        [
            *((views, _fund.derive_states_ahead, {"time_policy": eff_policy, "views": views}) for views in view_sets),
            *(
                (
                    _fund.quarter_cache_name(concepts),
                    _fund.derive_quarters_ahead,
                    {"time_policy": eff_policy, "concepts": concepts},
                )
                for concepts in ledgers
            ),
        ],
    )
    return pool


def _materialize_parts(
    version: Any,
    stores: Stores,
    anchors: Anchors,
    *,
    active_specs: list[tuple[str, Any, dict[str, Any], list[str], str, Path, list[str]]],
    all_cols: list[str],
    compute_features: bool,
    return_matrix: bool,
    eff_policy: str,
    bench_id: str | None,
    horizons: tuple[int, ...],
    _emit: Callable[[str, str, int, int], None],
    _check_cancel: Callable[[], None],
) -> tuple[pd.DataFrame, dict[str, Any], list[str], list[str]]:
    ctx: GroupBuildContext | None = None
    cached_groups: list[str] = []
    recomputed_groups: list[str] = []
    n_rows = len(anchors.frame)
    # Allocate monolithic (C, N).T float32 buffer only when callers request in-memory mat.X.
    mat: np.ndarray | None = None
    if compute_features and return_matrix:
        mat = (
            np.empty((len(all_cols), n_rows), dtype=np.float32).T
            if all_cols
            else np.empty((n_rows, 0), dtype=np.float32)
        )
    col_offset = 0
    built_parts: dict[str, tuple[Path, str, list[str]]] = {}

    def _dependency_part(name: str, cols: Sequence[str]) -> pd.DataFrame | None:
        info = built_parts.get(name)
        if info is None:
            return None
        dep_path, dep_hash, dep_declared = info
        return _read_verified_part(
            dep_path,
            group_name=name,
            expected_rows=n_rows,
            anchor_order_sha256=anchors.order_sha256,
            manifest_sha256=str(version.manifest_sha256),
            time_policy=eff_policy,
            op_hash=dep_hash,
            kept_columns=[c for c in cols if c in dep_declared],
        )

    for idx_g, (
        gname,
        spec,
        merged_params,
        declared,
        op_hash,
        p_path,
        kept,
    ) in enumerate(active_specs if compute_features else ()):
        _check_cancel()
        _emit("building_features", gname, idx_g + 1, len(active_specs))
        remaining_groups = {item[0] for item in active_specs[idx_g + 1 :]}
        if p_path.is_file():
            part_df = _read_verified_part(
                p_path,
                group_name=gname,
                expected_rows=n_rows,
                anchor_order_sha256=anchors.order_sha256,
                manifest_sha256=str(version.manifest_sha256),
                time_policy=eff_policy,
                op_hash=op_hash,
                kept_columns=kept if return_matrix else (),
            )
            cached_groups.append(gname)
            built_parts[gname] = (p_path, op_hash, declared)
            if mat is not None:
                for j, c in enumerate(kept):
                    mat[:, col_offset + j] = part_df[c].to_numpy(dtype=np.float32, copy=False)
                col_offset += len(kept)
            del part_df
        else:
            if ctx is None:
                ctx = GroupBuildContext(
                    version=version,
                    stores=stores,
                    time_policy=eff_policy,
                    benchmark_id=bench_id,
                    horizons=horizons,
                )
                ctx.part_reader = _dependency_part
            built = spec.builder(ctx, merged_params)
            missing_cols = [c for c in declared if c not in built.columns]
            if missing_cols:
                raise DatasetError("INTEGRITY", f"{gname} 缺少声明列：{missing_cols}")
            _write_verified_part(
                p_path,
                built,
                declared,
                anchor_order_sha256=anchors.order_sha256,
                manifest_sha256=str(version.manifest_sha256),
                time_policy=eff_policy,
                op_hash=op_hash,
            )
            built_parts[gname] = (p_path, op_hash, declared)
            if mat is not None:
                for j, c in enumerate(kept):
                    mat[:, col_offset + j] = built[c].to_numpy(dtype=np.float32, copy=False)
                col_offset += len(kept)
            recomputed_groups.append(gname)
            del built
            ctx.release_derived_if_unused(remaining_groups)
            _clear_version_cache(version)
            gc.collect()
            pa.default_memory_pool().release_unused()
            if sys.platform.startswith("linux"):
                with suppress(Exception):
                    ctypes.CDLL("libc.so.6").malloc_trim(0)

    if mat is not None and all_cols:
        X = pd.DataFrame(mat, index=anchors.frame.index, columns=all_cols, copy=False)
    else:
        X = pd.DataFrame(index=anchors.frame.index)
    group_reports = dict(ctx.report) if ctx is not None else {}
    del mat, ctx
    gc.collect()
    pa.default_memory_pool().release_unused()
    if sys.platform.startswith("linux"):
        with suppress(Exception):
            ctypes.CDLL("libc.so.6").malloc_trim(0)
    return X, group_reports, cached_groups, recomputed_groups


def _materialize_labels(
    version: Any,
    stores: Stores,
    anchors: Anchors,
    *,
    stores_dir: Path,
    cal: clocks.Calendar,
    horizons: Sequence[int],
    benchmark: str | None,
    universe: str,
    eff_policy: str,
    max_d: date | None,
) -> pd.DataFrame:
    labels_path = stores_dir / f"labels_{'_'.join(map(str, horizons))}.parquet"
    if labels_path.is_file():
        # A computed frame takes its keys from the anchors, and a bundle file records the type they have.
        y_df = pq.read_table(labels_path).to_pandas().astype({key: anchors.frame[key].dtype for key in KEYS})
    else:
        y_df = _compute_labels(
            version,
            anchors,
            stores,
            cal=cal,
            horizons=horizons,
            benchmark=benchmark,
            universe=universe,
            time_policy=eff_policy,
            max_date=max_d,
        )
        cat_cols = [c for c in y_df.columns if isinstance(y_df[c].dtype, pd.CategoricalDtype)]
        if cat_cols:
            y_serializable = y_df.copy()
            for c in cat_cols:
                y_serializable[c] = y_serializable[c].astype(str)
        else:
            y_serializable = y_df
        stores_dir.mkdir(parents=True, exist_ok=True)
        tmp_y = labels_path.with_suffix(".parquet.tmp")
        y_serializable.to_parquet(tmp_y, index=False, engine="pyarrow")
        tmp_y.replace(labels_path)
        if cat_cols:
            del y_serializable
        _clear_version_cache(version)
        gc.collect()
        pa.default_memory_pool().release_unused()
    return y_df


def materialize(
    version: Any,
    recipe_yaml: str | Mapping[str, Any] | None = None,
    *,
    cache_dir: str | Path | None = None,
    symbols: str | Sequence[str] | None = None,
    start: str | date | None = None,
    end: str | date | None = None,
    max_date: str | date | None = None,
    next_session: str | date | None = None,
    include_final_session: bool = False,
    sampling: str | None = None,
    time_policy: str | None = None,
    universe: str = "pit",
    benchmark: str | None = "SPY",
    deduplicate_issuers: bool = True,
    include_news_events: bool = False,
    include_stores: bool = True,
    include_labels: bool = True,
    compute_features: bool = True,
    return_matrix: bool = True,
    on_progress: Callable[[str, str, int, int], None] | None = None,
    cancel_check: Callable[[], bool] | None = None,
    _preloaded_price_store: PriceStore | None = None,
    _preloaded_fund_store: FundStore | None = None,
    _preloaded_event_store: EventStore | None = None,
    _preloaded_macro_store: Any | None = None,
    _preloaded_anchors: Anchors | None = None,
) -> MaterializedDataset:
    """Materialize Stores and features; explicit next_session enables a forecast-only final anchor.

    The caller supplies a confirmed next trading session. No future source rows or labels
    are created, and omitting it preserves historical completed-period sampling.
    """
    t0 = time.perf_counter()

    def _emit(phase: str, step: str, done: int, total: int) -> None:
        if on_progress is not None:
            on_progress(phase, step, done, total)

    def _check_cancel() -> None:
        if cancel_check is not None and cancel_check():
            raise RuntimeError("MATERIALIZE_CANCELLED")

    ensure_builtin_groups_loaded()
    if recipe_yaml is None and hasattr(version, "recipe_yaml"):
        recipe_yaml = version.recipe_yaml()
    recipe, norm_yaml, r_sha = validate_recipe(recipe_yaml)
    sec_clock = recipe_sec_clock(recipe)
    version = sec_clock_version(version, recipe)
    eff_policy = str(time_policy or recipe.get("time_policy", "public_reconstructed"))
    clocks.policy(eff_policy)
    eff_sampling = str(sampling or recipe.get("sampling", "weekly"))
    horizons = tuple(int(h) for h in recipe.get("horizons_trading_days", DEFAULT_HORIZONS))
    max_d, next_d, eff_end = _materialization_bounds(version, max_date, next_session, end)

    universe_records = _candidates.records(version.universe)
    all_assets = list(dict.fromkeys(str(r["asset_id"]) for r in universe_records if r.get("asset_id")))
    bench_ids = version.resolve(benchmark) if benchmark else []
    bench_id = str(bench_ids[0]) if bench_ids else None

    selected_assets = (
        _candidates.default_assets(version.universe, bench_ids)
        if symbols is None or symbols == "all"
        else list(dict.fromkeys(map(str, version.resolve(symbols))))
    )
    anchor_spec = json.dumps(
        {
            "dataset_id": str(version.id),
            "manifest_sha256": str(version.manifest_sha256),
            "symbols": selected_assets if (symbols is not None and symbols != "all") else "default",
            "start": str(start) if start is not None else "",
            "end": str(eff_end) if eff_end is not None else "",
            "max_date": max_d.isoformat() if max_d is not None else "",
            "sampling": eff_sampling,
            "time_policy": eff_policy,
            "universe": universe,
            "benchmark": bench_id or "",
            "deduplicate_issuers": bool(deduplicate_issuers),
            "include_news_events": bool(include_news_events),
            **(
                {"next_session": next_d.isoformat(), "macro_decision_ns": clocks.decision_at(next_d).value}
                if next_d is not None
                else {}
            ),
            **({"include_final_session": True} if include_final_session else {}),
            **({"sec_clock": sec_clock} if sec_clock != "acceptance" else {}),
            **({"anchors_sha256": _preloaded_anchors.order_sha256} if _preloaded_anchors is not None else {}),
        },
        sort_keys=True,
    )
    spec_hash = hashlib.sha256(anchor_spec.encode("utf-8")).hexdigest()[:16]
    mat_root = _default_cache_root(version, cache_dir) / f"mat-{version.id}-{spec_hash}"
    stores_dir = mat_root / "stores"
    parts_dir = mat_root / "parts"

    cal_sessions = [d for d in version.calendar if clocks.day(d) <= max_d] if max_d is not None else version.calendar
    cal = _candidates.calendar(version, cal_sessions, next_session=next_d)
    dedup_dropped = 0
    (use_preloaded_price, use_preloaded_macro, use_preloaded_fund, use_preloaded_event, use_preloaded_anchors) = (
        _compatible_stores(
            cal,
            all_assets,
            max_d=max_d,
            eff_policy=eff_policy,
            bench_id=bench_id,
            _preloaded_price_store=_preloaded_price_store,
            _preloaded_macro_store=_preloaded_macro_store,
            _preloaded_fund_store=_preloaded_fund_store,
            _preloaded_event_store=_preloaded_event_store,
            _preloaded_anchors=_preloaded_anchors,
        )
    )
    if (
        not use_preloaded_price
        and not use_preloaded_macro
        and not use_preloaded_fund
        and not use_preloaded_event
        and not use_preloaded_anchors
        and (stores_dir / "anchors.meta.json").is_file()
        and (stores_dir / "price_store.meta.json").is_file()
    ):
        _emit("building_stores", "cache_hit", 5, 5)
        stores = Stores.load(stores_dir, mmap=True)
        anchors = stores.anchors
    else:
        if use_preloaded_price:
            assert _preloaded_price_store is not None
        pstore, fstore, estore, mstore = _build_store_components(
            version,
            stores_dir,
            cal,
            all_assets=all_assets,
            bench_id=bench_id,
            universe_records=universe_records,
            eff_policy=eff_policy,
            include_news_events=include_news_events,
            max_d=max_d,
            _preloaded_price_store=_preloaded_price_store if use_preloaded_price else None,
            _preloaded_fund_store=_preloaded_fund_store if use_preloaded_fund else None,
            _preloaded_event_store=_preloaded_event_store if use_preloaded_event else None,
            _preloaded_macro_store=_preloaded_macro_store if use_preloaded_macro else None,
            _check_cancel=_check_cancel,
            _emit=_emit,
        )

        _check_cancel()
        _emit("building_stores", "Anchors", 5, 5)
        if use_preloaded_anchors and _preloaded_anchors is not None:
            anchors = _preloaded_anchors
            dedup_dropped = 0
        else:
            anchors, dedup_dropped = _build_anchors(
                version,
                symbols=symbols,
                start=start,
                end=eff_end,
                sampling=eff_sampling,
                universe=universe,
                benchmark=benchmark,
                time_policy=eff_policy,
                cal=cal,
                assets=pstore.assets,
                price_store=pstore,
                fund_store=fstore,
                event_store=estore,
                deduplicate_issuers=deduplicate_issuers,
                include_final_session=include_final_session,
            )
            anchors.benchmark_id = bench_id
        stores = Stores(
            anchors=anchors,
            prices=pstore,
            fundamentals=fstore,
            events=estore,
            macro=mstore,
        )
        if max_d is not None:
            stores.assert_cutoff(max_d)
        if not use_preloaded_price and not use_preloaded_macro and not use_preloaded_anchors:
            # Write anchors last so anchors.meta.json acts as the atomic cache-complete marker.
            anchors.save(stores_dir)
            del pstore, fstore, estore, mstore, anchors, stores
            _clear_version_cache(version)
            gc.collect()
            pa.default_memory_pool().release_unused()
            if sys.platform.startswith("linux"):
                with suppress(Exception):
                    ctypes.CDLL("libc.so.6").malloc_trim(0)
            stores = Stores.load(stores_dir, mmap=True)
            anchors = stores.anchors

    if max_d is not None:
        stores.assert_cutoff(max_d)

    exclude_set = {str(c) for c in (recipe.get("exclude_columns") or ())}
    active_specs, all_cols, part_paths, declared_by_group, ordered_groups = _feature_group_plan(
        recipe,
        sec_clock,
        parts_dir,
        exclude_set,
    )
    with _issuers_ahead(version, stores, active_specs if compute_features else (), eff_policy):
        X, group_reports, cached_groups, recomputed_groups = _materialize_parts(
            version,
            stores,
            anchors,
            active_specs=active_specs,
            all_cols=all_cols,
            compute_features=compute_features,
            return_matrix=return_matrix,
            eff_policy=eff_policy,
            bench_id=bench_id,
            horizons=horizons,
            _check_cancel=_check_cancel,
            _emit=_emit,
        )

    y_df: pd.DataFrame | None = None
    if include_labels and "daily_returns" in _candidates.families(version):
        _check_cancel()
        _emit("building_labels", "forward_returns", 1, 1)
        y_df = _materialize_labels(
            version,
            stores,
            anchors,
            stores_dir=stores_dir,
            cal=cal,
            horizons=horizons,
            benchmark=benchmark,
            universe=universe,
            eff_policy=eff_policy,
            max_d=max_d,
        )

    report = {
        "cache_root": str(mat_root),
        "anchor_order_sha256": anchors.order_sha256,
        "cached_groups": cached_groups,
        "recomputed_groups": recomputed_groups,
        "part_paths": part_paths,
        "ordered_groups": ordered_groups,
        "group_columns": declared_by_group,
        "bridge_columns": list(recipe.get("bridge_columns") or ()),
        "exclude_columns": sorted(exclude_set),
        "max_date": max_d.isoformat() if max_d is not None else None,
        "deduplicate_issuers": bool(deduplicate_issuers),
        "dedup_dropped_rows": dedup_dropped,
        "include_news_events": bool(include_news_events),
        "audit_passed": True,
        "rows": len(anchors.frame),
        "columns": len(all_cols),
        "elapsed_seconds": round(time.perf_counter() - t0, 3),
    }
    if next_d is not None:
        report["next_session"] = next_d.isoformat()
    if group_reports:
        report["group_reports"] = group_reports
    return MaterializedDataset(
        dataset_id=str(version.id),
        manifest_sha256=str(version.manifest_sha256),
        recipe_yaml=norm_yaml,
        recipe_sha256=r_sha,
        recipe=recipe,
        anchors=anchors,
        stores=stores if include_stores else None,
        X=X,
        y=y_df,
        report=report,
    )
