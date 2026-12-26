"""merge_ready.py on a synthetic repository: a branch whose head passed CI while main moved on."""

import contextlib
import io
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import merge_ready

ENVIRONMENT = {
    "GIT_CONFIG_NOSYSTEM": "1",
    "GIT_CONFIG_GLOBAL": os.devnull,
    "GIT_AUTHOR_NAME": "Synthetic",
    "GIT_AUTHOR_EMAIL": "synthetic@example.org",
    "GIT_COMMITTER_NAME": "Synthetic",
    "GIT_COMMITTER_EMAIL": "synthetic@example.org",
}


class MergeReady(unittest.TestCase):
    """main starts with a document and a registry; claude/work branches from it, then main moves on."""

    def setUp(self):
        patcher = mock.patch.dict(os.environ, ENVIRONMENT)
        patcher.start()
        self.addCleanup(patcher.stop)
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name)
        self.git("init", "--quiet", "--initial-branch=main")
        self.base = self.commit("Start", {"docs/guide.md": "one\ntwo\nthree\n", "rules.toml": "a = 1\n"})
        self.git("checkout", "--quiet", "-b", "claude/work")

    def git(self, *args: str) -> str:
        return subprocess.run(
            ["git", "-C", str(self.path), *args], capture_output=True, text=True, check=True
        ).stdout.strip()

    def commit(self, message: str, files: dict[str, str], removed: tuple[str, ...] = ()) -> str:
        for name, text in files.items():
            target = self.path / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(text, encoding="utf-8")
        for name in removed:
            (self.path / name).unlink()
        self.git("add", "--all")
        self.git("commit", "--quiet", "-m", message)
        return self.git("rev-parse", "HEAD")

    def on(self, branch: str) -> None:
        self.git("checkout", "--quiet", branch)

    def run_tool(self, *args: str) -> tuple[int, str, str]:
        stdout, stderr = io.StringIO(), io.StringIO()
        previous = Path.cwd()
        os.chdir(self.path)
        try:
            with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
                status = merge_ready.main(list(args))
        finally:
            os.chdir(previous)
        return status, stdout.getvalue(), stderr.getvalue()

    def test_stale_tracking_tip_and_explicit_stale_base_cannot_pass(self):
        head = self.commit("Work", {"app/a.py": "x = 1\n"})
        self.git("remote", "add", "origin", str(self.path))
        self.git("fetch", "--quiet", "origin", "main")
        self.assertEqual(self.run_tool(head)[0], 0)
        self.on("main")
        self.commit("Same file", {"app/a.py": "other = 2\n"})
        for args in ((), ("--main", self.base)):
            self.assertEqual(self.run_tool(head, *args), (2, "", "MERGE_READY_ERROR MAIN_STALE\n"))
        self.git("fetch", "--quiet", "origin", "main")
        self.assertEqual(self.run_tool(head)[0], 1)

    def test_unreachable_origin_fails_even_with_a_local_tracking_tip(self):
        head = self.commit("Work", {"app/a.py": "x = 1\n"})
        self.git("update-ref", "refs/remotes/origin/main", self.base)
        self.git("remote", "add", "origin", str(self.path / "unavailable.git"))
        for args in ((), ("--main", "main")):
            self.assertEqual(self.run_tool(head, *args), (2, "", "MERGE_READY_ERROR MAIN_UNAVAILABLE\n"))

    def test_a_branch_that_already_has_main_is_ready(self):
        head = self.commit("Work", {"app/a.py": "x = 1\n"})
        status, out, _ = self.run_tool(head, "--main", "main")
        self.assertEqual(status, 0)
        self.assertEqual(out, f"MERGE_READY reason=UP_TO_DATE head={head} main={self.base}\n")

    def test_different_files_merge_now(self):
        head = self.commit("Work", {"app/a.py": "x = 1\n", "handoff/work.md": "Branch: claude/work\n"})
        self.on("main")
        self.commit("Other work", {"app/b.py": "y = 2\n", "handoff/other.md": "Branch: claude/other\n"})
        tip = self.commit("More work", {"docs/other.md": "text\n"})
        status, out, _ = self.run_tool(head, "--main", "main")
        self.assertEqual(status, 0)
        self.assertEqual(out, f"MERGE_READY reason=NO_SHARED_FILES head={head} main={tip} main_commits=2\n")

    def test_a_file_both_sides_changed_takes_main_first_even_without_a_conflict(self):
        head = self.commit("Work", {"docs/guide.md": "one\ntwo\nthree\nfour\n", "rules.toml": "a = 1\nb = 2\n"})
        self.on("main")
        tip = self.commit("Other work", {"docs/guide.md": "zero\none\ntwo\nthree\n", "app/b.py": "y = 2\n"})
        status, out, _ = self.run_tool(head, "--main", "main")
        self.assertEqual(status, 1)
        self.assertEqual(
            out.splitlines(),
            [
                f"MERGE_MAIN_FIRST reason=SHARED_FILES head={head} main={tip} main_commits=1 files=1",
                "  docs/guide.md",
            ],
        )

    def test_a_conflict_takes_main_first(self):
        head = self.commit("Work", {"rules.toml": "a = 2\n"})
        self.on("main")
        tip = self.commit("Other work", {"rules.toml": "a = 3\n"})
        status, out, _ = self.run_tool(head, "--main", "main")
        self.assertEqual(status, 1)
        self.assertEqual(out, f"MERGE_MAIN_FIRST reason=CONFLICT head={head} main={tip} main_commits=1\n")

    def test_a_rename_counts_its_old_and_new_path(self):
        head = self.commit("Move", {"docs/moved.md": "one\ntwo\nthree\n"}, removed=("docs/guide.md",))
        self.on("main")
        self.commit("Unrelated", {"app/b.py": "y = 2\n"})
        # Git carries this edit over to the new path without a conflict.
        tip = self.commit("Edit the old path", {"docs/guide.md": "one\ntwo\nthree\nfour\n"})
        status, out, _ = self.run_tool(head, "--main", "main")
        self.assertEqual(status, 1)
        self.assertIn(f"MERGE_MAIN_FIRST reason=SHARED_FILES head={head} main={tip} main_commits=2 files=1", out)
        self.assertIn("  docs/guide.md\n", out)

    def test_merging_main_in_once_makes_the_next_move_independent(self):
        self.commit("Work", {"docs/guide.md": "one\ntwo\nthree\nfour\n"})
        self.on("main")
        self.commit("Other work", {"docs/guide.md": "zero\none\ntwo\nthree\n"})
        self.on("claude/work")
        self.git("merge", "--quiet", "--no-edit", "main")
        head = self.git("rev-parse", "HEAD")
        self.on("main")
        tip = self.commit("Later work", {"app/c.py": "z = 3\n"})
        status, out, _ = self.run_tool(head, "--main", "main")
        self.assertEqual(status, 0)
        self.assertEqual(out, f"MERGE_READY reason=NO_SHARED_FILES head={head} main={tip} main_commits=1\n")

    def test_the_shared_list_is_bounded(self):
        many = {f"docs/page{number:02d}.md": "a\n" for number in range(25)}
        self.on("main")
        self.commit("Pages", many)
        self.on("claude/work")
        self.git("merge", "--quiet", "--no-edit", "main")
        head = self.commit("Edit every page", {name: "a\nb\n" for name in many})
        self.on("main")
        self.commit("Edit every page too", {name: "z\na\n" for name in many})
        status, out, _ = self.run_tool(head, "--main", "main")
        self.assertEqual(status, 1)
        lines = out.splitlines()
        self.assertIn("files=25", lines[0])
        self.assertEqual(len(lines), 1 + merge_ready.MAX_LISTED)

    def test_a_head_already_on_main_has_nothing_to_merge(self):
        head = self.commit("Work", {"app/a.py": "x = 1\n"})
        self.on("main")
        self.git("merge", "--quiet", "--no-ff", "--no-edit", "claude/work")
        tip = self.git("rev-parse", "HEAD")
        status, out, _ = self.run_tool(head, "--main", "main")
        self.assertEqual(status, 1)
        self.assertEqual(out, f"MERGE_MAIN_FIRST reason=ALREADY_ON_MAIN head={head} main={tip}\n")

    def test_an_unknown_revision_is_a_usage_error(self):
        status, out, err = self.run_tool("no-such-branch", "--main", "main")
        self.assertEqual((status, out), (2, ""))
        self.assertEqual(err, "MERGE_READY_ERROR UNKNOWN_REVISION\n")

    def test_missing_arguments_are_a_usage_error(self):
        with contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(merge_ready.main([]), 2)


if __name__ == "__main__":
    unittest.main()
