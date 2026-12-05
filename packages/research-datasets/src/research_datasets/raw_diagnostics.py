"""Unranked point-in-time diagnostics and pre-transform missingness, computed only on request.

Nothing here enters a feature matrix, the default anchors, or a server-built training bundle:
every column is computed on read for the anchors a caller passes in (or a ``TrainingView``'s
rows), so requesting it never changes ``X``, labels, anchors, or any default output.

Raw diagnostic columns (``RAW_DIAGNOSTIC_COLUMNS``):

- ``issuer_cik``: point-in-time verified 10-digit issuer CIK (``<NA>`` when unmapped), the
  share-class dedup key that callers disabling issuer dedup can group by.
- ``raw_market_cap_usd``: the anchors' market cap, ``NaN`` outside
  ``[MIN_PLAUSIBLE_MARKET_CAP_USD, MAX_PLAUSIBLE_MARKET_CAP_USD]`` (counted, never raised).
- ``raw_adv21_usd``: the anchors' trailing 21-session mean dollar volume.
- ``raw_ind_ff12``: Fama-French 12 code 0..11, ``NaN`` when unknown (no zero fill).
- ``raw_earn_days_until_next`` and ``earn_next_basis``: days to the next estimated earnings
  date before any scaling, and which source produced it (``finnhub_calendar`` or
  ``prior_year_lag``; missing when neither applies).
- ``raw_veto_nt_90d``: 1 when an NT 10-K/10-Q/20-F (or its amendment) became public within
  the 90 days up to the decision, 0 otherwise, ``NaN`` when not evaluable.
- ``raw_veto_non_reliance_365d``: the same for 8-K Item 4.02 over 365 days (the window logic
  of ``restate_sec_non_reliance_365d``, but without the binary zero fill at load).
- ``raw_fq_restated``: 1 when the most recent fiscal quarter visible at the decision has a
  value in force at the decision (its last revision public by then) that differs from the
  first-reported value, else 0. Only facts public by the decision count: a revision
  published later never changes the flag, and a revision later reverted still counts until
  the revert is public.
- ``raw_ev8k_model_ids_90d``: sorted ``|``-joined distinct ``model_id`` values of the 8-K
  semantic rows public in the 90 days up to the decision (provenance audit, no text).

Consumers must treat ``NaN`` vetoes as unknown, never as a pass.
"""

from __future__ import annotations

import gc
import importlib
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd
import pyarrow.parquet as pq

from . import candidates as _candidates
from . import clocks
from . import fundamentals_derived as _fund
from . import sec_events as _sec_events
from .constants import MCAP_BOUND_USD
from .price_reader import projected_prices as _projected_prices

# The package exports a function named ``industry``; bind the module explicitly.
_industry = importlib.import_module("research_datasets.industry")

RAW_DIAGNOSTIC_COLUMNS: tuple[str, ...] = (
    "issuer_cik",
    "raw_market_cap_usd",
    "raw_adv21_usd",
    "raw_ind_ff12",
    "raw_earn_days_until_next",
    "earn_next_basis",
    "raw_veto_nt_90d",
    "raw_veto_non_reliance_365d",
    "raw_fq_restated",
    "raw_ev8k_model_ids_90d",
)
# Columns a TrainingView can fill from its own bundle without the dataset.
BUNDLE_RAW_DIAGNOSTIC_COLUMNS: tuple[str, ...] = (
    "raw_market_cap_usd",
    "raw_adv21_usd",
    "raw_ind_ff12",
    "raw_earn_days_until_next",
    "raw_veto_non_reliance_365d",
)
MIN_PLAUSIBLE_MARKET_CAP_USD = 1.0e6
# Same upper bound the label and risk helpers use for size weighting.
MAX_PLAUSIBLE_MARKET_CAP_USD = float(MCAP_BOUND_USD)
EARN_NEXT_BASES: tuple[str, ...] = tuple(_sec_events.NEXT_BASES)
NT_EVENT_KINDS: frozenset[str] = frozenset(
    {"late_filing_notice", "late_filing_notice_amendment"}
)
NON_RELIANCE_EVENT_KINDS: frozenset[str] = frozenset({"non_reliance"})
NT_LOOKBACK_DAYS = 90
NON_RELIANCE_LOOKBACK_DAYS = 365
EV8K_LOOKBACK_DAYS = 90
FQ_RESTATEMENT_CONCEPTS: tuple[str, ...] = ("revenue", "net_income", "eps_diluted")
# Packed masks use little bit order along the column axis (np.unpackbits(..., bitorder="little")).
MASK_BITORDER = "little"

_DAY_NS = 86_400_000_000_000
_SEC_SOURCE_ID = 0
_ASSET_BATCH = 256
_FQ_CIK_BATCH = 128
_INVERTED_SOURCES: Mapping[str, str] = {
    "val_sales_to_ev": "val_ev_to_sales",
    "val_ebit_to_ev": "val_ev_to_ebit",
}
_FUND_AGE_EXCLUDED = frozenset({"earn_sue_age_days", "txt_age_days", "fund_age_days"})


def bounded_market_cap(values: Any) -> tuple[np.ndarray, int]:
    """Return ``(float64 market caps with NaN outside the plausible bounds, out-of-bounds count)``."""
    arr = pd.to_numeric(
        pd.Series(np.asarray(values).ravel()), errors="coerce"
    ).to_numpy(dtype=np.float64)
    fin = np.isfinite(arr)
    ok = (
        fin
        & (arr >= MIN_PLAUSIBLE_MARKET_CAP_USD)
        & (arr <= MAX_PLAUSIBLE_MARKET_CAP_USD)
    )
    out = np.where(ok, arr, np.nan)
    return out, int((fin & ~ok).sum())


