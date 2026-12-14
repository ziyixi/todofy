"""The private app directories' splits for Home's private catalogue (fix_splits.py), on a synthetic checkout."""

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).absolute().parents[1]))
import fix_splits

ROOT = Path(__file__).absolute().parents[3]
FIXTURES = ROOT / "dashboard/worker/test/fixtures"


def checkout(directory: str, files: list[str], guarded: list[str] | None) -> Path:
    """A synthetic private checkout: a git work tree with `files` tracked and a policy guarding `guarded`."""
    root = Path(directory) / "private"
    root.mkdir()
    if guarded is not None:
        files = [*files, fix_splits.POLICY]
        (root / "ops").mkdir()
        (root / fix_splits.POLICY).write_text(json.dumps({"home_only": {"guarded_paths": guarded}}))
    for name in files:
        path = root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        if not path.exists():
            path.write_text("synthetic\n")
    subprocess.run(["git", "init", "-q", str(root)], check=True)
    subprocess.run(["git", "-C", str(root), "add", "-A"], check=True)
    return root


class PathSemanticsTest(unittest.TestCase):
    def test_covers_answers_every_shared_case_as_home_does(self):
        cases = json.loads((FIXTURES / "guarded-path-cases.json").read_text())["cases"]
        self.assertGreaterEqual(len(cases), 30)
        for case in cases:
            self.assertEqual(fix_splits.covers(case["pattern"], case["path"]), case["covered"], case)

    def test_touches_answers_every_shared_case_as_home_does(self):
        cases = json.loads((FIXTURES / "guarded-path-touch-cases.json").read_text())["cases"]
        self.assertGreaterEqual(len(cases), 20)
        for case in cases:
            self.assertEqual(fix_splits.touches(case["pattern"], case["path"]), case["touched"], case)


FILES = (
    "synth/BUILD.bazel",
    "synth/README.md",
    "synth/deploy/job.py",
    "synth/gateway/src/index.mjs",
    "synth/gateway/src/query.mjs",
    "synth/gateway/src/rules.mjs",
    "synth/gateway/test/query.test.mjs",
    "synth/web/src/App.tsx",
    "other/README.md",
    "whole/a.py",
)
GUARDED = (
    "**/deploy/**",
    "private/synth/BUILD.bazel",
    "private/synth/gateway/src/index.mjs",
    "private/whole/**",
)
ROOTS = (
    {"entry": "other", "root": "private/other"},
    {"entry": "synth", "root": "private/synth"},
    {"entry": "synth-ops", "root": "private/synth"},
    {"entry": "whole", "root": "private/whole"},
)


class SplitTest(unittest.TestCase):
    def test_a_touched_directory_is_split_into_its_untouched_files_and_directories(self):
        with tempfile.TemporaryDirectory() as directory:
            root = checkout(directory, list(FILES), list(GUARDED))
            rows = fix_splits.private_fix_splits(root, list(ROOTS))
        # One row per touched root; an untouched or wholly guarded one has none, since Home decides those itself.
        self.assertEqual(
            rows,
            [
                {
                    "root": "private/synth",
                    "paths": [
                        "private/synth/README.md",
                        "private/synth/gateway/src/query.mjs",
                        "private/synth/gateway/src/rules.mjs",
                        "private/synth/gateway/test",
                        "private/synth/web",
                    ],
                    "truncated": False,
                }
            ],
        )

    def test_splits_are_cut_per_root_and_in_all(self):
        files = [f"synth/src/m{index:03}.py" for index in range(300)] + ["synth/src/secret.py"]
        files += [f"next/src/m{index:03}.py" for index in range(200)] + ["next/src/secret.py"]
        guarded = ["private/synth/src/secret.py", "private/next/src/secret.py"]
        roots = [{"entry": "synth", "root": "private/synth"}, {"entry": "next", "root": "private/next"}]
        with tempfile.TemporaryDirectory() as directory:
            rows = fix_splits.private_fix_splits(checkout(directory, files, guarded), roots)
        # Roots in order: the first keeps its 200 paths, the second what is left of the total, cut short.
        self.assertEqual(
            [(row["root"], len(row["paths"]), row["truncated"]) for row in rows],
            [("private/next", 200, False), ("private/synth", fix_splits.SPLITS_TOTAL_MAX - 200, True)],
        )
        self.assertEqual(rows[1]["paths"], sorted(rows[1]["paths"]))
        self.assertNotIn("private/synth/src/secret.py", rows[1]["paths"])

    def test_nothing_is_split_without_a_policy_or_a_file_list(self):
        with tempfile.TemporaryDirectory() as directory:
            self.assertEqual(fix_splits.private_fix_splits(checkout(directory, list(FILES), None), list(ROOTS)), [])
        with tempfile.TemporaryDirectory() as directory:
            root = checkout(directory, list(FILES), list(GUARDED))
            (root / fix_splits.POLICY).write_text('{"home_only": {"guarded_paths": [7]}}')
            self.assertEqual(fix_splits.private_fix_splits(root, list(ROOTS)), [])
        with tempfile.TemporaryDirectory() as directory:
            root = checkout(directory, list(FILES), list(GUARDED))
            failed = subprocess.CompletedProcess([], 128, b"", b"")
            with mock.patch.object(fix_splits.subprocess, "run", return_value=failed):
                self.assertEqual(fix_splits.private_fix_splits(root, list(ROOTS)), [])
        self.assertEqual(fix_splits.private_fix_splits(Path("/nonexistent"), []), [])


if __name__ == "__main__":
    unittest.main()
