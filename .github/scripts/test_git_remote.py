"""Every Git command of the workflows that uses the network has a time limit and retries (rule WORKFLOW).

git_remote.py gives them both: its own tests run it on a stand-in `git`. The rest looks for a network command beside it:
in the text of every workflow, composite action and shell script of .github, and in the lists of the Python programs
there and in tools/bazel/ci, which the workflows run.
"""

import ast
import os
import re
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

import git_remote

ROOT = Path(__file__).absolute().parents[2]
NETWORK = ("clone", "fetch", "ls-remote", "pull", "push")
COMMAND = re.compile(
    r"(?<![\w.-])git(?:\s+(?:-[cC]\s+\S+|--?[a-z][\w.-]*(?:=\S+)?))*"
    rf"\s+(?:{'|'.join(NETWORK)}|remote\s+update|submodule\s+update)\b(?P<arguments>[^\n]*)"
)
# A repository on the runner's own disk: no network.
LOCAL = re.compile(r"\s\.\.?/")
FIX = "write `python3 .github/scripts/git_remote.py <arguments>` (in Python: git_remote.run)"


def shell_commands(text: str) -> list[str]:
    """The network commands in shell text, without the comments."""
    lines = (line for line in text.replace("\\\n", " ").splitlines() if not line.lstrip().startswith("#"))
    found = (match for line in lines for match in COMMAND.finditer(line))
    return [" ".join(match[0].split()) for match in found if not LOCAL.search(match["arguments"])]


def python_commands(text: str) -> list[str]:
    """The lists in a Python program that are such a command: `["git", "fetch", …]`, or with another start."""
    return [
        ast.unparse(node)
        for node in ast.walk(ast.parse(text))
        if isinstance(node, ast.List)
        and any(isinstance(item, ast.Constant) and item.value in NETWORK for item in node.elts)
        and re.search(r"\bgit\b", ast.unparse(node))
    ]


class EveryNetworkCommandTest(unittest.TestCase):
    def test_no_workflow_or_script_uses_the_network_without_a_limit(self) -> None:
        found = []
        for path in sorted(path for folder in (".github", "tools/bazel/ci") for path in (ROOT / folder).rglob("*")):
            if path.suffix in (".yml", ".yaml", ".sh"):
                commands = shell_commands(path.read_text(encoding="utf-8"))
            elif path.suffix == ".py" and not path.name.startswith("test_"):
                commands = python_commands(path.read_text(encoding="utf-8"))
            else:
                continue
            found += [f"{path.relative_to(ROOT)}: {command}" for command in commands]
        self.assertFalse(found, f"no time limit and no retry (rule WORKFLOW); {FIX}:\n" + "\n".join(found))

    def test_what_counts_as_a_network_command(self) -> None:
        for text, commands in (
            ("  git fetch origin main\n", ["git fetch origin main"]),
            ('  if ! git -C a -c b=c --no-pager push "$x"; then\n', ['git -C a -c b=c --no-pager push "$x"; then']),
            ("  git fetch \\\n    --quiet origin\n", ["git fetch --quiet origin"]),
            ("  timeout 60 git ls-remote origin\n", ["git ls-remote origin"]),
            ("  # git fetch would hang\n  git log origin/main\n  limited fetch\n", []),
            ("  python3 .github/scripts/git_remote.py fetch origin main\n", []),
            ("  git -C private fetch --quiet ../.private-baseline main\n", []),
        ):
            with self.subTest(text=text):
                self.assertEqual(shell_commands(text), commands)
        self.assertEqual(python_commands('run(["git", "fetch", "origin"])'), ["['git', 'fetch', 'origin']"])
        self.assertEqual(python_commands('run([*git, "push"])'), ["[*git, 'push']"])
        self.assertEqual(python_commands('events = ["push", "schedule"]\nrun(["git", "log"])'), [])


