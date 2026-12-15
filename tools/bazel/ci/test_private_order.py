"""The Private order run's decision and order tree, on synthetic parent and private repositories."""

from __future__ import annotations

import contextlib
import io
import subprocess
import tempfile
import unittest
from pathlib import Path

import private_order

BRANCH = {"GITHUB_EVENT_NAME": "push", "GITHUB_REF": "refs/heads/claude/synthetic"}


def run(root: Path, *args: str) -> str:
    return subprocess.run(["git", "-C", str(root), *args], capture_output=True, text=True, check=True).stdout.strip()


class PrivateOrderTest(unittest.TestCase):
    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.scratch = Path(temporary.name)
        self.root = self.scratch / "parent"
        self.private = self.root / "private"
        self.private.mkdir(parents=True)
        for repository in (self.private, self.root):
            run(repository, "init", "-q", "-b", "main")
            run(repository, "config", "user.name", "Synthetic fixture")
            run(repository, "config", "user.email", "fixture@example.invalid")
            run(repository, "config", "commit.gpgsign", "false")
        self.write(self.private, "source.txt", "synthetic private source\n")
        self.first_pin = self.commit(self.private)
        self.write(self.root, "shared.txt", "synthetic public file\n")
        self.write(self.root, "handoff/synthetic.md", "synthetic handoff\n")
        self.base = self.commit(self.root)

    def write(self, root: Path, name: str, text: str) -> None:
        path = root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)

    def commit(self, root: Path) -> str:
        run(root, "add", "--all")
        run(root, "commit", "-qm", "Synthetic fixture")
        return run(root, "rev-parse", "HEAD")

    def main(self, *args: str, environment: dict[str, str] | None = None) -> tuple[int, str, str]:
        github_output = self.scratch / "github-output"
        github_output.write_text("")
        stdout = io.StringIO()
        argv = [*args, "--github-output", str(github_output), "--root", str(self.root)]
        with contextlib.redirect_stdout(stdout):
            status = private_order.main(argv, BRANCH if environment is None else environment)
        return status, stdout.getvalue(), github_output.read_text()

    def move_pin(self) -> str:
        self.write(self.private, "source.txt", "the branch's private half\n")
        return self.commit(self.private)

    def test_required_only_for_a_branch_that_moves_the_pin_and_changes_a_public_file(self) -> None:
        def decide(environment: dict[str, str] | None = None, base: str | None = None) -> tuple[int, str, str]:
            return self.main("required", "--base", self.base if base is None else base, environment=environment)

        self.assertEqual(decide(), (0, "PRIVATE_ORDER required=false reason=same_pin\n", "order=false\n"))
        self.move_pin()
        self.write(self.root, "handoff/synthetic.md", "the branch's handoff\n")
        self.write(self.root, "docs/history/handoff/2026-12-15-synthetic.md", "an archive\n")
        self.commit(self.root)
        self.assertEqual(decide(), (0, "PRIVATE_ORDER required=false reason=no_public_change\n", "order=false\n"))
        self.write(self.root, "shared.txt", "the branch's public half\n")
        self.commit(self.root)
        self.assertEqual(decide(), (0, "PRIVATE_ORDER required=true reason=required\n", "order=true\n"))
        for environment, reason in (
            ({"GITHUB_EVENT_NAME": "push", "GITHUB_REF": "refs/heads/main"}, "not_branch"),
            ({"GITHUB_EVENT_NAME": "workflow_dispatch", "GITHUB_REF": "refs/heads/claude/x"}, "not_branch"),
            ({"GITHUB_EVENT_NAME": "push", "GITHUB_REF": "refs/tags/v1"}, "not_branch"),
            ({}, "not_branch"),
        ):
            with self.subTest(environment=environment):
                expected = (0, f"PRIVATE_ORDER required=false reason={reason}\n", "order=false\n")
                self.assertEqual(decide(environment), expected)
        self.assertEqual(decide(base=""), (0, "PRIVATE_ORDER required=false reason=no_base\n", "order=false\n"))

    def test_a_base_without_a_pin_or_a_branch_without_one_needs_no_order_run(self) -> None:
        self.move_pin()
        self.write(self.root, "shared.txt", "the branch's public half\n")
        run(self.root, "add", "shared.txt")
        run(self.root, "rm", "-q", "--cached", "private")
        run(self.root, "commit", "-qm", "Synthetic fixture without a pin")
        branch = run(self.root, "rev-parse", "HEAD")
        status = self.main("required", "--base", self.base)
        self.assertEqual(status, (0, "PRIVATE_ORDER required=false reason=no_pin\n", "order=false\n"))
        self.commit(self.root)
        status = self.main("required", "--base", branch)
        self.assertEqual(status, (0, "PRIVATE_ORDER required=false reason=no_base_pin\n", "order=false\n"))

    def test_the_order_tree_is_the_base_with_the_branch_pin(self) -> None:
        pinned = self.move_pin()
        self.write(self.root, "shared.txt", "the branch's public half\n")
        self.write(self.root, "added.txt", "a file only the branch has\n")
        run(self.root, "rm", "-q", "handoff/synthetic.md")
        branch = self.commit(self.root)
        (self.root / "untracked.txt").write_text("kept as it is\n")
        status, stdout, github_output = self.main("tree", "--base", self.base)
        self.assertEqual(status, 0, stdout)
        self.assertEqual(stdout, f"PRIVATE_ORDER_TREE base={self.base} head={branch}\n")
        self.assertEqual(github_output, f"head={branch}\n")
        self.assertEqual(run(self.root, "rev-parse", "HEAD:private"), pinned)
        self.assertEqual(run(self.root, "rev-parse", "HEAD^"), self.base)
        self.assertEqual(run(self.root, "rev-parse", "--abbrev-ref", "HEAD"), "HEAD")
        self.assertEqual((self.root / "shared.txt").read_text(), "synthetic public file\n")
        self.assertEqual((self.root / "handoff/synthetic.md").read_text(), "synthetic handoff\n")
        self.assertFalse((self.root / "added.txt").exists())
        self.assertTrue((self.root / "untracked.txt").exists())
        self.assertEqual((self.private / "source.txt").read_text(), "the branch's private half\n")
        self.assertEqual(run(self.root, "status", "--porcelain", "--untracked-files=no"), "")
        # The same inputs make the same commit.
        order = run(self.root, "rev-parse", "HEAD")
        run(self.root, "checkout", "-q", "main")
        self.assertEqual(self.main("tree", "--base", self.base)[0], 0)
        self.assertEqual(run(self.root, "rev-parse", "HEAD"), order)

    def test_the_order_tree_refuses_a_changed_tree_or_input_with_a_fixed_code(self) -> None:
        self.move_pin()
        self.write(self.root, "shared.txt", "the branch's public half\n")
        branch = self.commit(self.root)
        self.write(self.root, "shared.txt", "an uncommitted change\n")
        self.assertEqual(self.main("tree", "--base", self.base), (2, private_order.TREE_FAILED + "\n", ""))
        run(self.root, "checkout", "-q", "--", "shared.txt")
        for base in ("", "HEAD", "F" * 40):
            with self.subTest(base=base):
                self.assertEqual(self.main("tree", "--base", base), (2, private_order.INVALID + "\n", ""))
        self.assertEqual(self.main("tree", "--base", "a" * 40), (2, private_order.TREE_FAILED + "\n", ""))
        self.assertEqual(self.main("required", "--base", "main"), (2, private_order.INVALID + "\n", ""))
        self.assertEqual(self.main("other", "--base", self.base), (2, private_order.INVALID + "\n", ""))
        self.assertEqual(run(self.root, "rev-parse", "HEAD"), branch)


if __name__ == "__main__":
    unittest.main()
