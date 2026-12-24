"""The Mac app is built when it or its tests differ from the one already built, or in doubt, and only then. The script
runs in a throwaway repository with a stand-in generator and a synthetic `gh`."""

import contextlib
import io
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import mac_app_changed
from workflow_sources import ROOT, workflow_data

GENERATE = """#!/bin/bash
set -eu
cd "$(dirname "$0")/../../.."
mkdir -p tasks/mac/Sources/TasksKit/Generated
grep -v '^//' proto/tasks/ui/tasks.proto > tasks/mac/Sources/TasksKit/Generated/TasksApi.swift
"""
GH = """#!/bin/bash
[ "$*" = "release download tasks-mac-appcast --pattern appcast.xml --output -" ] && cat "$FEED"
"""
APP = {
    ".gitignore": "/tasks/mac/Sources/TasksKit/Generated/\n",
    mac_app_changed.WORKFLOW: "name: Tasks Mac app\n",
    "pnpm-workspace.yaml": "buf: 1\n",
    "proto/swift/Sources/Wire.swift": "wire",
    "proto/tasks/ui/tasks.proto": "message Task {}\n",
    "tasks/mac/README.md": "Tasks for Mac",
    "tasks/mac/Sources/App.swift": "app",
    "tasks/mac/Tests/AppTests.swift": "tests",
    "tasks/parity/fixtures/ui.json": "{}",
    "tasks/parity/ui_lock.json": "{}",
}


