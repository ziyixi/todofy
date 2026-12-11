"""The SDK keeps contract research-clock-v1 (contracts/research-clock-v1).

Every case Lean exported is checked against the SDK's filing date, public instant (row,
vectorized, release-document and `sec_clock: public` forms) and as-of join on a frozen
calendar; the SDK's holiday helpers must list the contract's closures; and copies of the
rules with one deliberate mistake must fail the same cases. RESEARCH_CLOCK_CASES names the
cases file (Bazel sets it).
"""

from __future__ import annotations

import importlib
import json
import os
import unittest
from datetime import date, time, timedelta
from functools import cache
from pathlib import Path
from unittest import mock

import numpy as np
import pandas as pd

from research_datasets import asof, clocks


@cache
def contract() -> dict:
    return json.loads(Path(os.environ["RESEARCH_CLOCK_CASES"]).read_text("utf-8"))


@cache
def accepted() -> pd.DatetimeIndex:
    """Each case's acceptance instant (New York wall time) in UTC."""
    texts = [case["accepted_at"] for case in contract()["cases"]]
    return pd.DatetimeIndex(texts).tz_localize(clocks.NEW_YORK).tz_convert("UTC")


@cache
def expected_public() -> np.ndarray:
    texts = [case["public_at"] for case in contract()["cases"]]
    return clocks.nanos(pd.DatetimeIndex(texts).tz_localize(clocks.NEW_YORK))


def filing_dates() -> list[date]:
    return [date.fromisoformat(case["filing_date"]) for case in contract()["cases"]]


def mismatches() -> int:
    """Cases whose SDK filing date (from acceptance alone) or public instant differ."""
    want_days, want_public = filing_dates(), expected_public()
    wrong = 0
    for position, instant in enumerate(accepted()):
        filed = clocks.sec_filing_date_from_acceptance(instant)
        public = clocks.sec_public(instant, filed)
        wrong += filed != want_days[position] or public.value != want_public[position]
    return wrong


def in_range(values: set[date]) -> list[str]:
    start, end = (date.fromisoformat(contract()[key]) for key in ("start", "end"))
    return sorted(d.isoformat() for d in values if start <= d <= end)


def years() -> range:
    return range(int(contract()["start"][:4]), int(contract()["end"][:4]) + 1)


