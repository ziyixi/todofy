"""Point-in-time routine versus opportunistic insider trading features (opt-in).

Each reporting owner of an issuer is classified at decision ``d`` (``Y = d.year``) from
open-market Form 4 trades that were public by ``d`` and executed in ``Y-3 .. Y-1``:

* routine: one calendar month holds a trade in each of the three years;
* opportunistic: a trade in each of the three years but no common month;
* unclassified: everything else.

Classification needs insider source checks covering every weekday of ``Y-3 .. Y-1``
(95% rule, as for the 180-day insider coverage); otherwise ``ins_opp_classifiable`` is
0 and the other columns are NaN. Windowed columns also require the 180-day insider
coverage to be ``covered``. Only reporting-owner CIKs and the officer flag are read;
officer titles are matched by a regular expression and never stored or returned.
"""

from __future__ import annotations

import math
import re
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import date
from typing import Any

import numpy as np
import pandas as pd

from . import candidates as _candidates
from . import clocks
from .constants import MCAP_BOUND_USD
from .extra_features import (
    _DAY_NS,
    NAT,
    _decision_ny_dates,
    _effective_available_ns,
    _empty_result,
    _extract_ciks_cell,
    _extract_fundamental_numeric,
    _insider_coverage_for_sample,
    _InsiderChecksIndex,
    _normalize_cik,
    _parse_iso_day,
    _prepare_insider_checks,
    _read_optional_family,
    _resolve_candidate_ciks,
    _validate_candidates,
)

INSIDER_OPP_COLUMNS: tuple[str, ...] = (
    "ins_opp_buyers_90d",
    "ins_opp_buyers_180d",
    "ins_opp_csuite_buy_90d",
    "ins_opp_buy_value_mcap_90d",
    "ins_opp_net_ratio_90d",
    "ins_routine_buyers_90d",
    "ins_opp_classifiable",
)

# Classification looks back over the three calendar years before the decision year.
CLASSIFICATION_YEARS = 3
# Weekday share of the classification span that insider source checks must cover.
CLASSIFICATION_MIN_COVERAGE = 0.95
MIN_MCAP_USD = 1.0e6

# "Vice President" is not a C-suite role, so "president" must not follow "vice".
_CSUITE_RE = re.compile(
    r"chief executive|\bceo\b|chief financial|\bcfo\b|chief operating|\bcoo\b"
    r"|(?<!vice )(?<!vice-)\bpresident\b|\bchair",
    re.IGNORECASE,
)


def _csuite_title(titles: Any) -> bool:
    """True when any officer title names a C-suite role; titles are not kept."""
    if titles is None or (isinstance(titles, float) and math.isnan(titles)):
        return False
    if isinstance(titles, str):
        items: Sequence[Any] = (titles,)
    elif isinstance(titles, (list, tuple, set, np.ndarray, pd.Series)):
        items = list(titles)
    else:
        return False
    return any(
        isinstance(item, str) and _CSUITE_RE.search(item) is not None for item in items
    )


def _float_or_nan(value: Any) -> float:
    try:
        out = float(value) if value is not None else math.nan
    except (TypeError, ValueError):
        return math.nan
    return out


@dataclass(frozen=True)
class _OppTx:
    avail_ns: int
    year: int  # transaction year; 0 when the transaction date is unknown
    month: int
    owners: tuple[str, ...]
    is_buy: bool
    value: float  # NaN when shares or price is missing or non-positive
    csuite: bool


