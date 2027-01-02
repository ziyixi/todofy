"""The quarters that an issuer's filings had made known at each filing, for ``FundStore``."""

from __future__ import annotations

import math
from collections import Counter
from collections.abc import Callable, Mapping, Sequence
from datetime import date
from typing import Any, NamedTuple

import numpy as np
import pandas as pd

from . import clocks
from . import fundamentals_derived as _fund
from .clocks import NAT
from .concepts import required_base_concepts

FUND_CHANNELS: tuple[str, ...] = (
    "revenue",
    "gross_profit",
    "operating_income",
    "net_income",
    "operating_cash_flow",
    "capex",
    "diluted_eps",
    "ebitda",
    "fcf",
    "cash",
    "total_assets",
    "total_liabilities",
    "equity",
    "total_debt",
    "shares_outstanding",
)
_FUND_INDEX = {name: idx for idx, name in enumerate(FUND_CHANNELS)}
_FUND_DURATION_CONCEPT_MAP: tuple[tuple[str, str], ...] = (
    ("revenue", "revenue"),
    ("gross_profit", "gross_profit"),
    ("operating_income", "operating_income"),
    ("net_income", "net_income"),
    ("operating_cash_flow", "operating_cash_flow"),
    ("capex", "capex"),
    ("diluted_eps", "eps_diluted"),
    ("ebitda", "ebitda"),
    ("fcf", "fcf"),
)
_FUND_INSTANT_CONCEPT_MAP: tuple[tuple[str, str], ...] = (
    ("cash", "cash"),
    ("total_assets", "total_assets"),
    ("total_liabilities", "total_liabilities"),
    ("equity", "equity"),
    ("total_debt", "total_debt"),
    ("shares_outstanding", "shares_outstanding"),
)
_FUND_QUARTER_CONCEPTS: tuple[str, ...] = tuple(c for _, c in _FUND_DURATION_CONCEPT_MAP)
_FUND_ALL_TARGET_CONCEPTS: tuple[str, ...] = (
    *_FUND_QUARTER_CONCEPTS,
    *(c for _, c in _FUND_INSTANT_CONCEPT_MAP),
)
_FUND_NORMALIZE_CONCEPTS = frozenset(
    required_base_concepts(list(_FUND_ALL_TARGET_CONCEPTS))
    | {
        "revenue_total",
        "revenue_contracts",
        "cost_of_revenue",
        "net_income_parent",
        "net_income_total",
        "net_income_nci",
        "net_income_common",
        "equity_parent",
        "equity_total",
        "minority_interest",
        "cash_incl_restricted",
        "liabilities_and_equity",
        "d_and_a",
        "debt_current",
        "long_term_debt_current",
        "short_term_borrowings",
        "long_term_debt_noncurrent",
        "long_term_debt",
        "shares_outstanding_cover",
        "shares_outstanding_bs",
        "shares_weighted_diluted",
        "shares_weighted_basic",
        "eps_diluted",
    }
)


def _duration_channels(
    quarters_by_concept: Mapping[str, Mapping[tuple[date, int], _fund.PeriodValue]],
    concept_periods: Mapping[str, Mapping[tuple[date | None, date], _fund.PeriodValue]],
) -> dict[date, dict[str, _fund.PeriodValue]]:
    dur_by_pe: dict[date, dict[str, _fund.PeriodValue]] = {}
    for ch_name, concept_name in _FUND_DURATION_CONCEPT_MAP:
        q_map = quarters_by_concept.get(concept_name, {})
        for pv in q_map.values():
            if not pv.usable:
                continue
            slot = dur_by_pe.setdefault(pv.period_end, {})
            prev = slot.get(ch_name)
            if prev is None or pv.available_ns >= prev.available_ns:
                slot[ch_name] = pv
        # Fallback for standalone 70..115d duration facts outside a fiscal calendar slot.
        p_map = concept_periods.get(concept_name, {})
        for (ps, pe), pv in p_map.items():
            if ps is None or not pv.usable:
                continue
            if pe in dur_by_pe and ch_name in dur_by_pe[pe]:
                continue
            span = (pe - ps).days + 1
            if 70 <= span <= 115:
                dur_by_pe.setdefault(pe, {})[ch_name] = pv
    return dur_by_pe


