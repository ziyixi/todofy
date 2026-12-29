"""A Git command that uses the network has a time limit, and retries where the step needs its answer (rule WORKFLOW).

git_remote.py gives it both: its own tests run it on a stand-in `git`. The rest looks for a network command beside it:
in the text of every workflow, composite action and shell script of .github, in its Python programs, and in those of
tools/bazel/ci that a workflow names. The private repository's own programs are not read here.
"""

import ast
import os
import re
import signal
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
# Of these only `git remote update` and `git submodule update` use it.
WITH_UPDATE = ("remote", "submodule")
WORDS = rf"(?:{'|'.join(NETWORK)}|(?:{'|'.join(WITH_UPDATE)})\s+update)"
VALUE = r"""(?:"[^"]*"|'[^']*'|[^\s"'])+"""
# An option of Git itself: `-C <folder>`, `-c <setting>`, `--no-pager`, `$options`, `"${options[@]}"`.
OPTION = rf"""(?:-[cC]\s+{VALUE}|--?[a-z]{VALUE}|"\$[^"]*"|\$\S+)"""
SHELL = re.compile(rf"(?<![\w.-])git(?:\s+{OPTION})*\s+{WORDS}(?![\w-])(?P<arguments>[^\n]*)")
# Python in a workflow's text: `["git", "-C", path, "fetch", …]`.
LISTED = re.compile(rf"""["']git["']\s*,[^\]\n]*?["'](?:{"|".join(NETWORK)})["'][^\]\n]*""")
# The command's repository lies on the runner's own disk: no network.
LOCAL = re.compile(r"(?:\s+-\S+)*\s+\.\.?/")
FIX = "write `python3 .github/scripts/git_remote.py <arguments>` (in Python: git_remote.run)"


def shell_commands(text: str) -> list[str]:
    """The network commands in shell text, without the comments."""
    lines = [line for line in text.replace("\\\n", " ").splitlines() if not line.lstrip().startswith("#")]
    found = [match[0] for line in lines for match in SHELL.finditer(line) if not LOCAL.match(match["arguments"])]
    found += [match[0] for line in lines for match in LISTED.finditer(line)]
    return [" ".join(command.split()) for command in found]


def is_git(node: ast.AST) -> bool:
    """`"git"`, or a name for it: `git`, `self.git`, `_git` and, in a list, `*git`."""
    if isinstance(node, ast.Starred):
        return is_git(node.value)
    name = node.value if isinstance(node, ast.Constant) else getattr(node, "attr", getattr(node, "id", None))
    return isinstance(name, str) and name.lstrip("_").lower() == "git"


def uses_network(arguments: list[ast.expr]) -> bool:
    """Whether what follows `git` names such a command: the first word that is no option nor an option's value."""
    words = [item.value if isinstance(item, ast.Constant) else None for item in arguments]
    while words and (words[0] is None or str(words[0]).startswith("-")):
        words = words[2 if words[0] in ("-c", "-C") else 1 :]
    return bool(words) and (words[0] in NETWORK or (words[0] in WITH_UPDATE and words[1:2] == ["update"]))


def python_commands(text: str) -> list[str]:
    """The network commands in a Python program: `["git", "fetch", …]`, a tuple of it, a call `git("fetch", …)` or
    `run("git", "fetch", …)`. A name with a star stands for the list or tuple that the program gives it."""
    nodes = list(ast.walk(ast.parse(text)))
    given: dict[str, list[ast.expr]] = {}
    for node in nodes:
        if isinstance(node, ast.Assign) and isinstance(node.value, ast.List | ast.Tuple):
            given.update({target.id: node.value.elts for target in node.targets if isinstance(target, ast.Name)})

    def spelled(items: list[ast.expr]) -> list[ast.expr]:
        words: list[ast.expr] = []
        for item in items:
            named = isinstance(item, ast.Starred) and isinstance(item.value, ast.Name) and given.get(item.value.id)
            words += named or [item]
        return words

    found = []
    for node in nodes:
        if isinstance(node, ast.List | ast.Tuple):
            commands = [spelled(node.elts)]
        elif isinstance(node, ast.Call):
            commands = [[node.func, *spelled(node.args)], spelled(node.args)]
        else:
            continue
        if any(command and is_git(command[0]) and uses_network(command[1:]) for command in commands):
            found.append(ast.unparse(node))
    return found


