"""rule WORKFLOW: config/github-workflows.toml lists every workflow, and each that runs on main by itself is watched.

github_workflows.problems() holds the list to the files of .github/workflows (and to the private checkout's when it is
mounted at private/; the private repository's own test checks it there too), and Home's bundled copy
(dashboard/worker/src/actions-workflows.json) must equal a fresh generation. The synthetic cases below keep each
refusal working. Standard library and the locked PyYAML only.
"""

import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import github_workflows as gw
from workflow_sources import workflow_data

REPO = Path(__file__).absolute().parents[2]
PRIVATE = REPO / "private"

SCHEDULED = """name: Nightly
on:
  schedule:
    - cron: '5 4 * * *'
  workflow_dispatch:
jobs: {}
"""
DISPATCHED = """name: By hand
on:
  workflow_dispatch:
jobs: {}
"""
WATCHER = """name: Watcher
on:
  workflow_run:
    workflows: [Nightly]
    branches: [main]
jobs: {}
"""


def entry(file: str, name: str, **fields: object) -> dict:
    return {"file": file, "repository": "public", "name": name, "purpose": "x", "schedule": [], **fields}


class ListTest(unittest.TestCase):
    def test_the_list_matches_this_repositorys_workflows(self):
        self.assertEqual(gw.problems(gw.entries(), REPO, "public"), [])

    def test_the_list_matches_the_private_workflows_when_mounted(self):
        if not (PRIVATE / ".github" / "workflows").is_dir():
            self.skipTest("the private checkout is not mounted at private/")
        self.assertEqual(gw.problems(gw.entries(), PRIVATE, "private"), [])

    def test_homes_copy_is_current(self):
        self.assertEqual(
            gw.HOME_COPY.read_text(),
            gw.rendered(gw.entries()),
            "dashboard/worker/src/actions-workflows.json is stale: python3 .github/scripts/github_workflows.py",
        )

    def test_home_reads_every_workflow_that_runs_by_itself_or_its_watcher(self):
        copy = json.loads(gw.HOME_COPY.read_text())
        read = {workflow["file"] for workflow in copy["workflows"]}
        for listed in gw.entries():
            if listed["repository"] != "public" or listed["watch"] in ("dispatch", "call"):
                continue
            with self.subTest(file=listed["file"]):
                self.assertIn(listed["file"], copy["enabled"])
                self.assertIn(listed["watch"] if listed["watch"] != "home" else listed["file"], read)

    def test_mac_build_filters_only_unrelated_catalog_updates(self):
        workflow = workflow_data(REPO / ".github/workflows/tasks-mac.yml")
        self.assertIn("pnpm-workspace.yaml", workflow["on"]["push"]["paths"])
        jobs = workflow["jobs"]
        self.assertEqual(
            jobs["build"]["if"],
            "needs.inputs.outputs.catalog_only != 'true' && needs.inputs.outputs.own_changes != 'false'",
        )
        script = next(step["run"] for step in jobs["inputs"]["steps"] if step.get("id") == "filter")
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            output = root / ".git/result"
            catalog = root / "pnpm-workspace.yaml"
            for name in (".github/scripts/own_changes.py", ".github/workflows/tasks-mac.yml"):
                (root / name).parent.mkdir(parents=True)
                shutil.copy(REPO / name, root / name)
            tools = root / ".git/bin"
            tools.mkdir(parents=True)
            (tools / "python3").symlink_to(sys.executable)
            path = f"{tools}{os.pathsep}{os.environ['PATH']}"

            def git(*args: str) -> str:
                return subprocess.check_output(
                    ["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", *args], cwd=root, text=True
                ).strip()

            def commit(buf: str, other: str) -> str:
                catalog.write_text(f'  "@bufbuild/buf": "{buf}"\n  other: "{other}"\n')
                (root / "pnpm-lock.yaml").write_text(other)
                git("add", ".")
                git("commit", "-qm", "fixture")
                return git("rev-parse", "HEAD")

            def build(before: str) -> bool:
                output.write_text("")
                env = {**os.environ, "PATH": path, "GITHUB_OUTPUT": str(output), "BEFORE": before}
                env["GITHUB_REF"] = "refs/heads/topic"
                subprocess.run(["bash", "-eo", "pipefail", "-c", script], cwd=root, env=env, check=True)
                return "catalog_only=true" not in output.read_text()

            git("init", "-q")
            base = commit("1", "1")
            git("update-ref", "refs/remotes/origin/main", base)
            other = commit("1", "2")
            self.assertFalse(build(base))
            self.assertFalse(build("0" * 40))
            self.assertTrue(build(""))
            buf = commit("2", "2")
            self.assertTrue(build(other))
            (root / "tasks/mac").mkdir(parents=True)
            (root / "tasks/mac/fixture.swift").touch()
            commit("2", "3")
            self.assertTrue(build(buf))


