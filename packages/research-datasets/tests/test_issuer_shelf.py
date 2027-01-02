"""What one build derived from an issuer's filings is used by the next, and only where a replay would say the same."""

from __future__ import annotations

import ast
import os
import tempfile
import unittest
from collections.abc import Sequence
from datetime import date
from itertools import pairwise
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import patch

import numpy as np
import pandas as pd
import pyarrow as pa

from research_datasets import clocks, fund_replay, issuer_shelf
from research_datasets import fundamentals_derived as derived
from research_datasets.provenance import PACKAGE_DIRECTORY
from research_datasets.stores import build_fund_store
from tests.test_fundamentals_derived import make_fact
from tests.test_stores_and_materialize import _nyse_sessions, _SyntheticVersion

POLICY = "public_reconstructed"
CIKS = [f"{i:010d}" for i in range(1, 5)]
ASSETS = [f"{i:08x}-0000-4000-8000-{i:012x}" for i in range(1, 5)]
VIEWS = ("revenue_q", "eps_diluted_q", "cash_i")
QUARTERS = ("revenue",)
SESSIONS = _nyse_sessions(date(2025, 1, 2), 120)
DAY = 86_400.0


def _facts(**revenue: int) -> list[dict[str, Any]]:
    """A quarter and a balance of each issuer; ``revenue`` corrects that of an issuer, as ``i1=90``."""
    rows = []
    for i, cik in enumerate(CIKS):
        filing = {"cik": cik, "accession": f"{cik}-25-000001"}
        worth = str(revenue.get(f"i{i}", 100 + i))
        rows += [
            make_fact(f"rev-{i}", "Revenues", worth, "2025-01-01", "2025-03-31", **filing),
            make_fact(
                f"eps-{i}",
                "EarningsPerShareDiluted",
                "2.5",
                "2025-01-01",
                "2025-03-31",
                unit="USD/shares",
                **filing,
            ),
            make_fact(
                f"cash-{i}",
                "CashAndCashEquivalentsAtCarryingValue",
                str(50 + i),
                None,
                "2025-03-31",
                period_kind="instant",
                **filing,
            ),
            make_fact(f"odd-{i}", "Revenues", "not a number", "2025-01-01", "2025-03-31", **filing),
        ]
    return rows


def _week(root: Path, name: str, facts: list[dict[str, Any]], *, splits: Sequence[int] = ()) -> _SyntheticVersion:
    """A weekly dataset with a cache of its own and the results that all weeks share."""
    version = _SyntheticVersion(
        calendar=SESSIONS,
        universe=[
            {"asset_id": asset, "symbol": f"S{i}", "cik": cik, "issuer_mapping_status": "verified"}
            for i, (asset, cik) in enumerate(zip(ASSETS, CIKS, strict=True))
        ],
        families={
            "fundamentals": pd.DataFrame(facts),
            "corporate_actions": pd.DataFrame(
                [{"asset_id": ASSETS[i], "ex_date": "2025-05-20", "type": "split", "split_ratio": 2.0} for i in splits],
                columns=["asset_id", "ex_date", "type", "split_ratio"],
            ),
        },
        prices_adj=pd.DataFrame(),
        prices_raw=pd.DataFrame(),
    )
    version.manifest_sha256 = name * 64
    version._client = SimpleNamespace(cache_dir=root / name, issuer_results_dir=root / "shared")  # type: ignore[attr-defined]
    return version


def _everything(version: Any) -> dict[str, Any]:
    """Each of the three things that are derived by replaying the filings."""
    store = build_fund_store(version, CIKS, time_policy=POLICY, cal=clocks.Calendar(SESSIONS))
    return {
        "states": derived.fundamental_states(version, time_policy=POLICY, ciks=CIKS, views=VIEWS),
        "quarters": derived.fiscal_quarters(version, time_policy=POLICY, ciks=CIKS, concepts=QUARTERS),
        **vars(store),
    }


class _Replays:
    """Counts the issuers whose filings are replayed while it is active."""

    def __init__(self) -> None:
        self.ciks: list[str] = []

    def __enter__(self) -> list[str]:
        ingest, by_instant = derived.IssuerStateMachine.ingest, fund_replay._replay_by_instant

        def counted(machine: Any, *args: Any, **kwargs: Any) -> Any:
            self.ciks.append(machine.cik)
            return ingest(machine, *args, **kwargs)

        def counted_store(cik: str, *args: Any, **kwargs: Any) -> Any:
            self.ciks.append(cik)
            return by_instant(cik, *args, **kwargs)

        self._patches = (
            patch.object(derived.IssuerStateMachine, "ingest", counted),
            patch.object(fund_replay, "_replay_by_instant", counted_store),
        )
        for each in self._patches:
            each.start()
        return self.ciks

    def __exit__(self, *_: object) -> None:
        for each in self._patches:
            each.stop()


class IssuerShelfTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.root = Path(self._tmp.name)

    def assert_same(self, left: dict[str, Any], right: dict[str, Any]) -> None:
        self.assertEqual(left.keys(), right.keys())
        for name, value in left.items():
            with self.subTest(name=name):
                if isinstance(value, pd.DataFrame):
                    pd.testing.assert_frame_equal(value, right[name], check_exact=True)
                    self.assertEqual(value.attrs, right[name].attrs)
                elif isinstance(value, np.ndarray):
                    self.assertEqual(value.dtype, right[name].dtype)
                    np.testing.assert_array_equal(value, right[name])
                else:
                    self.assertEqual(value, right[name])

    def test_the_next_week_replays_only_who_filed_or_split(self) -> None:
        with _Replays() as replayed:
            first = _everything(_week(self.root, "a", _facts()))
        self.assertEqual(sorted(replayed), sorted(CIKS * 3))
        for name, facts, splits, again in (
            ("b", _facts(), (), ()),
            ("c", _facts(i1=90), (), (CIKS[1],) * 3),
            ("d", _facts(), (2,), (CIKS[2],) * 2),  # a quarter of the ledger is as reported, before any split
            ("e", _facts(i1=90), (2,), ()),
        ):
            with self.subTest(week=name):
                with _Replays() as replayed:
                    found = _everything(_week(self.root, name, facts, splits=splits))
                self.assertEqual(sorted(replayed), list(again))
                alone = _everything(_week(self.root / "alone", name, facts, splits=splits))
                self.assert_same(found, alone)
        self.assertEqual(len(first["states"]), len(VIEWS) * len(CIKS))
        self.assertEqual(first["states"].attrs, found["states"].attrs)

    def test_another_request_has_results_of_its_own(self) -> None:
        version = _week(self.root, "a", _facts())
        derived.fundamental_states(version, time_policy=POLICY, ciks=CIKS, views=VIEWS)
        with _Replays() as replayed:
            derived.fundamental_states(version, time_policy=POLICY, ciks=CIKS, views=VIEWS[:1])
            derived.fundamental_states(version, time_policy="observed_content", ciks=CIKS, views=VIEWS)
        self.assertEqual(sorted(replayed), sorted(CIKS * 2))

    def test_a_damaged_or_missing_result_is_derived_again(self) -> None:
        first = _everything(_week(self.root, "a", _facts()))
        kept = sorted(path for path in (self.root / "shared").rglob("*") if path.is_file())
        self.assertEqual(len(kept), 3 * len(CIKS))
        contents = [path.read_bytes() for path in kept]
        for path, damage in zip(kept, (b"", contents[1][:20], contents[2][:-3], b"\x80\x05."), strict=False):
            path.write_bytes(damage)
        kept[4].unlink()
        self.assert_same(_everything(_week(self.root, "b", _facts())), first)
        self.assertEqual([path.read_bytes() for path in kept], contents)

    def test_without_a_shared_place_a_dataset_keeps_its_own(self) -> None:
        version = _week(self.root, "a", _facts())
        del version._client.issuer_results_dir  # type: ignore[attr-defined]
        first = derived.fiscal_quarters(version, time_policy=POLICY, ciks=CIKS, concepts=QUARTERS)
        with _Replays() as replayed:
            again = derived.fiscal_quarters(version, time_policy=POLICY, ciks=CIKS, concepts=QUARTERS)
        self.assertEqual(replayed, [])
        pd.testing.assert_frame_equal(again, first, check_exact=True)
        self.assertEqual([path.name for path in self.root.iterdir()], ["a"])

    def test_neighbours_and_parts_do_not_change_the_digest_of_rows(self) -> None:
        rows = pa.table(
            {
                "cik": ["1", "1", "1", "2", "2", "3"],
                "value": ["10", None, "30", "40", "50", None],
                "count": pa.array([1, None, 3, 4, None, 6], pa.int64()),
                "late": [True, False, None, True, True, False],
            }
        )
        whole = issuer_shelf.rows_digests([rows])
        self.assertEqual(sorted(whole), ["0000000001", "0000000002", "0000000003"])
        for cuts in ((0, 1, 6), (0, 2, 4, 6), (0, 3, 3, 5, 6)):
            parts = [rows.slice(start, end - start) for start, end in pairwise(cuts)]
            self.assertEqual(issuer_shelf.rows_digests(parts), whole)
        alone = issuer_shelf.rows_digests([rows.take([3, 4])])
        self.assertEqual(alone, {"0000000002": whole["0000000002"]})
        for column, changed in (("value", ["40", "51"]), ("value", ["40", None]), ("late", [True, None])):
            index = rows.column_names.index(column)
            other = rows.take([3, 4]).set_column(index, column, pa.array(changed))
            self.assertNotEqual(issuer_shelf.rows_digests([other]), alone)
        self.assertNotEqual(issuer_shelf.rows_digests([rows.take([4, 3])]), alone)

    def test_every_module_that_a_replay_runs_through_is_in_the_name(self) -> None:
        reached, waiting = set(), ["fundamentals_derived.py", "fund_replay.py"]
        while waiting:
            name = waiting.pop()
            if name in reached or name == "valuation.py":
                continue
            reached.add(name)
            for node in ast.walk(ast.parse((PACKAGE_DIRECTORY / name).read_text("utf-8"))):
                if isinstance(node, ast.ImportFrom) and node.level == 1:
                    modules = [node.module] if node.module else [alias.name for alias in node.names]
                    waiting += [f"{module.split('.')[0]}.py" for module in modules]
        self.assertEqual(reached, set(issuer_shelf.REPLAY_MODULES))

    def test_old_results_and_old_releases_are_deleted(self) -> None:
        now = 1_000 * DAY
        ages = {
            "new/states-1/a": 0,
            "new/states-1/b": issuer_shelf.UNUSED_DAYS - 1,
            "new/quarters-1/c": issuer_shelf.UNUSED_DAYS + 1,
            "last/fund-1/d": 8,
            "older/fund-1/e": 9,
        }
        for name, age in ages.items():
            path = self.root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(b"result")
            os.utime(path, (now - age * DAY, now - age * DAY))
        self.assertEqual(issuer_shelf.prune(self.root, now=now), 2)
        left = {path.relative_to(self.root).as_posix() for path in self.root.rglob("*")}
        self.assertEqual(
            left, {"new", "new/states-1", "new/states-1/a", "new/states-1/b", "last", "last/fund-1", "last/fund-1/d"}
        )
        self.assertEqual(issuer_shelf.prune(self.root / "none", now=now), 0)


if __name__ == "__main__":
    unittest.main()