def _issuer_transactions(
    tx_df: pd.DataFrame, policy: str
) -> dict[str, tuple[np.ndarray, list[_OppTx]]]:
    """Index Form 4 open-market P/A buys and S/D sells by 10-digit issuer CIK."""
    out: dict[str, tuple[np.ndarray, list[_OppTx]]] = {}
    if tx_df.empty or "available_at" not in tx_df.columns:
        return out
    cik_col = (
        "issuer_cik"
        if "issuer_cik" in tx_df.columns
        else ("cik" if "cik" in tx_df.columns else None)
    )
    if cik_col is None or "document_type" not in tx_df.columns:
        return out
    work = tx_df[tx_df["document_type"].astype(str).str.strip() == "4"].copy()
    if work.empty:
        return out
    work["_eff_ns"] = _effective_available_ns(work, policy)
    work = work[work["_eff_ns"] != NAT]
    if work.empty:
        return out
    work = work.assign(_cik=[_normalize_cik(v) for v in work[cik_col]])
    work = work[work["_cik"] != ""].sort_values("_eff_ns", kind="mergesort")
    buckets: dict[str, list[_OppTx]] = {}
    for rec in work.to_dict("records"):
        t_code = str(rec.get("trans_code") or "").strip().upper()
        acq_disp = str(rec.get("acq_disp") or "").strip().upper()
        is_buy = t_code == "P" and acq_disp == "A"
        is_sell = t_code == "S" and acq_disp == "D"
        if not (is_buy or is_sell):
            continue
        owners = tuple(
            o
            for o in _extract_ciks_cell(
                rec.get("owner_ciks") if "owner_ciks" in rec else rec.get("owner_cik")
            )
            if o.isdigit()
        )
        if not owners:
            continue
        sh_f = _float_or_nan(rec.get("shares"))
        pr_f = _float_or_nan(rec.get("price"))
        value = (
            sh_f * pr_f
            if math.isfinite(sh_f) and sh_f > 0.0 and math.isfinite(pr_f) and pr_f > 0.0
            else math.nan
        )
        t_day = _parse_iso_day(rec.get("trans_date"))
        off_raw = rec.get("any_officer")
        any_officer = bool(off_raw) if isinstance(off_raw, (bool, np.bool_)) else False
        buckets.setdefault(str(rec["_cik"]), []).append(
            _OppTx(
                avail_ns=int(rec["_eff_ns"]),
                year=t_day.year if t_day is not None else 0,
                month=t_day.month if t_day is not None else 0,
                owners=owners,
                is_buy=is_buy,
                value=value,
                csuite=any_officer and _csuite_title(rec.get("officer_titles")),
            )
        )
    for cik, txs in buckets.items():
        out[cik] = (np.array([t.avail_ns for t in txs], dtype=np.int64), txs)
    return out


def _classify_owners(txs: Sequence[_OppTx], year: int) -> dict[str, str]:
    """Owner CIK -> ``"routine"`` or ``"opportunistic"`` for decision year ``year``."""
    years = tuple(range(year - CLASSIFICATION_YEARS, year))
    months: dict[str, dict[int, set[int]]] = {}
    for tx in txs:
        if tx.year not in years:
            continue
        for owner in tx.owners:
            months.setdefault(owner, {}).setdefault(tx.year, set()).add(tx.month)
    out: dict[str, str] = {}
    for owner, by_year in months.items():
        if len(by_year) < len(years):
            continue
        common = set.intersection(*(by_year[y] for y in years))
        out[owner] = "routine" if common else "opportunistic"
    return out


def _check_instants(checks: _InsiderChecksIndex, cik: str) -> np.ndarray:
    stamps = [c for c, _s, _e in checks.dataset_spans]
    stamps.extend(c for c, _d in checks.global_days)
    stamps.extend(c for c, _s, _e in checks.cik_daily_spans.get(cik, ()))
    return np.unique(np.asarray(stamps, dtype=np.int64))


def _span_covered(
    checks: _InsiderChecksIndex,
    cik: str,
    decision_ns: int,
    start: date,
    end: date,
) -> bool:
    """True when checks visible at ``decision_ns`` cover >=95% of weekdays in ``[start, end]``."""
    s_ord, e_ord = start.toordinal(), end.toordinal()
    covered = np.zeros(e_ord - s_ord + 1, dtype=bool)
    spans = [*checks.dataset_spans, *checks.cik_daily_spans.get(cik, ())]
    for c_ns, lo, hi in spans:
        if c_ns <= decision_ns and hi >= s_ord and lo <= e_ord:
            covered[max(lo, s_ord) - s_ord : min(hi, e_ord) - s_ord + 1] = True
    for c_ns, d_ord in checks.global_days:
        if c_ns <= decision_ns and s_ord <= d_ord <= e_ord:
            covered[d_ord - s_ord] = True
    weekday = np.array(
        [date.fromordinal(o).weekday() < 5 for o in range(s_ord, e_ord + 1)],
        dtype=bool,
    )
    n_weekdays = int(weekday.sum())
    if n_weekdays == 0:
        return False
    share = int((covered & weekday).sum()) / n_weekdays
    return share >= CLASSIFICATION_MIN_COVERAGE