class RefusalTest(unittest.TestCase):
    def check(self, files: dict[str, str], listed: list[dict]) -> list[str]:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / ".github" / "workflows").mkdir(parents=True)
            for name, text in files.items():
                (root / ".github" / "workflows" / name).write_text(text)
            return gw.problems(listed, root, "public")

    def test_a_complete_list_passes(self):
        listed = [
            entry("nightly.yml", "nightly", schedule=["5 4 * * *"], watch="home", overdue_hours=48),
            entry("by-hand.yml", "by_hand", watch="dispatch"),
        ]
        self.assertEqual(self.check({"nightly.yml": SCHEDULED, "by-hand.yml": DISPATCHED}, listed), [])

    def test_a_file_without_an_entry_and_an_entry_without_a_file(self):
        listed = [entry("gone.yml", "gone", watch="dispatch")]
        found = self.check({"by-hand.yml": DISPATCHED}, listed)
        self.assertIn("public:by-hand.yml: workflow file without an entry", found)
        self.assertIn("public:gone.yml: entry without a workflow file", found)

    def test_a_schedule_that_differs_from_the_file(self):
        listed = [entry("nightly.yml", "nightly", schedule=["5 5 * * *"], watch="home", overdue_hours=48)]
        self.assertIn("differs from the file's", " ".join(self.check({"nightly.yml": SCHEDULED}, listed)))

    def test_a_workflow_that_runs_by_itself_needs_a_watcher(self):
        listed = [entry("nightly.yml", "nightly", schedule=["5 4 * * *"], watch="dispatch")]
        self.assertIn("runs on main by itself", " ".join(self.check({"nightly.yml": SCHEDULED}, listed)))

    def test_a_scheduled_workflow_home_reads_needs_an_overdue_bound(self):
        listed = [entry("nightly.yml", "nightly", schedule=["5 4 * * *"], watch="home")]
        self.assertIn("needs overdue_hours", " ".join(self.check({"nightly.yml": SCHEDULED}, listed)))
        listed[0]["overdue_hours"] = 6
        self.assertIn("needs overdue_hours", " ".join(self.check({"nightly.yml": SCHEDULED}, listed)))

    def test_only_a_private_workflow_may_go_unread(self):
        listed = [entry("nightly.yml", "nightly", schedule=["5 4 * * *"], watch="none", why="nobody")]
        self.assertIn("only a private workflow", " ".join(self.check({"nightly.yml": SCHEDULED}, listed)))

    def test_a_watcher_must_be_read_by_home_and_run_after_the_workflow(self):
        files = {"nightly.yml": SCHEDULED, "watcher.yml": WATCHER}
        listed = [
            entry("nightly.yml", "nightly", schedule=["5 4 * * *"], watch="watcher.yml"),
            entry("watcher.yml", "watcher", watch="home"),
        ]
        self.assertEqual(self.check(files, listed), [])
        files["watcher.yml"] = WATCHER.replace("[Nightly]", "[Other]")
        self.assertIn("does not run after it", " ".join(self.check(files, listed)))
        files["watcher.yml"] = WATCHER
        listed[1]["watch"] = "dispatch"
        self.assertIn("must be a workflow of this repository that Home reads", " ".join(self.check(files, listed)))

    def test_redispatch_only_where_home_counts_the_dispatched_run_and_a_bare_dispatch_runs(self):
        """Deploy dispatches with no inputs (redispatch.py); Home must count that run, and its own bound must follow."""
        listed = [entry("nightly.yml", "nightly", schedule=["5 4 * * *"], watch="home", overdue_hours=48)]
        listed[0]["redispatch_hours"] = 40
        self.assertEqual(self.check({"nightly.yml": SCHEDULED}, listed), [])
        for hours in (5, 43, "40"):
            listed[0]["redispatch_hours"] = hours
            self.assertIn("redispatch_hours must be 6 to", " ".join(self.check({"nightly.yml": SCHEDULED}, listed)))
        listed[0]["redispatch_hours"] = 40
        listed[0]["events"] = "schedule"
        self.assertIn("without events", " ".join(self.check({"nightly.yml": SCHEDULED}, listed)))
        del listed[0]["events"]
        undispatched = SCHEDULED.replace("  workflow_dispatch:\n", "")
        self.assertIn("without workflow_dispatch", " ".join(self.check({"nightly.yml": undispatched}, listed)))
        required = SCHEDULED.replace(
            "  workflow_dispatch:\n", "  workflow_dispatch:\n    inputs:\n      mode:\n        required: true\n"
        )
        self.assertIn("but mode is required", " ".join(self.check({"nightly.yml": required}, listed)))
        defaulted = required.replace("required: true\n", "required: true\n        default: sync\n")
        self.assertEqual(self.check({"nightly.yml": defaulted}, listed), [])
        listed = [entry("deploy.yml", "deploy", schedule=["5 4 * * *"], watch="home", overdue_hours=48)]
        listed[0]["redispatch_hours"] = 12
        self.assertIn("not for deploy.yml", " ".join(self.check({"deploy.yml": SCHEDULED}, listed)))

    def test_names_are_unique_and_fields_known(self):
        listed = [
            entry("nightly.yml", "same", schedule=["5 4 * * *"], watch="home", overdue_hours=48, owner="me"),
            entry("by-hand.yml", "same", watch="dispatch"),
        ]
        found = self.check({"nightly.yml": SCHEDULED, "by-hand.yml": DISPATCHED}, listed)
        self.assertIn("name same is used twice", found)
        self.assertIn("public:nightly.yml: unknown field owner", found)


if __name__ == "__main__":
    unittest.main()
