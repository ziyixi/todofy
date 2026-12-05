"""Causal multi-horizon training masks, staggered folds and label uniqueness weights.

The helpers work on the ``anchors`` / ``y`` frames of a training view (or any frames
with the same columns): ``session_idx``, ``asset_idx``, ``in_universe``,
``is_benchmark``, ``trainable_{H}d`` and ``h{H}_exit_session``.
"""

from __future__ import annotations

import math
from collections.abc import Mapping, Sequence
from datetime import date
from typing import Any

import numpy as np
import pandas as pd

from . import clocks


def _int_arg(name: str, value: Any, minimum: int) -> int:
    if isinstance(value, bool) or not isinstance(value, (int, np.integer)):
        raise TypeError(f"{name} must be an integer >= {minimum}")
    if int(value) < minimum:
        raise ValueError(f"{name} must be an integer >= {minimum}")
    return int(value)


def _column(frame: Any, name: str) -> np.ndarray:
    if isinstance(frame, pd.DataFrame):
        if name not in frame.columns:
            raise KeyError(name)
        return frame[name].to_numpy()
    if isinstance(frame, Mapping):
        if name not in frame:
            raise KeyError(name)
        return np.asarray(frame[name])
    raise TypeError("labels and anchors must be DataFrames or mappings of arrays")


def _require(frame: Any, name: str) -> None:
    names = frame.columns if isinstance(frame, pd.DataFrame) else frame
    if name not in names:
        raise KeyError(name)


def _bool_column(frame: Any, name: str, default: bool, n: int) -> np.ndarray:
    try:
        values = _column(frame, name)
    except KeyError:
        return np.full(n, default, dtype=bool)
    return pd.Series(values).fillna(default).to_numpy(dtype=bool)


def _exit_days(values: np.ndarray) -> list[date | None]:
    out: list[date | None] = []
    for value in values.tolist():
        if (
            value is None
            or value == ""
            or (isinstance(value, float) and math.isnan(value))
        ):
            out.append(None)
        else:
            out.append(clocks.day(value))
    return out


def _calendar_days(calendar: Any) -> list[date]:
    days = calendar.days if hasattr(calendar, "days") else calendar
    return [clocks.day(d) for d in days]


def _derived_calendar(
    anchors: Any,
    session_idx: np.ndarray,
    exit_pos: np.ndarray,
    exits: list[date | None],
) -> dict[int, date]:
    """Session position -> date pairs observed in anchors and labels."""
    known: dict[int, date] = {}
    try:
        signals = _column(anchors, "signal_session")
    except KeyError:
        signals = None
    if signals is not None:
        for pos, value in zip(session_idx.tolist(), signals.tolist(), strict=True):
            if value is not None and value != "":
                known.setdefault(int(pos), clocks.day(value))
    for pos, value in zip(exit_pos.tolist(), exits, strict=True):
        if value is not None:
            known.setdefault(int(pos), value)
    return known