def insider_opportunistic_features(
    version: Any,
    candidates: pd.DataFrame,
    *,
    time_policy: str,
    fundamentals: pd.DataFrame | None = None,
) -> pd.DataFrame:
    """Return ``INSIDER_OPP_COLUMNS`` aligned to ``candidates`` (float64, no identifiers)."""
    policy = _validate_candidates(candidates, time_policy)
    if "insider_transactions" not in _candidates.families(version):
        return _empty_result(candidates, ["insider_transactions"])
    n = len(candidates)
    sample_ciks = _resolve_candidate_ciks(version, candidates)
    mapped_assets = list(
        dict.fromkeys(
            aid
            for aid, cik in zip(
                candidates["asset_id"].astype(str), sample_ciks, strict=True
            )
            if cik
        )
    )
    tx_df: pd.DataFrame | None = pd.DataFrame()
    if mapped_assets:
        tx_df, present = _read_optional_family(
            version, "insider_transactions", symbols=mapped_assets
        )
        if not present or tx_df is None:
            return _empty_result(candidates, ["insider_transactions"])
    checks_df, checks_present = _read_optional_family(version, "reference_checks")
    checks = _prepare_insider_checks(checks_df, policy)
    tx_by_cik = _issuer_transactions(tx_df, policy)

    decision_ns = clocks.instants(candidates["decision_at"])
    ny_dates = _decision_ny_dates(decision_ns)
    mcap = _extract_fundamental_numeric(
        fundamentals,
        candidates,
        ("market_cap_issuer_value",),
        ("market_cap_issuer_status",),
    )
    data = {col: np.full(n, np.nan, dtype=np.float64) for col in INSIDER_OPP_COLUMNS}
    instants_cache: dict[str, np.ndarray] = {}
    span_cache: dict[tuple[str, int, int], bool] = {}
    cov_cache: dict[tuple[str, int], str] = {}
    class_cache: dict[tuple[str, int, int], dict[str, str]] = {}
    empty: tuple[np.ndarray, list[_OppTx]] = (np.empty(0, dtype=np.int64), [])

    for i in range(n):
        cik = sample_ciks[i]
        d_ns = int(decision_ns[i])
        d_ny = ny_dates[i]
        if not cik or d_ns == NAT or d_ny is None:
            continue
        year = d_ny.year
        stamps = instants_cache.get(cik)
        if stamps is None:
            stamps = _check_instants(checks, cik)
            instants_cache[cik] = stamps
        span_key = (cik, year, int(np.searchsorted(stamps, d_ns, side="right")))
        classifiable = span_cache.get(span_key)
        if classifiable is None:
            classifiable = _span_covered(
                checks,
                cik,
                d_ns,
                date(year - CLASSIFICATION_YEARS, 1, 1),
                date(year - 1, 12, 31),
            )
            span_cache[span_key] = classifiable
        data["ins_opp_classifiable"][i] = 1.0 if classifiable else 0.0
        if not classifiable:
            continue
        cov = cov_cache.get((cik, d_ns))
        if cov is None:
            cov = _insider_coverage_for_sample(checks, cik, d_ns, d_ny)
            cov_cache[(cik, d_ns)] = cov
        if cov != "covered":
            continue

        arr_ns, txs = tx_by_cik.get(cik, empty)
        hi = int(np.searchsorted(arr_ns, d_ns, side="right"))
        cls_key = (cik, year, hi)
        classes = class_cache.get(cls_key)
        if classes is None:
            classes = _classify_owners(txs[:hi], year)
            class_cache[cls_key] = classes

        for w in (90, 180):
            # Same window convention as the insider flow group: [d - w days, d].
            lo = int(np.searchsorted(arr_ns, d_ns - w * _DAY_NS, side="left"))
            opp_buyers: set[str] = set()
            routine_buyers: set[str] = set()
            opp_buy = 0.0
            opp_sell = 0.0
            csuite = False
            for tx in txs[lo:hi]:
                opp = [o for o in tx.owners if classes.get(o) == "opportunistic"]
                if tx.is_buy:
                    routine_buyers.update(
                        o for o in tx.owners if classes.get(o) == "routine"
                    )
                    if opp:
                        opp_buyers.update(opp)
                        csuite = csuite or tx.csuite
                        if math.isfinite(tx.value):
                            opp_buy += tx.value
                elif opp and math.isfinite(tx.value):
                    opp_sell += tx.value
            data[f"ins_opp_buyers_{w}d"][i] = float(len(opp_buyers))
            if w != 90:
                continue
            data["ins_routine_buyers_90d"][i] = float(len(routine_buyers))
            data["ins_opp_csuite_buy_90d"][i] = 1.0 if csuite else 0.0
            total = opp_buy + opp_sell
            data["ins_opp_net_ratio_90d"][i] = (
                (opp_buy - opp_sell) / total if total > 0.0 else np.nan
            )
            mcap_i = float(mcap[i])
            data["ins_opp_buy_value_mcap_90d"][i] = (
                opp_buy / mcap_i
                if math.isfinite(mcap_i) and MIN_MCAP_USD <= mcap_i <= MCAP_BOUND_USD
                else np.nan
            )

    out = pd.DataFrame(data, index=candidates.index)
    out.attrs["extra_missing"] = [] if checks_present else ["reference_checks"]
    return out


__all__ = [
    "CLASSIFICATION_MIN_COVERAGE",
    "CLASSIFICATION_YEARS",
    "INSIDER_OPP_COLUMNS",
    "insider_opportunistic_features",
]
