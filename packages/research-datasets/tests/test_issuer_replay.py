"""A replay that keeps values between filings gives what one that forgets everything gives."""

from __future__ import annotations

import random
import unittest
from collections.abc import Callable
from dataclasses import replace
from datetime import date, timedelta
from decimal import Decimal
from typing import Any

from research_datasets.concepts import CONCEPTS, Concept
from research_datasets.fundamentals_derived import (
    DEFAULT_VIEWS,
    FactVersion,
    IssuerStateMachine,
    _split_ratio_between,
)

CIK = "0000000001"
LEDGER = ("revenue", "eps_diluted", "net_income", "fcf", "shares_weighted_diluted")
SPLITS = ((date(2019, 6, 10), 4.0), (date(2021, 8, 2), 0.1))


class _Forgetful(IssuerStateMachine):
    def _refresh_views(self, batch_clock: int) -> None:
        self.forget()
        super()._refresh_views(batch_clock)


def _clock(day: date) -> int:
    return (day - date(1970, 1, 1)).days * 86_400_000_000_000


class _Filer:
    """Six years of filings with what real ones contain: gaps, restated figures, wrong scales and late corrections."""

    def __init__(self, seed: int) -> None:
        self.random = random.Random(seed)
        self.weeks = seed % 3 == 2  # twelve-week quarters
        self.annual_only = seed % 7 == 6
        self.facts: list[FactVersion] = []
        self.reported = [
            c for c in CONCEPTS.values() if c.name.startswith("net_income_p") or self.random.random() < 0.8
        ]
        start = date(2017, self.random.choice((1, 4, 7, 10)), 1)
        for year in range(6):
            first = start + timedelta(days=364 * year) if self.weeks else start.replace(year=2017 + year)
            following = first + timedelta(days=364) if self.weeks else start.replace(year=2018 + year)
            ends = [first + timedelta(days=84 * n - 1) for n in (1, 2, 3)]
            if not self.weeks:
                ends = [first + timedelta(days=days) for days in (89, 180, 272)]
            for quarter, end in enumerate((*ends, following - timedelta(days=1)), 1):
                if quarter == 4 or not self.annual_only:
                    self.file(first, end, ends)
        self.correct()
        self.facts.sort(key=lambda fact: (fact.available_ns, fact.observation_sequence))

    def file(self, first: date, end: date, ends: list[date]) -> None:
        quarter = ends.index(end) + 1 if end in ends else 4
        filed = end + timedelta(days=self.random.randint(20, 60))
        form = "10-K" if quarter == 4 else "10-Q"
        accession = f"{first.year}-{quarter}"
        for concept in self.reported:
            if self.random.random() < 0.1:
                continue
            if concept.kind == "instant":
                spans: list[tuple[date | None, date]] = [(None, end), (None, first - timedelta(days=1))]
            else:
                spans = [(first, end)]
                if 1 < quarter < 4 and self.random.random() < 0.7:
                    spans.append((ends[quarter - 2] + timedelta(days=1), end))
                year = timedelta(days=364 if self.weeks else 365)
                spans += [
                    (since - year, until - year) for since, until in spans if since and self.random.random() < 0.6
                ]
            for since, until in spans:
                self.facts.append(self.fact(concept, (since, until), filed, form, accession))

    def fact(
        self, concept: Concept, period: tuple[date | None, date], filed: date, form: str, accession: str
    ) -> FactVersion:
        since, until = period
        draw = self.random
        days = (until - since).days + 1 if since else 90
        value = Decimal(draw.randint(-5, 400)) * days / 90
        if concept.unit_kind == "shares":
            value = Decimal(draw.randint(9, 11) * 1_000_000) * draw.choice((1, 1, 1, 1000))
        elif concept.unit_kind == "per_share":
            value = (value / 100).quantize(Decimal("0.01"))
        name = f"{concept.name}|{since}|{until}|{draw.choice('aab')}"
        return FactVersion(
            cik=CIK,
            fact_id=f"{name}|{accession if draw.random() < 0.7 else ''}",
            concept=concept.name,
            taxonomy="us-gaap",
            tag=f"{concept.name}-tag",
            tag_rank=draw.choice((1, 1, 2)),
            unit="USD",
            currency="USD" if draw.random() < 0.97 else "EUR",
            period_start=since,
            period_end=until,
            period_kind_hint="",
            form_base=form if draw.random() < 0.95 else "",
            accession=accession,
            filed_date=filed,
            reference_date=draw.choice((until, filed)),
            observation_sequence=len(self.facts) + 1,
            is_retracted=False,
            decimal_value=value if draw.random() < 0.97 else None,
            raw_value=str(value),
            public_ns=_clock(filed),
            available_ns=_clock(filed),
            order_key=_clock(filed),
        )

    def correct(self) -> None:
        """Later versions of facts: taken back, changed, or moved to another period."""
        for fact in self.random.sample(self.facts, 60):
            clock = fact.available_ns + _clock(date(1970, 1, 1) + timedelta(days=self.random.randint(0, 500)))
            change = self.random.choice(
                (
                    {"is_retracted": True},
                    {"decimal_value": Decimal(7), "raw_value": "7"},
                    {"period_end": fact.period_end + timedelta(days=1)},
                )
            )
            sequence = len(self.facts) + 1
            self.facts.append(
                replace(fact, available_ns=clock, order_key=clock, observation_sequence=sequence, **change)  # type: ignore[arg-type]
            )