class GitRemoteTest(unittest.TestCase):
    """On a `git` that answers as the lines of ANSWERS say, one after the other."""

    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.folder = Path(temporary.name)
        (self.folder / "git").write_text(
            f'#!/bin/sh\necho "$*" >> {self.folder}/calls\nanswer=$(head -n 1 {self.folder}/answers)\n'
            f'sed -i.old 1d {self.folder}/answers\neval "$answer"\n'
        )
        (self.folder / "git").chmod(0o755)
        self.enterContext(patch.dict(os.environ, {"PATH": f"{self.folder}{os.pathsep}{os.environ['PATH']}"}))

    def answers(self, *lines: str) -> None:
        (self.folder / "calls").write_text("")
        (self.folder / "answers").write_text("".join(f"{line}\n" for line in lines))

    def ask(self, limit: float = 30) -> tuple[subprocess.CompletedProcess[str], int, list[float]]:
        waits: list[float] = []
        result = git_remote.run("fetch", "origin", limit=limit, wait=waits.append)
        calls = (self.folder / "calls").read_text().splitlines()
        self.assertEqual(set(calls), {"fetch origin"})
        return result, len(calls), waits

    def test_it_asks_again_after_a_failure_and_prints_only_the_last_answer(self) -> None:
        self.answers("echo half; echo 'error: 403' >&2; exit 128", "echo whole")
        result, calls, waits = self.ask()
        self.assertEqual((result.returncode, result.stdout, result.stderr, calls), (0, "whole\n", "", 2))
        self.assertEqual(len(waits), 1)
        self.assertTrue(10 <= waits[0] <= 20)

    def test_it_gives_up_after_the_third_attempt(self) -> None:
        self.answers(*["echo 'error: 403' >&2; exit 128"] * 4)
        result, calls, waits = self.ask()
        self.assertEqual((result.returncode, result.stderr, calls, len(waits)), (128, "error: 403\n", 3, 2))

    def test_a_ref_that_the_remote_does_not_have_is_an_answer(self) -> None:
        for words in ("fatal: couldn't find remote ref x", "fatal: remote error: upload-pack: not our ref 0123"):
            with self.subTest(words=words):
                self.answers(f'echo "{words}" >&2; exit 128', "exit 0")
                result, calls, _ = self.ask()
                self.assertEqual((result.returncode, calls), (128, 1))

    def test_a_silent_remote_is_asked_again(self) -> None:
        self.answers("exec sleep 60", "echo whole")
        begin = time.monotonic()
        result, calls, _ = self.ask(limit=0.5)
        self.assertEqual((result.returncode, result.stdout, calls), (0, "whole\n", 2))
        self.assertLess(time.monotonic() - begin, 30)

    def test_a_remote_that_stays_silent_fails_with_the_status_of_timeout(self) -> None:
        self.answers(*["exec sleep 60"] * 3)
        result, calls, _ = self.ask(limit=0.5)
        self.assertEqual((result.returncode, result.stderr, calls), (124, "no answer in 0.5 seconds\n", 3))

    def test_a_git_that_does_not_end_when_asked_is_killed(self) -> None:
        self.answers("trap '' TERM; while :; do sleep 0.1; done", "echo whole")
        with patch.object(git_remote, "GRACE", 0.5):
            result, calls, _ = self.ask(limit=0.5)
        self.assertEqual((result.returncode, result.stdout, calls), (0, "whole\n", 2))

    def test_the_command_line_runs_git_and_ends_as_it_does(self) -> None:
        self.answers("echo out; echo err >&2; exit 0")
        result = subprocess.run(
            [sys.executable, git_remote.__file__, "fetch", "origin"], capture_output=True, text=True, check=False
        )
        self.assertEqual((result.returncode, result.stdout, result.stderr), (0, "out\n", "err\n"))
        self.answers('echo "couldn\'t find remote ref" >&2; exit 128')
        ended = subprocess.run([sys.executable, git_remote.__file__, "fetch"], capture_output=True, check=False)
        self.assertEqual(ended.returncode, 128)


if __name__ == "__main__":
    unittest.main()