def _instant_channels(
    quarters_by_concept: Mapping[str, Mapping[tuple[date, int], _fund.PeriodValue]],
    concept_periods: Mapping[str, Mapping[tuple[date | None, date], _fund.PeriodValue]],
) -> dict[date, dict[str, _fund.PeriodValue]]:
    inst_by_pe: dict[date, dict[str, _fund.PeriodValue]] = {}
    for ch_name, concept_name in _FUND_INSTANT_CONCEPT_MAP:
        p_map = concept_periods.get(concept_name, {})
        for (ps, pe), pv in p_map.items():
            if ps is not None or not pv.usable:
                continue
            inst_by_pe.setdefault(pe, {})[ch_name] = pv
    # Fallback to diluted -> basic quarterly shares when instant cover/BS shares are absent
    for fallback_sh in ("shares_weighted_diluted", "shares_weighted_basic"):
        q_sh_map = quarters_by_concept.get(fallback_sh, {})
        for pv in q_sh_map.values():
            if not pv.usable:
                continue
            slot_i = inst_by_pe.setdefault(pv.period_end, {})
            if "shares_outstanding" not in slot_i:
                slot_i["shares_outstanding"] = pv
        p_sh_map = concept_periods.get(fallback_sh, {})
        for (ps, pe), pv in p_sh_map.items():
            if ps is None or not pv.usable:
                continue
            span = (pe - ps).days + 1
            if 70 <= span <= 375:
                slot_i = inst_by_pe.setdefault(pe, {})
                if "shares_outstanding" not in slot_i:
                    slot_i["shares_outstanding"] = pv
    return inst_by_pe


def _fund_snapshot_matrix(
    all_pes: Sequence[date],
    dur_by_pe: Mapping[date, dict[str, _fund.PeriodValue]],
    inst_by_pe: Mapping[date, dict[str, _fund.PeriodValue]],
    *,
    snap_day: date | None,
    epoch_ns: int,
    split_fn: Any,
    q_pe_ords: list[int],
    q_pub_ns: list[int],
) -> np.ndarray:
    mat = np.full((len(all_pes), len(FUND_CHANNELS)), np.nan, dtype=np.float32)
    for row_i, pe in enumerate(all_pes):
        d_row = dur_by_pe.get(pe, {})
        i_row = inst_by_pe.get(pe, {})
        pe_pub = -1
        for ch_name, _ in _FUND_DURATION_CONCEPT_MAP:
            snapshot_value = d_row.get(ch_name)
            if snapshot_value is None or snapshot_value.decimal_value is None:
                continue
            if ch_name == "diluted_eps" and split_fn is not None and snap_day is not None:
                val = float(_fund._scale_decimal_to_ref(snapshot_value, "per_share", snap_day, split_fn))
            else:
                val = snapshot_value.float_value
            if math.isfinite(val):
                mat[row_i, _FUND_INDEX[ch_name]] = np.float32(val)
                if snapshot_value.available_ns > pe_pub:
                    pe_pub = int(snapshot_value.available_ns)
        for ch_name, _ in _FUND_INSTANT_CONCEPT_MAP:
            snapshot_value = i_row.get(ch_name)
            if snapshot_value is None or snapshot_value.decimal_value is None:
                continue
            if ch_name == "shares_outstanding" and split_fn is not None and snap_day is not None:
                val = float(_fund._scale_decimal_to_ref(snapshot_value, "shares", snap_day, split_fn))
            else:
                val = snapshot_value.float_value
            if math.isfinite(val):
                mat[row_i, _FUND_INDEX[ch_name]] = np.float32(val)
                if snapshot_value.available_ns > pe_pub:
                    pe_pub = int(snapshot_value.available_ns)
        q_pe_ords.append(pe.toordinal())
        q_pub_ns.append(pe_pub if pe_pub >= 0 else int(epoch_ns))
    return mat


class IssuerSnapshots(NamedTuple):
    """One issuer's snapshots, before the price reaction to each is looked up."""

    epoch_ns: np.ndarray
    public_ns: np.ndarray
    quarters: np.ndarray  # per snapshot
    values: np.ndarray
    period_end_ordinals: np.ndarray
    quarter_public_ns: np.ndarray
    dropped: dict[str, int]