def _replay(kind: type[IssuerStateMachine], facts: list[FactVersion], **settings: Any) -> dict[str, str]:
    """Everything a machine gives out, as text: equal text is equal to the last digit."""
    seen: list[str] = []

    def snapshot(clock: int, quarters: Any, periods: Any) -> None:
        in_order = [{name: list(values.items()) for name, values in sorted(m.items())} for m in (quarters, periods)]
        seen.append(repr((clock, in_order)))

    machine = kind(CIK, record_quarters=LEDGER, record_revisions=True, snapshot_callback=snapshot, **settings)
    machine.ingest(facts)
    return {
        "rows": "\n".join(map(repr, machine.rows)),
        "ledger": "\n".join(map(repr, machine.quarter_ledger.items())),
        "annual_only_steps": repr(machine.annual_only_steps),
        "snapshots": "\n".join(seen),
    }


class IssuerReplayTest(unittest.TestCase):
    maxDiff = 2000

    def assert_same_as_forgetful(self, seed: int, split: Callable[..., float] | None) -> None:
        facts = _Filer(seed).facts
        settings = {"target_views": DEFAULT_VIEWS, "split_factor_fn": split}
        kept, derived_anew = (_replay(kind, facts, **settings) for kind in (IssuerStateMachine, _Forgetful))
        self.assertGreater(kept["rows"].count("\n"), 200)
        for name, text in kept.items():
            self.assertEqual(text, derived_anew[name], f"{name} of filer {seed}")

    def test_kept_values_equal_values_derived_anew(self) -> None:
        for seed in range(8):
            with self.subTest(seed=seed):
                split = (lambda start, end: _split_ratio_between(SPLITS, start, end)) if seed % 2 else None
                self.assert_same_as_forgetful(seed, split)

    def test_forgetting_makes_room_for_another_split_ratio(self) -> None:
        facts = _Filer(1).facts
        middle = next(i for i, fact in enumerate(facts) if fact.available_ns > _clock(date(2020, 1, 1)))
        ratio = [1.0]

        def replay(kind: type[IssuerStateMachine]) -> str:
            machine = kind(CIK, target_views=DEFAULT_VIEWS, split_factor_fn=lambda start, end: ratio[0])
            ratio[0] = 1.0
            machine.ingest(facts[:middle])
            ratio[0] = 2.0
            machine.forget()
            machine.ingest(facts[middle:])
            return repr(machine.rows)

        self.assertEqual(replay(IssuerStateMachine), replay(_Forgetful))


if __name__ == "__main__":
    unittest.main()