def sec_kind_window_flag(
    event_store: Any,
    asset_idx: np.ndarray,
    decision_ns: np.ndarray,
    kinds: frozenset[str] | set[str],
    lookback_days: int,
) -> np.ndarray:
    """1.0 when a matching SEC event is public in ``(decision - lookback, decision]``, else 0.0.

    ``NaN`` where the decision instant is invalid. Mirrors the window, source and kind rules of
    ``restate_sec_non_reliance_365d`` so the 365-day 4.02 flag is identical where both exist.
    """
    ai = np.asarray(asset_idx, dtype=np.int64)
    dec = np.asarray(decision_ns, dtype=np.int64)
    n = len(ai)
    out = np.zeros(n, dtype=np.float32)
    out[dec == clocks.NAT] = np.nan
    if n == 0 or len(event_store.available_at_ns) == 0:
        return out
    codes = [i for i, name in enumerate(event_store.kinds) if name in kinds]
    if not codes:
        return out
    code_arr = np.asarray(codes, dtype=np.int32)
    lookback_ns = int(lookback_days) * _DAY_NS
    order = np.argsort(ai, kind="mergesort")
    ai_s = ai[order]
    cuts = np.flatnonzero(np.diff(ai_s)) + 1
    starts = np.concatenate(([0], cuts))
    ends = np.concatenate((cuts, [n]))
    offsets = event_store.asset_offsets
    for s_p, e_p in zip(starts.tolist(), ends.tolist(), strict=True):
        a_i = int(ai_s[s_p])
        if a_i < 0 or (a_i + 1) >= len(offsets):
            continue
        e0, e1 = int(offsets[a_i]), int(offsets[a_i + 1])
        if e1 <= e0:
            continue
        av = event_store.available_at_ns[e0:e1]
        hit = (
            (event_store.source_id[e0:e1] == _SEC_SOURCE_ID)
            & (av != clocks.NAT)
            & np.isin(event_store.kind_code[e0:e1], code_arr)
        )
        if not hit.any():
            continue
        rows = order[s_p:e_p]
        d_rows = dec[rows]
        ok = d_rows != clocks.NAT
        if not ok.any():
            continue
        hit_av = np.sort(av[hit])
        d_ok = d_rows[ok]
        hi = np.searchsorted(hit_av, d_ok, side="right")
        lo = np.searchsorted(hit_av, d_ok - lookback_ns, side="right")
        out[rows[ok]] = ((hi - lo) > 0).astype(np.float32)
    return out


def _decision_ns(anchors: pd.DataFrame) -> np.ndarray:
    return clocks.instants(anchors["decision_at"].to_numpy(dtype=object))


def _issuer_ciks(version: Any, anchors: pd.DataFrame) -> list[str]:
    aids = anchors["asset_id"].astype(str).tolist()
    days = [clocks.day(d) for d in anchors["signal_session"].tolist()]
    out: list[str] = []
    for raw in _fund.cik_at(version, aids, days).tolist():
        text = str(raw or "").strip()
        out.append(text.zfill(10) if text.isdigit() and int(text) > 0 else "")
    return out


def _asset_batches(asset_ids: Sequence[str]) -> list[tuple[list[str], np.ndarray]]:
    by_asset: dict[str, list[int]] = {}
    for idx, aid in enumerate(asset_ids):
        by_asset.setdefault(aid, []).append(idx)
    names = list(by_asset)
    batches: list[tuple[list[str], np.ndarray]] = []
    for lo in range(0, len(names), _ASSET_BATCH):
        sub = names[lo : lo + _ASSET_BATCH]
        pos = np.sort(
            np.concatenate([np.asarray(by_asset[a], dtype=np.int64) for a in sub])
        )
        batches.append((sub, pos))
    return batches


def _benchmark_id(version: Any) -> str | None:
    try:
        ids = version.resolve("SPY")
    except Exception:  # noqa: BLE001 - optional benchmark, any lookup failure means none
        return None
    return str(ids[0]) if ids else None


def _earnings_next(
    version: Any,
    anchors: pd.DataFrame,
    *,
    time_policy: str,
    benchmark_id: str | None,
) -> tuple[np.ndarray, np.ndarray]:
    """Next estimated earnings date distance and its basis, as the earnings group computes them."""
    n = len(anchors)
    days = np.full(n, np.nan, dtype=np.float32)
    basis = np.full(n, None, dtype=object)
    fams = _candidates.families(version)
    if n == 0 or "earnings_announcements" not in fams:
        return days, basis
    cal = _candidates.calendar(version, version.calendar)
    samples = anchors[["asset_id", "signal_session", "decision_at"]].copy()
    samples["asset_id"] = samples["asset_id"].astype(str)
    samples["signal_session"] = [clocks.day(d) for d in samples["signal_session"]]
    has_dr = "daily_returns" in fams
    has_earn_obs = "earnings_observations" in fams
    has_ev_obs = "event_observations" in fams
    ev_obs_reader = getattr(version, "_earnings_event_observations", None)
    for chunk_assets, pos in _asset_batches(samples["asset_id"].tolist()):
        sub = samples.iloc[pos].reset_index(drop=True)
        ann_df = version.family("earnings_announcements", chunk_assets)
        price_ids = list(
            dict.fromkeys([*chunk_assets, *([benchmark_id] if benchmark_id else [])])
        )
        dr_df = (
            version.family(
                "daily_returns",
                price_ids,
                columns=["asset_id", "date", "row_kind", "tr_index"],
            )
            if has_dr
            else None
        )
        adj_df = _projected_prices(version, price_ids, adjusted=True, fields=("close",))
        adj_df["date"] = pd.to_datetime(adj_df["date"]).dt.date
        earn_obs = (
            version.family("earnings_observations", chunk_assets)
            if has_earn_obs
            else None
        )
        ev_obs = None
        if has_ev_obs and earn_obs is not None and "event_uid" in earn_obs:
            uids = sorted(set(earn_obs["event_uid"].astype(str)) - {""})
            if uids:
                ev_obs = (
                    ev_obs_reader(uids)
                    if callable(ev_obs_reader)
                    else version.event_observations()
                )
        feats = _sec_events.earnings_features(
            ann_df,
            sub,
            calendar=cal,
            adjusted=adj_df,
            benchmark_id=benchmark_id,
            daily_returns=dr_df,
            time_policy=time_policy,
            event_observations=ev_obs,
            earnings_observations=earn_obs,
        )
        if "earn_days_until_next_est" in feats.columns:
            days[pos] = pd.to_numeric(
                feats["earn_days_until_next_est"], errors="coerce"
            ).to_numpy(dtype=np.float32)
        if "earn_next_basis" in feats.columns:
            basis[pos] = feats["earn_next_basis"].astype(object).to_numpy()
        del ann_df, dr_df, adj_df, earn_obs, ev_obs, feats
        if hasattr(version, "clear_cache"):
            version.clear_cache()
        gc.collect()
    basis = np.array(
        [b if isinstance(b, str) and b in EARN_NEXT_BASES else None for b in basis],
        dtype=object,
    )
    return days, basis