class CasesTest(unittest.TestCase):
    def test_cases_name_the_contract(self) -> None:
        data = contract()
        self.assertEqual(data["contract"], "research-clock-v1")
        self.assertRegex(data["statement"], r"^[0-9a-f]{64}$")
        self.assertGreater(len(data["cases"]), 40_000)

    def test_filing_date_and_public_instant(self) -> None:
        self.assertEqual(mismatches(), 0)

    def test_public_given_the_filing_date(self) -> None:
        for position, (instant, filed) in enumerate(zip(accepted(), filing_dates(), strict=True)):
            public = clocks.sec_public_fallback(instant, filed)
            self.assertEqual(public.value, expected_public()[position], instant)

    def test_release_documents_public_series(self) -> None:
        """Release features time a document from its acceptance and filing date."""
        frame = pd.DataFrame(
            {
                "accepted_at": [value.isoformat() for value in accepted()],
                "filing_date": [case["filing_date"] for case in contract()["cases"]],
            }
        )
        # The package exports a function of the same name, so import the module itself.
        module = importlib.import_module("research_datasets.release_features")
        public = module._sec_public_series(frame)
        np.testing.assert_array_equal(clocks.nanos(public), expected_public())

    def test_public_sec_filings_view(self) -> None:
        """Recipe `sec_clock: public` hands feature builders each filing's public instant in `accepted_at`."""
        module = importlib.import_module("research_datasets.materialize")
        frame = pd.DataFrame(
            {
                "accepted_at": [value.isoformat() for value in accepted()],
                "filing_date": [case["filing_date"] for case in contract()["cases"]],
            }
        )

        class Version:
            def family(self, name: str, *, columns: object = None) -> pd.DataFrame:
                return frame.copy() if name == "sec_8k_events" else frame.drop(columns="filing_date")

        view = module.PublicSecFilings(Version())
        # With EDGAR's filing date, and without one (the general rule dates it).
        for name in ("sec_8k_events", "extraction_facts"):
            public = clocks.instants(view.family(name)["accepted_at"].to_numpy(dtype=object))
            with self.subTest(family=name):
                np.testing.assert_array_equal(public, expected_public())
        self.assertEqual(clocks.sec_public_instants(accepted()).tolist(), expected_public().tolist())

    def test_vectorized_public_clocks(self) -> None:
        frame = pd.DataFrame(
            {
                "source": "sec",
                "public_time_precision": "second",
                "public_at": [value.isoformat() for value in accepted()],
                "filing_date": [case["filing_date"] for case in contract()["cases"]],
            }
        )
        public, invalid = clocks.public_clocks(frame, {})
        self.assertFalse(invalid.any())
        np.testing.assert_array_equal(public, expected_public())
        # Without a filing date the holiday fallback must reach the same instants.
        public, invalid = clocks.public_clocks(frame.drop(columns="filing_date"), {}, holiday_fallback=True)
        self.assertFalse(invalid.any())
        np.testing.assert_array_equal(public, expected_public())

    def test_first_usable_session(self) -> None:
        """Signal session T is decided at 06:00 on the next session (decisions[i + 1]).

        The as-of join on the public instant must hand each row to its first usable
        session and not to the session before it.
        """
        calendar = clocks.Calendar(contract()["nyse_sessions"])
        first = calendar.positions([c["first_usable_session"] for c in contract()["cases"]])
        rows = np.flatnonzero((first >= 1) & (first + 1 < len(calendar)))
        table = pd.DataFrame(
            {
                "row": rows,
                "available_at": clocks.utc(expected_public()[rows]),
                "seen": True,
            }
        )
        for offset, expect in ((0, True), (-1, False)):
            samples = pd.DataFrame(
                {
                    "row": rows,
                    "decision_at": clocks.utc(calendar.decisions[first[rows] + offset + 1]),
                }
            )
            joined = asof.asof_join(samples, table, by="row", columns=["seen"])
            seen = joined["seen"].fillna(False).astype(bool).to_numpy()
            with self.subTest(offset=offset):
                self.assertEqual(int((seen != expect).sum()), 0)


class CalendarTest(unittest.TestCase):
    def test_edgar_closures(self) -> None:
        closed = {d for year in years() for d in clocks.us_federal_holidays(year) if d.weekday() < 5}
        self.assertEqual(in_range(closed), contract()["sec_closures"])

    def test_nyse_closures(self) -> None:
        closed = {d for year in years() for d in clocks.nyse_holidays(year) if d.weekday() < 5}
        self.assertEqual(in_range(closed), contract()["nyse_closures"])

    def test_sessions_are_the_weekdays_nyse_opens(self) -> None:
        sessions = contract()["nyse_sessions"]
        first, last = date.fromisoformat(sessions[0]), date.fromisoformat(sessions[-1])
        days = (first + timedelta(days=n) for n in range((last - first).days + 1))
        expected = [d.isoformat() for d in days if d.weekday() < 5 and d not in clocks.nyse_holidays(d.year)]
        self.assertEqual(expected, sessions)


class MutantTest(unittest.TestCase):
    """A copy of the rules with one mistake must fail some cases."""

    def test_late_cutoff_is_caught(self) -> None:
        with mock.patch.object(clocks, "SEC_ACCEPTANCE_CUTOFF", time(17, 31)):
            self.assertGreater(mismatches(), 0)

    def test_missing_columbus_day_is_caught(self) -> None:
        holidays = clocks.us_federal_holidays

        def without_columbus(year: int) -> frozenset[date]:
            return holidays(year) - {clocks._nth_weekday(year, 10, 0, 2)}

        with mock.patch.object(clocks, "us_federal_holidays", without_columbus):
            self.assertGreater(mismatches(), 0)

    def test_missing_floor_is_caught(self) -> None:
        def no_floor(filing_date: date) -> pd.Timestamp:
            return pd.Timestamp(0, tz="UTC")

        with mock.patch.object(clocks, "sec_floor", no_floor):
            self.assertGreater(mismatches(), 0)


if __name__ == "__main__":
    unittest.main()
