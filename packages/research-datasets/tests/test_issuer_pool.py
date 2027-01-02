"""Per-issuer work on several processes gives what one process gives."""

from __future__ import annotations

import os
import pickle
import tempfile
import time
import unittest
from collections.abc import Sequence
from datetime import date
from pathlib import Path
from typing import Any
from unittest.mock import patch

import numpy as np
import pandas as pd

from research_datasets import clocks, issuer_pool, process_memory
from research_datasets import fundamentals_derived as derived
from research_datasets.materialize import PublicSecFilings
from research_datasets.stores import build_fund_store
from tests.test_fundamentals_derived import make_fact, make_material
from tests.test_stores_and_materialize import _nyse_sessions, _SyntheticVersion

POLICY = "public_reconstructed"
CIKS = [f"{i:010d}" for i in range(1, 7)]
VIEWS = ("revenue_q", "cash_i")
QUARTERS = ("revenue",)
NO_FACTS = f"{99:010d}"


def _facts() -> list[dict[str, Any]]:
    return [
        row
        for i, cik in enumerate(CIKS)
        for row in (
            make_fact(f"rev-{i}", "Revenues", str(100 + i), "2025-01-01", "2025-03-31", cik=cik, accession=f"a-{i}"),
            make_fact(
                f"cash-{i}",
                "CashAndCashEquivalentsAtCarryingValue",
                str(50 + i),
                None,
                "2025-03-31",
                cik=cik,
                metric="cash",
                period_kind="instant",
                accession=f"a-{i}",
            ),
            make_fact(f"odd-{i}", "NoSuchTag", "1", "2025-01-01", "2025-03-31", cik=cik),
        )
    ]


def _dies_elsewhere(version: Any, ciks: Sequence[str], *, home: int) -> list[str]:
    del version
    if os.getpid() != home:
        os._exit(3)
    return list(ciks)


def _out_of_memory_elsewhere(version: Any, ciks: Sequence[str], *, home: int) -> list[str]:
    del version
    if os.getpid() != home:
        raise MemoryError
    return list(ciks)


def _naps(version: Any, ciks: Sequence[str]) -> None:
    del version, ciks
    time.sleep(0.2)


def _refuses(version: Any, ciks: Sequence[str]) -> None:
    del version
    raise ValueError(f"no facts for {ciks[0]}")


