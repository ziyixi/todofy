"""Which branch pushes must pass the clean VPS drill: the ones that change a VPS service's image or the install path."""

import contextlib
import io
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import vps_drill_needed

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
        self.write(str(vps_drill_needed.WORKFLOW), WORKFLOW)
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

    def decide(self, *releases, ancestor="", environment=BRANCH):
        plan = {"unproven_releases": [{"kind": kind, "app": app} for kind, app in releases]}
        return vps_drill_needed.decide(self.root, plan, ancestor, environment)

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

    def test_main_and_a_dispatch_have_the_drill_s_own_run(self):
        self.write("service/manifest.yaml", "1")
        for changed in ({"GITHUB_REF": "refs/heads/main"}, {"GITHUB_EVENT_NAME": "workflow_dispatch"}):
            with self.subTest(changed=changed):
                answer = self.decide(("image", "service"), environment={**BRANCH, **changed})
                self.assertEqual(answer, (False, "none reason=not_branch"))

    def test_the_command_writes_the_answer(self):
        plan, output = self.root / ".git/plan.json", self.root / ".git/output"
        plan.write_text(json.dumps({"unproven_releases": [{"kind": "image", "app": "service"}]}))
        arguments = ["vps_drill_needed.py", "--plan", str(plan), "--ancestor", "", "--github-output", str(output)]
        with (
            patch.object(sys, "argv", arguments),
            patch.dict(vps_drill_needed.os.environ, BRANCH),
            contextlib.chdir(self.root),
            contextlib.redirect_stdout(io.StringIO()) as printed,
        ):
            vps_drill_needed.main()
        self.assertEqual(output.read_text(), "vps_drill=true\n")
        self.assertEqual(printed.getvalue(), "VPS_DRILL needed images=service paths=false\n")


if __name__ == "__main__":
    unittest.main()
