"""Every backup cleanup is registered with backup-retention-v1, and every registration is true of the code:
python3 -m unittest discover -s .github/scripts

contracts/backup-retention-v1/implementations.json lists each place that deletes old backup copies. Its Lean gate
(gate_test) proves the platform's premises from that list, so the list must not drift from the code: each entry's
source file must define its function, and an entry with a test must name a file that reads the contract's cases (itself,
or through tools/backup-contract) and looks up its own entry by id, in a package whose BUILD file gives its tests the
cases.

Standard library only.
"""

from __future__ import annotations

import json
import re
import unittest
from pathlib import Path

REPO = Path(__file__).absolute().parents[2]
CONTRACT = REPO / "contracts/backup-retention-v1"


def definition(name: str) -> re.Pattern:
    """A TypeScript or Python definition of `name`."""
    return re.compile(rf"(?:\bfunction\s+{name}\b|\bdef\s+{name}\b|\bconst\s+{name}\s*=)")


class BackupCleanups(unittest.TestCase):
    def setUp(self) -> None:
        self.cleanups = json.loads((CONTRACT / "implementations.json").read_text())["cleanups"]

    def test_each_source_defines_its_function(self) -> None:
        for entry in self.cleanups:
            with self.subTest(cleanup=entry["id"]):
                source = REPO / entry["source"]
                self.assertTrue(source.is_file(), f"{entry['source']} does not exist")
                self.assertRegex(source.read_text(), definition(entry["function"]))

    def test_each_test_runs_the_cases(self) -> None:
        for entry in self.cleanups:
            if entry["test"] is None:
                continue
            with self.subTest(cleanup=entry["id"]):
                test = REPO / entry["test"]
                self.assertTrue(test.is_file(), f"{entry['test']} does not exist")
                text = test.read_text()
                self.assertIn("backup-retention-v1", text)
                shared = "tools/backup-contract/cases.mts" in text
                if shared:
                    self.assertRegex(text, rf"""\bcleanup\(["']{re.escape(entry["id"])}["']\)""")
                else:
                    self.assertIn("implementations.json", text)
                    self.assertRegex(text, rf"""["']{re.escape(entry["id"])}["']""")
                build = (test.parent / "BUILD.bazel").read_text()
                cases = '"//tools/backup-contract:lib"' if shared else '"//contracts/backup-retention-v1:'
                self.assertIn(cases, build, f"{entry['test']}'s BUILD gives it no cases")


if __name__ == "__main__":
    unittest.main()