class IssuerPoolTest(unittest.TestCase):
    def two_processes(self) -> Any:
        return patch.multiple(issuer_pool, worker_count=lambda _tasks: 2, ISSUERS_PER_TASK=2)

    def test_states_derived_ahead_equal_a_serial_run(self) -> None:
        with tempfile.TemporaryDirectory() as tmp, self.two_processes():
            material = make_material(_facts(), cache_dir=tmp, manifest_sha256="e" * 64)
            material["manifest"]["dataset_id"] = "ds-ahead"
            with issuer_pool.IssuerPool(material, len(CIKS)) as pool:
                pool.derive_ahead(
                    CIKS,
                    derived.state_cache_directory(material, time_policy=POLICY),
                    [
                        (VIEWS, derived.derive_states_ahead, {"time_policy": POLICY, "views": VIEWS}),
                        (
                            derived.quarter_cache_name(QUARTERS),
                            derived.derive_quarters_ahead,
                            {"time_policy": POLICY, "concepts": QUARTERS},
                        ),
                    ],
                )
                with patch.object(derived.IssuerStateMachine, "ingest", side_effect=AssertionError("derived here")):
                    ahead = derived.fundamental_states(material, time_policy=POLICY, ciks=CIKS, views=VIEWS)
                    # Any issuers, in any order: each has a cache entry of its own, the one without facts too.
                    asked = [*reversed(CIKS[1:]), NO_FACTS]
                    quarters = derived.fiscal_quarters(material, time_policy=POLICY, ciks=asked, concepts=QUARTERS)
            self.assertEqual(issuer_pool._ahead, {})
        serial = derived.fundamental_states(make_material(_facts()), time_policy=POLICY, ciks=CIKS, views=VIEWS)
        self.assertEqual(len(serial), 2 * len(CIKS))
        pd.testing.assert_frame_equal(ahead, serial, check_exact=True)
        self.assertEqual(ahead.attrs, serial.attrs)
        ledger = derived.fiscal_quarters(make_material(_facts()), time_policy=POLICY, ciks=asked, concepts=QUARTERS)
        self.assertEqual(list(ledger["cik"]), CIKS[1:])
        pd.testing.assert_frame_equal(quarters, ledger, check_exact=True)
        self.assertEqual(quarters.attrs, ledger.attrs)

    def test_work_nobody_waits_for_is_given_up(self) -> None:
        with tempfile.TemporaryDirectory() as tmp, self.two_processes():
            with issuer_pool.IssuerPool({}, len(CIKS)) as pool:
                pool.derive_ahead(CIKS, Path(tmp), [(i, _naps, {}) for i in range(40)])
                running = list(pool._running)
            self.assertEqual(len(running), 40 * 3)
            self.assertTrue(all(future.done() for future in running))
            self.assertGreater(sum(future.cancelled() for future in running), 60)

    def test_fund_store_equals_a_serial_run(self) -> None:
        sessions = _nyse_sessions(date(2025, 1, 2), 120)
        version = _SyntheticVersion(
            calendar=sessions,
            universe=[
                {"asset_id": f"{i:08x}-0000-4000-8000-{i:012x}", "symbol": f"S{i}", "cik": cik}
                for i, cik in enumerate(CIKS)
            ],
            families={"fundamentals": pd.DataFrame(_facts())},
            prices_adj=pd.DataFrame(),
            prices_raw=pd.DataFrame(),
            manifest_extra={"part_index": [{"family": "fundamentals", "first_cik": CIKS[0]}]},
        )

        def build() -> dict[str, Any]:
            return vars(build_fund_store(version, CIKS, time_policy=POLICY, cal=clocks.Calendar(sessions)))

        serial = build()
        with self.two_processes():
            shared = build()
        self.assertEqual(len(serial["snap_epoch_ns"]), len(CIKS))
        self.assertEqual(serial.keys(), shared.keys())
        for name, value in serial.items():
            with self.subTest(name=name):
                if isinstance(value, np.ndarray):
                    self.assertEqual(value.dtype, shared[name].dtype)
                    np.testing.assert_array_equal(value, shared[name])
                else:
                    self.assertEqual(value, shared[name])

    def test_a_lost_process_leaves_its_batches_to_the_caller(self) -> None:
        batches = [[cik] for cik in CIKS]
        with (
            self.two_processes(),
            self.assertLogs("research_datasets.issuer_pool", "WARNING"),
            issuer_pool.IssuerPool({}, len(CIKS)) as pool,
        ):
            self.assertTrue(pool.parallel)
            self.assertEqual(list(pool.map(_dies_elsewhere, batches, home=os.getpid())), batches)

    def test_processes_that_cannot_start_are_not_tried_for_every_batch(self) -> None:
        batches = [[cik] for cik in CIKS]
        with (
            self.two_processes(),
            patch.object(issuer_pool.ProcessPoolExecutor, "submit", side_effect=BrokenPipeError) as submit,
            self.assertLogs("research_datasets.issuer_pool", "WARNING") as logs,
            issuer_pool.IssuerPool({}, len(CIKS)) as pool,
        ):
            self.assertEqual(list(pool.map(lambda _version, ciks: ciks, batches)), batches)
            self.assertFalse(pool.parallel)
        submit.assert_called_once()
        self.assertEqual(len(logs.output), 1)

    def test_a_process_short_of_memory_gives_its_batches_back(self) -> None:
        with self.two_processes(), issuer_pool.IssuerPool({}, len(CIKS)) as pool:
            results = list(pool.map(_out_of_memory_elsewhere, [CIKS[:3], CIKS[3:]], home=os.getpid()))
        self.assertEqual(results, [CIKS[:3], CIKS[3:]])
        with patch.object(process_memory, "free_memory_mib", return_value=issuer_pool.LOWEST_MIB - 1):
            self.assertRaises(MemoryError, issuer_pool._run, _dies_elsewhere, CIKS, {"home": os.getpid()})

    def test_an_error_of_the_work_itself_is_raised(self) -> None:
        with (
            self.two_processes(),
            issuer_pool.IssuerPool({}, len(CIKS)) as pool,
            self.assertRaisesRegex(ValueError, "no facts for 0000000001"),
        ):
            list(pool.map(_refuses, [CIKS[:2], CIKS[2:]]))

    def test_a_version_that_cannot_travel_stays_in_one_process(self) -> None:
        with self.two_processes(), issuer_pool.IssuerPool({"client": lambda: None}, len(CIKS)) as pool:
            self.assertFalse(pool.parallel)
            self.assertEqual(list(pool.map(lambda _version, ciks: len(ciks), [CIKS, CIKS[:1]])), [6, 1])

    def test_the_public_sec_clock_travels_with_the_version(self) -> None:
        again = pickle.loads(pickle.dumps(PublicSecFilings({"id": "ds"})))
        self.assertIsInstance(again, PublicSecFilings)
        self.assertEqual(again._version, {"id": "ds"})

    def test_memory_and_cores_decide_how_many(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            meminfo, cgroup = Path(tmp) / "meminfo", Path(tmp) / "cgroup"
            cgroup.mkdir()
            meminfo.write_text("MemTotal: 16000000 kB\nMemAvailable: 8192000 kB\n")
            self.assertEqual(process_memory.free_memory_mib(meminfo=meminfo, cgroup=cgroup), 8000)
            (cgroup / "memory.max").write_text("max\n")
            self.assertEqual(process_memory.free_memory_mib(meminfo=meminfo, cgroup=cgroup), 8000)
            (cgroup / "memory.max").write_text(f"{4096 * 2**20}\n")
            self.assertEqual(process_memory.free_memory_mib(meminfo=meminfo, cgroup=cgroup), 0)
            stat = {"anon": 2000, "file": 900, "shmem": 300, "kernel": 250, "slab_reclaimable": 50}
            (cgroup / "memory.stat").write_text("".join(f"{k} {v * 2**20}\n" for k, v in stat.items()))
            self.assertEqual(process_memory.free_memory_mib(meminfo=meminfo, cgroup=cgroup), 4096 - 2500)
            self.assertEqual(process_memory.free_memory_mib(meminfo=Path(tmp) / "none", cgroup=cgroup), 0)
            status = Path(tmp) / "status"
            status.write_text("VmRSS:\t  900000 kB\nRssAnon:\t  512000 kB\n")
            self.assertEqual(process_memory.own_memory_mib(status=status), 500)
            self.assertEqual(process_memory.own_memory_mib(status=Path(tmp) / "none"), 0)
        reserve = process_memory.SPARE_MIB + process_memory.CALLER_MIB
        room = reserve + 2 * issuer_pool.WORKER_MIB
        for free, cores, tasks, workers in (
            (room, 8, 100, 2),
            (room - 1, 8, 100, 1),
            (reserve, 8, 100, 0),
            (0, 8, 100, 0),
            (10 * room, 4, 100, 3),
            (10 * room, 1, 100, 0),
            (10 * room, 8, 4, 2),
        ):
            with (
                self.subTest(free=free, cores=cores, tasks=tasks),
                patch.multiple(process_memory, free_memory_mib=lambda free=free: free, own_memory_mib=lambda: 0),
                patch.object(issuer_pool.os, "sched_getaffinity", return_value=set(range(cores)), create=True),
            ):
                self.assertEqual(issuer_pool.worker_count(tasks), workers)
        for own, kept in ((1000, 2072), (3000, process_memory.GROWTH_MIB), (9000, process_memory.GROWTH_MIB)):
            with (
                self.subTest(own=own),
                patch.multiple(process_memory, free_memory_mib=lambda: 5000, own_memory_mib=lambda own=own: own),
            ):
                self.assertEqual(process_memory.memory_to_share_mib(), 5000 - process_memory.SPARE_MIB - kept)


if __name__ == "__main__":
    unittest.main()