def _ff12_codes(version: Any, anchors: pd.DataFrame, time_policy: str) -> np.ndarray:
    samples = anchors[["asset_id", "signal_session"]].copy()
    samples["asset_id"] = samples["asset_id"].astype(str)
    samples["signal_session"] = [clocks.day(d) for d in samples["signal_session"]]
    ind = _industry.industry(version, samples, time_policy=time_policy)
    if "ff12" not in ind.columns:
        return np.full(len(anchors), np.nan, dtype=np.float32)
    ff12_map = {code: idx for idx, code in enumerate(_industry.FF12_CODES)}
    codes = pd.to_numeric(ind["ff12"].astype(object).map(ff12_map), errors="coerce")
    return codes.to_numpy(dtype=np.float32)


def _clean_ff12(values: Any) -> np.ndarray:
    arr = pd.to_numeric(
        pd.Series(np.asarray(values).ravel()), errors="coerce"
    ).to_numpy(dtype=np.float64)
    ok = np.isfinite(arr) & (arr >= 0) & (arr < 12)
    return np.where(ok, np.floor(arr), np.nan).astype(np.float32)


def _sec_available_ns(frame: pd.DataFrame, time_policy: str) -> np.ndarray:
    acc = "accepted_at" if "accepted_at" in frame.columns else "available_at"
    pub = clocks.instants(frame[acc].to_numpy(dtype=object))
    if time_policy == "observed_content" and "recorded_at" in frame.columns:
        rec = clocks.instants(frame["recorded_at"].to_numpy(dtype=object))
        return clocks.available_at(pub, pub == clocks.NAT, "observed_content", [rec])
    return pub


def _ev8k_model_ids(
    version: Any, ciks: Sequence[str], decision_ns: np.ndarray, time_policy: str
) -> tuple[np.ndarray, bool]:
    n = len(ciks)
    out = np.full(n, None, dtype=object)
    if "sec_8k_events" not in _candidates.families(version):
        return out, False
    ev = version.family("sec_8k_events")
    if ev is None or ev.empty or "cik" not in ev.columns:
        for i in range(n):
            if ciks[i] and decision_ns[i] != clocks.NAT:
                out[i] = ""
        return out, True
    work = pd.DataFrame(
        {
            "_av": _sec_available_ns(ev, time_policy),
            "_cik": ev["cik"].astype(str).str.strip().str.zfill(10),
            "_model": (
                ev["model_id"].fillna("").astype(str)
                if "model_id" in ev.columns
                else pd.Series("", index=ev.index)
            ),
        }
    )
    work = work[(work["_av"] != clocks.NAT) & work["_cik"].str.isdigit()]
    work = work.sort_values("_av", kind="mergesort")
    by_cik = {
        str(k): (g["_av"].to_numpy(dtype=np.int64), g["_model"].tolist())
        for k, g in work.groupby("_cik", sort=False)
    }
    lookback = EV8K_LOOKBACK_DAYS * _DAY_NS
    cache: dict[tuple[str, int, int], str] = {}
    for i in range(n):
        cik, d_i = ciks[i], int(decision_ns[i])
        if not cik or d_i == clocks.NAT:
            continue
        entry = by_cik.get(cik)
        if entry is None:
            out[i] = ""
            continue
        av, models = entry
        lo = int(np.searchsorted(av, d_i - lookback, side="right"))
        hi = int(np.searchsorted(av, d_i, side="right"))
        key = (cik, lo, hi)
        val = cache.get(key)
        if val is None:
            val = "|".join(sorted({m for m in models[lo:hi] if m}))
            cache[key] = val
        out[i] = val
    return out, True


def _revised_in_force(
    pick: np.ndarray,
    decision_ns: np.ndarray,
    value_first: np.ndarray,
    revisions: Sequence[Sequence[tuple[int, float]]],
) -> np.ndarray:
    """1.0 where the value in force at each decision differs from the first-reported value.

    ``pick`` holds ledger rows aligned with ``decision_ns``; the value in force is the last
    revision of that row with ``available_ns <= decision`` (the first report when none).
    """
    hit = np.zeros(len(pick), dtype=np.float32)
    for li in np.unique(pick).tolist():
        rev = revisions[li]
        first = float(value_first[li])
        if not rev or not np.isfinite(first):
            continue
        q = np.flatnonzero(pick == li)
        r_ns = np.array([int(r[0]) for r in rev], dtype=np.int64)
        r_val = np.array([float(r[1]) for r in rev], dtype=np.float64)
        k = np.searchsorted(r_ns, decision_ns[q], side="right") - 1
        known = k >= 0
        if not known.any():
            continue
        val = r_val[k[known]]
        tol = 1e-6 * np.maximum(abs(first), np.abs(val)) + 1e-9
        changed = np.isfinite(val) & (np.abs(val - first) > tol)
        hit[q[known]] = changed.astype(np.float32)
    return hit


