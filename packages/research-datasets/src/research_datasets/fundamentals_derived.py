"""Point-in-time derived financial statement states, trailing figures, and factors."""

from __future__ import annotations

import hashlib
import json
import math
from bisect import bisect_left, bisect_right
from collections import Counter
from collections.abc import Callable, Collection, Iterable, Mapping, Sequence
from dataclasses import dataclass
from datetime import date, timedelta
from decimal import Decimal, InvalidOperation
from itertools import pairwise
from pathlib import Path
from statistics import median
from typing import Any, NamedTuple

import numpy as np
import pandas as pd

from . import asof, clocks, issuer_pool
from .cells import object_cells
from .concepts import (
    ALL_CONCEPTS,
    BARE_TAG_TO_CONCEPT,
    COMPOSITES,
    CONCEPT_TAGS,
    CONCEPTS,
    DEFAULT_VIEWS,
    DERIVATION_VERSION,
    FUNDAMENTAL_STATUSES,
    PERIODIC_ANNUAL_FORMS,
    PERIODIC_QUARTER_FORMS,
    STALE_AFTER_DAYS,
    SUPPLEMENTAL_BARE_TAGS,
    SUPPLEMENTAL_CONCEPT_TAGS,
    SYNTHETIC_METRIC_TO_CONCEPT,
    TAG_RANKS,
    CompositeSpec,
    Concept,
    parse_view_name,
    required_base_concepts,
    views_for_concept,
)
from .constants import KEYS


class _StateRow(NamedTuple):
    cik: str
    view: str
    available_at: int
    value: float
    raw_value: str | None
    status: str
    period_start: date | None
    period_end: date | None
    basis: str
    accessions: str
    tag: str
    currency: str
    reference_date: date | None


STATE_COLUMNS = _StateRow._fields

DROP_REASONS: tuple[str, ...] = (
    "dropped_unknown_clock_versions",
    "dropped_invalid_clock_versions",
    "dropped_unmapped_tags",
    "dropped_unit_mismatch",
)

FISCAL_QUARTER_COLUMNS: tuple[str, ...] = (
    "cik",
    "concept",
    "fiscal_year_start",
    "fiscal_year_end",
    "fiscal_quarter",
    "period_start",
    "period_end",
    "value_first",
    "available_at_first",
    "basis_first",
    "status_first",
    "accession_first",
    "prior_year_value_first",
    "prior_year_period_end_first",
    "reference_date_first",
    "value_latest",
    "available_at_latest",
    "currency",
)

FACTOR_NAMES: tuple[str, ...] = (
    "gross_margin_ttm",
    "operating_margin_ttm",
    "net_margin_ttm",
    "fcf_margin_ttm",
    "roe_ttm",
    "roa_ttm",
    "gross_profitability",
    "asset_growth_1y",
    "accruals_ttm",
    "debt_to_assets",
    "current_ratio",
)

_ALL_SUFFIXES = frozenset({"q", "ttm", "fy", "i", "q_yoy", "ttm_yoy", "fy_yoy", "i_yoy"})


def _prev_year_date(d: date) -> date:
    try:
        return d.replace(year=d.year - 1)
    except ValueError:
        return d.replace(year=d.year - 1, day=28)


def _inclusive_days(start: date, end: date) -> int:
    return (end - start).days + 1


def _parse_iso_date(value: Any) -> date | None:
    if isinstance(value, date) and not isinstance(value, pd.Timestamp):
        return value
    if isinstance(value, pd.Timestamp):
        return None if pd.isna(value) else value.date()
    if not isinstance(value, str) or len(value) < 10:
        return None
    try:
        return date.fromisoformat(value[:10])
    except ValueError:
        return None


