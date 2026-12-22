"""A branch that only merged main does not repeat main's Mac build; one with its own change still runs it."""

import contextlib
import io
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import own_changes
from workflow_sources import workflow_data

ROOT = Path(__file__).absolute().parents[2]
WORKFLOWS = {"tasks-mac.yml": "build"}
# vps_drill_needed.py reads the drill's paths, for the branch runs of ci.yml.
READ = (*WORKFLOWS, "vps-drill.yml")
PATHS = ["newsletter/**", "!newsletter/docs/**", "go.mod", "tools/bundle*"]


class WorkflowsTest(unittest.TestCase):
    def test_the_reader_sees_the_paths_github_filters_on(self):
        for name in READ:
            with self.subTest(workflow=name):
                path = ROOT / ".github/workflows" / name
                self.assertEqual(
                    own_changes.push_paths(path.read_text()), workflow_data(path)["on"]["push"]["paths"], name
                )
        with self.assertRaisesRegex(ValueError, "OWN_CHANGES_PATHS_MISSING"):
            own_changes.push_paths("on:\n  push:\n    branches: [main]\n")

    def test_only_a_branch_push_can_skip_the_job(self):
        for name, job in WORKFLOWS.items():
            with self.subTest(workflow=name):
                jobs = workflow_data(ROOT / ".github/workflows" / name)["jobs"]
                inputs = jobs["inputs"]
                self.assertEqual(inputs["outputs"]["own_changes"], "${{ steps.own.outputs.own_changes }}")
                checkout = next(step for step in inputs["steps"] if "checkout@" in step.get("uses", ""))
                self.assertEqual(checkout["with"]["fetch-depth"], "0")
                step = next(step for step in inputs["steps"] if step.get("id") == "own")
                # Main, the schedule and a dispatch leave the output empty, which runs the job.
                self.assertEqual(step["if"], "github.event_name == 'push' && github.ref != 'refs/heads/main'")
                self.assertIn(f"--workflow .github/workflows/{name} ", step["run"])
                self.assertEqual(jobs[job]["needs"], "inputs")
                self.assertTrue(jobs[job]["if"].endswith("needs.inputs.outputs.own_changes != 'false'"))


class ChangesTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.git("init", "-q", "-b", "main")
        self.write("newsletter/a.py", "1")
        self.git("checkout", "-q", "-b", "topic")

    def git(self, *arguments):
        identity = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"]
        subprocess.run(["git", *identity, *arguments], cwd=self.root, check=True, capture_output=True)

    def write(self, name, text):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)
        self.git("add", ".")
        self.git("commit", "-qm", name)

    def changed(self):
        return own_changes.changed(self.root, PATHS, "main")

    def test_a_merge_of_main_is_not_the_branchs_own_change(self):
        self.write("docs/note.md", "topic")
        self.git("checkout", "-q", "main")
        self.write("newsletter/a.py", "2")
        self.git("checkout", "-q", "topic")
        self.git("merge", "-q", "--no-edit", "main")
        self.assertFalse(self.changed())
        self.write("newsletter/b.py", "topic")
        self.assertTrue(self.changed())

    def test_the_patterns_mean_what_github_means(self):
        for name, expected in (
            ("newsletter/docs/x.md", False),
            ("tools/other", False),
            ("tools/bundle/nested", False),
            ("sub/go.mod", False),
            ("tools/bundle_check.py", True),
            ("newsletter/deep/er/x", True),
        ):
            with self.subTest(name=name):
                self.git("checkout", "-q", "-B", "topic", "main")
                self.write(name, "topic")
                self.assertEqual(self.changed(), expected)

    def test_an_unknown_merge_base_runs_and_a_failed_comparison_fails(self):
        self.assertTrue(own_changes.changed(self.root, PATHS, "missing"))
        with (
            patch.object(own_changes, "pathspecs", return_value=[":(nonsense)x"]),
            self.assertRaisesRegex(ValueError, "OWN_CHANGES_DIFF_FAILED"),
        ):
            self.changed()

    def test_the_command_writes_the_answer(self):
        workflow = self.root / "workflow.yml"
        workflow.write_text("on:\n  push:\n    paths:\n      - 'newsletter/**'\n")
        output = self.root / "output"
        arguments = ["own_changes.py", "--workflow", str(workflow), "--github-output", str(output)]
        with (
            patch.object(sys, "argv", arguments),
            contextlib.chdir(self.root),
            contextlib.redirect_stdout(io.StringIO()) as printed,
        ):
            own_changes.main()
        # This repository has no origin/main, so the job runs.
        self.assertEqual((output.read_text(), printed.getvalue()), ("own_changes=true\n", "OWN_CHANGES=true\n"))


if __name__ == "__main__":
    unittest.main()