def _fq_restated(
    version: Any, ciks: Sequence[str], decision_ns: np.ndarray, time_policy: str
) -> tuple[np.ndarray, bool]:
    """PIT flag: the latest quarter visible at the decision is restated as of then."""
    n = len(ciks)
    out = np.full(n, np.nan, dtype=np.float32)
    if "fundamentals" not in _candidates.families(version):
        return out, False
    wanted = sorted({c for c in ciks if c})
    rows_by_cik: dict[str, list[int]] = {}
    for i, c in enumerate(ciks):
        if c and decision_ns[i] != clocks.NAT:
            rows_by_cik.setdefault(c, []).append(i)
    for lo in range(0, len(wanted), _FQ_CIK_BATCH):
        batch = wanted[lo : lo + _FQ_CIK_BATCH]
        # The revision history lets each decision see only revisions public by then.
        ledger = _fund._fiscal_quarter_ledger(
            version,
            time_policy=time_policy,
            concepts=FQ_RESTATEMENT_CONCEPTS,
            ciks=batch,
            record_revisions=True,
        )
        if ledger.empty:
            continue
        first_ns = clocks.instants(ledger["available_at_first"].to_numpy(dtype=object))
        v_first = pd.to_numeric(ledger["value_first"], errors="coerce").to_numpy(
            dtype=np.float64
        )
        revisions = ledger["revisions"].tolist()
        pe_ord = np.array(
            [clocks.day(d).toordinal() for d in ledger["period_end"].tolist()],
            dtype=np.int64,
        )
        ledger_ciks = ledger["cik"].astype(str).str.zfill(10).to_numpy()
        concepts = ledger["concept"].astype(str).to_numpy()
        for cik in batch:
            rows = rows_by_cik.get(cik)
            if not rows:
                continue
            sel = np.flatnonzero(ledger_ciks == cik)
            if not len(sel):
                continue
            r_arr = np.asarray(rows, dtype=np.int64)
            d_arr = decision_ns[r_arr]
            flag = np.full(len(r_arr), np.nan, dtype=np.float32)
            for concept in FQ_RESTATEMENT_CONCEPTS:
                c_sel = sel[concepts[sel] == concept]
                if not len(c_sel):
                    continue
                # Order by first visibility; the running max period_end is the quarter in force.
                c_sel = c_sel[np.argsort(first_ns[c_sel], kind="mergesort")]
                f_ns = first_ns[c_sel]
                pe = pe_ord[c_sel]
                best = np.zeros(len(c_sel), dtype=np.int64)
                cur = 0
                for k in range(len(c_sel)):
                    if pe[k] >= pe[cur]:
                        cur = k
                    best[k] = cur
                pos = np.searchsorted(f_ns, d_arr, side="right") - 1
                seen = pos >= 0
                if not seen.any():
                    continue
                pick = c_sel[best[pos[seen]]]
                hit = _revised_in_force(pick, d_arr[seen], v_first, revisions)
                cur_flag = flag[seen]
                flag[seen] = np.where(
                    np.isfinite(cur_flag), np.maximum(cur_flag, hit), hit
                )
            out[r_arr] = flag
        del ledger
        if hasattr(version, "clear_cache"):
            version.clear_cache()
        gc.collect()
    return out, True


def _event_store_for(
    version: Any, asset_ids: Sequence[str], time_policy: str
) -> tuple[Any, dict[str, int]]:
    from .stores import build_event_store

    assets = list(dict.fromkeys(map(str, asset_ids)))
    cal = _candidates.calendar(version, version.calendar)
    store = build_event_store(
        version, assets, time_policy=time_policy, cal=cal, include_news=False
    )
    return store, {aid: i for i, aid in enumerate(assets)}