def _valid_cik(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    stripped = value.strip()
    if not stripped or not stripped.isascii() or not stripped.isdigit() or len(stripped) > 10:
        return None
    padded = stripped.zfill(10)
    return padded if int(padded) > 0 else None


def _join_accessions(*parts: str) -> str:
    seen: list[str] = []
    for part in parts:
        if not part:
            continue
        for item in part.split(","):
            token = item.strip()
            if token and token not in seen:
                seen.append(token)
    return ",".join(seen)


def _format_decimal(value: Decimal) -> str:
    text = format(value, "f")
    if "." in text:
        text = text.rstrip("0").rstrip(".")
    return "0" if text in {"", "-0"} else text


@dataclass(frozen=True)
class FactVersion:
    """Normalized observation version of one XBRL fact ready for state replay."""

    cik: str
    fact_id: str
    concept: str
    taxonomy: str
    tag: str
    tag_rank: int
    unit: str
    currency: str
    period_start: date | None
    period_end: date
    period_kind_hint: str
    form_base: str
    accession: str
    filed_date: date | None
    reference_date: date
    observation_sequence: int
    is_retracted: bool
    decimal_value: Decimal | None
    raw_value: str | None
    public_ns: int
    available_ns: int
    order_key: int


@dataclass(frozen=True)
class PeriodValue:
    """Evaluated value (or explicit error status) for one concept and period."""

    status: str  # "ok" | "approximate" | "ambiguous" | "invalid_value" | "period_unavailable"
    decimal_value: Decimal | None
    raw_value: str | None
    available_ns: int
    period_start: date | None
    period_end: date
    basis: str
    accessions: str
    tag: str
    currency: str
    reference_date: date

    @property
    def usable(self) -> bool:
        return self.status in {"ok", "approximate"} and self.decimal_value is not None

    @property
    def float_value(self) -> float:
        if not self.usable or self.decimal_value is None:
            return float("nan")
        number = float(self.decimal_value)
        return number if np.isfinite(number) else float("nan")


def _resolve_concept_and_rank(taxonomy: Any, tag: Any, metric: Any) -> tuple[Concept, str, str, int] | None:
    tax_s = taxonomy.strip() if isinstance(taxonomy, str) else ""
    tag_s = tag.strip() if isinstance(tag, str) else ""
    if tax_s and tag_s:
        key = (tax_s, tag_s)
        concept = CONCEPT_TAGS.get(key)
        if concept is not None:
            return concept, tax_s, tag_s, TAG_RANKS[key]
        supp = SUPPLEMENTAL_CONCEPT_TAGS.get(key)
        if supp is not None:
            return CONCEPTS[supp[0]], tax_s, tag_s, supp[1]
    if not tax_s and tag_s:
        concept = BARE_TAG_TO_CONCEPT.get(tag_s)
        if concept is not None:
            matched_tax = next(t for t, name in concept.tags if name == tag_s)
            return concept, matched_tax, tag_s, TAG_RANKS[(matched_tax, tag_s)]
        supp_bare = SUPPLEMENTAL_BARE_TAGS.get(tag_s)
        if supp_bare is not None:
            return CONCEPTS[supp_bare[1]], supp_bare[0], tag_s, supp_bare[2]
    metric_s = metric.strip() if isinstance(metric, str) else ""
    candidate = tag_s or metric_s
    if candidate in SYNTHETIC_METRIC_TO_CONCEPT and (not tax_s or tag_s == metric_s):
        concept_name = SYNTHETIC_METRIC_TO_CONCEPT[candidate]
        concept = CONCEPTS[concept_name]
        default_tax, default_tag = concept.tags[0]
        return concept, tax_s or default_tax, tag_s or default_tag, 0
    return None


def _normalize_unit(concept: Concept, unit_raw: Any, currency_raw: Any) -> tuple[str, str] | None:
    unit = unit_raw.strip() if isinstance(unit_raw, str) else ""
    currency = currency_raw.strip().upper() if isinstance(currency_raw, str) else ""
    if concept.unit_kind == "shares":
        if unit == "shares":
            return "shares", ""
        return None
    if concept.unit_kind == "per_share":
        if unit.endswith("/shares"):
            prefix = unit[: -len("/shares")].upper()
            if len(prefix) == 3 and prefix.isalpha() and prefix.isascii():
                if currency and currency != prefix:
                    return None
                return f"{prefix}/shares", prefix
        if len(unit) == 3 and unit.isalpha() and unit.isascii() and (not currency or currency == unit.upper()):
            ccy = unit.upper()
            return f"{ccy}/shares", ccy
        return None
    # unit_kind == "money"
    if len(unit) == 3 and unit.isalpha() and unit.isascii():
        ccy = unit.upper()
        if currency and currency != ccy:
            return None
        return ccy, ccy
    return None


def _fact_clock_inputs(
    facts: pd.DataFrame,
    time_policy: str,
    source_timezones: Mapping[str, str] | None,
) -> tuple[pd.DataFrame, np.ndarray, np.ndarray, np.ndarray]:
    work = facts
    if "source" not in work.columns:
        work = work.assign(source="sec")
    else:
        source_col = work["source"]
        if source_col.isna().any() or (source_col == "").any():
            work = work.copy()
            work["source"] = source_col.where(source_col.notna() & (source_col != ""), "sec")

    zones = source_timezones or {}
    public_ns_arr, declared_invalid_arr = clocks.public_clocks(work, zones)
    observed_ns_arr = (
        clocks.instants(object_cells(work["observed_at"]))
        if "observed_at" in work.columns
        else np.full(len(work), clocks.NAT, dtype=np.int64)
    )
    available_ns_arr = clocks.available_at(
        public_ns_arr,
        declared_invalid_arr,
        time_policy,
        (observed_ns_arr,),
    )
    return work, public_ns_arr, declared_invalid_arr, available_ns_arr


def _fact_decimal(raw_val: Any, retracted: bool) -> tuple[Decimal | None, str | None]:
    dec_val: Decimal | None = None
    raw_str: str | None = None
    if not retracted:
        if isinstance(raw_val, str):
            raw_str = raw_val
            try:
                parsed = Decimal(raw_val)
                if parsed.is_finite():
                    dec_val = parsed
            except (InvalidOperation, ValueError):
                dec_val = None
        elif isinstance(raw_val, (int, np.integer)) and not isinstance(raw_val, bool):
            raw_str = str(int(raw_val))
            dec_val = Decimal(int(raw_val))
    return dec_val, raw_str


def _fact_dates(
    concept: Concept,
    p_end: date | None,
    filed: Any,
    public_date: Any,
    *,
    pub_ns: int,
    retracted: bool,
) -> tuple[date | None, date, date] | None:
    filed_d = _parse_iso_date(filed) or _parse_iso_date(public_date)
    if filed_d is None and pub_ns != clocks.NAT:
        filed_d = pd.Timestamp(pub_ns, unit="ns", tz="UTC").tz_convert(clocks.NEW_YORK).date()
    if not retracted and p_end is not None and filed_d is not None:
        max_future = 100 if concept.name == "dps_declared" else 7
        if (p_end - filed_d).days > max_future:
            return None
    effective_end = p_end if p_end is not None else date(1970, 1, 1)
    if concept.name != "shares_outstanding_cover" and concept.unit_kind in {
        "shares",
        "per_share",
    }:
        ref_date = filed_d if filed_d is not None else effective_end
    else:
        ref_date = effective_end
    return filed_d, effective_end, ref_date


def _ordered_fact_versions(chains: Mapping[tuple[str, str], list[FactVersion]], time_policy: str) -> list[FactVersion]:
    normalized: list[FactVersion] = []
    for versions in chains.values():
        versions.sort(key=lambda v: v.observation_sequence)
        if len({v.observation_sequence for v in versions}) != len(versions):
            raise ValueError("Duplicate observation_sequence for one fact")
        if time_policy == "public_reconstructed":
            seen_public: set[int] = set()
            for v in versions:
                if v.public_ns == clocks.NAT:
                    continue
                if v.public_ns not in seen_public:
                    seen_public.add(v.public_ns)
                    normalized.append(v)
        else:
            normalized.extend(versions)

    normalized.sort(key=lambda v: (v.cik, v.available_ns, v.observation_sequence))
    return normalized


def _drop_totals(
    drops: Mapping[tuple[str, str], int], issuer_drops: Counter[tuple[str, str]] | None = None
) -> dict[str, int]:
    """Dropped rows by reason; ``issuer_drops`` takes the counts per ``(cik, reason)`` in."""
    if issuer_drops is not None:
        issuer_drops.update(drops)
    totals = dict.fromkeys(DROP_REASONS, 0)
    for (_cik, reason), count in drops.items():
        totals[reason] += count
    return totals


def normalize_facts(
    facts: pd.DataFrame,
    *,
    time_policy: str,
    source_timezones: Mapping[str, str] | None = None,
    concepts: Collection[str] | None = None,
    issuer_drops: Counter[tuple[str, str]] | None = None,
) -> tuple[list[FactVersion], dict[str, int]]:
    """Normalize raw ``fundamentals`` rows into clock-filtered ``FactVersion`` items.

    ``issuer_drops`` also collects the dropped counts per ``(cik, reason)``.
    """
    clocks.policy(time_policy)
    drops: Counter[tuple[str, str]] = Counter()
    if facts is None or facts.empty:
        return [], _drop_totals(drops)

    allowed_concepts = None if concepts is None else set(concepts)
    work, public_ns_arr, declared_invalid_arr, available_ns_arr = _fact_clock_inputs(
        facts, time_policy, source_timezones
    )

    n_rows = len(work)
    cols = work.columns
    ciks = work["cik"].tolist() if "cik" in cols else [""] * n_rows
    fact_ids = work["fact_id"].tolist() if "fact_id" in cols else [""] * n_rows
    taxonomies = work["taxonomy"].tolist() if "taxonomy" in cols else [""] * n_rows
    tags = work["tag"].tolist() if "tag" in cols else [""] * n_rows
    metrics = work["metric"].tolist() if "metric" in cols else [""] * n_rows
    units = work["unit"].tolist() if "unit" in cols else [""] * n_rows
    currencies = work["currency"].tolist() if "currency" in cols else [""] * n_rows
    p_starts = work["period_start"].tolist() if "period_start" in cols else [None] * n_rows
    p_ends = work["period_end"].tolist() if "period_end" in cols else [None] * n_rows
    p_kinds = work["period_kind"].tolist() if "period_kind" in cols else [""] * n_rows
    forms = work["form"].tolist() if "form" in cols else [""] * n_rows
    accessions = work["accession"].tolist() if "accession" in cols else [""] * n_rows
    fileds = work["filed"].tolist() if "filed" in cols else [None] * n_rows
    pub_dates = work["public_date"].tolist() if "public_date" in cols else [None] * n_rows
    sequences = work["observation_sequence"].tolist() if "observation_sequence" in cols else [1] * n_rows
    retracted_list = work["is_retracted"].tolist() if "is_retracted" in cols else [False] * n_rows
    values = work["value"].tolist() if "value" in cols else [None] * n_rows

    chains: dict[tuple[str, str], list[FactVersion]] = {}
    for idx in range(n_rows):
        cik = _valid_cik(str(ciks[idx]) if ciks[idx] is not None else "")
        if cik is None:
            continue
        fact_id = str(fact_ids[idx]) if fact_ids[idx] is not None else ""
        if not fact_id:
            continue
        seq = sequences[idx]
        if not isinstance(seq, (int, np.integer)) or isinstance(seq, bool) or int(seq) < 0:
            raise ValueError("Facts require a nonnegative observation_sequence")
        seq_int = int(seq)

        resolved = _resolve_concept_and_rank(taxonomies[idx], tags[idx], metrics[idx])
        if resolved is None:
            drops[cik, "dropped_unmapped_tags"] += 1
            continue
        concept, tax_s, tag_s, tag_rank = resolved
        if allowed_concepts is not None and concept.name not in allowed_concepts:
            continue

        retracted = bool(retracted_list[idx]) if pd.notna(retracted_list[idx]) else False
        unit_norm = _normalize_unit(concept, units[idx], currencies[idx])
        if unit_norm is None and not retracted:
            drops[cik, "dropped_unit_mismatch"] += 1
            continue
        unit_s, currency_s = unit_norm if unit_norm is not None else ("", "")

        p_end = _parse_iso_date(p_ends[idx])
        if p_end is None and not retracted:
            continue
        p_start: date | None = None
        if concept.kind == "duration":
            p_start = _parse_iso_date(p_starts[idx])
            if not retracted and p_end is not None and (p_start is None or p_start > p_end):
                continue

        pub_ns = int(public_ns_arr[idx])
        avail_ns = int(available_ns_arr[idx])
        if bool(declared_invalid_arr[idx]):
            drops[cik, "dropped_invalid_clock_versions"] += 1
            continue
        if avail_ns == clocks.NAT:
            drops[cik, "dropped_unknown_clock_versions"] += 1
            continue

        dec_val, raw_str = _fact_decimal(values[idx], retracted)

        form_raw = forms[idx].strip() if isinstance(forms[idx], str) else ""
        form_base = form_raw.removesuffix("/A")
        p_kind_hint = p_kinds[idx].strip() if isinstance(p_kinds[idx], str) else ""
        accession_s = accessions[idx].strip() if isinstance(accessions[idx], str) else ""

        dates = _fact_dates(concept, p_end, fileds[idx], pub_dates[idx], pub_ns=pub_ns, retracted=retracted)
        if dates is None:
            continue
        filed_d, effective_end, ref_date = dates
        if (
            not retracted
            and concept.name in {"dividends_paid", "repurchases", "capex"}
            and dec_val is not None
            and dec_val < 0
        ):
            dec_val = abs(dec_val)
            raw_str = _format_decimal(dec_val)

        order_key = pub_ns if pub_ns != clocks.NAT else avail_ns
        version = FactVersion(
            cik=cik,
            fact_id=fact_id,
            concept=concept.name,
            taxonomy=tax_s,
            tag=tag_s,
            tag_rank=tag_rank,
            unit=unit_s,
            currency=currency_s,
            period_start=p_start,
            period_end=effective_end,
            period_kind_hint=p_kind_hint,
            form_base=form_base,
            accession=accession_s,
            filed_date=filed_d,
            reference_date=ref_date,
            observation_sequence=seq_int,
            is_retracted=retracted,
            decimal_value=dec_val,
            raw_value=raw_str,
            public_ns=pub_ns,
            available_ns=avail_ns,
            order_key=order_key,
        )
        chains.setdefault((cik, fact_id), []).append(version)

    return _ordered_fact_versions(chains, time_policy), _drop_totals(drops, issuer_drops)


@dataclass(frozen=True)
class _FiscalYearSlots:
    start: date
    e1: date | None
    e2: date | None
    e3: date | None
    e4: date | None
    twelve_week_interims: bool = False


def _relabel_period(pv: PeriodValue, basis: str, *, force_approximate: bool = False) -> PeriodValue:
    status = "approximate" if force_approximate and pv.usable else pv.status
    return PeriodValue(
        status=status,
        decimal_value=pv.decimal_value,
        raw_value=pv.raw_value,
        available_ns=pv.available_ns,
        period_start=pv.period_start,
        period_end=pv.period_end,
        basis=basis,
        accessions=pv.accessions,
        tag=pv.tag,
        currency=pv.currency,
        reference_date=pv.reference_date,
    )


def _combine_period_add(
    a: PeriodValue,
    b: PeriodValue,
    sign: int,
    basis: str,
    *,
    start: date | None,
    end: date,
) -> PeriodValue | None:
    if not a.usable:
        return _relabel_period(a, basis)
    if not b.usable:
        return _relabel_period(b, basis)
    if a.currency != b.currency:
        return None
    assert a.decimal_value is not None and b.decimal_value is not None
    val = a.decimal_value + (b.decimal_value * sign)
    status = "approximate" if "approximate" in {a.status, b.status} else "ok"
    return PeriodValue(
        status=status,
        decimal_value=val,
        raw_value=_format_decimal(val),
        available_ns=max(a.available_ns, b.available_ns),
        period_start=start,
        period_end=end,
        basis=basis,
        accessions=_join_accessions(a.accessions, b.accessions),
        tag=a.tag,
        currency=a.currency,
        reference_date=max(a.reference_date, b.reference_date),
    )


def _fill_derived_fallbacks(
    concept_periods: dict[str, dict[tuple[date | None, date], PeriodValue]],
    all_duration_keys: Sequence[tuple[date | None, date]],
    all_instant_keys: Sequence[tuple[date | None, date]],
    has_nci: bool,
) -> None:
    """Populate derived fallbacks for gross_profit, total_liabilities, and cash."""
    gp_map = concept_periods.setdefault("gross_profit", {})
    rev_map = concept_periods.get("revenue", {})
    cor_map = concept_periods.get("cost_of_revenue", {})
    for key in all_duration_keys:
        if key in gp_map:
            continue
        rev = rev_map.get(key)
        cor = cor_map.get(key)
        if rev is not None and cor is not None:
            pv = _combine_period_add(rev, cor, -1, "rev_minus_cor", start=key[0], end=key[1])
            if pv is not None:
                gp_map[key] = pv

    tl_map = concept_periods.setdefault("total_liabilities", {})
    le_map = concept_periods.get("liabilities_and_equity", {})
    ta_map = concept_periods.get("total_assets", {})
    eq_t_map = concept_periods.get("equity_total", {})
    eq_p_map = concept_periods.get("equity_parent", {})
    mi_map = concept_periods.get("minority_interest", {})
    for key in all_instant_keys:
        if key not in tl_map:
            le = le_map.get(key) or ta_map.get(key)
            eq_tot = eq_t_map.get(key)
            if eq_tot is None:
                ep = eq_p_map.get(key)
                mi = mi_map.get(key)
                if ep is not None and mi is not None:
                    eq_tot = _combine_period_add(ep, mi, 1, "eq_plus_mi", start=None, end=key[1])
                elif ep is not None and not has_nci:
                    eq_tot = ep
            if le is not None and eq_tot is not None:
                pv = _combine_period_add(le, eq_tot, -1, "le_minus_eq", start=None, end=key[1])
                if pv is not None:
                    tl_map[key] = pv

    cash_map = concept_periods.setdefault("cash", {})
    cr_map = concept_periods.get("cash_incl_restricted", {})
    for key in all_instant_keys:
        if key in cash_map:
            continue
        cr = cr_map.get(key)
        if cr is not None:
            cash_map[key] = _relabel_period(cr, "incl_restricted", force_approximate=True)

    for c_name in ("gross_profit", "total_liabilities", "cash"):
        if not concept_periods[c_name]:
            concept_periods.pop(c_name, None)


def _rescale_period_value(pv: PeriodValue, mult: Decimal, suffix: str) -> PeriodValue:
    assert pv.decimal_value is not None
    scaled = pv.decimal_value * mult
    return PeriodValue(
        status="approximate" if pv.usable else pv.status,
        decimal_value=scaled,
        raw_value=_format_decimal(scaled),
        available_ns=pv.available_ns,
        period_start=pv.period_start,
        period_end=pv.period_end,
        basis=f"{pv.basis}_{suffix}" if pv.basis else suffix,
        accessions=pv.accessions,
        tag=pv.tag,
        currency=pv.currency,
        reference_date=pv.reference_date,
    )


MIN_TRUSTED_SHARES = Decimal(100_000)
MAX_TRUSTED_SHARES = Decimal(50_000_000_000)
_SHARE_CONCEPTS = (
    "shares_outstanding_cover",
    "shares_outstanding_bs",
    "shares_weighted_diluted",
    "shares_weighted_basic",
)
_Split = Callable[[date | None, date | None], float]
_PeriodKey = tuple[date | None, date]
_Periods = dict[str, dict[_PeriodKey, PeriodValue]]


class _Share(NamedTuple):
    name: str
    key: _PeriodKey
    pv: PeriodValue


def _aligned(value: float, start: date, end: date, split: _Split | None) -> float:
    if split is None or start == end:
        return value
    ratio = split(start, end)
    return value * ratio if math.isfinite(ratio) and ratio > 0 else value


def _share_clusters(rows: list[_Share], split: _Split | None) -> list[list[_Share]]:
    """Compare only counts visible in this snapshot, on one split basis."""
    anchor = max(row.pv.reference_date or row.key[1] for row in rows)
    pairs = [
        (_aligned(float(v.decimal_value), v.reference_date or v.period_end, anchor, split), row)
        for row in rows
        if (v := row.pv).decimal_value is not None and MIN_TRUSTED_SHARES <= v.decimal_value <= MAX_TRUSTED_SHARES
    ]
    pairs.sort(key=lambda pair: pair[0])
    if not pairs:
        return []

    clusters: list[list[_Share]] = []
    values = [v for v, _ in pairs]
    gaps = [hi / lo for lo, hi in pairwise(values)]
    edges = [0, *(i + 1 for i, gap in enumerate(gaps) if gap > 50), len(values)]
    spans = list(pairwise(edges))
    while spans:
        start, stop = spans.pop()
        if values[stop - 1] / values[start] > 100:
            # Equal gaps split at the lower boundary first.
            cut = max(range(start, stop - 1), key=gaps.__getitem__) + 1
            spans.extend(((start, cut), (cut, stop)))
        else:
            clusters.append([row for _, row in pairs[start:stop]])
    return clusters


def _implied_shares(periods: _Periods, key: _PeriodKey) -> tuple[float, date] | None:
    income = periods.get("net_income", {}).get(key)
    if not income or not income.usable or not income.decimal_value:
        return None
    for name in ("eps_diluted", "eps_basic"):
        eps = periods.get(name, {}).get(key)
        if eps and eps.usable and eps.decimal_value and abs(eps.decimal_value) >= Decimal("0.0001"):
            return abs(float(income.decimal_value) / float(eps.decimal_value)), eps.reference_date or key[1]
    return None


def _counts_by_end(periods: _Periods) -> dict[date, tuple[float, date]]:
    """Prefer the shortest standard duration with usable income and per-share data."""
    by_end: dict[date, tuple[float, date]] = {}
    starts: dict[date, date] = {}
    for start, end in periods.get("net_income", {}):
        if start is None or not 60 <= (end - start).days <= 380 or start <= starts.get(end, date.min):
            continue
        implied = _implied_shares(periods, (start, end))
        if implied is not None:
            by_end[end] = implied
            starts[end] = start
    return by_end


def _trusted_shares(
    clusters: list[list[_Share]], by_end: dict[date, tuple[float, date]], split: _Split | None
) -> list[_Share]:
    if len(clusters) < 2:
        return clusters[0] if clusters else []

    # Repeated durations for a concept get only one vote per end date.
    counts = [{(row.key[1], row.name) for row in group} for group in clusters]
    by_group = [Counter(end for end, _ in votes) for votes in counts]
    totals: Counter[date] = Counter()
    for votes in by_group:
        totals.update(votes)
    scores = []
    for group, votes in zip(clusters, by_group, strict=True):
        supported = set()
        for _, (_, end), pv in group:
            basis = by_end.get(end)
            if basis is not None and pv.decimal_value:
                aligned = _aligned(*basis, pv.reference_date or end, split)
                if 0.2 <= aligned / float(pv.decimal_value) <= 5.0:
                    supported.add(end)
        wins = sum(count < totals[end] < 2 * count for end, count in votes.items())
        scores.append((len(votes), len(supported), wins))
    best = max(scores)
    return clusters[scores.index(best)] if scores.count(best) == 1 else []


def _nearest_share_reference(
    pv: PeriodValue,
    refs_by_ord: Mapping[int, list[PeriodValue]],
    sorted_ref_ords: Sequence[int],
    split: _Split | None,
) -> float | None:
    """Use the earlier date on an equal-distance tie and the median on that date."""
    target = pv.period_end.toordinal()
    i = bisect_left(sorted_ref_ords, target)
    near = sorted_ref_ords[max(0, i - 1) : i + 1]
    if not near:
        return None
    chosen = min(near, key=lambda day: (abs(day - target), day))
    if abs(chosen - target) > 400:
        return None
    return median(
        _aligned(ref.float_value, ref.reference_date or ref.period_end, pv.reference_date or pv.period_end, split)
        for ref in refs_by_ord[chosen]
    )


def _share_multiplier(ratio: float) -> tuple[Decimal, str] | None:
    if 500.0 <= ratio <= 2000.0:
        return Decimal(1000), "scaled_1e3"
    if 500_000.0 <= ratio <= 2_000_000.0:
        return Decimal(1000000), "scaled_1e6"
    if 5e-4 <= ratio <= 2e-3:
        return Decimal("0.001"), "scaled_1e-3"
    if 5e-7 <= ratio <= 2e-6:
        return Decimal("0.000001"), "scaled_1e-6"
    return None


def _rescale_shares(periods: _Periods, split: _Split | None) -> None:
    rows = [
        _Share(name, key, pv)
        for name in _SHARE_CONCEPTS
        for key, pv in periods.get(name, {}).items()
        if pv.usable and pv.decimal_value and pv.decimal_value > 0
    ]
    if not rows:
        return
    clusters = _share_clusters(rows, split)
    if len(clusters) == 1 and len(clusters[0]) == len(rows):
        return
    by_end = _counts_by_end(periods)
    trusted = _trusted_shares(clusters, by_end, split)
    protected = {(row.name, row.key) for row in trusted}
    refs: dict[int, list[PeriodValue]] = {}
    for row in trusted:
        refs.setdefault(row.key[1].toordinal(), []).append(row.pv)
    ends = sorted(refs)

    for name, key, pv in rows:
        if (name, key) in protected:
            continue
        value = pv.float_value
        if trusted:
            ref_val = _nearest_share_reference(pv, refs, ends, split)
        elif 0.0 < value < 50_000.0 or value > 50_000_000_000.0:
            implied = by_end.get(key[1]) if key[0] is None else _implied_shares(periods, key)
            if implied is None:
                continue
            ref_val = _aligned(*implied, pv.reference_date or key[1], split)
            if not 100_000.0 <= ref_val <= 50_000_000_000.0:
                continue
        else:
            continue
        if ref_val is not None and (scale := _share_multiplier(ref_val / value)):
            periods[name][key] = _rescale_period_value(pv, *scale)


def _rescale_eps(
    concept_periods: dict[str, dict[tuple[date | None, date], PeriodValue]],
    split_factor_fn: Callable[[date | None, date | None], float] | None = None,
) -> None:
    # Rescale EPS when eps * shares / net_income is off by ~1e3 or ~1e6
    ni_map = concept_periods.get("net_income", {})
    for eps_name, sh_pref in (
        ("eps_diluted", "shares_weighted_diluted"),
        ("eps_basic", "shares_weighted_basic"),
    ):
        eps_map = concept_periods.get(eps_name)
        if not eps_map or not ni_map:
            continue
        for key, pv in list(eps_map.items()):
            if not (pv.usable and pv.decimal_value is not None and pv.decimal_value != 0):
                continue
            ni_pv = ni_map.get(key)
            if not (ni_pv is not None and ni_pv.usable and ni_pv.decimal_value and ni_pv.decimal_value != 0):
                continue
            sh_pv = (
                concept_periods.get(sh_pref, {}).get(key)
                or concept_periods.get("shares_weighted_basic", {}).get(key)
                or concept_periods.get("shares_outstanding", {}).get((None, key[1]))
            )
            if sh_pv is None or not sh_pv.usable or not sh_pv.decimal_value or sh_pv.decimal_value <= 0:
                continue
            sh_f = float(sh_pv.decimal_value)
            if split_factor_fn is not None:
                f = split_factor_fn(sh_pv.reference_date, pv.reference_date)
                if f > 0 and math.isfinite(f):
                    sh_f *= f
            ratio = abs(float(pv.decimal_value) * sh_f / float(ni_pv.decimal_value))
            if 500.0 <= ratio <= 2000.0:
                eps_map[key] = _rescale_period_value(pv, Decimal("0.001"), "scaled_1e-3")
            elif 500_000.0 <= ratio <= 2_000_000.0:
                eps_map[key] = _rescale_period_value(pv, Decimal("0.000001"), "scaled_1e-6")
            elif 5e-4 <= ratio <= 2e-3:
                eps_map[key] = _rescale_period_value(pv, Decimal(1000), "scaled_1e3")
            elif 5e-7 <= ratio <= 2e-6:
                eps_map[key] = _rescale_period_value(pv, Decimal(1000000), "scaled_1e6")


def _sanitize_unit_scales(
    concept_periods: dict[str, dict[tuple[date | None, date], PeriodValue]],
    split_factor_fn: Callable[[date | None, date | None], float] | None = None,
) -> None:
    """Correct 1e3 / 1e6 filer unit errors on shares and EPS values."""
    _rescale_shares(concept_periods, split_factor_fn)

    # Rescale shares_outstanding composite too if cover/bs changed
    cov_map = concept_periods.get("shares_outstanding_cover", {})
    bs_map = concept_periods.get("shares_outstanding_bs", {})
    so_map = concept_periods.get("shares_outstanding")
    if so_map is not None:
        for key in list(so_map):
            cov = cov_map.get(key)
            bs = bs_map.get(key)
            if cov is not None:
                so_map[key] = _relabel_period(cov, "cover")
            elif bs is not None:
                so_map[key] = _relabel_period(bs, "balance_sheet")

    _rescale_eps(concept_periods, split_factor_fn)


def _scale_decimal_to_ref(
    pv: PeriodValue,
    unit_kind: str,
    target_ref: date,
    split_factor_fn: Callable[[date | None, date | None], float] | None,
) -> Decimal:
    assert pv.decimal_value is not None
    if split_factor_fn is None or unit_kind not in {"per_share", "shares"}:
        return pv.decimal_value
    f = split_factor_fn(pv.reference_date, target_ref)
    if f == 1.0 or not math.isfinite(f) or f <= 0.0:
        return pv.decimal_value
    factor_dec = Decimal(str(f))
    if unit_kind == "per_share":
        return pv.decimal_value / factor_dec
    return pv.decimal_value * factor_dec


def _split_ratio_between(
    events: Sequence[tuple[date, float]],
    d_from: date | None,
    d_to: date | None,
) -> float:
    """Cumulative split ratio (new/old) over ``(d_from, d_to]`` (inverted if reversed)."""
    if not events or d_from is None or d_to is None or d_from == d_to:
        return 1.0
    if d_from < d_to:
        prod = 1.0
        for ex_d, ratio in events:
            if d_from < ex_d <= d_to:
                prod *= ratio
        return prod
    prod = 1.0
    for ex_d, ratio in events:
        if d_to < ex_d <= d_from:
            prod *= ratio
    return 1.0 / prod if prod > 0.0 else 1.0


def _splits_from_actions(ca_df: pd.DataFrame, aids: list[str]) -> dict[str, list[tuple[date, float]]]:
    from .valuation import _is_share_changing_split

    out: dict[str, list[tuple[date, float]]] = {}
    work = ca_df
    id_col = "action_uid" if "action_uid" in work.columns else ("action_id" if "action_id" in work.columns else None)
    if id_col is not None and "observation_sequence" in work.columns:
        role_cols = [id_col, "asset_id", "role"] if "role" in work.columns else [id_col, "asset_id"]
        work = work.sort_values("observation_sequence").drop_duplicates(role_cols, keep="last")
    if "is_retracted" in work.columns:
        work = work[~work["is_retracted"].fillna(False).astype(bool)]
    if "status" in work.columns:
        work = work[work["status"].astype(str) != "withdrawn"]
    date_col = next(
        (c for c in ("effect_date", "ex_date", "date") if c in work.columns),
        None,
    )
    ratio_col = next(
        (c for c in ("split_ratio", "ratio_new_per_old", "ratio") if c in work.columns),
        None,
    )
    if date_col is not None and ratio_col is not None:
        aids_filter = set(aids) if aids else None
        for rec in work.to_dict("records"):
            aid = str(rec.get("asset_id") or "")
            if not aid or (aids_filter is not None and aid not in aids_filter):
                continue
            if str(rec.get("role") or "subject") != "subject":
                continue
            kind = str(rec.get("type") or rec.get("action_type") or rec.get("kind") or "").lower()
            if kind and kind not in {
                "split",
                "forward_split",
                "reverse_split",
                "stock_dividend",
            }:
                continue
            r_raw = pd.to_numeric(rec.get(ratio_col), errors="coerce")
            r = float(r_raw) if pd.notna(r_raw) and math.isfinite(float(r_raw)) else 0.0
            if r <= 0.0 or r == 1.0:
                continue
            old_raw = pd.to_numeric(rec.get("old_rate"), errors="coerce")
            new_raw = pd.to_numeric(rec.get("new_rate"), errors="coerce")
            old_r = float(old_raw) if pd.notna(old_raw) else None
            new_r = float(new_raw) if pd.notna(new_raw) else None
            if not _is_share_changing_split(kind, r, old_r, new_r):
                continue
            ex_d = _parse_iso_date(rec.get(date_col))
            if ex_d is not None:
                out.setdefault(aid, []).append((ex_d, r))
    for evs in out.values():
        evs.sort(key=lambda item: item[0])
    return out


def _extract_split_events(
    version_or_material: Any,
    asset_ids: Sequence[str] | None,
) -> dict[str, list[tuple[date, float]]]:
    """Load share-changing split events per asset_id from corporate_actions or daily_returns."""
    from .valuation import _is_share_changing_split

    aids = list(dict.fromkeys(str(a) for a in (asset_ids or ()) if a))
    has_ca = False
    ca_df = pd.DataFrame()
    has_dr = False
    dr_df = pd.DataFrame()

    if isinstance(version_or_material, Mapping):
        families = version_or_material.get("manifest", {}).get("data_families") or {}
        if "corporate_actions" in version_or_material or "corporate_actions" in families:
            has_ca = True
            raw_ca = version_or_material.get("corporate_actions")
            ca_df = raw_ca if isinstance(raw_ca, pd.DataFrame) else pd.DataFrame(raw_ca or [])
        elif "daily_returns" in version_or_material or "daily_returns" in families:
            has_dr = True
            raw_dr = version_or_material.get("daily_returns")
            dr_df = raw_dr if isinstance(raw_dr, pd.DataFrame) else pd.DataFrame(raw_dr or [])
    else:
        families = getattr(version_or_material, "manifest", {}).get("data_families") or {}
        if isinstance(families, Mapping) and "corporate_actions" in families:
            has_ca = True
            ca_fn = getattr(version_or_material, "corporate_actions", None)
            if callable(ca_fn):
                ca_df = ca_fn(aids or None)
            else:
                fam_fn = getattr(version_or_material, "family", None)
                ca_df = fam_fn("corporate_actions", aids or None) if callable(fam_fn) else pd.DataFrame()
        elif isinstance(families, Mapping) and "daily_returns" in families:
            has_dr = True
            tr_fn = getattr(version_or_material, "total_returns", None)
            if callable(tr_fn):
                dr_df = tr_fn(aids or None)
            else:
                fam_fn = getattr(version_or_material, "family", None)
                dr_df = fam_fn("daily_returns", aids or None) if callable(fam_fn) else pd.DataFrame()

    out: dict[str, list[tuple[date, float]]] = {}
    if has_ca and not ca_df.empty and "asset_id" in ca_df.columns:
        return _splits_from_actions(ca_df, aids)

    if has_dr and not dr_df.empty and {"asset_id", "date", "split_index"}.issubset(dr_df.columns):
        work = dr_df
        if "row_kind" in work.columns:
            work = work[work["row_kind"].astype(str) != "terminal"]
        aids_filter = set(aids) if aids else None
        si_by_asset: dict[str, list[tuple[date, float]]] = {}
        for rec in work.to_dict("records"):
            aid = str(rec.get("asset_id") or "")
            if not aid or (aids_filter is not None and aid not in aids_filter):
                continue
            d = _parse_iso_date(rec.get("date"))
            sp = pd.to_numeric(rec.get("split_index"), errors="coerce")
            if d is not None and pd.notna(sp) and float(sp) > 0.0:
                si_by_asset.setdefault(aid, []).append((d, float(sp)))
        for aid, pts in si_by_asset.items():
            pts.sort(key=lambda item: item[0])
            prev_sp = pts[0][1]
            for d, sp in pts[1:]:
                if prev_sp > 0.0 and abs(sp / prev_sp - 1.0) > 1e-6:
                    ratio = sp / prev_sp
                    if _is_share_changing_split("split", ratio):
                        out.setdefault(aid, []).append((d, ratio))
                    prev_sp = sp
        return out

    return out


def _cik_split_events(
    version_or_material: Any,
    ciks: Sequence[str] | None,
) -> dict[str, list[tuple[date, float]]]:
    """Map each CIK to its primary common-equity asset's split events."""
    from .valuation import _is_common_equity

    _, universe = _extract_manifest_and_universe(version_or_material)
    wanted = {c for c in (ciks or ()) if c} if ciks is not None else None
    is_common = {str(row.get("asset_id") or ""): _is_common_equity(row) for row in universe if row.get("asset_id")}
    asset_of_cik: dict[str, str] = {}
    for row in sorted(
        universe,
        key=lambda r: (str(r.get("symbol") or "~"), str(r.get("asset_id") or "")),
    ):
        aid = str(row.get("asset_id") or "")
        cik = _valid_cik(str(row.get("cik") or ""))
        if (
            cik
            and aid
            and row.get("issuer_mapping_status") == "verified"
            and is_common.get(aid, True)
            and (wanted is None or cik in wanted)
            and cik not in asset_of_cik
        ):
            asset_of_cik[cik] = aid
    ih_df = _optional_family(version_or_material, "issuer_history")
    if ih_df is not None and not ih_df.empty:
        for row in ih_df.to_dict("records"):
            if str(row.get("status") or "") != "verified":
                continue
            cik = _valid_cik(str(row.get("cik") or ""))
            aid = str(row.get("asset_id") or "")
            if (
                cik
                and aid
                and is_common.get(aid, True)
                and (wanted is None or cik in wanted)
                and cik not in asset_of_cik
            ):
                asset_of_cik[cik] = aid
    if not asset_of_cik:
        return {}
    asset_splits = _extract_split_events(version_or_material, list(dict.fromkeys(asset_of_cik.values())))
    return {cik: asset_splits[aid] for cik, aid in asset_of_cik.items() if aid in asset_splits}


def _net_income_for_period(
    get: Callable[[str], PeriodValue | None], start: date | None, end: date, has_nci: bool
) -> PeriodValue | None:
    par = get("net_income_parent")
    if par is not None:
        return _relabel_period(par, "parent")
    tot = get("net_income_total")
    nci = get("net_income_nci")
    if tot is not None and nci is not None:
        return _combine_period_add(tot, nci, -1, "total_minus_nci", start=start, end=end)
    if tot is not None and not has_nci:
        return _relabel_period(tot, "total_no_nci")
    com = get("net_income_common")
    if com is not None:
        return _relabel_period(com, "common_approx", force_approximate=True)
    if tot is not None:
        return _relabel_period(tot, "total_approx", force_approximate=True)
    return None


def _equity_for_period(
    get: Callable[[str], PeriodValue | None], start: date | None, end: date, has_nci: bool
) -> PeriodValue | None:
    par = get("equity_parent")
    if par is not None:
        return _relabel_period(par, "parent")
    tot = get("equity_total")
    mi = get("minority_interest")
    if tot is not None and mi is not None:
        return _combine_period_add(tot, mi, -1, "total_minus_nci", start=start, end=end)
    if tot is not None and not has_nci:
        return _relabel_period(tot, "total_no_nci")
    if tot is not None:
        return _relabel_period(tot, "total_approx", force_approximate=True)
    return None


def _total_debt_for_period(
    get: Callable[[str], PeriodValue | None], start: date | None, end: date
) -> PeriodValue | None:
    dc = get("debt_current")
    ltd_nc = get("long_term_debt_noncurrent")
    ltd = get("long_term_debt")
    stb = get("short_term_borrowings")
    ltd_c = get("long_term_debt_current")
    if dc is not None and ltd_nc is not None:
        return _combine_period_add(dc, ltd_nc, 1, "dc_ltdnc", start=start, end=end)
    if ltd is not None and stb is not None:
        return _combine_period_add(ltd, stb, 1, "ltd_stb", start=start, end=end)
    if ltd_c is not None and ltd_nc is not None:
        pair = _combine_period_add(ltd_c, ltd_nc, 1, "ltdc_ltdnc", start=start, end=end)
        if pair is not None and stb is not None and pair.usable:
            return _combine_period_add(pair, stb, 1, "ltdc_ltdnc", start=start, end=end)
        return pair
    if ltd is not None and dc is None and (ltd_c is None or ltd_nc is None):
        return _relabel_period(ltd, "ltd_stb")
    if ltd_nc is not None and dc is None and ltd_c is None:
        if stb is not None:
            return _combine_period_add(ltd_nc, stb, 1, "dc_ltdnc", start=start, end=end)
        return _relabel_period(ltd_nc, "dc_ltdnc")
    if dc is not None and ltd_nc is None and ltd is None and ltd_c is None:
        return _relabel_period(dc, "dc_ltdnc")
    return None


def _fiscal_year_starts(
    fy_periods: set[tuple[date, date]], ytd_starts: set[date], q3m_periods: Sequence[tuple[date, date]]
) -> list[date]:
    # Candidate FY starts: (start, priority) where 0=FY, 1=YTD 6M/9M, 2=prior FY end + 1d
    raw_starts: list[tuple[date, int]] = []
    for s, e in fy_periods:
        raw_starts.append((s, 0))
        raw_starts.append((e + timedelta(days=1), 2))
    for s in ytd_starts:
        raw_starts.append((s, 1))

    raw_starts.sort(key=lambda item: (item[0], item[1]))
    clusters: list[list[tuple[date, int]]] = []
    for s, prio in raw_starts:
        if clusters and (s - clusters[-1][0][0]).days <= 3:
            clusters[-1].append((s, prio))
        else:
            clusters.append([(s, prio)])

    fy_starts = [min(cluster, key=lambda item: (item[1], item[0]))[0] for cluster in clusters]

    # Add standalone 3M starts only if not covered by an existing fiscal year window.
    # When an earlier comparative 3M period precedes an established FY start, infer
    # the prior fiscal year start by stepping back whole years first.
    for qs, qe in q3m_periods:
        if any(-3 <= (qs - s).days <= 349 for s in fy_starts):
            continue
        inferred: date | None = None
        for anchor in fy_starts:
            if anchor <= qs:
                continue
            cand = anchor
            while (cand - qs).days > 3:
                cand = _prev_year_date(cand)
            if -3 <= (qs - cand).days <= 349 and qe < anchor:
                inferred = cand
                break
        fy_starts.append(inferred if inferred is not None else qs)
        fy_starts.sort()
    return fy_starts


def _calendar_slots(
    fy_starts: Sequence[date],
    duration_periods: set[tuple[date, date]],
    fy_periods: set[tuple[date, date]],
    q3m_periods: Sequence[tuple[date, date]],
    interim_lengths: Mapping[date, set[int]],
) -> list[_FiscalYearSlots]:
    ordered_periods = sorted(duration_periods)
    start_days = [start.toordinal() for start, _ in ordered_periods]
    slots_list: list[_FiscalYearSlots] = []
    for idx, s in enumerate(fy_starts):
        next_s = fy_starts[idx + 1] if idx + 1 < len(fy_starts) else None
        e1 = e2 = e3 = e4 = None
        start_day = s.toordinal()
        first = bisect_left(start_days, start_day - 3)
        last = bisect_right(start_days, start_day + 3)
        for ps, pe in ordered_periods[first:last]:
            days = _inclusive_days(ps, pe)
            if 77 <= days <= 105:
                e1 = pe if e1 is None or pe > e1 else e1
            elif 168 <= days <= 196:
                e2 = pe if e2 is None or pe > e2 else e2
            elif 259 <= days <= 287:
                e3 = pe if e3 is None or pe > e3 else e3
            elif 350 <= days <= 380 and (ps, pe) in fy_periods:
                e4 = pe if e4 is None or pe > e4 else e4

        for qs, qe in q3m_periods:
            if None not in (e1, e2, e3, e4) or (next_s is not None and qs >= next_s):
                break
            if next_s is not None and qe >= next_s:
                continue
            offset = (qs - s).days
            if e1 is None and -3 <= offset <= 15:
                e1 = qe
            elif e2 is None and (
                (e1 is not None and abs((qs - (e1 + timedelta(days=1))).days) <= 3) or (74 <= offset <= 108)
            ):
                e2 = qe
            elif e3 is None and (
                (e2 is not None and abs((qs - (e2 + timedelta(days=1))).days) <= 3) or (165 <= offset <= 199)
            ):
                e3 = qe
            elif e4 is None and (
                (e3 is not None and abs((qs - (e3 + timedelta(days=1))).days) <= 3) or (256 <= offset <= 290)
            ):
                e4 = qe

        # Require all three same-start interims and preserve conflicting fiscal slots.
        twelve_week_interims = (
            (e3 is None or _inclusive_days(s, e3) == 252)
            and {84, 168, 252}.issubset(interim_lengths.get(s, ()))
            and (e4 is None or _inclusive_days(s, e4) in {364, 371})
        )
        slots_list.append(_FiscalYearSlots(s, e1, e2, e3, e4, twelve_week_interims))
    return slots_list


def _pick_direct_3m(
    start_days: Sequence[int],
    dur_entries: Sequence[tuple[int, date, int, PeriodValue]],
    expected_start: date | None,
    fy_start: date,
    slot_range: tuple[int, int],
    *,
    expected_end: date | None,
    upper_end: date | None,
) -> PeriodValue | None:
    fy_day = fy_start.toordinal()
    slot_first, slot_last = fy_day + slot_range[0], fy_day + slot_range[1]
    first, last = slot_first, slot_last
    expected_day = expected_start.toordinal() if expected_start else None
    if expected_day is not None:
        margin = 5 if expected_end is not None else 3
        first = min(first, expected_day - margin)
        last = max(last, expected_day + margin)

    lo = bisect_left(start_days, first)
    hi = bisect_right(start_days, last)
    best: tuple[date, int] | None = None
    match: PeriodValue | None = None
    for ps, pe, days, pv in dur_entries[lo:hi]:
        if not (77 <= days <= 105):
            continue
        if upper_end is not None and pe >= upper_end:
            continue
        start_matches = expected_day is not None and (
            abs(ps - expected_day) <= 3
            or (abs(ps - expected_day) <= 5 and expected_end is not None and abs((pe - expected_end).days) <= 3)
        )
        if slot_first <= ps <= slot_last or start_matches:
            key = (pe, ps)
            if best is None or key > best:
                best, match = key, pv
    return match


def _pick_ytd(
    start_days: Sequence[int],
    dur_entries: Sequence[tuple[int, date, int, PeriodValue]],
    fy_start: date,
    min_days: int,
    max_days: int,
    *,
    fy_periods: set[tuple[date, date]] | None = None,
) -> PeriodValue | None:
    fy_day = fy_start.toordinal()
    lo = bisect_left(start_days, fy_day - 3)
    hi = bisect_right(start_days, fy_day + 3)
    best: tuple[date, int] | None = None
    match: PeriodValue | None = None
    for ps, pe, days, pv in dur_entries[lo:hi]:
        if not (min_days <= days <= max_days):
            continue
        if fy_periods is not None and (date.fromordinal(ps), pe) not in fy_periods:
            continue
        key = (pe, ps)
        if best is None or key > best:
            best, match = key, pv
    return match


def _ttm_bridge(
    e: date,
    current_periods: Sequence[PeriodValue],
    annual_ends: Sequence[int],
    fy_by_end: Mapping[date, PeriodValue],
    periods_by_start: Mapping[int, list[tuple[int, int, PeriodValue]]],
) -> PeriodValue | None:
    for ytd_cur in current_periods:
        assert ytd_cur.period_start is not None
        s_cur = ytd_cur.period_start
        len_cur = _inclusive_days(s_cur, e)
        expected_annual_end = s_cur.toordinal() - 1
        annual_first = bisect_left(annual_ends, expected_annual_end - 5)
        annual_last = bisect_right(annual_ends, expected_annual_end + 5)
        fy_prev = None
        for end in reversed(annual_ends[annual_first:annual_last]):
            annual = fy_by_end[date.fromordinal(end)]
            if annual.usable and annual.period_start is not None and annual.currency == ytd_cur.currency:
                fy_prev = annual
                break
        if fy_prev is None:
            continue
        assert fy_prev.period_start is not None
        prior_start = fy_prev.period_start.toordinal()
        expected_prior_end = _prev_year_date(e)
        matches = []
        for start in range(prior_start - 3, prior_start + 4):
            for order, days, period in periods_by_start.get(start, ()):
                distance = abs((period.period_end - expected_prior_end).days)
                if period.currency == ytd_cur.currency and distance <= 7 and abs(days - len_cur) <= 7:
                    matches.append((distance, order, period))
        if not matches:
            continue
        # Equal-distance periods keep the order of the original period map.
        ytd_prev = min(matches)[2]
        ttm_start = ytd_prev.period_end + timedelta(days=1)
        if not (350 <= _inclusive_days(ttm_start, e) <= 380):
            continue
        assert (
            fy_prev.decimal_value is not None
            and ytd_cur.decimal_value is not None
            and ytd_prev.decimal_value is not None
        )
        val = fy_prev.decimal_value + ytd_cur.decimal_value - ytd_prev.decimal_value
        st = "approximate" if "approximate" in {fy_prev.status, ytd_cur.status, ytd_prev.status} else "ok"
        return PeriodValue(
            status=st,
            decimal_value=val,
            raw_value=_format_decimal(val),
            available_ns=max(
                fy_prev.available_ns,
                ytd_cur.available_ns,
                ytd_prev.available_ns,
            ),
            period_start=ttm_start,
            period_end=e,
            basis="ytd_bridge",
            accessions=_join_accessions(
                fy_prev.accessions,
                ytd_cur.accessions,
                ytd_prev.accessions,
            ),
            tag=ytd_cur.tag,
            currency=ytd_cur.currency,
            reference_date=max(
                fy_prev.reference_date,
                ytd_cur.reference_date,
                ytd_prev.reference_date,
            ),
        )
    return None


def _annual_values_by_end(
    fy_periods: set[tuple[date, date]], period_map: Mapping[tuple[date | None, date], PeriodValue]
) -> dict[date, PeriodValue]:
    fy_by_end: dict[date, PeriodValue] = {}
    for fy_start, fy_end in sorted(fy_periods):
        pv = period_map.get((fy_start, fy_end))
        if pv is not None:
            prev = fy_by_end.get(fy_end)
            if prev is None or (pv.period_start or date.min) >= (prev.period_start or date.min):
                fy_by_end[fy_end] = pv
    return fy_by_end


class IssuerStateMachine:
    """Pure-Python point-in-time state machine for one CIK."""

    def __init__(
        self,
        cik: str,
        *,
        target_views: Sequence[str] | None = None,
        record_quarters: Collection[str] = (),
        split_factor_fn: Callable[[date | None, date | None], float] | None = None,
        snapshot_callback: Callable[
            [
                int,
                Mapping[str, Mapping[tuple[date, int], PeriodValue]],
                Mapping[str, Mapping[tuple[date | None, date], PeriodValue]],
            ],
            None,
        ]
        | None = None,
        update_ledger: bool = True,
        record_revisions: bool = False,
    ) -> None:
        self.cik = cik
        self._split_factor_fn = split_factor_fn
        # Opt-in: keep each later change of a ledger quarter as (available_ns, value).
        self._record_revisions = bool(record_revisions)
        self._snapshot_callback = snapshot_callback
        self._update_ledger = bool(update_ledger)
        if target_views is None:
            views_list: list[str] = []
            for name, spec in ALL_CONCEPTS.items():
                for suffix in views_for_concept(spec):
                    views_list.append(f"{name}_{suffix}")
            self.target_views = tuple(views_list)
        else:
            self.target_views = tuple(dict.fromkeys(target_views))

        self._parsed_views: list[tuple[str, str, str]] = [(v, *parse_view_name(v)) for v in self.target_views]
        self.record_quarters: tuple[str, ...] = tuple(dict.fromkeys(record_quarters))
        self._needs_fiscal_calendar = bool(self.record_quarters) or any(
            suffix not in {"i", "i_yoy"} for _, _, suffix in self._parsed_views
        )
        self.current: dict[str, FactVersion] = {}
        self.by_period: dict[tuple[str, date | None, date], set[str]] = {}
        self._base_values: dict[tuple[str, date | None, date], PeriodValue] = {}
        self.last_emitted: dict[str, tuple[Any, ...]] = {}
        self.rows: list[_StateRow] = []
        self.annual_only_steps: list[tuple[int, bool]] = []
        self.quarter_ledger: dict[tuple[str, date], dict[str, Any]] = {}

    def ingest(self, versions: Sequence[FactVersion]) -> None:
        """Process all sorted ``FactVersion`` items for this issuer."""
        idx = 0
        total = len(versions)
        while idx < total:
            batch_clock = versions[idx].available_ns
            end_idx = idx + 1
            while end_idx < total and versions[end_idx].available_ns == batch_clock:
                end_idx += 1
            self._apply_batch(versions[idx:end_idx], batch_clock)
            idx = end_idx

    def _apply_batch(self, batch: Sequence[FactVersion], batch_clock: int) -> None:
        # An observation can move between periods. Invalidate both affected values
        # and let the next refresh evaluate each period after the whole batch.
        for version in batch:
            previous = self.current.get(version.fact_id)
            if previous is not None:
                old_key = (previous.concept, previous.period_start, previous.period_end)
                bucket = self.by_period.get(old_key)
                if bucket is not None:
                    self._base_values.pop(old_key, None)
                    bucket.discard(version.fact_id)
                    if not bucket:
                        del self.by_period[old_key]
            if version.is_retracted:
                self.current.pop(version.fact_id, None)
            else:
                self.current[version.fact_id] = version
                new_key = (version.concept, version.period_start, version.period_end)
                self.by_period.setdefault(new_key, set()).add(version.fact_id)
                self._base_values.pop(new_key, None)

        self._refresh_views(batch_clock)

    def _evaluate_base(self, concept_name: str, start: date | None, end: date) -> PeriodValue | None:
        fact_ids = self.by_period.get((concept_name, start, end))
        if not fact_ids:
            return None
        active = [self.current[fid] for fid in fact_ids]
        max_order = max(v.order_key for v in active)
        at_order = [v for v in active if v.order_key == max_order]
        best_rank = min(v.tag_rank for v in at_order)
        candidates = [v for v in at_order if v.tag_rank == best_rank]

        # Prefer USD when dual-currency convenience facts share the same tag and clock.
        currencies = {v.currency for v in candidates}
        if len(currencies) > 1:
            chosen_ccy = "USD" if "USD" in currencies else min(currencies)
            candidates = [v for v in candidates if v.currency == chosen_ccy]

        avail_ns = max(v.available_ns for v in candidates)
        # Keep the representative fact's accession first in the provenance.
        candidates.sort(key=lambda v: v.fact_id)
        first = candidates[0]
        accessions = _join_accessions(*(v.accession for v in candidates))
        if any(v.decimal_value is None for v in candidates):
            return PeriodValue(
                status="invalid_value",
                decimal_value=None,
                raw_value=first.raw_value,
                available_ns=avail_ns,
                period_start=start,
                period_end=end,
                basis="reported",
                accessions=accessions,
                tag=first.tag,
                currency=first.currency,
                reference_date=first.reference_date,
            )
        distinct_values = {v.decimal_value for v in candidates}
        if len(distinct_values) > 1:
            return PeriodValue(
                status="ambiguous",
                decimal_value=None,
                raw_value=None,
                available_ns=avail_ns,
                period_start=start,
                period_end=end,
                basis="reported",
                accessions=accessions,
                tag=first.tag,
                currency=first.currency,
                reference_date=first.reference_date,
            )
        return PeriodValue(
            status="ok",
            decimal_value=first.decimal_value,
            raw_value=first.raw_value,
            available_ns=avail_ns,
            period_start=start,
            period_end=end,
            basis="reported",
            accessions=accessions,
            tag=first.tag,
            currency=first.currency,
            reference_date=first.reference_date,
        )

    def _evaluate_composite_period(
        self,
        name: str,
        start: date | None,
        end: date,
        base_cache: Mapping[tuple[str, date | None, date], PeriodValue],
        has_nci: bool,
    ) -> PeriodValue | None:
        def get(c: str) -> PeriodValue | None:
            return base_cache.get((c, start, end))

        if name == "revenue":
            tot = get("revenue_total")
            con = get("revenue_contracts")
            if (
                tot is not None
                and con is not None
                and tot.usable
                and con.usable
                and tot.currency == con.currency
                and tot.decimal_value is not None
                and con.decimal_value is not None
                and con.decimal_value > 0
                and tot.decimal_value < con.decimal_value * Decimal("0.5")
            ):
                return _relabel_period(con, "contracts_override", force_approximate=True)
            if tot is not None:
                return _relabel_period(tot, "total")
            if con is not None:
                return _relabel_period(con, "contracts")
            return None

        if name == "net_income":
            return _net_income_for_period(get, start, end, has_nci)

        if name == "equity":
            return _equity_for_period(get, start, end, has_nci)

        if name == "shares_outstanding":
            cov = get("shares_outstanding_cover")
            if cov is not None:
                return _relabel_period(cov, "cover")
            bs = get("shares_outstanding_bs")
            if bs is not None:
                return _relabel_period(bs, "balance_sheet")
            return None

        if name == "fcf":
            ocf = get("operating_cash_flow")
            capex = get("capex")
            if ocf is not None and capex is not None:
                return _combine_period_add(ocf, capex, -1, "ocf_minus_capex", start=start, end=end)
            return None

        if name == "ebitda":
            oi = get("operating_income")
            da = get("d_and_a")
            if oi is not None and da is not None:
                return _combine_period_add(oi, da, 1, "oi_plus_da", start=start, end=end)
            return None

        if name == "total_debt":
            return _total_debt_for_period(get, start, end)

        return None

    def _is_annual_period_fact(self, v: FactVersion) -> bool:
        if v.period_start is None:
            return False
        days = _inclusive_days(v.period_start, v.period_end)
        if not (350 <= days <= 380):
            return False
        if v.form_base:
            return v.form_base in PERIODIC_ANNUAL_FORMS
        return v.period_kind_hint != "quarter"

    def _build_fiscal_calendar(
        self,
    ) -> tuple[list[_FiscalYearSlots], set[tuple[date, date]]]:
        duration_periods: set[tuple[date, date]] = set()
        fy_periods: set[tuple[date, date]] = set()
        ytd_starts: set[date] = set()
        quarter_periods: set[tuple[date, date]] = set()
        interim_lengths: dict[date, set[int]] = {}

        for v in self.current.values():
            if v.period_start is None:
                continue
            pair = (v.period_start, v.period_end)
            duration_periods.add(pair)
            days = _inclusive_days(v.period_start, v.period_end)
            if days in {84, 168, 252} and v.form_base == "10-Q" and v.decimal_value is not None:
                interim_lengths.setdefault(v.period_start, set()).add(days)
            if self._is_annual_period_fact(v):
                fy_periods.add(pair)
            elif 168 <= days <= 196 or 259 <= days <= 287:
                if not v.form_base or v.form_base in PERIODIC_QUARTER_FORMS or v.form_base in PERIODIC_ANNUAL_FORMS:
                    ytd_starts.add(v.period_start)
            elif 77 <= days <= 105:
                quarter_periods.add(pair)

        q3m_periods = sorted(quarter_periods)

        fy_starts = _fiscal_year_starts(fy_periods, ytd_starts, q3m_periods)
        slots = _calendar_slots(fy_starts, duration_periods, fy_periods, q3m_periods, interim_lengths)
        return slots, fy_periods

    def _subtract_ytd(
        self,
        spec: Concept | CompositeSpec,
        cur_ytd: PeriodValue,
        prev_ytd: PeriodValue,
        basis: str,
        *,
        approx: bool = False,
        long_q4: bool = False,
    ) -> PeriodValue | None:
        assert cur_ytd.period_start is not None and prev_ytd.period_start is not None
        if abs((cur_ytd.period_start - prev_ytd.period_start).days) > 3:
            return None
        d_start = prev_ytd.period_end + timedelta(days=1)
        d_end = cur_ytd.period_end
        days = _inclusive_days(d_start, d_end)
        if not (77 <= days <= 105 or (long_q4 and days in {112, 119})):
            return None
        if not cur_ytd.usable:
            return PeriodValue(
                status=cur_ytd.status,
                decimal_value=None,
                raw_value=None,
                available_ns=cur_ytd.available_ns,
                period_start=d_start,
                period_end=d_end,
                basis=basis,
                accessions=cur_ytd.accessions,
                tag=cur_ytd.tag,
                currency=cur_ytd.currency,
                reference_date=cur_ytd.reference_date,
            )
        if not prev_ytd.usable:
            return PeriodValue(
                status=prev_ytd.status,
                decimal_value=None,
                raw_value=None,
                available_ns=prev_ytd.available_ns,
                period_start=d_start,
                period_end=d_end,
                basis=basis,
                accessions=prev_ytd.accessions,
                tag=prev_ytd.tag,
                currency=prev_ytd.currency,
                reference_date=prev_ytd.reference_date,
            )
        if cur_ytd.currency != prev_ytd.currency:
            return None
        assert cur_ytd.decimal_value is not None and prev_ytd.decimal_value is not None
        target_ref = max(cur_ytd.reference_date, prev_ytd.reference_date)
        cur_val = _scale_decimal_to_ref(cur_ytd, spec.unit_kind, target_ref, self._split_factor_fn)
        prev_val = _scale_decimal_to_ref(prev_ytd, spec.unit_kind, target_ref, self._split_factor_fn)
        val = cur_val - prev_val
        status = "approximate" if approx or "approximate" in {cur_ytd.status, prev_ytd.status} else "ok"
        return PeriodValue(
            status=status,
            decimal_value=val,
            raw_value=_format_decimal(val),
            available_ns=max(cur_ytd.available_ns, prev_ytd.available_ns),
            period_start=d_start,
            period_end=d_end,
            basis=basis,
            accessions=_join_accessions(cur_ytd.accessions, prev_ytd.accessions),
            tag=cur_ytd.tag,
            currency=cur_ytd.currency,
            reference_date=target_ref,
        )

    def _ttm_from_quarters(
        self,
        spec: Concept | CompositeSpec,
        e: date,
        usable_quarters_by_end: Mapping[date, PeriodValue],
        quarter_ends: Sequence[int],
    ) -> PeriodValue | None:
        def prev_quarter(current: PeriodValue) -> PeriodValue | None:
            assert current.period_start is not None
            expected_end = current.period_start.toordinal() - 1
            earliest = expected_end - 5
            latest = min(expected_end + 5, current.period_end.toordinal() - 1)
            position = bisect_right(quarter_ends, latest)
            while position and quarter_ends[position - 1] >= earliest:
                position -= 1
                previous = usable_quarters_by_end[date.fromordinal(quarter_ends[position])]
                if previous.currency == current.currency:
                    return previous
            return None

        is_eps = spec.name in {"eps_diluted", "eps_basic"}
        q4 = usable_quarters_by_end.get(e)
        if q4 is not None and q4.period_start is not None:
            q3 = prev_quarter(q4)
            q2 = prev_quarter(q3) if q3 is not None and q3.period_start is not None else None
            q1 = prev_quarter(q2) if q2 is not None and q2.period_start is not None else None
            if (
                q1 is not None
                and q2 is not None
                and q3 is not None
                and q1.period_start is not None
                and 350 <= _inclusive_days(q1.period_start, q4.period_end) <= 380
            ):
                assert (
                    q1.decimal_value is not None
                    and q2.decimal_value is not None
                    and q3.decimal_value is not None
                    and q4.decimal_value is not None
                )
                target_ref = max(q.reference_date for q in (q1, q2, q3, q4))
                val = (
                    _scale_decimal_to_ref(q1, spec.unit_kind, target_ref, self._split_factor_fn)
                    + _scale_decimal_to_ref(q2, spec.unit_kind, target_ref, self._split_factor_fn)
                    + _scale_decimal_to_ref(q3, spec.unit_kind, target_ref, self._split_factor_fn)
                    + _scale_decimal_to_ref(q4, spec.unit_kind, target_ref, self._split_factor_fn)
                )
                st = "approximate" if (is_eps or any(q.status == "approximate" for q in (q1, q2, q3, q4))) else "ok"
                return PeriodValue(
                    status=st,
                    decimal_value=val,
                    raw_value=_format_decimal(val),
                    available_ns=max(
                        q1.available_ns,
                        q2.available_ns,
                        q3.available_ns,
                        q4.available_ns,
                    ),
                    period_start=q1.period_start,
                    period_end=q4.period_end,
                    basis="quarter_sum",
                    accessions=_join_accessions(
                        q1.accessions,
                        q2.accessions,
                        q3.accessions,
                        q4.accessions,
                    ),
                    tag=q4.tag,
                    currency=q4.currency,
                    reference_date=target_ref,
                )
        return None

    def _fill_twelve_week_interims(
        self,
        spec: Concept | CompositeSpec,
        s: date,
        q3: PeriodValue | None,
        q4: PeriodValue | None,
        *,
        period_map: Mapping[tuple[date | None, date], PeriodValue],
        start_days: Sequence[int],
        dur_entries: Sequence[tuple[int, date, int, PeriodValue]],
        fy_periods: set[tuple[date, date]],
    ) -> tuple[PeriodValue | None, PeriodValue | None]:
        ytd36 = period_map.get((s, s + timedelta(days=251)))
        if ytd36 is not None:
            if q3 is None or not q3.usable:
                ytd24 = period_map.get((s, s + timedelta(days=167)))
                if ytd24 is not None:
                    weekly_q3 = self._subtract_ytd(spec, ytd36, ytd24, "ytd_difference")
                    if weekly_q3 is not None and weekly_q3.usable:
                        q3 = weekly_q3
            if q4 is None or not q4.usable:
                fy_pv = _pick_ytd(start_days, dur_entries, s, 350, 380, fy_periods=fy_periods)
                if fy_pv is not None and fy_pv.period_start == s and _inclusive_days(s, fy_pv.period_end) in {364, 371}:
                    weekly_q4 = self._subtract_ytd(spec, fy_pv, ytd36, "fy_minus_ytd", long_q4=True)
                    if weekly_q4 is not None and weekly_q4.usable:
                        q4 = weekly_q4
        return q3, q4

    def _derive_quarters_for_concept(
        self,
        spec: Concept | CompositeSpec,
        slots_list: Sequence[_FiscalYearSlots],
        fy_periods: set[tuple[date, date]],
        period_map: Mapping[tuple[date | None, date], PeriodValue],
    ) -> dict[tuple[date, int], PeriodValue]:
        """Return ``(fy_start, quarter_num) -> PeriodValue`` for 1..4."""
        result: dict[tuple[date, int], PeriodValue] = {}
        if not period_map:
            return result

        # Bound candidates by start day before applying the quarter's eligibility rules.
        dur_entries: list[tuple[int, date, int, PeriodValue]] = []
        for (ps, pe), pv in period_map.items():
            if ps is not None:
                dur_entries.append((ps.toordinal(), pe, _inclusive_days(ps, pe), pv))
        dur_entries.sort(key=lambda item: item[0])
        start_days = [entry[0] for entry in dur_entries]

        is_eps = spec.name in {"eps_diluted", "eps_basic"}

        for idx, slots in enumerate(slots_list):
            s = slots.start
            upper_end = slots_list[idx + 1].start if idx + 1 < len(slots_list) else None

            q1 = _pick_direct_3m(start_days, dur_entries, s, s, (-3, 15), expected_end=slots.e1, upper_end=upper_end)
            if q1 is not None:
                result[(s, 1)] = q1

            e1_ref = q1.period_end if q1 is not None else slots.e1
            q2 = _pick_direct_3m(
                start_days,
                dur_entries,
                e1_ref + timedelta(days=1) if e1_ref is not None else None,
                s,
                (74, 108),
                expected_end=slots.e2,
                upper_end=upper_end,
            )
            if q2 is None and spec.additive:
                ytd6 = _pick_ytd(start_days, dur_entries, s, 168, 196)
                ytd3 = _pick_ytd(start_days, dur_entries, s, 77, 105)
                if ytd6 is not None and ytd3 is not None:
                    q2 = self._subtract_ytd(spec, ytd6, ytd3, "ytd_difference")
            if q2 is not None:
                result[(s, 2)] = q2

            e2_ref = q2.period_end if q2 is not None else slots.e2
            q3 = _pick_direct_3m(
                start_days,
                dur_entries,
                e2_ref + timedelta(days=1) if e2_ref is not None else None,
                s,
                (165, 199),
                expected_end=slots.e3,
                upper_end=upper_end,
            )
            if q3 is None and spec.additive:
                ytd9 = _pick_ytd(start_days, dur_entries, s, 259, 287)
                ytd6 = _pick_ytd(start_days, dur_entries, s, 168, 196)
                if ytd9 is not None and ytd6 is not None:
                    q3 = self._subtract_ytd(spec, ytd9, ytd6, "ytd_difference")

            e3_ref = q3.period_end if q3 is not None else slots.e3
            q4 = _pick_direct_3m(
                start_days,
                dur_entries,
                e3_ref + timedelta(days=1) if e3_ref is not None else None,
                s,
                (256, 290),
                expected_end=slots.e4,
                upper_end=upper_end,
            )
            if q4 is None and (spec.additive or is_eps):
                fy_pv = _pick_ytd(start_days, dur_entries, s, 350, 380, fy_periods=fy_periods)
                ytd9 = _pick_ytd(start_days, dur_entries, s, 259, 287)
                if fy_pv is not None and ytd9 is not None:
                    q4 = self._subtract_ytd(
                        spec,
                        fy_pv,
                        ytd9,
                        "fy_minus_ytd_approx" if is_eps else "fy_minus_ytd",
                        approx=is_eps,
                    )
                elif (
                    is_eps
                    and fy_pv is not None
                    and q1 is not None
                    and q2 is not None
                    and q3 is not None
                    and q1.usable
                    and q2.usable
                    and q3.usable
                    and fy_pv.usable
                    and len({q1.currency, q2.currency, q3.currency, fy_pv.currency}) == 1
                ):
                    d_start = q3.period_end + timedelta(days=1)
                    d_end = fy_pv.period_end
                    if 77 <= _inclusive_days(d_start, d_end) <= 105:
                        assert (
                            fy_pv.decimal_value is not None
                            and q1.decimal_value is not None
                            and q2.decimal_value is not None
                            and q3.decimal_value is not None
                        )
                        target_ref = max(
                            fy_pv.reference_date,
                            q1.reference_date,
                            q2.reference_date,
                            q3.reference_date,
                        )
                        val = _scale_decimal_to_ref(fy_pv, spec.unit_kind, target_ref, self._split_factor_fn) - (
                            _scale_decimal_to_ref(q1, spec.unit_kind, target_ref, self._split_factor_fn)
                            + _scale_decimal_to_ref(q2, spec.unit_kind, target_ref, self._split_factor_fn)
                            + _scale_decimal_to_ref(q3, spec.unit_kind, target_ref, self._split_factor_fn)
                        )
                        q4 = PeriodValue(
                            status="approximate",
                            decimal_value=val,
                            raw_value=_format_decimal(val),
                            available_ns=max(
                                fy_pv.available_ns,
                                q1.available_ns,
                                q2.available_ns,
                                q3.available_ns,
                            ),
                            period_start=d_start,
                            period_end=d_end,
                            basis="fy_minus_ytd_approx",
                            accessions=_join_accessions(
                                fy_pv.accessions,
                                q1.accessions,
                                q2.accessions,
                                q3.accessions,
                            ),
                            tag=fy_pv.tag,
                            currency=fy_pv.currency,
                            reference_date=target_ref,
                        )
            # Preserve the existing concept-specific choices, including Q4's original Q3
            # reference. Use the inferred weekly calendar only for missing usable quarters.
            if spec.additive and slots.twelve_week_interims:
                q3, q4 = self._fill_twelve_week_interims(
                    spec,
                    s,
                    q3,
                    q4,
                    period_map=period_map,
                    start_days=start_days,
                    dur_entries=dur_entries,
                    fy_periods=fy_periods,
                )
            if q3 is not None:
                result[(s, 3)] = q3
            if q4 is not None:
                result[(s, 4)] = q4

        return result

    def _derive_ttm_for_concept(
        self,
        spec: Concept | CompositeSpec,
        fy_periods: set[tuple[date, date]],
        period_map: Mapping[tuple[date | None, date], PeriodValue],
        quarters_map: Mapping[tuple[date, int], PeriodValue],
    ) -> dict[date, PeriodValue]:
        """Return ``period_end -> PeriodValue`` for trailing 12-month series."""
        result: dict[date, PeriodValue] = {}
        if not period_map and not quarters_map:
            return result

        fy_by_end = _annual_values_by_end(fy_periods, period_map)

        usable_quarters_by_end: dict[date, PeriodValue] = {}
        for (ps, pe), pv in period_map.items():
            if ps is not None and 77 <= _inclusive_days(ps, pe) <= 105 and pv.usable:
                usable_quarters_by_end[pe] = pv
        for pv in quarters_map.values():
            if pv.usable:
                usable_quarters_by_end[pv.period_end] = pv
        quarter_ends = sorted(end.toordinal() for end in usable_quarters_by_end)

        candidate_ends: set[date] = set(fy_by_end) | {pv.period_end for pv in quarters_map.values()}
        if spec.additive:
            ytd_by_end: dict[date, list[PeriodValue]] = {}
            periods_by_start: dict[int, list[tuple[int, int, PeriodValue]]] = {}
            for order, ((ps, pe), pv) in enumerate(period_map.items()):
                if ps is None:
                    continue
                days = _inclusive_days(ps, pe)
                in_ytd_range = 77 <= days <= 290
                if in_ytd_range:
                    candidate_ends.add(pe)
                if pv.usable:
                    periods_by_start.setdefault(ps.toordinal(), []).append((order, days, pv))
                    if in_ytd_range:
                        ytd_by_end.setdefault(pe, []).append(pv)
            for ytd in ytd_by_end.values():
                ytd.sort(
                    key=lambda pv: _inclusive_days(pv.period_start or pv.period_end, pv.period_end),
                    reverse=True,
                )

            annual_ends = sorted(end.toordinal() for end in fy_by_end)

        for e in sorted(candidate_ends):
            # 1. Fiscal year end -> reported/composite FY directly.
            fy_pv = fy_by_end.get(e)
            if fy_pv is not None and fy_pv.usable:
                result[e] = PeriodValue(
                    status=fy_pv.status,
                    decimal_value=fy_pv.decimal_value,
                    raw_value=fy_pv.raw_value,
                    available_ns=fy_pv.available_ns,
                    period_start=fy_pv.period_start,
                    period_end=fy_pv.period_end,
                    basis="fiscal_year",
                    accessions=fy_pv.accessions,
                    tag=fy_pv.tag,
                    currency=fy_pv.currency,
                    reference_date=fy_pv.reference_date,
                )
                continue

            # 2. YTD bridge: FY_prev + YTD_cur(S, e) - YTD_prev(S_prev, e - 1y +-7d).
            if spec.additive:
                bridged = _ttm_bridge(e, ytd_by_end.get(e, ()), annual_ends, fy_by_end, periods_by_start)
                if bridged is not None:
                    result[e] = bridged
                    continue

            # 3. Sum of 4 contiguous quarters spanning 350..380 days.
            quarter_sum = self._ttm_from_quarters(spec, e, usable_quarters_by_end, quarter_ends)
            if quarter_sum is not None:
                result[e] = quarter_sum
                continue

            if fy_pv is not None:
                result[e] = PeriodValue(
                    status=fy_pv.status,
                    decimal_value=None,
                    raw_value=None,
                    available_ns=fy_pv.available_ns,
                    period_start=fy_pv.period_start,
                    period_end=fy_pv.period_end,
                    basis="fiscal_year",
                    accessions=fy_pv.accessions,
                    tag=fy_pv.tag,
                    currency=fy_pv.currency,
                    reference_date=fy_pv.reference_date,
                )

        return result

    def _update_quarter_ledger(
        self,
        batch_clock: int,
        slots_list: Sequence[_FiscalYearSlots],
        concept_periods: Mapping[str, Mapping[tuple[date | None, date], PeriodValue]],
        quarters_by_concept: Mapping[str, Mapping[tuple[date, int], PeriodValue]],
    ) -> None:
        if not self.record_quarters:
            return
        slots_by_start = {s.start: s for s in slots_list}
        for c_name in self.record_quarters:
            q_map = quarters_by_concept.get(c_name, {})
            if not q_map:
                continue
            p_map = concept_periods.get(c_name, {})
            prior_pool_by_key: dict[tuple[date | None, date], PeriodValue] = {}
            for (ps, pe), pv in p_map.items():
                if ps is not None and 77 <= _inclusive_days(ps, pe) <= 105 and pv.usable:
                    prior_pool_by_key[(ps, pe)] = pv
            for pv in q_map.values():
                if pv.usable:
                    prior_pool_by_key[(pv.period_start, pv.period_end)] = pv
            prior_pool = list(prior_pool_by_key.values())

            for (fy_start, q_num), pv in sorted(q_map.items()):
                if not pv.usable or pv.period_start is None:
                    continue
                num = pv.float_value
                if not np.isfinite(num):
                    continue
                slots = slots_by_start.get(fy_start)
                fy_end = slots.e4 if slots is not None else None
                ledger_key = (c_name, pv.period_end)
                existing = self.quarter_ledger.get(ledger_key)
                if existing is None:
                    exp_end = _prev_year_date(pv.period_end)
                    cur_days = _inclusive_days(pv.period_start, pv.period_end)
                    matches = [
                        cand
                        for cand in prior_pool
                        if cand.period_start is not None
                        and cand.currency == pv.currency
                        and cand.period_end < pv.period_end
                        and abs((cand.period_end - exp_end).days) <= 7
                        and abs(_inclusive_days(cand.period_start, cand.period_end) - cur_days) <= 7
                    ]
                    prior_val = float("nan")
                    prior_end: date | None = None
                    if matches:
                        best_prior = min(
                            matches,
                            key=lambda cand: (
                                abs((cand.period_end - exp_end).days),
                                -cand.period_end.toordinal(),
                            ),
                        )
                        prior_val = best_prior.float_value
                        prior_end = best_prior.period_end
                    first_acc = pv.accessions.split(",")[0].strip() if pv.accessions else ""
                    self.quarter_ledger[ledger_key] = {
                        "cik": self.cik,
                        "concept": c_name,
                        "fiscal_year_start": fy_start,
                        "fiscal_year_end": fy_end,
                        "fiscal_quarter": q_num,
                        "period_start": pv.period_start,
                        "period_end": pv.period_end,
                        "value_first": num,
                        "decimal_latest": pv.decimal_value,
                        "available_at_first": batch_clock,
                        "basis_first": pv.basis,
                        "status_first": pv.status,
                        "accession_first": first_acc,
                        "prior_year_value_first": prior_val,
                        "prior_year_period_end_first": prior_end,
                        "reference_date_first": pv.reference_date,
                        "value_latest": num,
                        "available_at_latest": batch_clock,
                        "currency": pv.currency,
                    }
                    if self._record_revisions:
                        self.quarter_ledger[ledger_key]["revisions"] = []
                else:
                    existing["fiscal_year_start"] = fy_start
                    existing["fiscal_quarter"] = q_num
                    if fy_end is not None:
                        existing["fiscal_year_end"] = fy_end
                    if pv.decimal_value != existing["decimal_latest"]:
                        existing["decimal_latest"] = pv.decimal_value
                        existing["value_latest"] = num
                        existing["available_at_latest"] = batch_clock
                        if self._record_revisions:
                            existing["revisions"].append((int(batch_clock), num))

    def _is_currently_annual_only(self) -> bool:
        has_annual = False
        for v in self.current.values():
            if v.form_base in PERIODIC_QUARTER_FORMS:
                return False
            if v.period_start is not None:
                days = _inclusive_days(v.period_start, v.period_end)
                if days < 350:
                    return False
                if self._is_annual_period_fact(v):
                    has_annual = True
        return has_annual

    def _period_values(self) -> dict[str, dict[tuple[date | None, date], PeriodValue]]:
        concept_periods: dict[str, dict[tuple[date | None, date], PeriodValue]] = {}
        for key in self.by_period:
            pv = self._base_values.get(key)
            if pv is None:
                pv = self._evaluate_base(*key)
                if pv is None:
                    continue
                self._base_values[key] = pv
            c_name, start, end = key
            concept_periods.setdefault(c_name, {})[(start, end)] = pv

        has_nci = any(
            pv.usable and pv.decimal_value != 0
            for name in ("net_income_nci", "minority_interest")
            for pv in concept_periods.get(name, {}).values()
        )

        # Use (start, end) order for ties in selectors that consume composite maps.
        all_duration_keys = sorted({(ps, pe) for (_, ps, pe) in self._base_values if ps is not None})
        all_instant_keys = sorted({(None, pe) for (_, ps, pe) in self._base_values if ps is None})
        for comp_name, comp_spec in COMPOSITES.items():
            keys = all_instant_keys if comp_spec.kind == "instant" else all_duration_keys
            comp_map: dict[tuple[date | None, date], PeriodValue] = {}
            for ps, pe in keys:
                pv = self._evaluate_composite_period(comp_name, ps, pe, self._base_values, has_nci)
                if pv is not None:
                    comp_map[(ps, pe)] = pv
            if comp_map:
                concept_periods[comp_name] = comp_map
        _fill_derived_fallbacks(concept_periods, all_duration_keys, all_instant_keys, has_nci)
        _sanitize_unit_scales(concept_periods, self._split_factor_fn)
        return concept_periods

    def _quarter_views(
        self,
        needed_quarters: set[str],
        slots_list: Sequence[_FiscalYearSlots],
        fy_periods: set[tuple[date, date]],
        concept_periods: Mapping[str, dict[tuple[date | None, date], PeriodValue]],
    ) -> dict[str, dict[tuple[date, int], PeriodValue]]:
        quarters_by_concept: dict[str, dict[tuple[date, int], PeriodValue]] = {}
        for c_name in needed_quarters:
            if c_name in CONCEPTS:
                quarters_by_concept[c_name] = self._derive_quarters_for_concept(
                    CONCEPTS[c_name],
                    slots_list,
                    fy_periods,
                    concept_periods.get(c_name, {}),
                )
        for c_name in needed_quarters:
            if c_name in COMPOSITES:
                comp_q = self._derive_quarters_for_concept(
                    COMPOSITES[c_name],
                    slots_list,
                    fy_periods,
                    concept_periods.get(c_name, {}),
                )
                if c_name in {"fcf", "ebitda"}:
                    leg_a, leg_b, sign, basis_label = (
                        ("operating_cash_flow", "capex", -1, "ocf_minus_capex")
                        if c_name == "fcf"
                        else ("operating_income", "d_and_a", 1, "oi_plus_da")
                    )
                    qa_map = quarters_by_concept.get(leg_a, {})
                    qb_map = quarters_by_concept.get(leg_b, {})
                    for q_key in sorted(qa_map.keys() & qb_map.keys()):
                        if q_key in comp_q:
                            continue
                        pa_v, pb_v = qa_map[q_key], qb_map[q_key]
                        if (
                            pa_v.usable
                            and pb_v.usable
                            and pa_v.currency == pb_v.currency
                            and pa_v.period_start is not None
                            and pb_v.period_start is not None
                            and abs((pa_v.period_start - pb_v.period_start).days) <= 3
                            and abs((pa_v.period_end - pb_v.period_end).days) <= 3
                        ):
                            assert pa_v.decimal_value is not None and pb_v.decimal_value is not None
                            val = pa_v.decimal_value + pb_v.decimal_value * sign
                            st = "approximate" if "approximate" in {pa_v.status, pb_v.status} else "ok"
                            comp_q[q_key] = PeriodValue(
                                status=st,
                                decimal_value=val,
                                raw_value=_format_decimal(val),
                                available_ns=max(pa_v.available_ns, pb_v.available_ns),
                                period_start=pa_v.period_start,
                                period_end=pa_v.period_end,
                                basis=basis_label,
                                accessions=_join_accessions(pa_v.accessions, pb_v.accessions),
                                tag=pa_v.tag,
                                currency=pa_v.currency,
                                reference_date=max(pa_v.reference_date, pb_v.reference_date),
                            )
                quarters_by_concept[c_name] = comp_q
        return quarters_by_concept

    def _trailing_views(
        self,
        needed_ttm: set[str],
        fy_periods: set[tuple[date, date]],
        concept_periods: Mapping[str, dict[tuple[date | None, date], PeriodValue]],
        quarters_by_concept: Mapping[str, dict[tuple[date, int], PeriodValue]],
    ) -> dict[str, dict[date, PeriodValue]]:
        ttm_by_concept: dict[str, dict[date, PeriodValue]] = {}
        for c_name in needed_ttm:
            if c_name in CONCEPTS:
                ttm_by_concept[c_name] = self._derive_ttm_for_concept(
                    CONCEPTS[c_name],
                    fy_periods,
                    concept_periods.get(c_name, {}),
                    quarters_by_concept.get(c_name, {}),
                )
        for c_name in needed_ttm:
            if c_name in COMPOSITES:
                comp_ttm = self._derive_ttm_for_concept(
                    COMPOSITES[c_name],
                    fy_periods,
                    concept_periods.get(c_name, {}),
                    quarters_by_concept.get(c_name, {}),
                )
                if c_name in {"fcf", "ebitda"}:
                    leg_a, leg_b, sign, basis_label = (
                        ("operating_cash_flow", "capex", -1, "ocf_minus_capex")
                        if c_name == "fcf"
                        else ("operating_income", "d_and_a", 1, "oi_plus_da")
                    )
                    ta_map = ttm_by_concept.get(leg_a, {})
                    tb_map = ttm_by_concept.get(leg_b, {})
                    for e_a, pa_v in ta_map.items():
                        if e_a in comp_ttm or not pa_v.usable:
                            continue
                        matching_b = [
                            pb_v
                            for e_b, pb_v in tb_map.items()
                            if pb_v.usable
                            and abs((e_a - e_b).days) <= 3
                            and pa_v.currency == pb_v.currency
                            and pa_v.period_start is not None
                            and pb_v.period_start is not None
                            and abs((pa_v.period_start - pb_v.period_start).days) <= 3
                        ]
                        if matching_b:
                            pb_v = min(
                                matching_b,
                                key=lambda cand: abs((cand.period_end - e_a).days),
                            )
                            assert pa_v.decimal_value is not None and pb_v.decimal_value is not None
                            val = pa_v.decimal_value + pb_v.decimal_value * sign
                            st = "approximate" if "approximate" in {pa_v.status, pb_v.status} else "ok"
                            comp_ttm[e_a] = PeriodValue(
                                status=st,
                                decimal_value=val,
                                raw_value=_format_decimal(val),
                                available_ns=max(pa_v.available_ns, pb_v.available_ns),
                                period_start=pa_v.period_start,
                                period_end=pa_v.period_end,
                                basis=basis_label,
                                accessions=_join_accessions(pa_v.accessions, pb_v.accessions),
                                tag=pa_v.tag,
                                currency=pa_v.currency,
                                reference_date=max(pa_v.reference_date, pb_v.reference_date),
                            )
                ttm_by_concept[c_name] = comp_ttm
        return ttm_by_concept

    def _refresh_views(self, batch_clock: int) -> None:
        is_annual_only = self._is_currently_annual_only()
        if not self.annual_only_steps or self.annual_only_steps[-1][1] != is_annual_only:
            self.annual_only_steps.append((batch_clock, is_annual_only))

        concept_periods = self._period_values()

        slots_list, fy_periods = self._build_fiscal_calendar() if self._needs_fiscal_calendar else ([], set())

        needed_ttm = {c_name for _, c_name, suffix in self._parsed_views if suffix in {"ttm", "ttm_yoy"}}
        if "fcf" in needed_ttm:
            needed_ttm.update({"operating_cash_flow", "capex"})
        if "ebitda" in needed_ttm:
            needed_ttm.update({"operating_income", "d_and_a"})

        needed_quarters = (
            {c_name for _, c_name, suffix in self._parsed_views if suffix in {"q", "q_yoy", "ttm", "ttm_yoy"}}
            | set(self.record_quarters)
            | needed_ttm
        )
        if "fcf" in needed_quarters:
            needed_quarters.update({"operating_cash_flow", "capex"})
        if "ebitda" in needed_quarters:
            needed_quarters.update({"operating_income", "d_and_a"})

        quarters_by_concept = self._quarter_views(needed_quarters, slots_list, fy_periods, concept_periods)

        if self._snapshot_callback is not None:
            self._snapshot_callback(batch_clock, quarters_by_concept, concept_periods)

        if self._update_ledger:
            self._update_quarter_ledger(batch_clock, slots_list, concept_periods, quarters_by_concept)

        ttm_by_concept = self._trailing_views(needed_ttm, fy_periods, concept_periods, quarters_by_concept)

        for view_name, c_name, suffix in self._parsed_views:
            chosen = self._select_view_state(
                c_name,
                suffix,
                concept_periods.get(c_name, {}),
                quarters_by_concept.get(c_name, {}),
                ttm_by_concept.get(c_name, {}),
                fy_periods=fy_periods,
                is_annual_only=is_annual_only,
            )
            if chosen is None:
                if view_name in self.last_emitted and self.last_emitted[view_name][0] != "metric_missing":
                    tombstone = (
                        "metric_missing",
                        None,
                        None,
                        None,
                        "",
                        "",
                        "",
                        "",
                        None,
                    )
                    self.last_emitted[view_name] = tombstone
                    self.rows.append(
                        _StateRow(
                            self.cik,
                            view_name,
                            batch_clock,
                            float("nan"),
                            None,
                            "metric_missing",
                            None,
                            None,
                            "",
                            "",
                            "",
                            "",
                            None,
                        )
                    )
                continue

            signature = (
                chosen.status,
                chosen.decimal_value,
                chosen.period_start,
                chosen.period_end,
                chosen.basis,
                chosen.accessions,
                chosen.tag,
                chosen.currency,
                chosen.reference_date,
            )
            if self.last_emitted.get(view_name) == signature:
                continue
            self.last_emitted[view_name] = signature
            num = chosen.float_value
            status = "invalid_value" if chosen.usable and not np.isfinite(num) else chosen.status
            self.rows.append(
                _StateRow(
                    self.cik,
                    view_name,
                    batch_clock,
                    num if status in {"ok", "approximate"} else float("nan"),
                    chosen.raw_value,
                    status,
                    chosen.period_start,
                    chosen.period_end,
                    chosen.basis,
                    chosen.accessions,
                    chosen.tag,
                    chosen.currency,
                    chosen.reference_date,
                )
            )

    def _select_view_state(
        self,
        c_name: str,
        suffix: str,
        p_map: Mapping[tuple[date | None, date], PeriodValue],
        q_map: Mapping[tuple[date, int], PeriodValue],
        ttm_map: Mapping[date, PeriodValue],
        *,
        fy_periods: set[tuple[date, date]],
        is_annual_only: bool,
    ) -> PeriodValue | None:
        if suffix.endswith("_yoy"):
            return self._select_yoy_state(
                c_name,
                suffix[:-4],
                p_map,
                q_map,
                ttm_map,
                fy_periods=fy_periods,
                is_annual_only=is_annual_only,
            )

        if suffix == "i":
            instants = [pv for (ps, _), pv in p_map.items() if ps is None]
            if not instants:
                return None
            return max(instants, key=lambda pv: pv.period_end)

        if suffix == "fy":
            fys = [pv for (ps, pe), pv in p_map.items() if ps is not None and (ps, pe) in fy_periods]
            if not fys:
                if p_map:
                    latest = max(p_map.values(), key=lambda pv: pv.period_end)
                    return PeriodValue(
                        status="period_unavailable",
                        decimal_value=None,
                        raw_value=None,
                        available_ns=latest.available_ns,
                        period_start=latest.period_start,
                        period_end=latest.period_end,
                        basis="",
                        accessions=latest.accessions,
                        tag=latest.tag,
                        currency=latest.currency,
                        reference_date=latest.reference_date,
                    )
                return None
            return max(fys, key=lambda pv: (pv.period_end, pv.period_start or date.min))

        if suffix == "q":
            if is_annual_only:
                if p_map:
                    latest = max(p_map.values(), key=lambda pv: pv.period_end)
                    return PeriodValue(
                        status="annual_only",
                        decimal_value=None,
                        raw_value=None,
                        available_ns=latest.available_ns,
                        period_start=latest.period_start,
                        period_end=latest.period_end,
                        basis="",
                        accessions=latest.accessions,
                        tag=latest.tag,
                        currency=latest.currency,
                        reference_date=latest.reference_date,
                    )
                return None
            if q_map:
                return max(
                    q_map.values(),
                    key=lambda pv: (pv.period_end, pv.period_start or date.min),
                )
            if p_map:
                latest = max(p_map.values(), key=lambda pv: pv.period_end)
                return PeriodValue(
                    status="period_unavailable",
                    decimal_value=None,
                    raw_value=None,
                    available_ns=latest.available_ns,
                    period_start=latest.period_start,
                    period_end=latest.period_end,
                    basis="",
                    accessions=latest.accessions,
                    tag=latest.tag,
                    currency=latest.currency,
                    reference_date=latest.reference_date,
                )
            return None

        if suffix == "ttm":
            usable_ttms = [pv for pv in ttm_map.values() if pv.usable]
            if usable_ttms:
                return max(usable_ttms, key=lambda pv: pv.period_end)
            if ttm_map:
                return max(ttm_map.values(), key=lambda pv: pv.period_end)
            if p_map:
                latest = max(p_map.values(), key=lambda pv: pv.period_end)
                return PeriodValue(
                    status="period_unavailable",
                    decimal_value=None,
                    raw_value=None,
                    available_ns=latest.available_ns,
                    period_start=latest.period_start,
                    period_end=latest.period_end,
                    basis="",
                    accessions=latest.accessions,
                    tag=latest.tag,
                    currency=latest.currency,
                    reference_date=latest.reference_date,
                )
            return None

        return None

    def _select_yoy_state(
        self,
        c_name: str,
        base_suffix: str,
        p_map: Mapping[tuple[date | None, date], PeriodValue],
        q_map: Mapping[tuple[date, int], PeriodValue],
        ttm_map: Mapping[date, PeriodValue],
        *,
        fy_periods: set[tuple[date, date]],
        is_annual_only: bool,
    ) -> PeriodValue | None:
        cur = self._select_view_state(
            c_name,
            base_suffix,
            p_map,
            q_map,
            ttm_map,
            fy_periods=fy_periods,
            is_annual_only=is_annual_only,
        )
        if cur is None:
            return None
        if not cur.usable:
            return PeriodValue(
                status=cur.status,
                decimal_value=None,
                raw_value=None,
                available_ns=cur.available_ns,
                period_start=cur.period_start,
                period_end=cur.period_end,
                basis=cur.basis,
                accessions=cur.accessions,
                tag=cur.tag,
                currency=cur.currency,
                reference_date=cur.reference_date,
            )

        if base_suffix == "i":
            candidates = [pv for (ps, _), pv in p_map.items() if ps is None]
        elif base_suffix == "fy":
            candidates = [pv for (ps, pe), pv in p_map.items() if ps is not None and (ps, pe) in fy_periods]
        elif base_suffix == "ttm":
            candidates = list(ttm_map.values())
        else:  # "q"
            pool: dict[tuple[date | None, date], PeriodValue] = {}
            for (ps, pe), pv in p_map.items():
                if ps is not None and 77 <= _inclusive_days(ps, pe) <= 105:
                    pool[(ps, pe)] = pv
            for pv in q_map.values():
                pool[(pv.period_start, pv.period_end)] = pv
            candidates = list(pool.values())

        exp_end = _prev_year_date(cur.period_end)
        near_end = [
            pv for pv in candidates if pv.period_end < cur.period_end and abs((pv.period_end - exp_end).days) <= 7
        ]
        if base_suffix == "i":
            matched = near_end
        else:
            assert cur.period_start is not None
            cur_days = _inclusive_days(cur.period_start, cur.period_end)
            matched = [
                pv
                for pv in near_end
                if pv.period_start is not None and abs(_inclusive_days(pv.period_start, pv.period_end) - cur_days) <= 7
            ]

        def _err(status_code: str, prior_pv: PeriodValue | None = None) -> PeriodValue:
            acc = _join_accessions(cur.accessions, prior_pv.accessions) if prior_pv is not None else cur.accessions
            avail = max(cur.available_ns, prior_pv.available_ns) if prior_pv is not None else cur.available_ns
            return PeriodValue(
                status=status_code,
                decimal_value=None,
                raw_value=None,
                available_ns=avail,
                period_start=cur.period_start,
                period_end=cur.period_end,
                basis=cur.basis,
                accessions=acc,
                tag=cur.tag,
                currency=cur.currency,
                reference_date=cur.reference_date,
            )

        if not matched:
            has_unverified = any(
                pv.period_end < cur.period_end
                and (pv.period_end <= exp_end + timedelta(days=7) or abs((pv.period_end - exp_end).days) <= 60)
                for pv in candidates
            )
            return _err("unverified_prior_period" if has_unverified else "prior_unavailable")

        prior = min(
            matched,
            key=lambda pv: (
                abs((pv.period_end - exp_end).days),
                -pv.period_end.toordinal(),
            ),
        )
        if not prior.usable or prior.decimal_value is None:
            return _err(prior.status, prior)
        if cur.currency != prior.currency:
            return _err("unit_unavailable", prior)
        if prior.decimal_value == 0:
            return _err("zero_prior", prior)
        if prior.decimal_value < 0:
            return _err("nonpositive_prior", prior)

        assert cur.decimal_value is not None
        unit_kind = ALL_CONCEPTS[c_name].unit_kind
        prior_val = _scale_decimal_to_ref(prior, unit_kind, cur.reference_date, self._split_factor_fn)
        if prior_val == 0:
            return _err("zero_prior", prior)
        if prior_val < 0:
            return _err("nonpositive_prior", prior)
        growth = (cur.decimal_value - prior_val) / prior_val
        st = "approximate" if "approximate" in {cur.status, prior.status} else "ok"
        return PeriodValue(
            status=st,
            decimal_value=growth,
            raw_value=_format_decimal(growth),
            available_ns=max(cur.available_ns, prior.available_ns),
            period_start=cur.period_start,
            period_end=cur.period_end,
            basis=cur.basis,
            accessions=_join_accessions(cur.accessions, prior.accessions),
            tag=cur.tag,
            currency=cur.currency,
            reference_date=cur.reference_date,
        )


def _extract_manifest_and_universe(
    version_or_material: Any,
) -> tuple[Mapping[str, Any], list[dict[str, Any]]]:
    if isinstance(version_or_material, Mapping):
        manifest = version_or_material.get("manifest", {})
        universe = version_or_material.get("universe", [])
    else:
        manifest = getattr(version_or_material, "manifest", {})
        universe = getattr(version_or_material, "universe", [])
    records = universe.to_dict("records") if isinstance(universe, pd.DataFrame) else list(universe)
    return manifest, records


def _optional_family(version_or_material: Any, name: str, symbols: Sequence[str] | None = None) -> pd.DataFrame | None:
    if isinstance(version_or_material, Mapping):
        frame = version_or_material.get(name)
        if frame is None:
            return None
        return frame if isinstance(frame, pd.DataFrame) else pd.DataFrame(frame)
    manifest = getattr(version_or_material, "manifest", {})
    families = manifest.get("data_families", {}) if isinstance(manifest, dict) else {}
    if name not in families:
        return None
    reader = getattr(version_or_material, "family", None)
    if callable(reader):
        return reader(name, symbols)
    return None


def asset_at(version_or_material: Any, symbol: str, session: str | date) -> str | None:
    """Resolve ``symbol`` at ``session`` using ``symbol_history`` when available."""
    day_obj = clocks.day(session)
    day_s = day_obj.isoformat()
    target = symbol.strip().upper()
    if not target:
        return None
    sym_hist = _optional_family(version_or_material, "symbol_history")
    if sym_hist is not None and not sym_hist.empty:
        sym_col = sym_hist["symbol"].astype(str).str.upper()
        vf = sym_hist["valid_from"].fillna("").astype(str)
        vt = sym_hist["valid_to"].fillna("").astype(str)
        vt_eff = vt.where(vt != "", "9999-12-31")
        status = (
            sym_hist["status"].fillna("").astype(str)
            if "status" in sym_hist.columns
            else pd.Series("verified", index=sym_hist.index)
        )
        matched = sym_hist[
            (sym_col == target) & (vf <= day_s) & (day_s <= vt_eff) & status.isin({"verified", "provisional"})
        ]
        if matched.empty:
            return None
        verified = matched[status.loc[matched.index] == "verified"]
        chosen = verified if not verified.empty else matched
        ids = list(dict.fromkeys(chosen["asset_id"].astype(str)))
        return ids[0] if len(ids) == 1 else None

    _, universe = _extract_manifest_and_universe(version_or_material)
    ids = list(dict.fromkeys(str(row["asset_id"]) for row in universe if str(row.get("symbol", "")).upper() == target))
    return ids[0] if len(ids) == 1 else None


def _resolve_sample_ciks(
    version_or_material: Any,
    asset_ids: Sequence[str],
    sessions: Sequence[Any],
) -> tuple[list[str], list[str]]:
    """Return ``(ciks, missing_reasons)`` per row where ``cik == ''`` when unmapped."""
    if len(asset_ids) != len(sessions):
        raise ValueError("asset_ids and sessions must have equal length")
    if not asset_ids:
        return [], []
    days = [clocks.day(s).isoformat() for s in sessions]
    unique_assets = list(dict.fromkeys(str(a) for a in asset_ids))
    iss_hist = _optional_family(version_or_material, "issuer_history", unique_assets)
    if iss_hist is not None:
        by_asset: dict[str, list[tuple[str, str, str, str]]] = {}
        if not iss_hist.empty:
            for row in iss_hist.to_dict("records"):
                aid = str(row.get("asset_id", ""))
                vf = str(row.get("valid_from") or "")
                vt = str(row.get("valid_to") or "") or "9999-12-31"
                st = str(row.get("status") or "")
                cik = _valid_cik(str(row.get("cik") or "")) or ""
                by_asset.setdefault(aid, []).append((vf, vt, st, cik))
        ciks_out: list[str] = []
        reasons_out: list[str] = []
        for aid, day_s in zip(asset_ids, days, strict=False):
            intervals = by_asset.get(str(aid), ())
            matched_cik = ""
            reason = "mapping_missing"
            for vf, vt, st, cik in intervals:
                if vf <= day_s <= vt:
                    if st == "verified" and cik:
                        matched_cik = cik
                        reason = ""
                        break
                    if st == "not_sec_filer":
                        reason = "issuer_not_sec_filer"
            ciks_out.append(matched_cik)
            reasons_out.append(reason)
        return ciks_out, reasons_out

    _, universe = _extract_manifest_and_universe(version_or_material)
    by_aid: dict[str, tuple[str, str]] = {}
    for row in universe:
        aid = str(row["asset_id"])
        st = str(row.get("issuer_mapping_status") or "")
        cik = _valid_cik(str(row.get("cik") or "")) or ""
        if st == "verified" and cik:
            by_aid[aid] = (cik, "")
        elif st == "not_sec_filer":
            by_aid[aid] = ("", "issuer_not_sec_filer")
        else:
            by_aid[aid] = ("", "mapping_missing")
    ciks_out = []
    reasons_out = []
    for aid in asset_ids:
        cik, reason = by_aid.get(str(aid), ("", "mapping_missing"))
        ciks_out.append(cik)
        reasons_out.append(reason)
    return ciks_out, reasons_out


def cik_at(
    version_or_material: Any,
    asset_ids: Sequence[str],
    sessions: Sequence[str | date],
) -> pd.Series:
    """Point-in-time verified 10-digit CIK per ``(asset_id, session)`` (or ``''``)."""
    ciks, _ = _resolve_sample_ciks(version_or_material, asset_ids, sessions)
    return pd.Series(ciks, dtype="object", name="cik")


def _iter_fact_frames(
    version_or_material: Any,
    ciks: Sequence[str] | None,
) -> tuple[Mapping[str, Any], Iterable[pd.DataFrame]]:
    manifest, universe = _extract_manifest_and_universe(version_or_material)
    wanted_ciks = None if ciks is None else sorted({cik for c in ciks if (cik := _valid_cik(str(c))) is not None})
    if wanted_ciks is not None and not wanted_ciks:
        return manifest, []
    if isinstance(version_or_material, Mapping):
        facts = version_or_material.get("fundamentals")
        frame = facts if isinstance(facts, pd.DataFrame) else pd.DataFrame(facts or [])
        if not frame.empty and wanted_ciks is not None and "cik" in frame.columns:
            padded = frame["cik"].astype(str).str.zfill(10)
            frame = frame[padded.isin(set(wanted_ciks))]
        return manifest, [frame]

    iterator_fn = getattr(version_or_material, "iter_fundamentals", None)
    if callable(iterator_fn):
        return manifest, iterator_fn(ciks=wanted_ciks)

    # Duck-typed version fallback via fundamentals()
    if wanted_ciks is not None:
        wanted_set = set(wanted_ciks)
        symbol_set: dict[str, None] = {
            str(row["asset_id"]): None for row in universe if (_valid_cik(str(row.get("cik") or "")) in wanted_set)
        }
        ih_df = _optional_family(version_or_material, "issuer_history")
        if ih_df is not None and not ih_df.empty:
            for row in ih_df.to_dict("records"):
                if str(row.get("status") or "") == "verified":
                    cik_v = _valid_cik(str(row.get("cik") or ""))
                    aid = str(row.get("asset_id") or "")
                    if cik_v in wanted_set and aid:
                        symbol_set[aid] = None
        symbols = list(symbol_set)
        frame = version_or_material.fundamentals(symbols) if symbols else pd.DataFrame()
    else:
        frame = version_or_material.fundamentals()
    return manifest, [frame]


def _format_state_frame(
    rows: list[_StateRow],
    *,
    time_policy: str,
    stats: Mapping[str, int],
    limitations: Sequence[str],
    annual_only_steps: Mapping[str, list[tuple[int, bool]]] | None = None,
) -> pd.DataFrame:
    steps_attr = {cik: [[int(ns), bool(flag)] for ns, flag in seq] for cik, seq in (annual_only_steps or {}).items()}
    if not rows:
        empty = pd.DataFrame(columns=list(STATE_COLUMNS))
        empty["available_at"] = pd.to_datetime(empty["available_at"], utc=True).dt.as_unit("ns")
        empty["value"] = empty["value"].astype("float64")
        for col in ("cik", "view", "status", "basis", "tag", "currency"):
            empty[col] = empty[col].astype("category")
        empty.attrs.update(
            time_policy=time_policy,
            derivation_version=DERIVATION_VERSION,
            dropped_counts=dict(stats),
            limitations=list(limitations),
            annual_only_steps=steps_attr,
        )
        return empty

    frame = pd.DataFrame(rows, columns=list(STATE_COLUMNS))
    rows.clear()
    frame["available_at"] = pd.to_datetime(frame["available_at"], unit="ns", utc=True)
    frame["value"] = frame["value"].astype("float64")
    frame["status"] = pd.Categorical(frame["status"], categories=list(FUNDAMENTAL_STATUSES))
    for col in ("cik", "view", "basis", "tag", "currency"):
        frame[col] = frame[col].astype("category")
    frame.sort_values(["cik", "view", "available_at"], kind="mergesort", inplace=True)
    frame.reset_index(drop=True, inplace=True)
    frame.attrs.update(
        time_policy=time_policy,
        derivation_version=DERIVATION_VERSION,
        dropped_counts=dict(stats),
        limitations=list(limitations),
        annual_only_steps=steps_attr,
    )
    return frame


def _state_cache_paths(
    version_or_material: Any,
    *,
    time_policy: str,
    ciks: Sequence[str] | None,
    target_views: Sequence[str] | None,
) -> tuple[Path, Path] | None:
    if isinstance(version_or_material, Mapping):
        cache_root = version_or_material.get("cache_dir")
        manifest = version_or_material.get("manifest", {})
        dataset_id = manifest.get("dataset_id") if isinstance(manifest, Mapping) else None
        manifest_sha = version_or_material.get("manifest_sha256")
    else:
        client = getattr(version_or_material, "_client", None)
        cache_root = getattr(client, "cache_dir", None)
        dataset_id = getattr(version_or_material, "id", None)
        manifest_sha = getattr(version_or_material, "manifest_sha256", None)

    if not cache_root or not dataset_id or not manifest_sha:
        return None

    wanted_ciks = "ALL" if ciks is None else sorted({c for c in (_valid_cik(x) for x in ciks) if c is not None})
    views_key = "ALL" if target_views is None else list(target_views)
    payload = json.dumps({"ciks": wanted_ciks, "views": views_key}, sort_keys=True)
    digest = hashlib.sha256(payload.encode("utf-8")).hexdigest()[:16]
    directory = Path(cache_root) / "derived" / str(dataset_id) / str(manifest_sha) / time_policy / DERIVATION_VERSION
    return directory / f"{digest}.parquet", directory / f"{digest}.meta.json"


_STATE_TEXT_COLUMNS = (
    "cik",
    "view",
    "raw_value",
    "status",
    "basis",
    "accessions",
    "tag",
    "currency",
)


def _load_cached_states(
    parquet_path: Path, meta_path: Path, *, ciks: Sequence[str] | None = None
) -> pd.DataFrame | None:
    """A cached state frame, or only its rows of ``ciks``."""
    if not parquet_path.is_file() or not meta_path.is_file():
        return None
    try:
        frame = pd.read_parquet(parquet_path, filters=None if ciks is None else [("cik", "in", list(ciks))])
        meta = json.loads(meta_path.read_text("utf-8"))
    except Exception:  # noqa: BLE001
        return None
    if frame.empty:
        empty = _format_state_frame([], time_policy="", stats={}, limitations=(), annual_only_steps=None)
        empty.attrs.clear()
        empty.attrs.update(meta)
        return empty
    # Parquet gives text and date columns other dtypes and pd.NA for None: rebuild them
    # from the Python values they were computed from, so a cached frame equals a
    # computed one exactly (dtypes and missing values included).
    for col in _STATE_TEXT_COLUMNS:
        frame[col] = pd.Series(
            [value if isinstance(value, str) else None for value in frame[col]],
            index=frame.index,
        )
    for col in ("period_start", "period_end", "reference_date"):
        frame[col] = pd.Series(
            [_parse_iso_date(value) for value in frame[col].astype(object)],
            index=frame.index,
            dtype=object,
        )
    frame["available_at"] = pd.to_datetime(frame["available_at"], utc=True).dt.as_unit("ns")
    frame["value"] = frame["value"].astype("float64")
    frame["status"] = pd.Categorical(frame["status"], categories=list(FUNDAMENTAL_STATUSES))
    for col in ("cik", "view", "basis", "tag", "currency"):
        frame[col] = frame[col].astype("category")
    frame.attrs.update(meta)
    return frame


def _save_cached_states(frame: pd.DataFrame, parquet_path: Path, meta_path: Path) -> None:
    try:
        parquet_path.parent.mkdir(parents=True, exist_ok=True)
        cols: dict[str, Any] = {}
        for col in frame.columns:
            if col in ("raw_value", "accessions"):
                cols[col] = frame[col].astype("string")
            elif col in ("period_start", "period_end", "reference_date"):
                cols[col] = frame[col].map(lambda d: d.isoformat() if isinstance(d, date) else None).astype("string")
            else:
                cols[col] = frame[col]
        serializable = pd.DataFrame(cols, index=frame.index, copy=False)
        tmp_pq = parquet_path.with_suffix(".parquet.tmp")
        tmp_meta = meta_path.with_suffix(".json.tmp")
        serializable.to_parquet(tmp_pq, index=False, engine="pyarrow")
        del serializable, cols
        tmp_meta.write_text(json.dumps(dict(frame.attrs), indent=2) + "\n", "utf-8")
        tmp_pq.replace(parquet_path)
        tmp_meta.replace(meta_path)
    except OSError:
        return


class _IssuerStates(NamedTuple):
    """State frames of some issuers, with the diagnostics that belong to each of them."""

    covered: set[str]
    frames: list[pd.DataFrame]
    annual_only_steps: dict[str, Sequence[Sequence[Any]]]
    drops: Counter[tuple[str, str]]


def _state_request_path(parquet_path: Path, target_views: Sequence[str] | None) -> Path:
    """Beside a cached frame: which issuers it covers. The name holds the views, so equal views are found by name."""
    views_key = json.dumps("ALL" if target_views is None else list(target_views))
    views_digest = hashlib.sha256(views_key.encode("utf-8")).hexdigest()[:16]
    return parquet_path.with_name(f"{parquet_path.stem}.{views_digest}.request.json")


def _save_state_request(path: Path, ciks: Sequence[str], drops: Mapping[tuple[str, str], int]) -> None:
    by_cik: dict[str, dict[str, int]] = {}
    for (cik, reason), count in sorted(drops.items()):
        by_cik.setdefault(cik, {})[reason] = int(count)
    try:
        tmp = path.with_suffix(".json.tmp")
        tmp.write_text(json.dumps({"ciks": list(ciks), "dropped": by_cik}) + "\n", "utf-8")
        tmp.replace(path)
    except OSError:
        return


def _cached_issuer_states(parquet_path: Path, target_views: Sequence[str] | None, ciks: Sequence[str]) -> _IssuerStates:
    """What earlier requests for the same views already derived for ``ciks``.

    An issuer's states follow from its own facts and split events alone, so its rows are
    the same whichever other issuers were asked for with it. Other views are not reused:
    the concepts they load decide an issuer's fiscal calendar.
    """
    found = _IssuerStates(set(), [], {}, Counter())
    wanted = set(ciks)
    pattern = _state_request_path(parquet_path, target_views).name.removeprefix(parquet_path.stem)
    for request_path in sorted(parquet_path.parent.glob(f"*{pattern}")):
        open_ciks = wanted - found.covered
        if not open_ciks:
            break
        try:
            request = json.loads(request_path.read_text("utf-8"))
            here = sorted(open_ciks.intersection(request["ciks"]))
            dropped = request["dropped"]
        except (OSError, ValueError, KeyError, TypeError):
            continue
        if not here:
            continue
        entry = request_path.with_name(request_path.name.removesuffix(pattern))
        frame = _load_cached_states(Path(f"{entry}.parquet"), Path(f"{entry}.meta.json"), ciks=here)
        if frame is None:
            continue
        steps = frame.attrs.get("annual_only_steps", {})
        found.covered.update(here)
        if not frame.empty:
            found.frames.append(frame)
        for cik in here:
            if cik in steps:
                found.annual_only_steps[cik] = steps[cik]
            for reason, count in dropped.get(cik, {}).items():
                found.drops[cik, reason] += count
    return found


def _cik_batches_for_facts(
    version_or_material: Any,
    ciks: Sequence[str] | None,
    *,
    batch_size: int = 128,
) -> list[Sequence[str] | None]:
    """Split large CIK lists into CIK-ordered batches when `fundamentals` has a CIK part_index."""
    if ciks is None:
        return [None]
    unique_ciks = sorted({c for c in (_valid_cik(x) for x in ciks) if c is not None})
    if len(unique_ciks) <= batch_size:
        return [unique_ciks]
    manifest_obj = (
        version_or_material.get("manifest")
        if isinstance(version_or_material, Mapping)
        else getattr(version_or_material, "manifest", None)
    )
    part_idx = manifest_obj.get("part_index") if isinstance(manifest_obj, Mapping) else None
    has_cik_idx = isinstance(part_idx, Sequence) and any(
        isinstance(item, Mapping) and item.get("family") == "fundamentals" and "first_cik" in item for item in part_idx
    )
    if not has_cik_idx:
        return [unique_ciks]
    return [unique_ciks[i : i + batch_size] for i in range(0, len(unique_ciks), batch_size)]


def _state_targets(
    views: Sequence[str] | None,
    concepts: Sequence[str] | None,
) -> tuple[tuple[str, ...] | None, set[str] | None]:
    """The views fundamental_states derives and the base concepts they need; None for both means everything."""
    target_views: tuple[str, ...] | None
    base_needed: set[str] | None
    if views is not None:
        target_views = tuple(dict.fromkeys(views))
        for v in target_views:
            parse_view_name(v)
        base_needed = required_base_concepts(list(target_views))
    elif concepts is not None:
        expanded = list(dict.fromkeys(concepts))
        target_views_list: list[str] = []
        for item in expanded:
            if item in ALL_CONCEPTS:
                spec = ALL_CONCEPTS[item]
                for suffix in views_for_concept(spec):
                    target_views_list.append(f"{item}_{suffix}")
            else:
                parse_view_name(item)
                target_views_list.append(item)
        target_views = tuple(dict.fromkeys(target_views_list))
        base_needed = required_base_concepts(list(target_views))
    else:
        target_views = None
        base_needed = None
    return target_views, base_needed


def fundamental_states(
    version_or_material: Any,
    *,
    time_policy: str,
    ciks: Sequence[str] | None = None,
    concepts: Sequence[str] | None = None,
    views: Sequence[str] | None = None,
) -> pd.DataFrame:
    """Build the point-in-time derived state timeline per ``(cik, view, available_at)``."""
    clocks.policy(time_policy)
    target_views, base_needed = _state_targets(views, concepts)

    cache_paths = _state_cache_paths(
        version_or_material,
        time_policy=time_policy,
        ciks=ciks,
        target_views=target_views,
    )
    if cache_paths is not None:
        cached = _load_cached_states(*cache_paths)
        if cached is not None:
            return cached

    wanted = None if ciks is None else sorted({c for c in (_valid_cik(x) for x in ciks) if c is not None})
    known = _IssuerStates(set(), [], {}, Counter())
    if cache_paths is not None and wanted:
        issuer_pool.settle(cache_paths[0].parent, target_views, wanted)
        known = _cached_issuer_states(cache_paths[0], target_views, wanted)
    missing = ciks if not known.covered else [c for c in wanted or () if c not in known.covered]
    derived = (
        _derive_issuer_states(
            version_or_material,
            time_policy=time_policy,
            ciks=missing,
            target_views=target_views,
            base_needed=base_needed,
        )
        if missing is None or len(missing) or not known.covered
        else None
    )
    parts = [known] if derived is None else [known, derived]
    drops: Counter[tuple[str, str]] = Counter()
    steps: dict[str, Sequence[Sequence[Any]]] = {}
    for part in parts:
        drops.update(part.drops)
        steps.update(part.annual_only_steps)
    manifest, _ = _extract_manifest_and_universe(version_or_material)
    result = _join_state_frames(
        [frame for part in parts for frame in part.frames],
        time_policy=time_policy,
        stats=_drop_totals(drops),
        limitations=[
            *manifest.get("limitations", []),
            "Derived fundamentals (single quarters, TTM, YoY) are computed from as-filed XBRL facts.",
        ],
        annual_only_steps=steps,
    )
    if cache_paths is not None and derived is not None:
        _save_cached_states(result, *cache_paths)
        if wanted and derived.covered <= set(wanted):
            _save_state_request(_state_request_path(cache_paths[0], target_views), wanted, drops)
    return result


def derive_states_ahead(version: Any, ciks: Sequence[str], *, time_policy: str, views: Sequence[str]) -> None:
    """Leave the states of ``ciks`` in the cache, for a later ``fundamental_states`` of the same views."""
    fundamental_states(version, time_policy=time_policy, ciks=ciks, views=views)


def state_cache_directory(version: Any, *, time_policy: str) -> Path | None:
    """Where the derived states of ``version`` are kept, None when it has no cache."""
    paths = _state_cache_paths(version, time_policy=time_policy, ciks=None, target_views=None)
    return None if paths is None else paths[0].parent


def _derive_issuer_states(
    version_or_material: Any,
    *,
    time_policy: str,
    ciks: Sequence[str] | None,
    target_views: Sequence[str] | None,
    base_needed: set[str] | None,
) -> _IssuerStates:
    """Replay every filing of ``ciks``, one issuer after another; ``covered`` names the issuers with facts."""
    # When computing annual-only detection accurately under concept projection,
    # include revenue_total/total_assets if needed; base_needed=None reads all.
    norm_concepts = (
        None
        if base_needed is None
        else (set(base_needed) | {"revenue_total", "revenue_contracts", "net_income_parent"})
    )
    out = _IssuerStates(set(), [], {}, Counter())
    split_events_by_cik = _cik_split_events(version_or_material, ciks)
    for cik_batch in _cik_batches_for_facts(version_or_material, ciks, batch_size=128):
        manifest, frames = _iter_fact_frames(version_or_material, cik_batch)
        zones = manifest.get("source_timezones", {}) if isinstance(manifest, Mapping) else {}
        by_cik_buffer: dict[str, list[FactVersion]] = {}
        for chunk in frames:
            if chunk is None or chunk.empty:
                continue
            versions, _ = normalize_facts(
                chunk,
                time_policy=time_policy,
                source_timezones=zones,
                concepts=norm_concepts,
                issuer_drops=out.drops,
            )
            for fact in versions:
                by_cik_buffer.setdefault(fact.cik, []).append(fact)
            versions.clear()

        batch_rows: list[_StateRow] = []
        for cik in sorted(by_cik_buffer):
            # An issuer is replayed once. Release its facts before accumulating more states.
            issuer_versions = by_cik_buffer.pop(cik)
            issuer_versions.sort(key=lambda v: (v.available_ns, v.observation_sequence))
            evs = split_events_by_cik.get(cik)
            split_fn = (lambda d0, d1, _evs=evs: _split_ratio_between(_evs, d0, d1)) if evs else None
            machine = IssuerStateMachine(cik, target_views=target_views, split_factor_fn=split_fn)
            machine.ingest(issuer_versions)
            out.covered.add(cik)
            batch_rows.extend(machine.rows)
            if machine.annual_only_steps:
                out.annual_only_steps[cik] = machine.annual_only_steps
            del issuer_versions, machine
        by_cik_buffer.clear()
        if batch_rows:
            out.frames.append(
                _format_state_frame(
                    batch_rows,
                    time_policy=time_policy,
                    stats={},
                    limitations=(),
                    annual_only_steps=None,
                )
            )
            batch_rows.clear()
    return out


def _join_state_frames(
    frames: list[pd.DataFrame],
    *,
    time_policy: str,
    stats: Mapping[str, int],
    limitations: Sequence[str],
    annual_only_steps: Mapping[str, Sequence[Sequence[Any]]],
) -> pd.DataFrame:
    """One frame, in the order and dtypes a single pass over all its issuers gives."""
    steps = {k: [(int(ns), bool(flag)) for ns, flag in annual_only_steps[k]] for k in sorted(annual_only_steps)}
    if not frames:
        return _format_state_frame(
            [], time_policy=time_policy, stats=stats, limitations=limitations, annual_only_steps=steps
        )
    if len(frames) == 1:
        result = frames[0]
    else:
        result = pd.concat(frames, ignore_index=True)
        frames.clear()
        # A frame without any text in such a column holds it under another dtype, which the joined one would take over.
        for col in ("raw_value", "accessions"):
            result[col] = pd.Series([v if isinstance(v, str) else None for v in result[col]], index=result.index)
        result["status"] = pd.Categorical(result["status"], categories=list(FUNDAMENTAL_STATUSES))
        for col in ("cik", "view", "basis", "tag", "currency"):
            result[col] = result[col].astype("category")
        result.sort_values(["cik", "view", "available_at"], kind="mergesort", inplace=True)
        result.reset_index(drop=True, inplace=True)
    result.attrs.update(
        time_policy=time_policy,
        derivation_version=DERIVATION_VERSION,
        dropped_counts=dict(stats),
        limitations=list(limitations),
        annual_only_steps={k: [[ns, flag] for ns, flag in seq] for k, seq in steps.items()},
    )
    return result


def fiscal_quarters(
    version_or_material: Any,
    *,
    time_policy: str,
    concepts: Sequence[str] = ("eps_diluted", "eps_basic", "net_income", "revenue"),
    ciks: Sequence[str] | None = None,
) -> pd.DataFrame:
    """Point-in-time quarterly ledger recording first-known and latest values per quarter."""
    return _fiscal_quarter_ledger(
        version_or_material,
        time_policy=time_policy,
        concepts=concepts,
        ciks=ciks,
        record_revisions=False,
    )


def _fiscal_quarter_ledger(
    version_or_material: Any,
    *,
    time_policy: str,
    concepts: Sequence[str],
    ciks: Sequence[str] | None,
    record_revisions: bool,
) -> pd.DataFrame:
    """``fiscal_quarters``; ``record_revisions`` appends an object column ``revisions``.

    ``revisions`` holds every later change of the quarter's value as a time-ordered tuple of
    ``(available_ns, value)`` pairs, so a reader can rebuild the value in force at any
    instant from facts public by then (``value_latest`` alone is end-of-history state).
    """
    clocks.policy(time_policy)
    concept_list = tuple(dict.fromkeys(concepts))
    for name in concept_list:
        spec = ALL_CONCEPTS.get(name)
        if spec is None or spec.kind != "duration":
            raise ValueError(f"Unsupported quarterly concept {name!r}")

    base_needed = required_base_concepts(list(concept_list)) | {
        "revenue_total",
        "revenue_contracts",
        "net_income_parent",
    }
    ledger_rows: list[dict[str, Any]] = []
    for cik_batch in _cik_batches_for_facts(version_or_material, ciks, batch_size=128):
        manifest, frames = _iter_fact_frames(version_or_material, cik_batch)
        zones = manifest.get("source_timezones", {}) if isinstance(manifest, Mapping) else {}
        by_cik_buffer: dict[str, list[FactVersion]] = {}
        for chunk in frames:
            if chunk is None or chunk.empty:
                continue
            versions, _ = normalize_facts(
                chunk,
                time_policy=time_policy,
                source_timezones=zones,
                concepts=base_needed,
            )
            for fact in versions:
                by_cik_buffer.setdefault(fact.cik, []).append(fact)
            versions.clear()

        for cik in sorted(by_cik_buffer):
            issuer_versions = by_cik_buffer.pop(cik)
            issuer_versions.sort(key=lambda v: (v.available_ns, v.observation_sequence))
            machine = IssuerStateMachine(
                cik,
                target_views=(),
                record_quarters=concept_list,
                record_revisions=record_revisions,
            )
            machine.ingest(issuer_versions)
            for _, entry in sorted(machine.quarter_ledger.items()):
                row = {col: entry[col] for col in FISCAL_QUARTER_COLUMNS}
                if record_revisions:
                    row["revisions"] = tuple(entry["revisions"])
                ledger_rows.append(row)
            del issuer_versions, machine
        by_cik_buffer.clear()

    out_columns = list(FISCAL_QUARTER_COLUMNS) + (["revisions"] if record_revisions else [])
    if not ledger_rows:
        empty = pd.DataFrame(columns=out_columns)
        empty["available_at_first"] = pd.to_datetime(empty["available_at_first"], utc=True).dt.as_unit("ns")
        empty["available_at_latest"] = pd.to_datetime(empty["available_at_latest"], utc=True).dt.as_unit("ns")
        for col in ("value_first", "prior_year_value_first", "value_latest"):
            empty[col] = empty[col].astype("float64")
        empty["fiscal_quarter"] = empty["fiscal_quarter"].astype("int64")
        empty.attrs.update(
            time_policy=time_policy,
            derivation_version=DERIVATION_VERSION,
            concepts=list(concept_list),
        )
        return empty

    out = pd.DataFrame(ledger_rows, columns=out_columns)
    out["available_at_first"] = pd.to_datetime(out["available_at_first"], unit="ns", utc=True)
    out["available_at_latest"] = pd.to_datetime(out["available_at_latest"], unit="ns", utc=True)
    for col in ("value_first", "prior_year_value_first", "value_latest"):
        out[col] = out[col].astype("float64")
    out["fiscal_quarter"] = out["fiscal_quarter"].astype("int64")
    out["status_first"] = pd.Categorical(out["status_first"], categories=list(FUNDAMENTAL_STATUSES))
    out.sort_values(["cik", "concept", "period_end"], kind="mergesort", inplace=True)
    out.reset_index(drop=True, inplace=True)
    out.attrs.update(
        time_policy=time_policy,
        derivation_version=DERIVATION_VERSION,
        concepts=list(concept_list),
    )
    return out


@dataclass(frozen=True)
class _SampleCheckDiag:
    override_status: str | None  # "issuer_not_sec_filer" | "not_checked" | None
    max_parser: int  # 1 or 2 (2 when no financial_checks table is supplied)


def _evaluate_check_diagnostics(
    version_or_material: Any,
    sample_ciks: Sequence[str],
    signal_days: Sequence[date],
    decision_ns: np.ndarray,
    unique_assets: Sequence[str],
    *,
    time_policy: str,
) -> list[_SampleCheckDiag]:
    n = len(sample_ciks)
    checks_df = _optional_family(version_or_material, "financial_checks", unique_assets)
    if checks_df is None:
        return [_SampleCheckDiag(None, 2) for _ in range(n)]

    by_cik: dict[str, list[tuple[int, int, str, str, date | None, date | None, int]]] = {}
    if not checks_df.empty and "cik" in checks_df.columns:
        checked_ns_arr = (
            clocks.instants(object_cells(checks_df["checked_at"]))
            if "checked_at" in checks_df.columns
            else np.zeros(len(checks_df), dtype=np.int64)
        )
        rows_list = checks_df.to_dict("records")
        for idx, row in enumerate(rows_list):
            cik = _valid_cik(str(row.get("cik") or ""))
            if cik is None:
                continue
            seq_raw = row.get("check_sequence", idx)
            seq = int(seq_raw) if isinstance(seq_raw, (int, np.integer)) and not isinstance(seq_raw, bool) else idx
            c_ns = int(checked_ns_arr[idx])
            st = str(row.get("status") or "")
            err = str(row.get("error_code") or "")
            cs = _parse_iso_date(row.get("checked_start") or row.get("requested_start"))
            ce = _parse_iso_date(row.get("checked_end") or row.get("requested_end"))
            pv_str = str(row.get("parser_version") or "")
            p_ver = 2 if pv_str == "companyfacts-v2" else 1
            by_cik.setdefault(cik, []).append((seq, c_ns, st, err, cs, ce, p_ver))

    for entries in by_cik.values():
        entries.sort(key=lambda item: (item[0], item[1]))

    diags: list[_SampleCheckDiag] = []
    for i in range(n):
        cik = sample_ciks[i]
        if not cik or decision_ns[i] == clocks.NAT:
            diags.append(_SampleCheckDiag(None, 2))
            continue
        entries = by_cik.get(cik, [])
        if time_policy == "observed_content":
            cutoff_ns = int(decision_ns[i])
            visible = [e for e in entries if e[1] != clocks.NAT and (e[1] - clocks.GRACE_NS) <= cutoff_ns]
        else:
            visible = entries

        if not visible:
            diags.append(_SampleCheckDiag("not_checked", 1))
            continue

        latest = visible[-1]
        if latest[2] == "unsupported_filer" or latest[3] == "SEC_NOT_PERIODIC_FILER":
            diags.append(_SampleCheckDiag("issuer_not_sec_filer", 2))
            continue

        sig_day = signal_days[i]
        covering_parsers: list[int] = []
        for _, _, st, _, cs, ce, p_ver in visible:
            if st not in {"checked", "empty", "not_changed"}:
                continue
            if cs is not None and ce is not None and not (cs <= sig_day <= ce):
                continue
            covering_parsers.append(p_ver)

        if not covering_parsers:
            diags.append(_SampleCheckDiag("not_checked", 1))
        else:
            diags.append(_SampleCheckDiag(None, max(covering_parsers)))

    return diags


def _is_annual_only_at(steps: Sequence[Sequence[Any]] | None, decision_ns_val: int) -> bool:
    if not steps or decision_ns_val == clocks.NAT:
        return False
    flag = False
    for pair in steps:
        ns, val = int(pair[0]), bool(pair[1])
        if ns <= decision_ns_val:
            flag = val
        else:
            break
    return flag


def _empty_fundamental_views(
    out: pd.DataFrame, selected_views: Sequence[str], thresholds: Mapping[str, int], time_policy: str, provenance: bool
) -> pd.DataFrame:
    for view in selected_views:
        out[f"{view}_value"] = pd.Series(dtype="float64", index=out.index)
        out[f"{view}_status"] = pd.Series(
            pd.Categorical([], categories=list(FUNDAMENTAL_STATUSES)),
            index=out.index,
        )
        out[f"{view}_age_days"] = pd.Series(dtype="float64", index=out.index)
        if provenance:
            out[f"{view}_period_end"] = pd.Series(dtype="object", index=out.index)
            out[f"{view}_available_at"] = pd.Series(dtype="datetime64[ns, UTC]", index=out.index)
            out[f"{view}_basis"] = pd.Series(dtype="object", index=out.index)
            out[f"{view}_accessions"] = pd.Series(dtype="object", index=out.index)
            out[f"{view}_tag"] = pd.Series(dtype="object", index=out.index)
            out[f"{view}_currency"] = pd.Series(dtype="object", index=out.index)
            out[f"{view}_reference_date"] = pd.Series(dtype="object", index=out.index)
    out.attrs.update(
        parameters={
            "views": list(selected_views),
            "stale_after_days": thresholds,
            "time_policy": time_policy,
            "provenance": provenance,
        },
        derivation_version=DERIVATION_VERSION,
    )
    return out


def _adjust_view_for_splits(
    vals: np.ndarray,
    final_status: np.ndarray,
    joined: pd.DataFrame,
    *,
    asset_split_events: Mapping[str, list[tuple[date, float]]],
    asset_list: Sequence[str],
    signal_days: Sequence[date],
    spec_obj: Concept | CompositeSpec,
) -> None:
    refs_col = joined["reference_date"].tolist()
    for r_i in range(len(vals)):
        if final_status[r_i] not in {"ok", "approximate"} or not np.isfinite(vals[r_i]):
            continue
        evs = asset_split_events.get(asset_list[r_i])
        if not evs:
            continue
        ref_d = _parse_iso_date(refs_col[r_i])
        f = _split_ratio_between(evs, ref_d, signal_days[r_i])
        if f != 1.0 and math.isfinite(f) and f > 0.0:
            vals[r_i] = vals[r_i] / f if spec_obj.unit_kind == "per_share" else vals[r_i] * f


def _add_view_provenance(
    new_cols: dict[str, Any], view: str, joined: pd.DataFrame, final_status: np.ndarray, samples: pd.DataFrame
) -> None:
    cleared = {
        i
        for i, st_val in enumerate(final_status)
        if st_val in {"mapping_missing", "invalid_value", "issuer_not_sec_filer"}
    }
    pe_vals = [
        None if i in cleared or (isinstance(v, float) and np.isnan(v)) else v
        for i, v in enumerate(joined["period_end"].tolist())
    ]
    avail_series = pd.to_datetime(joined["available_at"], utc=True).dt.as_unit("ns")
    if cleared:
        avail_series = avail_series.copy()
        avail_series.iloc[list(cleared)] = pd.NaT
    basis_vals = [
        None if i in cleared or pd.isna(v) else str(v) for i, v in enumerate(joined["basis"].astype(object).tolist())
    ]
    acc_vals = [
        None if i in cleared or not isinstance(v, (list, tuple)) else list(v)
        for i, v in enumerate(joined["accessions"].tolist())
    ]
    tag_vals = [
        None if i in cleared or pd.isna(v) else str(v) for i, v in enumerate(joined["tag"].astype(object).tolist())
    ]
    cur_vals = [
        None if i in cleared or pd.isna(v) else str(v) for i, v in enumerate(joined["currency"].astype(object).tolist())
    ]
    ref_vals = [
        None if i in cleared or (isinstance(v, float) and np.isnan(v)) else v
        for i, v in enumerate(joined["reference_date"].tolist())
    ]
    new_cols[f"{view}_period_end"] = pd.Series(pe_vals, index=samples.index, dtype="object")
    new_cols[f"{view}_available_at"] = avail_series
    new_cols[f"{view}_basis"] = pd.Series(basis_vals, index=samples.index, dtype="object")
    new_cols[f"{view}_accessions"] = pd.Series(acc_vals, index=samples.index, dtype="object")
    new_cols[f"{view}_tag"] = pd.Series(tag_vals, index=samples.index, dtype="object")
    new_cols[f"{view}_currency"] = pd.Series(cur_vals, index=samples.index, dtype="object")
    new_cols[f"{view}_reference_date"] = pd.Series(ref_vals, index=samples.index, dtype="object")


def derived_fundamentals(
    version_or_material: Any,
    samples: pd.DataFrame,
    *,
    time_policy: str,
    views: Sequence[str] | None = None,
    stale_after_days: Mapping[str, int] | None = None,
    provenance: bool = False,
    split_adjust: bool = True,
) -> pd.DataFrame:
    """Join derived point-in-time fundamental views onto ``samples`` at ``decision_at``."""
    clocks.policy(time_policy)
    if not {*KEYS, "decision_at"}.issubset(samples.columns):
        raise ValueError("Samples require candidate keys and decision_at")

    if views is None:
        selected_views = DEFAULT_VIEWS
    else:
        selected_views = tuple(dict.fromkeys(views))
        for v in selected_views:
            _, suffix = parse_view_name(v)
            if suffix not in _ALL_SUFFIXES:
                raise ValueError(f"Unsupported fundamental view {v!r}")

    thresholds = dict(STALE_AFTER_DAYS)
    if stale_after_days is not None:
        thresholds.update({k: int(v) for k, v in stale_after_days.items()})

    out = samples[KEYS].copy()
    if samples.empty:
        return _empty_fundamental_views(out, selected_views, thresholds, time_policy, provenance)

    asset_list = samples["asset_id"].astype(str).tolist()
    unique_assets = list(dict.fromkeys(asset_list))
    signal_days = [clocks.day(val) for val in samples["signal_session"].tolist()]
    sample_ciks, missing_reasons = _resolve_sample_ciks(version_or_material, asset_list, signal_days)
    mapped_ciks = sorted({c for c in sample_ciks if c})

    states = fundamental_states(
        version_or_material,
        time_policy=time_policy,
        ciks=mapped_ciks,
        views=selected_views,
    )
    annual_steps_map: Mapping[str, Sequence[Sequence[Any]]] = states.attrs.get("annual_only_steps", {})

    decision_ns = clocks.instants(object_cells(samples["decision_at"]))
    valid_decision = decision_ns != clocks.NAT
    check_diags = _evaluate_check_diagnostics(
        version_or_material,
        sample_ciks,
        signal_days,
        decision_ns,
        unique_assets,
        time_policy=time_policy,
    )
    annual_only_flags = [
        _is_annual_only_at(annual_steps_map.get(sample_ciks[i]), int(decision_ns[i]))
        if sample_ciks[i] and valid_decision[i]
        else False
        for i in range(len(samples))
    ]
    signal_ordinals = np.asarray([day.toordinal() for day in signal_days])
    mapped = np.asarray([bool(cik) for cik in sample_ciks])
    parser = np.asarray([diag.max_parser for diag in check_diags])
    overrides = np.asarray([diag.override_status for diag in check_diags], dtype=object)
    unsupported = overrides == "issuer_not_sec_filer"
    eligible = mapped & valid_decision & ~unsupported
    mapping_status = np.asarray(missing_reasons, dtype=object)

    work_samples = pd.DataFrame(
        {
            "cik": sample_ciks,
            "decision_at": samples["decision_at"].to_numpy(),
        },
        index=samples.index,
    )

    need_split_ref = split_adjust and any(
        ALL_CONCEPTS[parse_view_name(v)[0]].unit_kind in {"per_share", "shares"}
        and not parse_view_name(v)[1].endswith("_yoy")
        for v in selected_views
    )
    asset_split_events = _extract_split_events(version_or_material, unique_assets) if need_split_ref else {}

    # Convert each state's date once, before broadcasting it onto decision rows.
    join_cols = ["value", "status", "period_ordinal"]
    if provenance or need_split_ref:
        join_cols.append("reference_date")
    if provenance:
        join_cols.extend(
            [
                "period_end",
                "available_at",
                "basis",
                "accessions",
                "tag",
                "currency",
            ]
        )
    new_cols: dict[str, Any] = {}
    for view in selected_views:
        c_name, suffix = parse_view_name(view)
        spec_obj = ALL_CONCEPTS[c_name]
        spec_min_parser = spec_obj.min_parser
        base_suffix = suffix.removesuffix("_yoy")
        default_stale_limit = thresholds.get(suffix, thresholds.get(base_suffix, 200))
        fy_stale_limit = thresholds.get("fy", 460)

        rows = states.loc[states["view"].eq(view)]
        sub = rows.assign(
            period_ordinal=rows["period_end"].map(
                lambda value: day.toordinal() if (day := _parse_iso_date(value)) else np.nan
            )
        )
        joined = asof.asof_join(
            work_samples,
            sub,
            by="cik",
            columns=join_cols,
            sample_time="decision_at",
            table_time="available_at",
            inclusive=True,
        )

        vals = joined["value"].to_numpy(dtype="float64", copy=True)
        final_status = joined["status"].to_numpy(dtype=object, copy=True)
        has_state = eligible & pd.notna(final_status)
        no_state = eligible & ~has_state
        needs_new_parser = parser < spec_min_parser
        final_status[no_state] = np.where(needs_new_parser[no_state], "not_captured", "metric_missing")
        if no_state.any():
            # No state at the decision stays metric_missing (or not_captured) even when
            # the frozen history has a later one: labelling it "not yet available" would
            # reveal that later state to the earlier decision.
            no_state_checked = no_state & pd.notna(overrides)
            final_status[no_state_checked] = overrides[no_state_checked]
        final_status[has_state & (final_status == "metric_missing") & needs_new_parser] = "not_captured"
        final_status[~eligible] = "issuer_not_sec_filer"
        final_status[mapped & ~valid_decision] = "invalid_value"
        final_status[~mapped] = mapping_status[~mapped]
        vals[~has_state] = np.nan

        ages = signal_ordinals - joined["period_ordinal"].to_numpy(dtype="float64")
        ages[~has_state] = np.nan
        age_limit = (
            np.where(annual_only_flags, fy_stale_limit, default_stale_limit)
            if base_suffix == "ttm"
            else default_stale_limit
        )
        usable = (final_status == "ok") | (final_status == "approximate")
        final_status[usable & (ages > age_limit)] = "stale"

        if (
            split_adjust
            and spec_obj.unit_kind in {"per_share", "shares"}
            and not suffix.endswith("_yoy")
            and asset_split_events
        ):
            _adjust_view_for_splits(
                vals,
                final_status,
                joined,
                asset_split_events=asset_split_events,
                asset_list=asset_list,
                signal_days=signal_days,
                spec_obj=spec_obj,
            )

        new_cols[f"{view}_value"] = vals
        new_cols[f"{view}_status"] = pd.Categorical(final_status, categories=list(FUNDAMENTAL_STATUSES))
        new_cols[f"{view}_age_days"] = ages
        if provenance:
            _add_view_provenance(new_cols, view, joined, final_status, samples)

    result = pd.concat(
        [out, pd.DataFrame(new_cols, index=samples.index)],
        axis=1,
    )
    result.attrs.update(
        parameters={
            "views": list(selected_views),
            "stale_after_days": thresholds,
            "time_policy": time_policy,
            "provenance": provenance,
        },
        derivation_version=DERIVATION_VERSION,
        dropped_counts=dict(states.attrs.get("dropped_counts", {})),
        limitations=list(states.attrs.get("limitations", [])),
    )
    return result


def fundamental_factors(derived: pd.DataFrame) -> pd.DataFrame:
    """Compute statement-only quality, margin, growth, and balance-sheet factors."""
    if not set(KEYS).issubset(derived.columns):
        raise ValueError("Derived frame requires candidate KEYS")

    n = len(derived)
    out = derived[KEYS].copy()
    if n == 0:
        for name in FACTOR_NAMES:
            out[f"{name}_value"] = pd.Series(dtype="float64", index=derived.index)
            out[f"{name}_status"] = pd.Series(
                pd.Categorical([], categories=list(FUNDAMENTAL_STATUSES)),
                index=derived.index,
            )
        out.attrs.update(derivation_version=DERIVATION_VERSION)
        return out

    cols = set(derived.columns)

    def _get_view(view: str) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
        v_col, s_col, a_col, p_col, c_col = (
            f"{view}_value",
            f"{view}_status",
            f"{view}_age_days",
            f"{view}_period_end",
            f"{view}_currency",
        )
        if v_col not in cols or s_col not in cols:
            return (
                np.full(n, np.nan, dtype="float64"),
                np.full(n, "metric_missing", dtype=object),
                np.full(n, np.nan, dtype="float64"),
                np.full(n, "", dtype=object),
            )
        vals = derived[v_col].to_numpy(dtype="float64", copy=False)
        sts = np.array(
            ["metric_missing" if pd.isna(x) or not x else str(x) for x in derived[s_col]],
            dtype=object,
        )
        if p_col in cols:
            pe_ords = np.array(
                [
                    float(d.toordinal()) if (d := _parse_iso_date(x)) is not None else np.nan
                    for x in derived[p_col].tolist()
                ],
                dtype="float64",
            )
        elif a_col in cols:
            # Negate age_days so relative period differences match period_end ordinals.
            pe_ords = -derived[a_col].to_numpy(dtype="float64", copy=False)
        else:
            pe_ords = np.full(n, np.nan, dtype="float64")
        ccys = (
            np.array(
                ["" if pd.isna(x) or not x else str(x) for x in derived[c_col]],
                dtype=object,
            )
            if c_col in cols
            else np.full(n, "", dtype=object)
        )
        return vals, sts, pe_ords, ccys

    cache: dict[str, tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]] = {}

    def view_data(view: str) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
        if view not in cache:
            cache[view] = _get_view(view)
        return cache[view]

    def usable(status: np.ndarray) -> np.ndarray:
        return (status == "ok") | (status == "approximate")

    def units_mismatch(first: np.ndarray, second: np.ndarray) -> np.ndarray:
        return (first != "") & (second != "") & (first != second)

    def finish_ratio(
        numerator: np.ndarray,
        denominator: np.ndarray,
        statuses: tuple[np.ndarray, ...],
        finite_inputs: np.ndarray,
        *,
        matching_period: np.ndarray,
        mismatched_units: np.ndarray,
    ) -> tuple[np.ndarray, pd.Categorical]:
        # Later assignments give earlier validation checks precedence.
        status = np.full(n, "ok", dtype=object)
        for source in statuses:
            status[source == "approximate"] = "approximate"
        status[denominator <= 0.0] = "invalid_value"
        status[mismatched_units] = "unit_unavailable"
        status[~matching_period] = "period_mismatch"
        status[~finite_inputs] = "invalid_value"
        for source in reversed(statuses):
            invalid = ~usable(source)
            status[invalid] = source[invalid]
        vals = np.full(n, np.nan, dtype="float64")
        valid = usable(status)
        with np.errstate(over="ignore", invalid="ignore"):
            np.divide(numerator, denominator, out=vals, where=valid)
        invalid = valid & ~np.isfinite(vals)
        vals[invalid] = np.nan
        status[invalid] = "invalid_value"
        return vals, pd.Categorical(status, categories=list(FUNDAMENTAL_STATUSES))

    def _ratio(num_view: str, den_view: str) -> tuple[np.ndarray, pd.Categorical]:
        nv, ns, np_ord, nc = view_data(num_view)
        dv, ds, dp_ord, dc = view_data(den_view)
        with np.errstate(over="ignore", invalid="ignore"):
            matching = np.isfinite(np_ord) & np.isfinite(dp_ord) & (np.abs(np_ord - dp_ord) <= 7.0)
        return finish_ratio(
            nv,
            dv,
            (ns, ds),
            np.isfinite(nv) & np.isfinite(dv),
            matching_period=matching,
            mismatched_units=units_mismatch(nc, dc),
        )

    def _accruals() -> tuple[np.ndarray, pd.Categorical]:
        niv, nis, nip, nic = view_data("net_income_ttm")
        ocfv, ocfs, ocfp, ocfc = view_data("operating_cash_flow_ttm")
        tav, tas, tap, tac = view_data("total_assets_i")
        with np.errstate(over="ignore", invalid="ignore"):
            span = np.maximum(np.maximum(nip, ocfp), tap) - np.minimum(np.minimum(nip, ocfp), tap)
            numerator = niv - ocfv
        return finish_ratio(
            numerator,
            tav,
            (nis, ocfs, tas),
            np.isfinite(niv) & np.isfinite(ocfv) & np.isfinite(tav),
            matching_period=np.isfinite(nip) & np.isfinite(ocfp) & np.isfinite(tap) & (span <= 7.0),
            mismatched_units=units_mismatch(nic, ocfc) | units_mismatch(nic, tac) | units_mismatch(ocfc, tac),
        )

    def _passthrough(view: str) -> tuple[np.ndarray, pd.Categorical]:
        vv, vs, _, _ = view_data(view)
        valid = usable(vs)
        finite = np.isfinite(vv)
        status = np.where(valid & ~finite, "invalid_value", vs)
        return np.where(valid & finite, vv, np.nan), pd.Categorical(status, categories=list(FUNDAMENTAL_STATUSES))

    computed: dict[str, tuple[np.ndarray, pd.Categorical]] = {
        "gross_margin_ttm": _ratio("gross_profit_ttm", "revenue_ttm"),
        "operating_margin_ttm": _ratio("operating_income_ttm", "revenue_ttm"),
        "net_margin_ttm": _ratio("net_income_ttm", "revenue_ttm"),
        "fcf_margin_ttm": _ratio("fcf_ttm", "revenue_ttm"),
        "roe_ttm": _ratio("net_income_ttm", "equity_i"),
        "roa_ttm": _ratio("net_income_ttm", "total_assets_i"),
        "gross_profitability": _ratio("gross_profit_ttm", "total_assets_i"),
        "asset_growth_1y": _passthrough("total_assets_i_yoy"),
        "accruals_ttm": _accruals(),
        "debt_to_assets": _ratio("total_debt_i", "total_assets_i"),
        "current_ratio": _ratio("assets_current_i", "liabilities_current_i"),
    }

    factor_cols: dict[str, Any] = {}
    for name in FACTOR_NAMES:
        f_val, f_st = computed[name]
        factor_cols[f"{name}_value"] = f_val
        factor_cols[f"{name}_status"] = f_st

    result = pd.concat(
        [out, pd.DataFrame(factor_cols, index=derived.index)],
        axis=1,
    )
    result.attrs.update(
        derivation_version=DERIVATION_VERSION,
        parameters=dict(derived.attrs.get("parameters", {})),
    )
    return result
