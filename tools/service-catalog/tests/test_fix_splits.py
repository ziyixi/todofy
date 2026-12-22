"""The private app directories' splits, a setting of Home (fix_splits.py), on a synthetic checkout."""

import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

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
    "app.toml",
    "synth/app.toml",
    "synth/BUILD.bazel",
    "synth/README.md",
    "synth/deploy/job.py",
    "synth/gateway/src/index.mjs",
    "synth/gateway/src/query.mjs",
    "synth/gateway/src/rules.mjs",
    "synth/gateway/test/query.test.mjs",
    "synth/web/src/App.tsx",
    "other/app.toml",
    "whole/app.toml",
    "whole/a.py",
    "loose/deploy/job.py",
)
GUARDED = (
    "**/deploy/**",
    "private/synth/app.toml",
    "private/synth/BUILD.bazel",
    "private/synth/gateway/src/index.mjs",
    "private/whole/**",
)


class SplitTest(unittest.TestCase):
    def run_cli(self, root: Path, output: Path) -> subprocess.CompletedProcess[str]:
        command = [sys.executable, str(ROOT / "tools/service-catalog/fix_splits.py")]
        return subprocess.run(
            [*command, "--private", str(root), "--output", str(output)], capture_output=True, text=True, check=False
        )

    def test_a_touched_app_directory_is_split_into_its_untouched_files_and_directories(self):
        with tempfile.TemporaryDirectory() as directory:
            root, output = checkout(directory, list(FILES), list(GUARDED)), Path(directory) / "splits.json"
            done = self.run_cli(root, output)
            self.assertEqual((done.returncode, done.stdout + done.stderr), (0, ""))
            self.assertEqual(output.stat().st_mode & 0o777, 0o600)
            text = output.read_text()
        # One row per touched app directory, its paths from there; an untouched or wholly guarded one has none, since
        # Home decides those itself, and neither has a directory without an app.
        paths = ["README.md", "gateway/src/query.mjs", "gateway/src/rules.mjs", "gateway/test", "web"]
        self.assertEqual(text, json.dumps({"splits": {"private/synth": paths}, "version": 1}, separators=(",", ":")))

    def test_a_split_is_whole_however_long_it_is(self):
        files = ["synth/app.toml", "synth/src/secret.py", *(f"synth/src/m{index:04}.py" for index in range(900))]
        with tempfile.TemporaryDirectory() as directory:
            root = checkout(directory, files, ["private/synth/app.toml", "private/synth/src/secret.py"])
            self.assertEqual(
                fix_splits.private_fix_splits(root),
                {"private/synth": [f"src/m{index:04}.py" for index in range(900)]},
            )

    def test_a_table_over_the_bound_or_without_its_sources_fails_with_one_code_and_no_file(self):
        def refused(root: Path, output: Path) -> None:
            done = self.run_cli(root, output)
            self.assertEqual((done.returncode, done.stdout, done.stderr), (1, "", "FIX_SPLITS_FAILED\n"))
            self.assertFalse(output.exists())

        long = "n" * 200
        files = ["synth/app.toml", *(f"synth/{long}{index:04}.py" for index in range(1300))]
        for name, tracked, guarded in (
            ("large", files, ["private/synth/app.toml"]),
            ("no policy", list(FILES), None),
            ("bad policy", list(FILES), [7]),
        ):
            with self.subTest(name), tempfile.TemporaryDirectory() as directory:
                refused(checkout(directory, tracked, guarded), Path(directory) / "splits.json")
        with self.subTest("no repository"), tempfile.TemporaryDirectory() as directory:
            root = checkout(directory, list(FILES), list(GUARDED))
            shutil.rmtree(root / ".git")
            refused(root, Path(directory) / "splits.json")


if __name__ == "__main__":
    unittest.main()