class EveryNetworkCommandTest(unittest.TestCase):
    def test_no_workflow_or_script_uses_the_network_without_a_limit(self) -> None:
        shell = {
            path: path.read_text(encoding="utf-8")
            for path in sorted((ROOT / ".github").rglob("*"))
            if path.suffix in (".yml", ".yaml", ".sh")
        }
        workflows = "\n".join(shell.values())
        programs = [path for path in sorted((ROOT / ".github").rglob("*.py")) if not path.name.startswith("test_")]
        named = [path for path in sorted((ROOT / "tools/bazel/ci").glob("*.py")) if path.name in workflows]
        self.assertIn("releases.py", [path.name for path in named])
        found = [f"{path.relative_to(ROOT)}: {command}" for path in shell for command in shell_commands(shell[path])]
        for path in [*programs, *named]:
            commands = python_commands(path.read_text(encoding="utf-8"))
            found += [f"{path.relative_to(ROOT)}: {command}" for command in commands]
        self.assertFalse(found, f"no time limit and no retry (rule WORKFLOW); {FIX}:\n" + "\n".join(found))

    def test_a_network_command_in_shell_is_found(self) -> None:
        for text in (
            "git fetch origin main",
            'if ! git -C a -c b=c --no-pager push "$x"; then',
            'git -c "http.extraheader=AUTHORIZATION: basic $T" fetch origin',
            """run: 'git -c "http.extraheader=AUTHORIZATION: basic $T" fetch origin'""",
            'run: "git fetch origin main"',
            "bash -c 'git fetch origin main'",
            'git "${options[@]}" fetch origin main',
            "git $options fetch origin main",
            "git -c http.extraheader='AUTHORIZATION: basic' ls-remote origin",
            "timeout 60 git ls-remote origin",
            "git clone https://example.invalid/a ./dest",
            "git fetch origin main > ../out.log",
            "git push origin x && ./deploy.sh",
            "git submodule update --init",
            'subprocess.run(["git", "fetch", "origin"], check=True)',
            "subprocess.run(['git', '-C', path, 'push'], check=True)",
        ):
            with self.subTest(text=text):
                self.assertEqual(len(shell_commands(f"  {text}\n")), 1)
        self.assertEqual(shell_commands("  git fetch \\\n    --quiet origin\n"), ["git fetch --quiet origin"])

    def test_other_shell_is_left_alone(self) -> None:
        for text in (
            "# git fetch would hang",
            "git log origin/main",
            "git fetch-pack",
            "git submodule status",
            "limited fetch origin",
            "python3 .github/scripts/git_remote.py fetch origin main",
            "git -C private -c protocol.file.allow=always fetch --quiet --no-tags ../.private-baseline main",
            'subprocess.run(["git", "log"]); events = ["push"]',
        ):
            with self.subTest(text=text):
                self.assertEqual(shell_commands(f"  {text}\n"), [])

    def test_a_network_command_in_python_is_found_and_nothing_else(self) -> None:
        for text, count in (
            ('run(["git", "fetch", "origin"])', 1),
            ('run([*git, "push"])', 1),
            ('run(["git", "-C", str(root), "-c", "a=b", "--no-pager", "clone", url])', 1),
            ('command = ("git", "pull")', 1),
            ('git("ls-remote", "origin")', 1),
            ('self._git("fetch")', 1),
            ('run(["git", "submodule", "update"])', 1),
            ('words = ("fetch", "origin")\nrun(["git", *words])', 1),
            ('GIT = ("git", "-C", folder)\nrun([*GIT, "push"])', 1),
            ('run([*GIT, "push"])', 1),
            ('run("git", "fetch", "origin")', 1),
            ('words = ("fetch", "origin")\nrun([sys.executable, git_remote, *words])', 0),
            ('git_remote.run("-C", str(root), "fetch", "origin")', 0),
            ('run(["git", "stash", "push"])', 0),
            ('run(["git", "remote", "get-url", "push"])', 0),
            ('run(["docker", "push", "git/x"])', 0),
            ('events = ["push", "schedule"]', 0),
        ):
            with self.subTest(text=text):
                self.assertEqual(len(python_commands(text)), count)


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

    def runs(self, name: str) -> bool:
        """Whether the process goes on whose number the stand-in wrote into this file."""
        number = (self.folder / name).read_text().strip()
        state = subprocess.run(["ps", "-o", "stat=", "-p", number], capture_output=True, text=True, check=False)
        return state.stdout.strip()[:1] not in ("", "Z")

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

    def test_a_silent_remote_is_asked_again_and_nothing_of_the_attempt_goes_on(self) -> None:
        # As Git does, it waits for a transport of its own, which holds the output open.
        self.answers(f"echo connecting >&2; sleep 60 & echo $! > {self.folder}/transport; wait", "echo whole")
        begin = time.monotonic()
        result, calls, _ = self.ask(limit=0.5)
        self.assertEqual((result.returncode, result.stdout, calls), (0, "whole\n", 2))
        self.assertLess(time.monotonic() - begin, git_remote.GRACE)
        self.assertFalse(self.runs("transport"))

    def test_a_remote_that_stays_silent_fails_with_the_status_of_timeout(self) -> None:
        self.answers(*["echo connecting >&2; exec sleep 60"] * 3)
        result, calls, _ = self.ask(limit=0.5)
        self.assertEqual((result.returncode, calls), (124, 3))
        self.assertEqual(result.stderr, "connecting\nno answer in 0.5 seconds\n")

    def test_an_interrupt_ends_git_too(self) -> None:
        started = self.folder / "started"
        self.answers(f"echo $$ > {started}; exec sleep 60")
        program = [sys.executable, git_remote.__file__, "fetch"]
        with subprocess.Popen(program, stderr=subprocess.DEVNULL) as process:
            begin = time.monotonic()
            while not (started.exists() and started.read_text()) and time.monotonic() - begin < 30:
                time.sleep(0.02)
            self.assertTrue(self.runs("started"))
            process.send_signal(signal.SIGINT)
        self.assertNotEqual(process.returncode, 0)
        self.assertFalse(self.runs("started"))

    def test_a_git_that_does_not_end_when_asked_is_killed(self) -> None:
        self.answers("trap '' TERM; while :; do sleep 0.1; done", "echo whole")
        with patch.object(git_remote, "GRACE", 0.5):
            result, calls, _ = self.ask(limit=0.5)
        self.assertEqual((result.returncode, result.stdout, calls), (0, "whole\n", 2))

    def test_the_command_line_runs_git_and_ends_as_it_does(self) -> None:
        def command(*arguments: str) -> subprocess.CompletedProcess[str]:
            program = [sys.executable, git_remote.__file__, *arguments]
            return subprocess.run(program, capture_output=True, text=True, check=False)

        self.answers("echo out; echo err >&2; exit 0")
        result = command("fetch", "--quiet", "origin", "--limit")
        self.assertEqual((result.returncode, result.stdout, result.stderr), (0, "out\n", "err\n"))
        self.assertEqual((self.folder / "calls").read_text(), "fetch --quiet origin --limit\n")
        self.answers('echo "couldn\'t find remote ref" >&2; exit 128')
        self.assertEqual(command("fetch").returncode, 128)
        self.answers("exit 0")
        self.assertEqual(command("-C", "private", "-c", "a=b", "--no-pager", "push", "x").returncode, 0)
        self.assertEqual((self.folder / "calls").read_text(), "-C private -c a=b --no-pager push x\n")
        # One attempt of its own length, for a step that can do without the answer.
        self.answers("exec sleep 60", "exit 0")
        result = command("--attempts", "1", "--limit", "0.5", "fetch", "origin")
        self.assertEqual((result.returncode, result.stderr), (124, "no answer in 0.5 seconds\n"))


if __name__ == "__main__":
    unittest.main()