def causal_train_mask(
    anchors: Any,
    labels: Any,
    *,
    horizon: int,
    train_end: date | str,
    embargo_sessions: int = 5,
    calendar: Sequence[date | str] | Any | None = None,
) -> np.ndarray:
    """Rows whose ``H``-session label ends ``embargo_sessions`` sessions before ``train_end``.

    A row is selected when ``trainable_{H}d`` is true, it is an in-universe,
    non-benchmark row with a known ``h{H}_exit_session``, and the exit's session
    position plus ``embargo_sessions`` is at most the position of the last session on or
    before ``train_end``. Unlike a fixed purge (for example 21 sessions), the cutoff
    follows each horizon's own exit, so ``h63``/``h126`` rows whose labels end after
    ``train_end`` are never kept.

    Session positions come from ``calendar`` (a sequence of session dates or an object
    with ``days``) when given; the exit stored in the labels must then equal
    ``calendar[session_idx + H]`` (``EXIT_SESSION_MISMATCH`` otherwise). Without a
    calendar the positions known from ``signal_session`` and the exits are used, and
    ``train_end`` maps to the last known position on or before it, which can only
    tighten the mask.
    """
    h = _int_arg("horizon", horizon, 1)
    embargo = _int_arg("embargo_sessions", embargo_sessions, 0)
    end_d = clocks.day(train_end)
    exit_col = f"h{h}_exit_session"
    train_col = f"trainable_{h}d"
    exit_values = _column(labels, exit_col)
    _require(labels, train_col)
    trainable = _bool_column(labels, train_col, False, len(exit_values))
    n = len(exit_values)
    session_idx = np.asarray(_column(anchors, "session_idx"), dtype=np.int64)
    if len(session_idx) != n:
        raise ValueError("anchors and labels must have the same number of rows")
    in_uni = _bool_column(anchors, "in_universe", True, n)
    bench = _bool_column(anchors, "is_benchmark", False, n)
    exits = _exit_days(exit_values)
    has_exit = np.array([d is not None for d in exits], dtype=bool)
    exit_pos = session_idx + h

    if calendar is not None:
        days = _calendar_days(calendar)
        ords = np.array([d.toordinal() for d in days], dtype=np.int64)
        te = int(np.searchsorted(ords, end_d.toordinal(), side="right")) - 1
        for i in np.flatnonzero(has_exit & (exit_pos >= 0) & (exit_pos < len(days))):
            if days[int(exit_pos[i])] != exits[int(i)]:
                raise ValueError(
                    f"EXIT_SESSION_MISMATCH: row {int(i)} stores {exits[int(i)]} but "
                    f"the calendar has {days[int(exit_pos[i])]}"
                )
    else:
        known = _derived_calendar(anchors, session_idx, exit_pos, exits)
        eligible = [p for p, d in known.items() if d <= end_d]
        te = max(eligible) if eligible else -1

    mask = trainable & has_exit & in_uni & ~bench & (exit_pos + embargo <= te)
    for i in np.flatnonzero(mask):
        exit_d = exits[int(i)]
        if exit_d is None or exit_d > end_d:
            raise ValueError(
                f"LEAKAGE_GUARD: row {int(i)} exits on {exit_d} after train_end {end_d}"
            )
    return mask


def staggered_non_overlapping_folds(
    sessions: Sequence[Any] | np.ndarray,
    *,
    horizon_weeks: int,
    horizon_sessions: int | None = None,
    calendar: Sequence[date | str] | Any | None = None,
) -> list[np.ndarray]:
    """Split sampled signal sessions into ``horizon_weeks`` staggered folds.

    ``u`` is the sorted unique set of ``sessions``; fold ``k`` holds the indices
    ``k, k + horizon_weeks, k + 2 * horizon_weeks, ...`` into ``u``, so with weekly
    sampling consecutive members of a fold are ``horizon_weeks`` weeks apart. When
    ``horizon_sessions`` and a ``calendar`` are given (strict mode) a member is kept
    only if its calendar position is at least ``horizon_sessions`` after the previous
    kept member of the same fold; holiday-short weeks can otherwise make labels of
    ``horizon_sessions`` sessions overlap by a day. Dropped indices are excluded, not
    moved to another fold.
    """
    step = _int_arg("horizon_weeks", horizon_weeks, 1)
    values = list(sessions)
    if values and all(isinstance(v, (int, np.integer)) for v in values):
        uniq: list[Any] = sorted({int(v) for v in values})
    else:
        uniq = sorted({clocks.day(v) for v in values})
    strict = horizon_sessions is not None and calendar is not None
    positions: np.ndarray | None = None
    gap = 0
    if strict:
        gap = _int_arg("horizon_sessions", horizon_sessions, 1)
        days = _calendar_days(calendar)
        index = {d: i for i, d in enumerate(days)}
        if uniq and isinstance(uniq[0], int):
            positions = np.asarray(uniq, dtype=np.int64)
        else:
            missing = [d for d in uniq if d not in index]
            if missing:
                raise ValueError(f"SESSION_NOT_IN_CALENDAR: {missing[0]}")
            positions = np.array([index[d] for d in uniq], dtype=np.int64)
    folds: list[np.ndarray] = []
    for k in range(step):
        idx = np.arange(k, len(uniq), step, dtype=np.int64)
        if positions is not None and len(idx):
            kept: list[int] = []
            last = None
            for i in idx.tolist():
                if last is None or positions[i] >= last + gap:
                    kept.append(i)
                    last = int(positions[i])
            idx = np.asarray(kept, dtype=np.int64)
        folds.append(idx)
    return folds


