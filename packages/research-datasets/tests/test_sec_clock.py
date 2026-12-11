"""Recipe `sec_clock: public` reads SEC filing families on their public instant (contract research-clock-v1).

Columbus Day 2025 (Monday 2025-10-13): NYSE trades, EDGAR is closed. A Form 8-K accepted at 18:00 New York on Friday
2025-10-10 is filed on Tuesday 2025-10-14 and public from 06:00 that day. Signal session Friday is decided at 06:00
Monday, so only the acceptance clock lets Friday's row read the filing; on the public clock Monday's row (decided
06:00 Tuesday) is the first.
"""

from __future__ import annotations

import importlib
import tempfile
import unittest
from datetime import date
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd

import research_datasets
from research_datasets import clocks
from tests.test_sdk_v26 import _make_price_rows
from tests.test_stores_and_materialize import ASSET_1, ASSET_SPY, CIK_1, _nyse_sessions, _SyntheticVersion

FRIDAY, COLUMBUS, TUESDAY = date(2025, 10, 10), date(2025, 10, 13), date(2025, 10, 14)
ACCEPTED = "2025-10-10T22:00:00Z"  # 18:00 New York
PUBLIC = "2025-10-14T06:00:00-04:00"
# The package exports a function of the same name, so import the module itself.
materialize = importlib.import_module("research_datasets.materialize")


class _Families:
    """The smallest version double: named frames, honouring `columns`."""

    calendar = ("2025-10-10",)

    def __init__(self, families: dict[str, pd.DataFrame]) -> None:
        self.families = families
        self.requests: list[tuple[str, Any]] = []

    def family(self, name: str, *, columns: Any = None) -> pd.DataFrame:
        self.requests.append((name, columns))
        frame = self.families[name]
        return frame[list(columns)].copy() if columns is not None else frame.copy()


def _filings(**extra: Any) -> pd.DataFrame:
    return pd.DataFrame(
        {
            "cik": [CIK_1, CIK_1, CIK_1],
            "accepted_at": [ACCEPTED, "2025-10-14T14:00:00Z", "not a time"],
            **extra,
        }
    )


class RecipeTest(unittest.TestCase):
    def test_sec_clock_values(self) -> None:
        base = {"schema_version": 1, "feature_groups": {"llm_filing_semantics": {"enabled": True}}}
        for value in materialize.SEC_CLOCKS:
            recipe, _, _ = research_datasets.validate_recipe({**base, "sec_clock": value})
            self.assertEqual(recipe["sec_clock"], value)
        with self.assertRaisesRegex(ValueError, "RECIPE_INVALID_SEC_CLOCK"):
            research_datasets.validate_recipe({**base, "sec_clock": "accepted_at"})

    def test_default_recipe_keeps_the_acceptance_clock(self) -> None:
        recipe, _, _ = research_datasets.validate_recipe(None)
        self.assertNotIn("sec_clock", recipe)
        version = object()
        self.assertIs(materialize.sec_clock_version(version, recipe), version)

    def test_every_family_timed_by_acceptance_is_covered(self) -> None:
        timed = {name for name, spec in research_datasets.FAMILY_SPECS.items() if spec.part_clock == "accepted_at"}
        self.assertLessEqual(timed, materialize.SEC_FILING_FAMILIES)
        self.assertLessEqual(materialize.SEC_FILING_FAMILIES, set(research_datasets.FAMILY_SPECS))


class PublicSecFilingsTest(unittest.TestCase):
    def test_filing_date_floors_the_acceptance(self) -> None:
        dated = _filings(filing_date=["2025-10-14", "2025-10-14", "2025-10-14"], extra=[1, 2, 3])
        version = materialize.PublicSecFilings(_Families({"sec_8k_events": dated, "daily_returns": dated}))
        frame = version.family("sec_8k_events")
        self.assertEqual(frame["accepted_at"].tolist(), [PUBLIC, "2025-10-14T10:00:00-04:00", ""])
        self.assertEqual(frame["extra"].tolist(), [1, 2, 3])
        self.assertEqual(dated["accepted_at"].iloc[0], ACCEPTED)  # the source frame is left alone
        # Other families and other attributes are the wrapped version's.
        self.assertEqual(version.family("daily_returns")["accepted_at"].iloc[0], ACCEPTED)
        self.assertEqual(version.calendar, ("2025-10-10",))

    def test_requested_columns_borrow_the_filing_date(self) -> None:
        dated = _filings(filing_date=["2025-10-14", "2025-10-14", "2025-10-14"])
        inner = _Families({"sec_filing_diffs": dated})
        version = materialize.PublicSecFilings(inner)
        frame = version.family("sec_filing_diffs", columns=["cik", "accepted_at"])
        self.assertEqual(list(frame.columns), ["cik", "accepted_at"])
        self.assertEqual(frame["accepted_at"].iloc[0], PUBLIC)
        self.assertEqual(inner.requests[-1], ("sec_filing_diffs", ["cik", "accepted_at", "filing_date"]))
        # Without accepted_at nothing changes.
        version.family("sec_filing_diffs", columns=["cik"])
        self.assertEqual(inner.requests[-1], ("sec_filing_diffs", ["cik"]))

    def test_without_a_filing_date_the_general_rule_dates_it(self) -> None:
        version = materialize.PublicSecFilings(_Families({"extraction_facts": _filings()}))
        frame = version.family("extraction_facts")
        self.assertEqual(frame["accepted_at"].tolist(), [PUBLIC, "2025-10-14T10:00:00-04:00", ""])

    def test_a_reader_named_after_the_family(self) -> None:
        class Reader(_Families):
            def extraction_facts(self, *, columns: Any = None) -> pd.DataFrame:
                return self.family("extraction_facts", columns=columns)

        version = materialize.PublicSecFilings(Reader({"extraction_facts": _filings()}))
        self.assertEqual(version.extraction_facts()["accepted_at"].iloc[0], PUBLIC)
        # A reader the wrapped version lacks stays missing, so `hasattr` answers as before.
        self.assertFalse(hasattr(materialize.PublicSecFilings(_Families({})), "release_documents"))

    def test_instants_and_text(self) -> None:
        public = clocks.sec_public_instants(
            np.array([ACCEPTED, None, ACCEPTED], dtype=object), np.array(["", "2025-10-14", "bad"], dtype=object)
        )
        self.assertEqual(clocks.new_york_text(public).tolist(), [PUBLIC, "", PUBLIC])