def raw_diagnostics(
    version: Any,
    anchors: pd.DataFrame,
    *,
    time_policy: str,
    columns: Sequence[str] | None = None,
    stores: Any = None,
    x: pd.DataFrame | None = None,
    benchmark_id: str | None = None,
) -> pd.DataFrame:
    """Compute raw diagnostic columns for ``anchors`` on request (never stored in X or anchors).

    ``time_policy`` is required (``public_reconstructed`` or ``observed_content``) and must
    match the policy the anchors were built with.
    ``anchors`` needs ``asset_id``, ``signal_session`` and ``decision_at``; ``market_cap_usd``
    and ``adv21_usd`` are read when present. Pass the materialized ``stores`` (aligned with
    ``anchors.asset_idx``) to reuse its EventStore, and the unranked ``x`` to reuse
    ``ind_ff12_code`` and ``earn_days_until_next_est``. The returned frame carries
    ``attrs["raw_diagnostics"]`` with out-of-bounds and veto counts and missing sources.
    """
    clocks.policy(time_policy)
    wanted = list(RAW_DIAGNOSTIC_COLUMNS if columns is None else columns)
    unknown = sorted(set(wanted) - set(RAW_DIAGNOSTIC_COLUMNS))
    if unknown:
        raise ValueError(f"RAW_DIAGNOSTICS_UNKNOWN_COLUMN: {', '.join(unknown)}")
    n = len(anchors)
    out: dict[str, Any] = {}
    report: dict[str, Any] = {"missing_sources": []}
    missing: list[str] = report["missing_sources"]
    dec_ns = _decision_ns(anchors) if n else np.empty(0, dtype=np.int64)
    fams = _candidates.families(version)
    need_ciks = {"issuer_cik", "raw_fq_restated", "raw_ev8k_model_ids_90d"} & set(
        wanted
    )
    ciks = _issuer_ciks(version, anchors) if need_ciks and n else [""] * n

    if "issuer_cik" in wanted:
        out["issuer_cik"] = pd.array([c or None for c in ciks], dtype="string")
    if "raw_market_cap_usd" in wanted:
        if "market_cap_usd" in anchors.columns:
            mc, n_oob = bounded_market_cap(anchors["market_cap_usd"].to_numpy())
        else:
            mc, n_oob = np.full(n, np.nan), 0
            missing.append("anchors.market_cap_usd")
        out["raw_market_cap_usd"] = mc
        report["market_cap_out_of_bounds_rows"] = n_oob
    if "raw_adv21_usd" in wanted:
        if "adv21_usd" in anchors.columns:
            out["raw_adv21_usd"] = pd.to_numeric(
                anchors["adv21_usd"], errors="coerce"
            ).to_numpy(dtype=np.float64)
        else:
            out["raw_adv21_usd"] = np.full(n, np.nan)
            missing.append("anchors.adv21_usd")
    if "raw_ind_ff12" in wanted:
        if x is not None and "ind_ff12_code" in x.columns:
            out["raw_ind_ff12"] = _clean_ff12(x["ind_ff12_code"].to_numpy())
        elif n:
            out["raw_ind_ff12"] = _clean_ff12(
                _ff12_codes(version, anchors, time_policy)
            )
        else:
            out["raw_ind_ff12"] = np.empty(0, dtype=np.float32)
    want_days = "raw_earn_days_until_next" in wanted
    want_basis = "earn_next_basis" in wanted
    if want_days or want_basis:
        x_days = (
            x["earn_days_until_next_est"]
            if x is not None and "earn_days_until_next_est" in x.columns
            else None
        )
        if want_basis or x_days is None:
            if "earnings_announcements" not in fams:
                missing.append("earnings_announcements")
            days, basis = _earnings_next(
                version,
                anchors,
                time_policy=time_policy,
                benchmark_id=benchmark_id
                if benchmark_id is not None
                else _benchmark_id(version),
            )
        else:
            days, basis = None, None
        if want_days:
            out["raw_earn_days_until_next"] = (
                pd.to_numeric(x_days, errors="coerce").to_numpy(dtype=np.float32)
                if x_days is not None
                else days
            )
        if want_basis:
            out["earn_next_basis"] = pd.Categorical(
                basis, categories=list(EARN_NEXT_BASES)
            )
    want_nt = "raw_veto_nt_90d" in wanted
    want_nr = "raw_veto_non_reliance_365d" in wanted
    if want_nt or want_nr:
        if "event_observations" not in fams and (
            stores is None or len(stores.events.available_at_ns) == 0
        ):
            missing.append("event_observations")
            if want_nt:
                out["raw_veto_nt_90d"] = np.full(n, np.nan, dtype=np.float32)
            if want_nr:
                out["raw_veto_non_reliance_365d"] = np.full(n, np.nan, dtype=np.float32)
        else:
            if stores is not None:
                ev_store = stores.events
                a_idx = anchors["asset_idx"].to_numpy(dtype=np.int64)
            else:
                ev_store, pos_map = _event_store_for(
                    version, anchors["asset_id"].astype(str).tolist(), time_policy
                )
                a_idx = np.array(
                    [pos_map.get(a, -1) for a in anchors["asset_id"].astype(str)],
                    dtype=np.int64,
                )
            if want_nt:
                flag = sec_kind_window_flag(
                    ev_store, a_idx, dec_ns, NT_EVENT_KINDS, NT_LOOKBACK_DAYS
                )
                out["raw_veto_nt_90d"] = flag
                report["nt_rows"] = int(np.nansum(flag))
            if want_nr:
                flag = sec_kind_window_flag(
                    ev_store,
                    a_idx,
                    dec_ns,
                    NON_RELIANCE_EVENT_KINDS,
                    NON_RELIANCE_LOOKBACK_DAYS,
                )
                out["raw_veto_non_reliance_365d"] = flag
                report["non_reliance_rows"] = int(np.nansum(flag))
    if "raw_fq_restated" in wanted:
        flag, present = (
            _fq_restated(version, ciks, dec_ns, time_policy)
            if n
            else (np.empty(0, dtype=np.float32), True)
        )
        if not present:
            missing.append("fundamentals")
        out["raw_fq_restated"] = flag
        report["fq_restated_rows"] = int(np.nansum(flag))
    if "raw_ev8k_model_ids_90d" in wanted:
        ids, present = (
            _ev8k_model_ids(version, ciks, dec_ns, time_policy)
            if n
            else (np.empty(0, dtype=object), True)
        )
        if not present:
            missing.append("sec_8k_events")
        out["raw_ev8k_model_ids_90d"] = pd.array(list(ids), dtype="string")
    frame = pd.DataFrame({c: out[c] for c in wanted if c in out}, index=anchors.index)
    report["missing_sources"] = sorted(set(missing))
    frame.attrs["raw_diagnostics"] = report
    return frame


# ---------------------------------------------------------------------------
# TrainingView accessors (computed on request; the view's X and labels never change)
# ---------------------------------------------------------------------------


def _view_time_policy(view: Any) -> str:
    """The time policy the view's bundle was built with (never a silent default).

    A view sliced with ``include_stores=False`` has no ``macro_store``; the loaded bundle it
    came from always carries the policy.
    """
    for store in (
        getattr(getattr(view, "_source_bundle", None), "macro_store", None),
        getattr(view, "macro_store", None),
    ):
        policy = str(getattr(store, "time_policy", "") or "")
        if policy:
            return policy
    raise ValueError(
        "RAW_DIAGNOSTICS_TIME_POLICY_UNKNOWN: the view does not record its time policy"
    )


def _bundle_tier1_column(
    raw_source: Mapping[str, Any], col: str, row_ids: np.ndarray
) -> np.ndarray | None:
    """Read one column of the bundle's Tier-1 shards (NaN preserved) at ``row_ids``."""
    paths = raw_source.get("x_tier1_paths") or ()
    rows = int(raw_source.get("rows", 0))
    if not paths or rows <= 0:
        return None
    pieces: list[np.ndarray] = []
    for p in paths:
        pf = pq.ParquetFile(p)
        if col not in pf.schema_arrow.names:
            return None
        pieces.append(pf.read(columns=[col]).column(0).to_numpy(zero_copy_only=False))
    full = np.concatenate(pieces).astype(np.float64) if pieces else np.empty(0)
    out = np.full(len(row_ids), np.nan, dtype=np.float64)
    ok = (row_ids >= 0) & (row_ids < min(rows, len(full)))
    out[ok] = full[row_ids[ok]]
    return out


