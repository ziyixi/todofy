"""Every backup cleanup is registered with backup-retention-v1, and every registration is true of the code:
python3 -m unittest discover -s .github/scripts

contracts/backup-retention-v1/implementations.json lists each place that deletes old backup copies. Its Lean gate
(gate_test) proves the platform's premises from that list, so the list must not drift from the code: each entry's
source file must define its function, and an entry with a test must name a file that reads the contract's cases (itself,
or through tools/backup-contract) and looks up its own entry by id, in a package whose BUILD file gives its tests the
cases.

It also finds every file that deletes from a backup bucket by its shape: a delete through a bucket-like receiver
(`bucket`, `store`, `BACKUP_*`, `copies`), `deleteKeys` or worker-kit's `deleteUnder`, in an app whose app.toml declares
`[platform.backup]`, in a file that calls either helper, names that binding, or is named for backup, retention, copy or
snapshot (and any such file under packages/ whose path says so). Each must be a cleanup's source, an executor of a
registered cleanup, or an other deleter with a reason, and every listed file must still delete, so the lists only
describe the code.

Standard library only.
"""

from __future__ import annotations

import json
import re
import subprocess
import tomllib
import unittest
from pathlib import Path

REPO = Path(__file__).absolute().parents[2]
CONTRACT = REPO / "contracts/backup-retention-v1"


DELETE = re.compile(
    r"\b(?:\w*bucket|\w*store|BACKUP\w*|\w*copies)\b!?\??\.delete\(|\bdelete(?:Keys|Under)\(|\bdelete_objects?\(",
    re.IGNORECASE,
)
BACKUP_NAME = re.compile(r"backup|retention|copy|snapshot", re.IGNORECASE)
SOURCE = re.compile(r"\.(?:ts|mts|mjs|js|py)$")
NOT_SOURCE = re.compile(
    r"(?:^|/)(?:test|tests|__tests__|fixtures|node_modules)/|\.test\.|_test\.py$|(?:^|/)test_[^/]*\.py$"
)


def backup_deleters() -> set[str]:
    """Every tracked source file that deletes from a backup bucket, by the shape in the module docstring."""
    bindings = {}
    for app in REPO.glob("*/app.toml"):
        binding = tomllib.loads(app.read_text()).get("platform", {}).get("backup", {}).get("binding")
        if binding:
            bindings[app.parent.name + "/"] = binding
    tracked = subprocess.run(
        ["git", "-C", str(REPO), "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
        capture_output=True,
        text=True,
        check=True,
    ).stdout.split("\0")
    found = set()
    for path in tracked:
        if not path or not SOURCE.search(path) or NOT_SOURCE.search(path) or not (REPO / path).is_file():
            continue
        text = (REPO / path).read_text()
        if not DELETE.search(text):
            continue
        root = next((root for root in bindings if path.startswith(root)), None)
        if root is None:
            in_app = False
        else:
            in_app = (
                BACKUP_NAME.search(Path(path).name) is not None
                or re.search(rf"\b{bindings[root]}\b", text) is not None
                or re.search(r"\bdelete(?:Keys|Under)\(", text) is not None
            )
        shared = path.startswith("packages/") and BACKUP_NAME.search(path) is not None
        if in_app or shared:
            found.add(path)
    return found


def definition(name: str) -> re.Pattern[str]:
    """A TypeScript, Python or Go definition of `name`."""
    return re.compile(rf"(?:\bfunction\s+{name}\b|\bdef\s+{name}\b|\bfunc\s+{name}\b|\bconst\s+{name}\s*=)")


class BackupCleanups(unittest.TestCase):
    def setUp(self) -> None:
        self.registry = json.loads((CONTRACT / "implementations.json").read_text())
        self.cleanups = self.registry["cleanups"]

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

    def test_every_backup_deleter_is_registered(self) -> None:
        ids = {entry["id"] for entry in self.cleanups}
        listed = {entry["source"] for entry in self.cleanups}
        for entry in self.registry["executors"]:
            with self.subTest(executor=entry["path"]):
                self.assertIn(entry["cleanup"], ids, f"{entry['path']} executes an unknown cleanup")
            listed.add(entry["path"])
        for entry in self.registry["other_deleters"]:
            with self.subTest(other=entry["path"]):
                self.assertTrue(entry["reason"].strip(), f"{entry['path']} needs a reason")
            listed.add(entry["path"])
        found = backup_deleters()
        self.assertEqual(
            sorted(found - listed),
            [],
            "these files delete from a backup bucket: make each a cleanup's source (with its contract test), an "
            "executor of one, or an other deleter with a reason in contracts/backup-retention-v1/implementations.json",
        )
        stale = {entry["path"] for entry in self.registry["executors"] + self.registry["other_deleters"]} - found
        self.assertEqual(sorted(stale), [], "these listed deleters no longer delete from a backup bucket: drop them")


if __name__ == "__main__":
    unittest.main()
