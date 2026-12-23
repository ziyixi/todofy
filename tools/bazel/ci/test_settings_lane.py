"""Which branch pushes take the settings lane, on a synthetic repository."""

from __future__ import annotations

import contextlib
import io
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import settings_lane

BRANCH = {"GITHUB_EVENT_NAME": "push", "GITHUB_REF": "refs/heads/claude/synthetic"}
LANES = {"app/settings": "//app:settings_check", "other/settings": "//other:settings_check"}


class SettingsLaneTest(unittest.TestCase):
    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.scratch = Path(temporary.name)
        self.root = self.scratch / "repository"
        self.root.mkdir()
        self.git("init", "-q", "-b", "main")
        for path in ("app/settings/value.json", "app/settings/BUILD.bazel", "app/code.py", "other/settings/a.yaml"):
            self.write(path, "old\n")
        self.commit()
        self.git("update-ref", "refs/remotes/origin/main", "HEAD")
        self.git("checkout", "-q", "-b", "claude/synthetic")
        patch = mock.patch.object(settings_lane, "LANES", LANES)
        patch.start()
        self.addCleanup(patch.stop)

    def git(self, *args: str) -> None:
        identity = [
            "-c",
            "user.name=Synthetic",
            "-c",
            "user.email=fixture@example.invalid",
            "-c",
            "commit.gpgsign=false",
        ]
        subprocess.run(["git", "-C", str(self.root), *identity, *args], capture_output=True, text=True, check=True)

    def write(self, path: str, text: str) -> None:
        file = self.root / path
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(text)

    def commit(self) -> None:
        self.git("add", "--all")
        self.git("commit", "-qm", "Synthetic fixture")

    def run_lane(self, environment: dict[str, str] = BRANCH) -> tuple[str, str]:
        output = self.scratch / "github-output"
        output.write_text("")
        stdout = io.StringIO()
        with contextlib.redirect_stdout(stdout):
            self.assertEqual(settings_lane.main(["--github-output", str(output)], environment, self.root), 0)
        return output.read_text(), stdout.getvalue()

    def refused(self, reason: str, environment: dict[str, str] = BRANCH) -> None:
        self.assertEqual(self.run_lane(environment), ("targets=\n", f"SETTINGS_LANE none reason={reason}\n"))

    def test_a_branch_of_settings_alone_runs_their_checks(self) -> None:
        self.write("app/settings/value.json", "new\n")
        self.write("app/settings/new.json", "new\n")
        self.commit()
        self.assertEqual(
            self.run_lane(), ("targets=//app:settings_check\n", "SETTINGS_LANE targets=//app:settings_check\n")
        )
        (self.root / "other/settings/a.yaml").unlink()
        self.commit()
        self.assertEqual(self.run_lane()[0], "targets=//app:settings_check //other:settings_check\n")
        # Main moving on does not count as the branch's change.
        self.git("checkout", "-q", "main")
        self.write("app/code.py", "main's\n")
        self.commit()
        self.git("update-ref", "refs/remotes/origin/main", "HEAD")
        self.git("checkout", "-q", "claude/synthetic")
        self.assertEqual(self.run_lane()[0], "targets=//app:settings_check //other:settings_check\n")

    def test_anything_else_takes_the_usual_plan(self) -> None:
        self.refused("no_change")
        self.write("app/settings/value.json", "new\n")
        self.commit()
        for environment in ({**BRANCH, "GITHUB_REF": "refs/heads/main"}, {**BRANCH, "GITHUB_EVENT_NAME": "schedule"}):
            self.refused("not_branch", environment)
        for path in ("app/code.py", "app/settings/BUILD.bazel", "app/settings/rules.bzl", "app/settings.json"):
            with self.subTest(path=path):
                self.write(path, "new\n")
                self.commit()
                self.refused("other_files")
                self.git("reset", "-q", "--hard", "HEAD~1")

    def test_a_fix_runs_branch_takes_the_usual_plan(self) -> None:
        """The private fix-run gate judges a branch by its name or by a trailer on any of its commits."""
        self.write("app/settings/value.json", "new\n")
        self.commit()
        for ref in ("refs/heads/claude/ops-fix-synthetic", "refs/heads/codex/ops-fix-synthetic"):
            self.refused("fix_run", {**BRANCH, "GITHUB_REF": ref})
        self.git("commit", "-q", "--amend", "-m", "Synthetic fixture\n\nOps-Fix-Item: synthetic")
        self.write("app/settings/new.json", "new\n")
        self.commit()
        self.refused("fix_run")

    def test_a_link_an_executable_or_an_unknown_base_takes_the_usual_plan(self) -> None:
        (self.root / "app/settings/link.json").symlink_to("../code.py")
        self.commit()
        self.refused("other_files")
        self.git("reset", "-q", "--hard", "HEAD~1")
        (self.root / "app/settings/value.json").chmod(0o755)
        self.commit()
        self.refused("other_files")
        self.git("update-ref", "-d", "refs/remotes/origin/main")
        self.refused("no_base")


class LanesTest(unittest.TestCase):
    def test_each_lane_is_a_directory_with_a_check_of_its_own_app(self) -> None:
        for directory, target in settings_lane.LANES.items():
            self.assertEqual(target, f"//{directory.rpartition('/')[0]}:settings_check")


if __name__ == "__main__":
    unittest.main()