def _row_ids(view: Any) -> np.ndarray:
    anc = view.anchors
    if "row_id" in anc.columns:
        return anc["row_id"].to_numpy(dtype=np.int64)
    return np.arange(len(anc), dtype=np.int64)


def _tail_positions(
    raw_source: Mapping[str, Any], row_ids: np.ndarray
) -> tuple[np.ndarray, np.ndarray]:
    """``(in_tail, position)``: rows of an appended forecast tail and their tail offsets."""
    n_tail = int(raw_source.get("tail_rows", 0) or 0)
    if n_tail <= 0 or "tail_start" not in raw_source:
        return np.zeros(len(row_ids), dtype=bool), np.zeros(
            len(row_ids), dtype=np.int64
        )
    pos = row_ids - int(raw_source["tail_start"])
    in_tail = (pos >= 0) & (pos < n_tail)
    return in_tail, np.where(in_tail, pos, 0)


def _with_tail_values(
    raw_source: Mapping[str, Any], col: str, row_ids: np.ndarray, vals: np.ndarray
) -> np.ndarray:
    """Fill appended forecast-tail rows of a bundle column from the kept tail values."""
    tail_vals = (raw_source.get("tail_values") or {}).get(col)
    if tail_vals is None:
        return vals
    in_tail, pos = _tail_positions(raw_source, row_ids)
    if not in_tail.any():
        return vals
    out = np.array(vals, dtype=np.float64, copy=True)
    out[in_tail] = np.asarray(tail_vals, dtype=np.float64)[pos[in_tail]]
    return out


def frame_raw_missing(
    x_raw: pd.DataFrame, columns: Sequence[str]
) -> dict[str, np.ndarray]:
    """Exact pre-transform missingness per Tier-1 column from a raw feature frame.

    Same column mapping as the materialized-parts reader: ``fund_age_days`` is missing when
    every fundamentals ``*_age_days`` source is, inverted multiples are missing when their
    source is not finite or near zero, and other columns when the raw value is not finite.
    """
    n = len(x_raw)
    names = [str(c) for c in x_raw.columns]
    age_sources = [
        c for c in names if c.endswith("_age_days") and c not in _FUND_AGE_EXCLUDED
    ]

    def _vals(col: str) -> np.ndarray:
        return pd.to_numeric(x_raw[col], errors="coerce").to_numpy(dtype=np.float64)

    out: dict[str, np.ndarray] = {}
    for c in columns:
        if c == "fund_age_days" and age_sources:
            any_fin = np.zeros(n, dtype=bool)
            for src_col in age_sources:
                any_fin |= np.isfinite(_vals(src_col))
            out[c] = ~any_fin
            continue
        src_col = _INVERTED_SOURCES.get(c, c)
        if src_col not in x_raw.columns:
            continue
        v = _vals(src_col)
        if c in _INVERTED_SOURCES:
            out[c] = ~(np.isfinite(v) & (np.abs(v) > 1e-6))
        else:
            out[c] = ~np.isfinite(v)
    return out


def training_view_raw_diagnostics(
    view: Any,
    dataset: Any = None,
    *,
    columns: Sequence[str] | None = None,
) -> pd.DataFrame:
    """Raw diagnostics aligned row-for-row with ``view.X`` (see ``TrainingView.raw_diagnostics``)."""
    if dataset is not None:
        ds_id = str(getattr(dataset, "id", "") or "")
        view_id = str(getattr(view, "dataset_id", "") or "")
        if ds_id and view_id and ds_id != view_id:
            raise ValueError(
                f"RAW_DIAGNOSTICS_DATASET_MISMATCH: dataset {ds_id} is not the view's "
                f"dataset {view_id}"
            )
    loaded = getattr(view, "_source_bundle", None)
    anc = view.anchors.reset_index(drop=True)
    n = len(anc)
    if columns is None:
        wanted = list(
            RAW_DIAGNOSTIC_COLUMNS
            if dataset is not None
            else BUNDLE_RAW_DIAGNOSTIC_COLUMNS
        )
    else:
        wanted = list(columns)
    unknown = sorted(set(wanted) - set(RAW_DIAGNOSTIC_COLUMNS))
    if unknown:
        raise ValueError(f"RAW_DIAGNOSTICS_UNKNOWN_COLUMN: {', '.join(unknown)}")
    sources: dict[str, str] = {}
    out: dict[str, Any] = {}
    report: dict[str, Any] = {"missing_sources": []}
    if "raw_market_cap_usd" in wanted:
        if "market_cap_usd" in anc.columns:
            mc, n_oob = bounded_market_cap(anc["market_cap_usd"].to_numpy())
            sources["raw_market_cap_usd"] = "anchors"
        else:
            mc, n_oob = np.full(n, np.nan), 0
            sources["raw_market_cap_usd"] = "unavailable"
        out["raw_market_cap_usd"] = mc
        report["market_cap_out_of_bounds_rows"] = n_oob
    if "raw_adv21_usd" in wanted:
        if "adv21_usd" in anc.columns:
            out["raw_adv21_usd"] = pd.to_numeric(
                anc["adv21_usd"], errors="coerce"
            ).to_numpy(dtype=np.float64)
            sources["raw_adv21_usd"] = "anchors"
        else:
            out["raw_adv21_usd"] = np.full(n, np.nan)
            sources["raw_adv21_usd"] = "unavailable"
    if "raw_ind_ff12" in wanted:
        ind = np.asarray(view.ind_ff12, dtype=np.float64)[:n]
        out["raw_ind_ff12"] = _clean_ff12(ind)
        sources["raw_ind_ff12"] = "bundle"
    x_cols = getattr(loaded, "x_cols_np", None) or {}
    if "raw_earn_days_until_next" in wanted and "earn_days_until_next_est" in x_cols:
        # Sparse columns keep their unscaled value (NaN preserved) until the Tier-2 tanh.
        out["raw_earn_days_until_next"] = np.asarray(
            x_cols["earn_days_until_next_est"][:n], dtype=np.float32
        )
        sources["raw_earn_days_until_next"] = "bundle"
    if "raw_veto_non_reliance_365d" in wanted and dataset is None:
        col = "restate_sec_non_reliance_365d"
        raw_source = getattr(loaded, "raw_source", None) or {}
        vals = None
        row_ids = _row_ids(view)
        if raw_source.get("kind") == "bundle_tier1":
            vals = _bundle_tier1_column(raw_source, col, row_ids)
        elif raw_source.get("kind") == "raw_parts":
            vals = _raw_parts_column(raw_source, col, row_ids)
        if vals is not None:
            vals = _with_tail_values(raw_source, col, row_ids, vals)
            out["raw_veto_non_reliance_365d"] = vals.astype(np.float32)
            sources["raw_veto_non_reliance_365d"] = "bundle"
    remaining = [c for c in wanted if c not in out]
    if remaining and dataset is not None:
        # The bundle's own policy, also for views sliced without stores.
        fresh = raw_diagnostics(
            dataset,
            anc,
            time_policy=_view_time_policy(view),
            columns=remaining,
            x=None,
        )
        report["missing_sources"].extend(
            fresh.attrs["raw_diagnostics"]["missing_sources"]
        )
        for key in ("nt_rows", "non_reliance_rows", "fq_restated_rows"):
            if key in fresh.attrs["raw_diagnostics"]:
                report[key] = fresh.attrs["raw_diagnostics"][key]
        for c in remaining:
            out[c] = fresh[c].array
            sources[c] = "dataset"
    for c in wanted:
        if c in out:
            continue
        sources[c] = "unavailable"
        if c == "issuer_cik" or c == "raw_ev8k_model_ids_90d":
            out[c] = pd.array([None] * n, dtype="string")
        elif c == "earn_next_basis":
            out[c] = pd.Categorical([None] * n, categories=list(EARN_NEXT_BASES))
        else:
            out[c] = np.full(n, np.nan, dtype=np.float32)
    frame = pd.DataFrame({c: out[c] for c in wanted}, index=view.X.index)
    basis = (
        "native"
        if all(sources[c] != "unavailable" for c in wanted)
        else "legacy_partial"
    )
    report["sources"] = sources
    report["basis"] = basis
    report["missing_sources"] = sorted(set(report["missing_sources"]))
    frame.attrs["raw_diagnostics"] = report
    view.transform_state["raw_diagnostics"] = basis
    return frame