def _columbus_version() -> _SyntheticVersion:
    sessions = _nyse_sessions(date(2025, 8, 1), 80)
    n_s = len(sessions)
    prices, returns = _make_price_rows(
        sessions,
        {
            ASSET_SPY: (np.full(n_s, 450.0), np.full(n_s, 5e7)),
            ASSET_1: (np.linspace(100.0, 110.0, n_s), np.full(n_s, 3e6)),
        },
    )
    events = pd.DataFrame(
        [
            {
                "accession": "8k-columbus",
                "cik": CIK_1,
                "filing_date": TUESDAY.isoformat(),
                "accepted_at": ACCEPTED,
                "items": "8.01",
                "model_id": "test",
                "ev8k_mna_sentiment": 0.8,
                "ev8k_exec_departure_sev": 0.0,
                "ev8k_buyback_pct_mcap": 0.0,
                "ev8k_guidance_shock": 0.0,
                "ev8k_distress_litigation": 0.0,
                "recorded_at": "2025-10-14T12:00:00Z",
            }
        ]
    )
    months = sorted({d.strftime("%Y-%m") for d in sessions})
    membership = pd.DataFrame(
        [
            {
                "rule_version": "pit-largecap-v2",
                "effective_month": month,
                "effective_from": f"{month}-01",
                "asset_id": ASSET_1,
                "member": True,
                "warmup": False,
                "observation_sequence": 1,
            }
            for month in months
        ]
    )
    return _SyntheticVersion(
        calendar=sessions,
        universe=[
            {
                "asset_id": ASSET_1,
                "symbol": "AAA",
                "cik": CIK_1,
                "issuer_mapping_status": "verified",
                "security_type": "common",
                "status": "active",
                "is_benchmark": False,
            },
            {
                "asset_id": ASSET_SPY,
                "symbol": "SPY",
                "cik": "",
                "issuer_mapping_status": "unknown",
                "security_type": "etf",
                "status": "active",
                "is_benchmark": True,
            },
        ],
        prices_raw=prices.assign(adjustment="raw"),
        prices_adj=prices,
        families={"daily_returns": returns, "sec_8k_events": events, "universe_membership": membership},
    )


class MaterializeTest(unittest.TestCase):
    def sentiment(self, version: _SyntheticVersion, root: Path, **extra: Any) -> dict[date, float]:
        recipe = {
            "schema_version": 1,
            "name": "sec-clock-test",
            "sampling": "daily",
            "horizons_trading_days": [5],
            "feature_groups": {"llm_filing_semantics": {"enabled": True}},
            **extra,
        }
        mat = research_datasets.materialize(version, recipe_yaml=recipe, cache_dir=root, include_labels=False)
        frame = mat.anchors.frame
        rows = frame["asset_id"] == ASSET_1
        sessions = [clocks.day(value) for value in frame.loc[rows, "signal_session"]]
        values = mat.X.loc[rows, "ev8k_mna_sentiment"].to_numpy(dtype=np.float64)
        return dict(zip(sessions, values, strict=True))

    def test_public_clock_reads_the_filing_one_session_later(self) -> None:
        version = _columbus_version()
        with tempfile.TemporaryDirectory() as tmp:
            acceptance = self.sentiment(version, Path(tmp))
            public = self.sentiment(version, Path(tmp), sec_clock="public")
        self.assertGreater(acceptance[FRIDAY], 0.0)
        self.assertEqual(public[FRIDAY], 0.0)
        self.assertGreater(public[COLUMBUS], 0.0)
        # The same day of the week before carries nothing on either clock.
        self.assertEqual(acceptance[date(2025, 10, 9)], 0.0)
        self.assertEqual(public[date(2025, 10, 9)], 0.0)


if __name__ == "__main__":
    unittest.main()
