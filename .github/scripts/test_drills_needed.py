"""Which branch pushes must pass a drill: the clean VPS drill if they change a VPS service's image or the install path,
the new account drill if they change what a rebuild on another account reads."""

import contextlib
import io
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import drills_needed
import own_changes

ROOT = Path(__file__).absolute().parents[2]
BRANCH = {"GITHUB_EVENT_NAME": "push", "GITHUB_REF": "refs/heads/topic"}
WORKFLOW = "on:\n  push:\n    paths:\n      - 'service/**'\n      - '!**/*.md'\n"
NONE = "none reason=unchanged"
PATHS = "needed images=none paths=true"


class NeededTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.git("init", "-q", "-b", "main")
        self.write(str(drills_needed.VPS_WORKFLOW), WORKFLOW)
        self.git("update-ref", "refs/remotes/origin/main", "HEAD")
        self.git("checkout", "-q", "-b", "topic")

    def git(self, *arguments):
        identity = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"]
        done = subprocess.run(["git", *identity, *arguments], cwd=self.root, check=True, capture_output=True, text=True)
        return done.stdout.strip()

    def write(self, name, text):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)
        self.git("add", ".")
        self.git("commit", "-qm", name)
        return self.git("rev-parse", "HEAD")

    def decide(self, *releases, ancestor=""):
        plan = {"unproven_releases": [{"kind": kind, "app": app} for kind, app in releases]}
        return drills_needed.decide(self.root, plan, ancestor, BRANCH)["vps_drill"]

    def account(self, ancestor=""):
        return drills_needed.decide(self.root, {"unproven_releases": []}, ancestor, BRANCH)["account_drill"]

    def test_a_changed_image_or_path_needs_the_drill_and_nothing_else_waits_for_it(self):
        self.write("links/a.ts", "1")
        self.write("service/README.md", "words")
        self.assertEqual(self.decide(), (False, NONE))
        self.assertEqual(self.decide(("worker", "links"), ("extension", "recall")), (False, NONE))
        # A shared package changes a service's image without touching the service's own files.
        images = self.decide(("image", "service"), ("worker", "links"), ("image", "other"))
        self.assertEqual(images, (True, "needed images=service,other paths=false"))
        self.write("service/manifest.yaml", "1")
        self.assertEqual(self.decide(), (True, PATHS))

    def test_only_what_changed_since_the_green_commit_counts(self):
        green = self.write("service/manifest.yaml", "1")
        self.assertEqual(self.decide(ancestor=green), (False, NONE))
        self.write("docs/note.md", "words")
        self.assertEqual(self.decide(ancestor=green), (False, NONE))
        self.write("service/manifest.yaml", "2")
        self.assertEqual(self.decide(ancestor=green), (True, PATHS))

    def test_a_merge_of_main_is_main_s_to_check(self):
        green = self.write("links/a.ts", "1")
        self.git("checkout", "-q", "main")
        self.write("service/manifest.yaml", "1")
        self.git("update-ref", "refs/remotes/origin/main", "HEAD")
        self.git("checkout", "-q", "topic")
        self.git("merge", "-q", "--no-edit", "main")
        self.assertEqual(self.decide(ancestor=green), (False, NONE))

    def test_a_change_of_the_rebuild_s_inputs_needs_the_account_drill(self):
        self.write("links/a.ts", "1")
        self.write("service/manifest.yaml", "1")
        self.assertEqual(self.account(), (False, NONE))
        green = self.write("links/app.toml", "1")
        self.assertEqual(self.account(), (True, "needed"))
        self.assertEqual(self.account(ancestor=green), (False, NONE))
        self.write("infra/access.tf", "1")
        self.assertEqual(self.account(ancestor=green), (True, "needed"))

    def test_main_and_a_dispatch_need_neither(self):
        self.write("service/manifest.yaml", "1")
        self.write("links/app.toml", "1")
        plan = {"unproven_releases": [{"kind": "image", "app": "service"}]}
        neither = dict.fromkeys(("vps_drill", "account_drill"), (False, "none reason=not_branch"))
        for changed in ({"GITHUB_REF": "refs/heads/main"}, {"GITHUB_EVENT_NAME": "workflow_dispatch"}):
            with self.subTest(changed=changed):
                self.assertEqual(drills_needed.decide(self.root, plan, "", {**BRANCH, **changed}), neither)

    def test_the_command_writes_the_answer(self):
        plan, output = self.root / ".git/plan.json", self.root / ".git/output"
        plan.write_text(json.dumps({"unproven_releases": [{"kind": "image", "app": "service"}]}))
        arguments = ["drills_needed.py", "--plan", str(plan), "--ancestor", "", "--github-output", str(output)]
        with (
            patch.object(sys, "argv", arguments),
            patch.dict(drills_needed.os.environ, BRANCH),
            contextlib.chdir(self.root),
            contextlib.redirect_stdout(io.StringIO()) as printed,
        ):
            drills_needed.main()
        self.assertEqual(output.read_text(), "vps_drill=true\naccount_drill=false\n")
        self.assertEqual(printed.getvalue(), f"VPS_DRILL needed images=service paths=false\nACCOUNT_DRILL {NONE}\n")


class AccountPathsTest(unittest.TestCase):
    def test_every_path_names_a_tracked_file(self):
        """A moved input would silently stop starting the drill."""
        for path in drills_needed.ACCOUNT_PATHS:
            with self.subTest(path=path):
                listed = ["git", "ls-files", "--", *own_changes.pathspecs([path])]
                found = subprocess.run(listed, cwd=ROOT, check=True, capture_output=True, text=True).stdout
                self.assertTrue(found)


if __name__ == "__main__":
    unittest.main()