def _raw_parts_column(
    raw_source: Mapping[str, Any], col: str, row_ids: np.ndarray
) -> np.ndarray | None:
    rows = int(raw_source.get("rows", 0))
    for _gname, path, kept in raw_source.get("ordered_groups") or ():
        if col in kept and Path(path).is_file():
            full = (
                pq.read_table(path, columns=[col])
                .column(0)
                .to_numpy(zero_copy_only=False)
                .astype(np.float64)
            )
            out = np.full(len(row_ids), np.nan, dtype=np.float64)
            ok = (row_ids >= 0) & (row_ids < min(rows, len(full)))
            out[ok] = full[row_ids[ok]]
            return out
    return None


def _raw_parts_missing(
    raw_source: Mapping[str, Any], columns: Sequence[str], row_ids: np.ndarray
) -> dict[str, np.ndarray]:
    """Exact pre-transform missingness per X column from the materialized group parts."""
    rows = int(raw_source.get("rows", 0))
    by_col: dict[str, str] = {}
    age_sources: list[tuple[str, str]] = []
    for _gname, path, kept in raw_source.get("ordered_groups") or ():
        for c in kept:
            by_col.setdefault(c, path)
            if c.endswith("_age_days") and c not in _FUND_AGE_EXCLUDED:
                age_sources.append((c, path))
    in_rows = (row_ids >= 0) & (row_ids < rows)
    safe_ids = np.where(in_rows, row_ids, 0)
    out: dict[str, np.ndarray] = {}

    def _read(col: str, path: str) -> np.ndarray | None:
        if not Path(path).is_file():
            return None
        return (
            pq.read_table(path, columns=[col])
            .column(0)
            .to_numpy(zero_copy_only=False)
            .astype(np.float64)
        )

    for c in columns:
        if c == "fund_age_days" and age_sources:
            any_fin = np.zeros(len(row_ids), dtype=bool)
            ok_all = True
            for src_col, path in age_sources:
                vals = _read(src_col, path)
                if vals is None:
                    ok_all = False
                    break
                any_fin |= np.isfinite(vals[safe_ids])
            if ok_all:
                out[c] = ~any_fin
            continue
        src_col = _INVERTED_SOURCES.get(c, c)
        path = by_col.get(src_col)
        if path is None:
            continue
        vals = _read(src_col, path)
        if vals is None:
            continue
        v = vals[safe_ids]
        if c in _INVERTED_SOURCES:
            out[c] = ~(np.isfinite(v) & (np.abs(v) > 1e-6))
        else:
            out[c] = ~np.isfinite(v)
    for c in list(out):
        out[c] = np.where(in_rows, out[c], False)
    return out


