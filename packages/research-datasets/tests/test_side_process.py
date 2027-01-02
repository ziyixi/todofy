"""Work handed to a second process gives what the caller would have got itself."""

from __future__ import annotations

import functools
import multiprocessing
import os
import tempfile
import time
import unittest
import warnings
from collections.abc import Iterator
from concurrent.futures import ProcessPoolExecutor
from contextlib import contextmanager
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import patch

import pandas as pd

from research_datasets import build_server_training_bundle, issuer_pool, nyse_holidays, process_memory, side_process
from research_datasets.feature_groups import DERIVED_GROUPS, FEATURE_GROUPS, MCAP_GROUPS, STANDALONE_GROUPS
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


def _keeps(version: Any) -> int:
    """Calls in a row share one list, and this one says how many of them it has seen."""
    del version
    seen: list[None] = side_process.once("seen", list)
    seen.append(None)
    return len(seen)


def _starts_none(results: Any) -> None:
    with (
        patch.object(process_memory, "free_memory_mib", return_value=64_000),
        patch.object(os, "sched_getaffinity", return_value=set(range(4)), create=True),
        side_process.SideProcess(VERSION) as process,
    ):
        results.put((process.start(), issuer_pool.worker_count(1000)))


def _all_sevens(ctx: Any, params: Any) -> pd.DataFrame:
    del params
    columns = FEATURE_GROUPS["macro_regime"].columns
    return pd.DataFrame(7.0, index=ctx.stores.anchors.frame.index, columns=list(columns))


class BundleBesideTest(unittest.TestCase):
    def setUp(self) -> None:
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.sessions = [d for d in pd.bdate_range("2024-01-02", "2024-09-13").date if d not in nyse_holidays(d.year)]
        self.taken: list[bool] = []

    def _settle(self, future: Any) -> tuple[bool, Any]:
        """Everything that was handed over, whether this machine is fast enough to begin it in time or not."""
        if future is None:
            return False, None
        self.taken.append(True)
        return True, future.result()

    def _bundle(self, name: str, **patched: Any) -> dict[str, bytes]:
        root = self.root / name
        version = _build_rich_synthetic_version(sessions=self.sessions)
        version._client = SimpleNamespace(cache_dir=root / "client")
        with (
            warnings.catch_warnings(),
            patch.multiple(process_memory, **{"free_memory_mib": lambda: 64_000, **patched}),
            patch.object(os, "sched_getaffinity", return_value=set(range(4)), create=True),
            patch.object(side_process, "settle", self._settle),
        ):
            warnings.simplefilter("ignore")
            build_server_training_bundle(
                version,
                root / "bundle",
                recipe_yaml=RECIPE,
                cache_dir=root / "cache",
                prospective_next_session="2024-09-16",
            )
        return {path.name: path.read_bytes() for path in (root / "bundle").iterdir()}

    def test_the_groups_for_the_side_process_wait_for_nothing(self) -> None:
        self.assertFalse((DERIVED_GROUPS | MCAP_GROUPS).intersection(STANDALONE_GROUPS))
        self.assertEqual([name for name in STANDALONE_GROUPS if FEATURE_GROUPS[name].depends_on], [])

    def test_a_bundle_built_by_two_processes_is_the_one_built_by_one(self) -> None:
        alone = self._bundle("alone", free_memory_mib=lambda: 0)
        self.assertEqual(self.taken, [])
        self.assertIn("prospective_tail_anchors.parquet", alone)
        self.assertEqual(self._bundle("beside"), alone)
        # The groups that stand alone and the final anchor.
        self.assertEqual(len(self.taken), len(STANDALONE_GROUPS) + 1)

    def test_the_process_starts_once_the_issuers_leave_the_memory_for_it(self) -> None:
        alone = self._bundle("alone", free_memory_mib=lambda: 0)
        claims = iter([64_000, 64_000, 0])
        claimed = property(lambda _self: next(claims, 0))
        with patch.object(issuer_pool.IssuerPool, "claimed_mib", claimed):
            self.assertEqual(self._bundle("later"), alone)
        # Two groups were done by then, whichever they are.
        self.assertIn(len(self.taken), range(len(STANDALONE_GROUPS) - 1, len(STANDALONE_GROUPS) + 2))

    def test_groups_that_the_caller_registered_are_built_by_the_caller(self) -> None:
        # Wrapped, it looks like the built-in one to everything but this process.
        builder = functools.wraps(FEATURE_GROUPS["macro_regime"].builder)(_all_sevens)
        with patch.dict(FEATURE_GROUPS, macro_regime=replace(FEATURE_GROUPS["macro_regime"], builder=builder)):
            alone = self._bundle("alone", free_memory_mib=lambda: 0)
            self.assertEqual(self._bundle("beside"), alone)
        self.assertEqual(self.taken, [])