def _replay_issuer(
    cik: str, versions: list[_fund.FactVersion], raw_splits: Sequence[tuple[date, float]], dropped: dict[str, int]
) -> IssuerSnapshots:
    epochs: list[int] = []
    publics: list[int] = []
    quarters: list[int] = []
    values: list[np.ndarray] = []
    pe_ords: list[int] = []
    q_pub_ns: list[int] = []
    day_box: list[date | None] = [None]

    def _causal_split_fn(d_from: date | None, d_to: date | None) -> float:
        if d_from is None or d_to is None:
            return 1.0
        cap_day = day_box[0]
        causal_evs = [(ex_d, r) for ex_d, r in raw_splits if cap_day is None or ex_d <= cap_day]
        return _fund._split_ratio_between(causal_evs, d_from, d_to)

    split_fn = _causal_split_fn if raw_splits else None

    public_at: dict[int, int] = {}
    for v in versions:
        if v.public_ns != NAT:
            available = int(v.available_ns)
            public_at[available] = max(public_at.get(available, int(v.public_ns)), int(v.public_ns))

    def _on_snapshot(
        epoch_ns: int,
        quarters_by_concept: Mapping[str, Mapping[tuple[date, int], _fund.PeriodValue]],
        concept_periods: Mapping[str, Mapping[tuple[date | None, date], _fund.PeriodValue]],
    ) -> None:
        dur_by_pe = _duration_channels(quarters_by_concept, concept_periods)
        inst_by_pe = _instant_channels(quarters_by_concept, concept_periods)
        all_pes = sorted(set(dur_by_pe) | set(inst_by_pe))
        if not all_pes:
            return
        mat = _fund_snapshot_matrix(
            all_pes,
            dur_by_pe,
            inst_by_pe,
            snap_day=day_box[0],
            epoch_ns=epoch_ns,
            split_fn=split_fn,
            q_pe_ords=pe_ords,
            q_pub_ns=q_pub_ns,
        )
        epochs.append(int(epoch_ns))
        publics.append(public_at.get(int(epoch_ns), int(epoch_ns)))
        quarters.append(len(all_pes))
        values.append(mat)

    if versions:
        split_days = [ex_d for ex_d, _ in raw_splits]
        _replay_by_instant(cik, versions, day_box, split_fn, _on_snapshot, split_days=split_days)
    return IssuerSnapshots(
        epoch_ns=np.asarray(epochs, dtype=np.int64),
        public_ns=np.asarray(publics, dtype=np.int64),
        quarters=np.asarray(quarters, dtype=np.int64),
        values=np.concatenate(values, axis=0) if values else np.empty((0, len(FUND_CHANNELS)), dtype=np.float32),
        period_end_ordinals=np.asarray(pe_ords, dtype=np.int32),
        quarter_public_ns=np.asarray(q_pub_ns, dtype=np.int64),
        dropped=dropped,
    )


def issuer_snapshots(
    version: Any, ciks: Sequence[str], *, time_policy: str, max_ns: int | None
) -> list[IssuerSnapshots]:
    """What every filing of each of ``ciks`` made known, in the order asked for."""
    splits = _fund._cik_split_events(version, ciks)
    shelf = _fund._issuer_shelf(
        version, ciks, {"kind": "fund", "time_policy": time_policy, "max_ns": max_ns}, splits=splits
    )
    found: dict[str, IssuerSnapshots] = {}
    for cik in ciks:
        kept = shelf.get(cik)
        if kept is not None:
            found[cik] = kept
    missing = [cik for cik in ciks if cik not in found]
    if missing:
        drops: Counter[tuple[str, str]] = Counter()
        facts = _fund._facts_by_cik(
            version, missing, time_policy=time_policy, concepts=_FUND_NORMALIZE_CONCEPTS, drops=drops
        )
        for cik in missing:
            versions = [v for v in facts.pop(cik, ()) if max_ns is None or int(v.available_ns) <= max_ns]
            dropped = {reason: drops[cik, reason] for reason in _fund.DROP_REASONS}
            found[cik] = _replay_issuer(cik, versions, splits.get(cik, ()), dropped)
            shelf.put(cik, found[cik])
    return [found[cik] for cik in ciks]


def _replay_by_instant(
    cik: str,
    versions: list[_fund.FactVersion],
    day_box: list[date | None],
    split_fn: Any,
    on_snapshot: Callable[..., None],
    *,
    split_days: Sequence[date],
) -> None:
    """Feed an issuer's facts to the state machine, all facts of one instant together."""
    machine = _fund.IssuerStateMachine(
        cik,
        target_views=(),
        record_quarters=(
            *_FUND_QUARTER_CONCEPTS,
            "shares_weighted_diluted",
            "shares_weighted_basic",
        ),
        split_factor_fn=split_fn,
        snapshot_callback=on_snapshot,
        update_ledger=False,
    )
    idx = splits_seen = 0
    total_v = len(versions)
    while idx < total_v:
        epoch_ns = int(versions[idx].available_ns)
        end_idx = idx + 1
        while end_idx < total_v and int(versions[end_idx].available_ns) == epoch_ns:
            end_idx += 1
        day = pd.Timestamp(epoch_ns, unit="ns", tz="UTC").tz_convert(clocks.NEW_YORK).date()
        day_box[0] = day
        splits_known = sum(ex_d <= day for ex_d in split_days)
        if splits_known != splits_seen:
            machine.forget()  # ``split_fn`` counts the splits up to this day, so it answers differently from here on.
            splits_seen = splits_known
        machine._apply_batch(versions[idx:end_idx], epoch_ns)
        idx = end_idx