def training_view_raw_missing(view: Any) -> tuple[np.ndarray, pd.DataFrame]:
    """Boolean ``[rows, columns]`` missingness of ``view.X`` before GaussRank/scaling/zero-fill.

    Exact from the materialized group parts when the view was built locally; from a server
    bundle the sparse, binary, macro and SEC-semantic columns are exact (their Tier-1 values
    keep NaN) and the ranked A1/A2 columns use the documented ``zero_heuristic`` (their
    missing values were filled with exactly 0.0 server-side). A forecast-only final anchor
    appended after the source keeps its own pre-transform missingness, so its rows use the
    same basis as the historical rows of each column. Binary columns never treat a 0 as
    missing. The summary names the basis per column: ``exact``, ``zero_heuristic``,
    ``partial`` (exact for some rows, the column's fallback for the rest) or ``unavailable``.
    """
    cache = getattr(view, "_raw_cache", None)
    if isinstance(cache, dict) and "missing" in cache:
        return cache["missing"]
    loaded = getattr(view, "_source_bundle", None)
    cols = [str(c) for c in view.X.columns]
    n = len(view.X)
    type_of: dict[str, str] = {}
    for ctype, names in (view.column_types or {}).items():
        for name in names:
            type_of[str(name)] = str(ctype)
    from .training import _is_sec_semantic_feature

    raw_source = (
        (getattr(loaded, "raw_source", None) or {}) if loaded is not None else {}
    )
    x_cols = (getattr(loaded, "x_cols_np", None) or {}) if loaded is not None else {}
    row_ids = _row_ids(view)
    src_rows = int(raw_source.get("rows", 0))
    kind = raw_source.get("kind")
    exact_parts: dict[str, np.ndarray] = {}
    if kind == "raw_parts":
        exact_parts = _raw_parts_missing(raw_source, cols, row_ids)
    in_src = (row_ids >= 0) & (row_ids < src_rows)
    in_tail, tail_pos = _tail_positions(raw_source, row_ids)
    tail_missing: Mapping[str, np.ndarray] = raw_source.get("tail_missing") or {}
    tail_rows = int((~in_src & ~in_tail).sum()) if raw_source else n
    mask = np.zeros((n, len(cols)), dtype=bool)
    basis: list[str] = []
    for j, c in enumerate(cols):
        ctype = type_of.get(c, "tier1_a1")
        loaded_vals = x_cols.get(c)
        vals = (
            np.asarray(loaded_vals[:n], dtype=np.float64)
            if loaded_vals is not None
            else np.asarray(view.X[c].to_numpy(), dtype=np.float64)
        )
        if ctype == "tier2_c_sparse" or _is_sec_semantic_feature(c):
            # NaN survives loading, for the bundle's rows and an appended tail alike.
            mask[:, j] = ~np.isfinite(vals)
            basis.append("exact")
            continue
        if ctype in {"tier1_a1", "tier1_a2"}:
            # Ranked values were zero-filled before storage.
            heur = ~np.isfinite(vals) | (vals == 0.0)
            heur_basis = "zero_heuristic"
        else:
            # Binary values were zero-filled at load and 0 is a valid value; macro and
            # categorical values carry no missingness once loaded.
            heur = ~np.isfinite(vals)
            heur_basis = "unavailable"
        exact: np.ndarray | None = None
        known = np.zeros(n, dtype=bool)
        if c in exact_parts:
            exact = np.where(in_src, exact_parts[c], False)
            known = in_src.copy()
        elif kind == "bundle_tier1" and ctype in {"tier2_c_binary", "tier2_d_macro"}:
            t1 = _bundle_tier1_column(raw_source, c, row_ids)
            if t1 is not None:
                exact = np.where(in_src, ~np.isfinite(t1), False)
                known = in_src.copy()
        if exact is not None and c in tail_missing:
            # Same basis for the live row as for the historical rows of this column.
            tail_col = np.asarray(tail_missing[c], dtype=bool)
            exact = np.where(in_tail, tail_col[tail_pos], exact)
            known |= in_tail
        if exact is None or not known.any():
            mask[:, j] = heur
            basis.append(heur_basis)
        else:
            mask[:, j] = np.where(known, exact, heur)
            basis.append("exact" if known.all() else "partial")
    sessions = view.anchors["signal_session"].tolist()
    fit_end = view.fit_end
    fit_rows = (
        np.array([clocks.day(s) <= fit_end for s in sessions], dtype=bool)
        if n
        else np.zeros(0, dtype=bool)
    )
    missing_rows = mask.sum(axis=0)
    fit_n = int(fit_rows.sum())
    summary = pd.DataFrame(
        {
            "column_type": [type_of.get(c, "tier1_a1") for c in cols],
            "basis": basis,
            "missing_rows": missing_rows.astype(np.int64),
            "raw_missing_rate": (missing_rows / n) if n else np.zeros(len(cols)),
            "fit_missing_rate": (
                mask[fit_rows].sum(axis=0) / fit_n
                if fit_n
                else np.full(len(cols), np.nan)
            ),
        },
        index=pd.Index(cols, name="feature"),
    )
    # Rows outside the source with no kept tail data (they use each column's fallback).
    summary.attrs["heuristic_tail_rows"] = tail_rows
    summary.attrs["forecast_tail_rows"] = int(in_tail.sum())
    summary.attrs["source"] = str(raw_source.get("kind") or "loaded_tier1")
    result = (mask, summary)
    if isinstance(cache, dict):
        cache["missing"] = result
    return result


def pack_missing_mask(mask: np.ndarray) -> np.ndarray:
    """Pack a boolean ``[rows, columns]`` mask row-wise into uint8 (little bit order)."""
    return np.packbits(np.asarray(mask, dtype=bool), axis=1, bitorder=MASK_BITORDER)


def unpack_missing_mask(packed: np.ndarray, n_columns: int) -> np.ndarray:
    """Inverse of ``pack_missing_mask`` for ``n_columns`` columns."""
    return np.unpackbits(
        np.asarray(packed, dtype=np.uint8),
        axis=1,
        count=int(n_columns),
        bitorder=MASK_BITORDER,
    ).astype(bool)


__all__ = [
    "BUNDLE_RAW_DIAGNOSTIC_COLUMNS",
    "EARN_NEXT_BASES",
    "MAX_PLAUSIBLE_MARKET_CAP_USD",
    "MIN_PLAUSIBLE_MARKET_CAP_USD",
    "RAW_DIAGNOSTIC_COLUMNS",
    "bounded_market_cap",
    "frame_raw_missing",
    "pack_missing_mask",
    "raw_diagnostics",
    "sec_kind_window_flag",
    "unpack_missing_mask",
]