class SideProcessTest(unittest.TestCase):
    def setUp(self) -> None:
        for patched in (
            patch.object(process_memory, "free_memory_mib", return_value=64_000),
            patch.object(os, "sched_getaffinity", return_value=set(range(4)), create=True),
        ):
            patched.start()
            self.addCleanup(patched.stop)

    @contextmanager
    def started(self) -> Iterator[side_process.SideProcess]:
        with side_process.SideProcess(VERSION) as process:
            self.assertTrue(process.start())
            yield process

    def test_it_reads_the_callers_dataset_in_another_process(self) -> None:
        with self.started() as process:
            futures = [process.submit(_whose, name=name) for name in ("first", "second")]
            results = [side_process.settle(future) for future in futures]
        self.assertEqual([done for done, _ in results], [True, True])
        (first, *of_first), (second, *of_second) = (result for _, result in results)
        self.assertEqual((of_first, of_second), (["synthetic", "first"], ["synthetic", "second"]))
        self.assertEqual(first, second)
        self.assertNotEqual(first, os.getpid())

    def test_calls_in_a_row_share_what_they_opened(self) -> None:
        with self.started() as process:
            futures = [process.submit(_shared, name="stores") for _ in range(2)]
            first, second = (side_process.settle(future)[1] for future in futures)
        self.assertEqual(first, second)

    def test_it_starts_no_processes_of_its_own(self) -> None:
        self.assertGreater(issuer_pool.worker_count(1000), 0)
        with self.started() as process:
            self.assertEqual(side_process.settle(process.submit(_processes)), (True, 0))

    def test_what_fails_there_is_left_to_the_caller(self) -> None:
        with self.started() as process:
            refused, died, after = process.submit(_refuses), process.submit(_dies), process.submit(_processes)
            with self.assertLogs(side_process.LOGGER, "WARNING"):
                self.assertEqual(side_process.settle(refused), (False, None))
                self.assertEqual(side_process.settle(died), (False, None))
                self.assertEqual(side_process.settle(after), (False, None))

    def test_what_it_has_not_begun_it_leaves(self) -> None:
        with self.started() as process:
            process.submit(_naps, seconds=0.5)
            # One more call than the one running may already be on its way to the process.
            waiting = [process.submit(_whose, name=str(i)) for i in range(4)]
            self.assertEqual(side_process.settle(waiting[-1]), (False, None))

    def test_a_build_that_fails_does_not_wait_for_it(self) -> None:
        begun = time.monotonic()
        with self.assertRaises(KeyError), self.started() as process:
            process.submit(_naps, seconds=60)
            raise KeyError
        self.assertLess(time.monotonic() - begun, 30)

    def test_without_the_memory_or_the_cores_there_is_none_yet(self) -> None:
        with side_process.SideProcess(VERSION) as process:
            for patched in (
                patch.object(process_memory, "free_memory_mib", return_value=3_000),
                patch.object(os, "sched_getaffinity", return_value={0, 1}, create=True),
            ):
                with patched:
                    self.assertFalse(process.start())
                    self.assertIsNone(process.submit(_processes))
            self.assertFalse(process.start(claimed_mib=64_000))
            self.assertTrue(process.start())
            self.assertTrue(process.start(claimed_mib=64_000))
        self.assertEqual(side_process.settle(None), (False, None))

    def test_for_lack_of_memory_it_gives_back_its_work_and_what_it_kept(self) -> None:
        _keeps(VERSION)
        self.addCleanup(side_process._kept.clear)
        for held, free, refused in ((0, 2_600, True), (1_500, 1_100, True), (1_500, 1_200, False), (5_000, 900, False)):
            with (
                self.subTest(held=held, free=free),
                patch.multiple(
                    process_memory, own_memory_mib=lambda held=held: held, free_memory_mib=lambda free=free: free
                ),
            ):
                before = len(side_process._kept)
                if refused:
                    self.assertRaises(MemoryError, side_process._run, _keeps, {})
                    self.assertEqual(side_process._kept, {})
                else:
                    self.assertEqual(side_process._run(_keeps, {}), before + 1)

    def test_a_dataset_that_cannot_travel_stays(self) -> None:
        with side_process.SideProcess({"client": lambda: None}) as process:
            self.assertFalse(process.start())
            self.assertFalse(process.start())

    def test_a_daemon_starts_none(self) -> None:
        context = multiprocessing.get_context("spawn")
        results = context.Queue()
        daemon = context.Process(target=_starts_none, args=(results,), daemon=True)
        daemon.start()
        self.assertEqual(results.get(timeout=60), (False, 0))
        daemon.join(timeout=60)
        self.assertEqual(daemon.exitcode, 0)

    def test_one_that_could_not_start_is_not_asked_for_again(self) -> None:
        for refusal in (BrokenPipeError, RuntimeError):
            with self.subTest(refusal=refusal), self.started() as process:
                with (
                    patch.object(ProcessPoolExecutor, "submit", side_effect=refusal),
                    self.assertLogs(side_process.LOGGER, "WARNING"),
                ):
                    self.assertIsNone(process.submit(_processes))
                self.assertFalse(process.start())
                self.assertIsNone(process.submit(_processes))


if __name__ == "__main__":
    unittest.main()
