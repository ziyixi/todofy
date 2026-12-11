"""check_clock_reads.py finds raw clock reads per function and holds them to the config: python3 -m unittest."""

from __future__ import annotations

import contextlib
import io
import json
import tempfile
import unittest
from pathlib import Path

import check_clock_reads as scanner

NAMES = frozenset({"accepted_at"})
ALL = {
    "src/mod.py::<module>": 1,
    "src/mod.py::Store.build.inner": 1,
    "src/mod.py::call": 1,
}

SOURCE = """
CLOCK = "accepted_at"


def public(frame):
    return frame["accepted_at"]


class Store:
    def build(self, rows):
        def inner(row):
            return row.accepted_at

        return [inner(row) for row in rows]


def call(read):
    return read(accepted_at=1, other="filing_date")
"""


class ReadsTest(unittest.TestCase):
    def test_counts_every_spelling_per_enclosing_function(self) -> None:
        self.assertEqual(
            scanner.reads(SOURCE, NAMES),
            {"<module>": 1, "public": 1, "Store.build.inner": 1, "call": 1},
        )

    def test_other_names_are_not_reads(self) -> None:
        self.assertEqual(
            scanner.reads("x = frame['public_at']\nacceptance = 1\n", NAMES), {}
        )


class ConfigTest(unittest.TestCase):
    def run_config(
        self, registered: list[str], baseline: dict[str, int], *args: str
    ) -> tuple[int, str, str, dict]:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "src").mkdir()
            (root / "src" / "mod.py").write_text(SOURCE, encoding="utf-8")
            config = root / "clock_reads.json"
            config.write_text(
                json.dumps(
                    {
                        "contract": "research-clock-v1",
                        "names": sorted(NAMES),
                        "sources": ["src"],
                        "registered": registered,
                        "baseline": baseline,
                    }
                ),
                encoding="utf-8",
            )
            out, err = io.StringIO(), io.StringIO()
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                code = scanner.main([str(config), *args])
            return (
                code,
                out.getvalue(),
                err.getvalue(),
                json.loads(config.read_text(encoding="utf-8")),
            )

    def test_registered_and_baseline_reads_pass(self) -> None:
        code, _, err, _ = self.run_config(["src/mod.py::public"], ALL)
        self.assertEqual((code, err), (0, ""))

    def test_new_read_fails(self) -> None:
        baseline = dict(ALL)
        del baseline["src/mod.py::call"]
        code, _, err, _ = self.run_config(["src/mod.py::public"], baseline)
        self.assertEqual(code, 1)
        self.assertIn("refused: src/mod.py::call: 1 reads", err)

    def test_more_reads_than_the_baseline_fail(self) -> None:
        code, _, err, _ = self.run_config(
            ["src/mod.py::public"], {**ALL, "src/mod.py::call": 0}
        )
        self.assertEqual(code, 1)
        self.assertIn("src/mod.py::call: 1 reads of ['accepted_at'], 0 allowed", err)

    def test_fewer_reads_pass_and_say_so(self) -> None:
        code, out, err, _ = self.run_config(
            ["src/mod.py::public"],
            {**ALL, "src/mod.py::call": 3, "src/gone.py::old": 1},
        )
        self.assertEqual((code, err), (0, ""))
        self.assertIn(
            "lower the baseline (--write-baseline): src/gone.py::old: 0 reads, baseline 1",
            out,
        )
        self.assertIn("src/mod.py::call: 1 reads, baseline 3", out)

    def test_stale_registration_fails(self) -> None:
        code, _, err, _ = self.run_config(
            ["src/mod.py::public", "src/mod.py::removed"], ALL
        )
        self.assertEqual(code, 1)
        self.assertIn("src/mod.py::removed: registered but reads none", err)

    def test_write_baseline_keeps_registered_out(self) -> None:
        code, _, _, config = self.run_config(
            ["src/mod.py::public"], {"src/gone.py::old": 4}, "--write-baseline"
        )
        self.assertEqual(code, 0)
        self.assertEqual(config["baseline"], ALL)
        self.assertEqual(config["registered"], ["src/mod.py::public"])

    def test_sources_without_python_files_fail(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            config = Path(tmp) / "clock_reads.json"
            config.write_text(
                json.dumps(
                    {
                        "contract": "c",
                        "names": ["accepted_at"],
                        "sources": ["src"],
                        "registered": [],
                        "baseline": {},
                    }
                ),
                encoding="utf-8",
            )
            with self.assertRaises(SystemExit) as raised:
                scanner.main([str(config)])
            self.assertIn("no Python files under src", str(raised.exception))


if __name__ == "__main__":
    unittest.main()