def _rows_mask(rows: Any, n: int) -> np.ndarray:
    arr = np.asarray(rows)
    if arr.dtype == bool:
        if arr.shape != (n,):
            raise ValueError(f"rows mask must have shape ({n},)")
        return arr.copy()
    if arr.size and not np.issubdtype(arr.dtype, np.integer):
        raise TypeError("rows must be a boolean mask or integer row positions")
    idx = arr.astype(np.int64).reshape(-1)
    if idx.size and (idx.min() < 0 or idx.max() >= n):
        raise ValueError("rows positions out of range")
    out = np.zeros(n, dtype=bool)
    out[idx] = True
    return out


def label_uniqueness_weights(
    anchors: Any, labels: Any, *, horizon: int, rows: Any = None
) -> np.ndarray:
    """Average uniqueness of each row's ``H``-session label (float64 ``[N]``).

    Eligible rows are trainable, in-universe and non-benchmark with a known
    ``h{H}_exit_session``. A label spans session positions ``[s + 1, s + H]``; the
    concurrency ``c_t`` of an asset is the number of its eligible labels covering
    ``t``, and the weight is the mean of ``1 / c_t`` over the label's span (de Prado's
    average uniqueness, counted per asset). Ineligible rows get 0 and do not add to the
    concurrency. Weights are not normalized; callers may rescale them.

    ``rows`` (a boolean mask or integer positions) restricts the eligible rows further:
    only those rows count toward the concurrency and every other row gets 0. For a
    walk-forward fit pass the training rows (for example ``causal_train_mask(...)``);
    otherwise the trainable flags of rows whose labels end after the training cutoff, which
    depend on later prices and delistings, change the weights of the last training rows.
    """
    h = _int_arg("horizon", horizon, 1)
    exit_values = _column(labels, f"h{h}_exit_session")
    n = len(exit_values)
    _require(labels, f"trainable_{h}d")
    trainable = _bool_column(labels, f"trainable_{h}d", False, n)
    session_idx = np.asarray(_column(anchors, "session_idx"), dtype=np.int64)
    asset_idx = np.asarray(_column(anchors, "asset_idx"), dtype=np.int64)
    if len(session_idx) != n or len(asset_idx) != n:
        raise ValueError("anchors and labels must have the same number of rows")
    in_uni = _bool_column(anchors, "in_universe", True, n)
    bench = _bool_column(anchors, "is_benchmark", False, n)
    has_exit = np.array([d is not None for d in _exit_days(exit_values)], dtype=bool)
    eligible = trainable & in_uni & ~bench & has_exit & (session_idx >= 0)
    if rows is not None:
        eligible &= _rows_mask(rows, n)
    weights = np.zeros(n, dtype=np.float64)
    rows = np.flatnonzero(eligible)
    if len(rows) == 0:
        return weights
    order = rows[np.lexsort((session_idx[rows], asset_idx[rows]))]
    assets = asset_idx[order]
    breaks = np.flatnonzero(assets[1:] != assets[:-1]) + 1
    for group in np.split(order, breaks):
        s = session_idx[group]
        base = int(s.min())
        span = int(s.max()) - base + h + 2
        diff = np.zeros(span + 1, dtype=np.float64)
        np.add.at(diff, s - base + 1, 1.0)
        np.add.at(diff, s - base + h + 1, -1.0)
        conc = np.cumsum(diff)[:span]
        inv = np.where(conc > 0.0, 1.0 / np.where(conc > 0.0, conc, 1.0), 0.0)
        pre = np.zeros(span + 1, dtype=np.float64)
        np.cumsum(inv, out=pre[1:])
        start = s - base + 1
        weights[group] = (pre[start + h] - pre[start]) / float(h)
    return weights
