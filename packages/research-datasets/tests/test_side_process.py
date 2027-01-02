"""Work handed to a second process gives what the caller would have got itself."""

from __future__ import annotations

import os
import tempfile
import time
import unittest
import warnings
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import patch

import pandas as pd

from research_datasets import build_server_training_bundle, issuer_pool, nyse_holidays, side_process
from research_datasets.feature_groups import STANDALONE_GROUPS
from tests.test_sdk_v27 import _build_rich_synthetic_version

VERSION = {"id": "synthetic"}
RECIPE = {
    "schema_version": 1,
    "name": "beside-test-recipe",
    "sampling": "weekly",
    "time_policy": "public_reconstructed",
    "horizons_trading_days": [5, 10],
    "feature_groups": {
        name: {"enabled": True}
        for name in ("price_momentum_reversal", "fundamentals_pit", "macro_regime", *STANDALONE_GROUPS)
    },
}


def _whose(version: Any, *, name: str) -> tuple[int, str, str]:
    return os.getpid(), version["id"], name


def _shared(version: Any, *, name: str) -> int:
    del version
    return id(side_process.once(name, lambda: [name]))


def _processes(version: Any) -> int:
    del version
    return issuer_pool.worker_count(1000)


def _dies(version: Any) -> None:
    del version
    os._exit(3)


def _refuses(version: Any) -> None:
    raise ValueError(version["id"])


def _naps(version: Any, *, seconds: float) -> None:
    del version
    time.sleep(seconds)


class BundleBesideTest(unittest.TestCase):
    def test_a_bundle_built_by_two_processes_is_the_one_built_by_one(self) -> None:
        sessions = [d for d in pd.bdate_range("2024-01-02", "2024-09-13").date if d not in nyse_holidays(d.year)]
        taken: list[bool] = []

        def settle(future: Any) -> tuple[bool, Any]:
            taken.append(future is not None)
            # Everything that was handed over, whether this machine is fast enough to begin it in time or not.
            return (True, future.result()) if future is not None else (False, None)

        with tempfile.TemporaryDirectory() as directory, warnings.catch_warnings():
            warnings.simplefilter("ignore")
            files = []
            for memory in (0, 64_000):
                root = Path(directory) / str(memory)
                version = _build_rich_synthetic_version(sessions=sessions)
                version._client = SimpleNamespace(cache_dir=root / "client")
                with (
                    patch.object(issuer_pool, "free_memory_mib", return_value=memory),
                    patch.object(os, "sched_getaffinity", return_value=set(range(4)), create=True),
                    patch.object(side_process, "settle", settle),
                ):
                    build_server_training_bundle(
                        version,
                        root / "bundle",
                        recipe_yaml=RECIPE,
                        cache_dir=root / "cache",
                        prospective_next_session="2024-09-16",
                    )
                files.append({path.name: path.read_bytes() for path in (root / "bundle").iterdir()})
        alone, beside = files
        self.assertIn("prospective_tail_anchors.parquet", alone)
        self.assertEqual(beside, alone)
        # The groups that stand alone and the final anchor.
        self.assertEqual(sum(taken), len(STANDALONE_GROUPS) + 1)


class SideProcessTest(unittest.TestCase):
    def setUp(self) -> None:
        for patched in (
            patch.object(side_process.issuer_pool, "free_memory_mib", return_value=64_000),
            patch.object(os, "sched_getaffinity", return_value=set(range(4)), create=True),
        ):
            patched.start()
            self.addCleanup(patched.stop)

    def test_it_reads_the_callers_dataset_in_another_process(self) -> None:
        with side_process.SideProcess(VERSION) as process:
            futures = [process.submit(_whose, name=name) for name in ("first", "second")]
            results = [side_process.settle(future) for future in futures]
        self.assertEqual([done for done, _ in results], [True, True])
        (first, *of_first), (second, *of_second) = (result for _, result in results)
        self.assertEqual((of_first, of_second), (["synthetic", "first"], ["synthetic", "second"]))
        self.assertEqual(first, second)
        self.assertNotEqual(first, os.getpid())

    def test_calls_in_a_row_share_what_they_opened(self) -> None:
        with side_process.SideProcess(VERSION) as process:
            futures = [process.submit(_shared, name="stores") for _ in range(2)]
            first, second = (side_process.settle(future)[1] for future in futures)
        self.assertEqual(first, second)

    def test_it_starts_no_processes_of_its_own(self) -> None:
        self.assertGreater(issuer_pool.worker_count(1000), 0)
        with side_process.SideProcess(VERSION) as process:
            self.assertEqual(side_process.settle(process.submit(_processes)), (True, 0))

    def test_what_fails_there_is_left_to_the_caller(self) -> None:
        with side_process.SideProcess(VERSION) as process:
            refused, died, after = process.submit(_refuses), process.submit(_dies), process.submit(_processes)
            with self.assertLogs(side_process.LOGGER, "WARNING"):
                self.assertEqual(side_process.settle(refused), (False, None))
                self.assertEqual(side_process.settle(died), (False, None))
                self.assertEqual(side_process.settle(after), (False, None))

    def test_what_it_has_not_begun_it_leaves(self) -> None:
        with side_process.SideProcess(VERSION) as process:
            process.submit(_naps, seconds=0.5)
            # One more call than the one running may already be on its way to the process.
            waiting = [process.submit(_whose, name=str(i)) for i in range(4)]
            self.assertEqual(side_process.settle(waiting[-1]), (False, None))

    def test_a_build_that_fails_does_not_wait_for_it(self) -> None:
        begun = time.monotonic()
        with self.assertRaises(KeyError), side_process.SideProcess(VERSION) as process:
            process.submit(_naps, seconds=60)
            raise KeyError
        self.assertLess(time.monotonic() - begun, 30)

    def test_without_the_memory_or_the_cores_there_is_none(self) -> None:
        for patched in (
            patch.object(side_process.issuer_pool, "free_memory_mib", return_value=3_000),
            patch.object(os, "sched_getaffinity", return_value={0, 1}, create=True),
        ):
            with patched, side_process.SideProcess(VERSION) as process:
                self.assertFalse(process.open)
                self.assertIsNone(process.submit(_processes))
        self.assertEqual(side_process.settle(None), (False, None))

    def test_a_dataset_that_cannot_travel_stays(self) -> None:
        with side_process.SideProcess({"client": lambda: None}) as process:
            self.assertFalse(process.open)


if __name__ == "__main__":
    unittest.main()