class MacAppChangedTest(unittest.TestCase):
    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name) / "repository"
        self.feed = Path(temporary.name) / "appcast.xml"
        tools = Path(temporary.name) / "bin"
        for directory in (self.root, tools):
            directory.mkdir()
        (tools / "gh").write_text(GH)
        (tools / "gh").chmod(0o755)
        path = f"{tools}{os.pathsep}{os.environ['PATH']}"
        self.enterContext(patch.dict(os.environ, {"PATH": path, "FEED": str(self.feed)}))
        self.git("init", "-q", "-b", "main")
        self.write({**APP, "tasks/mac/scripts/generate.sh": GENERATE}, 0o755)
        self.release("1.0.1")

    def git(self, *arguments: str) -> None:
        identity = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"]
        subprocess.run(["git", *identity, *arguments], cwd=self.root, check=True, capture_output=True)

    def write(self, files: dict[str, str], mode: int = 0o644) -> None:
        for name, text in files.items():
            path = self.root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(text)
            path.chmod(mode if name.endswith(".sh") else 0o644)
        self.git("add", ".")
        self.git("commit", "-qm", "fixture")

    def release(self, version: str) -> None:
        self.git("tag", f"tasks-mac-v{version}")
        self.feed.write_text(f"<sparkle:shortVersionString>{version}</sparkle:shortVersionString>")

    def decide(self, ref: str = "refs/heads/main", event: str = "push") -> tuple[bool, str]:
        return mac_app_changed.decide(self.root, {"GITHUB_EVENT_NAME": event, "GITHUB_REF": ref})

    def test_main_builds_only_what_differs_from_the_newest_release(self) -> None:
        self.write({"links/worker.ts": "another app"})
        self.assertEqual(self.decide(), (True, "unchanged base=tasks-mac-v1.0.1"))
        generated = "tasks/mac/Sources/TasksKit/Generated/TasksApi.swift"
        cases = (
            ("a comment in a proto file", {"proto/tasks/ui/tasks.proto": "// A task.\nmessage Task {}\n"}, None),
            ("a document", {"tasks/mac/README.md": "Tasks for the Mac"}, None),
            ("what only Linux checks read", {"tasks/parity/ui_lock.json": "{1}"}, None),
            ("a proto message", {"proto/tasks/ui/tasks.proto": "message Task { id }\n"}, generated),
            ("the app", {"tasks/mac/Sources/App.swift": "app 2"}, "tasks/mac/Sources/App.swift"),
            ("a new file", {"proto/swift/Sources/New.swift": "new"}, "proto/swift/Sources/New.swift"),
            ("a test", {"tasks/mac/Tests/AppTests.swift": "tests 2"}, "tasks/mac/Tests/AppTests.swift"),
            ("a fixture its tests read", {"tasks/parity/fixtures/ui.json": "{2}"}, "tasks/parity/fixtures/ui.json"),
        )
        for number, (case, files, differing) in enumerate(cases, start=2):
            with self.subTest(case=case):
                self.write(files)
                expected = (True, f"unchanged base=tasks-mac-v1.0.{number - 1}")
                if differing:
                    expected = (False, f"build reason=files count=1 {differing}")
                self.assertEqual(self.decide(), expected)
                # A change whose build failed is still unreleased when the next push brings nothing for the Mac.
                self.write({"links/worker.ts": case})
                self.assertEqual(self.decide(), expected)
                self.release(f"1.0.{number}")
                self.assertTrue(self.decide()[0])

    def test_a_branch_builds_only_its_own_change(self) -> None:
        self.git("update-ref", "refs/remotes/origin/main", "main")
        self.git("checkout", "-q", "-b", "topic")
        self.write({"links/worker.ts": "topic"})
        self.assertTrue(self.decide("refs/heads/topic")[0])
        self.git("checkout", "-q", "main")
        self.write({"tasks/mac/Sources/App.swift": "of main"})
        self.git("update-ref", "refs/remotes/origin/main", "main")
        self.git("checkout", "-q", "topic")
        self.git("merge", "-q", "--no-edit", "main")
        self.assertTrue(self.decide("refs/heads/topic")[0], "the branch only merged main's change")
        self.write({"tasks/mac/Sources/App.swift": "of the branch"})
        self.assertEqual(
            self.decide("refs/heads/topic"), (False, "build reason=files count=1 tasks/mac/Sources/App.swift")
        )

    def test_in_doubt_the_app_is_built(self) -> None:
        self.assertEqual(self.decide(event="workflow_dispatch"), (False, "build reason=by_hand"))
        self.assertEqual(self.decide("refs/heads/topic"), (False, "build reason=no_base"))
        # A run that published its release but not the feed failed; without the feed no Mac learns of that release.
        self.git("tag", "tasks-mac-v1.0.2")
        self.git("tag", "-d", "tasks-mac-v1.0.1")
        self.assertEqual(self.decide(), (False, "build reason=feed"))
        self.feed.unlink()
        self.assertEqual(self.decide(), (False, "build reason=feed"))
        self.release("1.0.3")
        self.git("tag", "-d", "tasks-mac-v1.0.2")
        self.git("update-ref", "refs/remotes/origin/main", "main")
        self.git("checkout", "-q", "-b", "topic")
        self.write({mac_app_changed.WORKFLOW: "name: Another\n"})
        self.assertEqual(self.decide("refs/heads/topic"), (False, "build reason=workflow"))
        self.git("checkout", "-q", "main")
        self.write({"tasks/mac/scripts/generate.sh": "#!/bin/bash\nexit 1\n"}, 0o755)
        self.assertEqual(self.decide(), (False, "build reason=generation"))
        self.git("tag", "-d", "tasks-mac-v1.0.3")
        self.assertEqual(self.decide(), (False, "build reason=no_base"))

    def test_the_workflow_asks_the_script_before_it_takes_a_mac(self) -> None:
        jobs = workflow_data(ROOT / mac_app_changed.WORKFLOW)["jobs"]
        checkout, compare = jobs["inputs"]["steps"]
        self.assertEqual(checkout["with"]["fetch-depth"], "0")
        self.assertIn("mac_app_changed.py --github-output", compare["run"])
        self.assertEqual(
            jobs["inputs"]["outputs"], {"unchanged": f"${{{{ steps.{compare['id']}.outputs.unchanged }}}}"}
        )
        self.assertEqual((jobs["build"]["needs"], jobs["build"]["runs-on"]), ("inputs", "macos-26"))
        self.assertEqual(jobs["build"]["if"], "needs.inputs.outputs.unchanged != 'true'")
        output = Path(self.feed.parent) / "output"
        with (
            contextlib.chdir(self.root),
            patch.dict(os.environ, {"GITHUB_EVENT_NAME": "push", "GITHUB_REF": "refs/heads/main"}),
            patch("sys.argv", ["mac_app_changed.py", "--github-output", str(output)]),
            contextlib.redirect_stdout(io.StringIO()) as printed,
        ):
            mac_app_changed.main()
        self.assertEqual(
            (output.read_text(), printed.getvalue()), ("unchanged=true\n", "MAC_APP unchanged base=tasks-mac-v1.0.1\n")
        )

    def test_the_names_it_leaves_out_still_exist(self) -> None:
        names = [str(path.relative_to(ROOT)) for name in mac_app_changed.INPUTS for path in (ROOT / name).rglob("*")]
        # The repository audit stages no documents, so only the app's own scripts and lists are looked up.
        for pattern in (pattern for pattern in mac_app_changed.UNREAD if pattern.startswith("tasks/")):
            with self.subTest(pattern=pattern):
                self.assertTrue(any(mac_app_changed.fnmatch(name, pattern) for name in names))
        self.assertTrue((ROOT / "tasks/parity/check_surfaces.py").is_file())
        generator = (ROOT / "tasks/mac/scripts/generate.sh").read_text()
        self.assertIn(f"$mac/{Path(mac_app_changed.GENERATED).relative_to('tasks/mac')}", generator)


if __name__ == "__main__":
    unittest.main()
