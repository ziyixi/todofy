"""merged.py against a synthetic origin and a CI-like clone with every origin/* branch fetched."""

import contextlib
import datetime as dt
import io
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import merged

TODAY = dt.date(2026, 12, 3)
# Synthetic only: the private application's name is built as in handoff_check.py, never spelled.
PRIVATE = "quan" + "t"
ENVIRONMENT = {
    "GIT_CONFIG_NOSYSTEM": "1",
    "GIT_CONFIG_GLOBAL": os.devnull,
    "GIT_AUTHOR_NAME": "Synthetic",
    "GIT_AUTHOR_EMAIL": "synthetic@example.org",
    "GIT_COMMITTER_NAME": "Synthetic",
    "GIT_COMMITTER_EMAIL": "synthetic@example.org",
}


def handoff(branch, status="in-progress", updated="2026-12-01", body="Nothing yet."):
    return f"# Synthetic work\n\nBranch: {branch}\nStatus: {status}\nUpdated: {updated}\n\n## Done\n\n{body}\n"


class Repository:
    def __init__(self, path: Path):
        self.path = path

    def git(self, *args: str) -> str:
        return subprocess.run(
            ["git", "-C", str(self.path), *args], capture_output=True, text=True, check=True
        ).stdout.strip()

    def write(self, path: str, text: str) -> None:
        target = self.path / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(text, encoding="utf-8")

    def commit(self, message: str, **files: str) -> str:
        for path, text in files.items():
            self.write(path.replace("__", "/"), text)
        self.git("add", "--all")
        self.git("commit", "--quiet", "--allow-empty", "-m", message)
        return self.git("rev-parse", "HEAD")


class Merged(unittest.TestCase):
    """Origin has main, the live branch claude/live, the merged branch claude/merged and claude/fresh at main."""

    def setUp(self):
        patcher = mock.patch.dict(os.environ, ENVIRONMENT)
        patcher.start()
        self.addCleanup(patcher.stop)
        os.environ.pop("GITHUB_ACTIONS", None)
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        base = Path(directory.name)
        subprocess.run(["git", "init", "--quiet", "--bare", "-b", "main", str(base / "origin.git")], check=True)
        seed = Repository(base / "seed")
        subprocess.run(["git", "init", "--quiet", "-b", "main", str(seed.path)], check=True)
        seed.git("remote", "add", "origin", str(base / "origin.git"))
        seed.commit("Baseline", **{"README.md": "synthetic\n", "handoff__BUILD.bazel": "# synthetic\n"})
        seed.git("push", "--quiet", "origin", "main")
        seed.git("checkout", "--quiet", "-b", "claude/merged")
        seed.commit("Merged work", **{"merged.txt": "done\n"})
        seed.git("push", "--quiet", "origin", "claude/merged")
        seed.git("checkout", "--quiet", "main")
        seed.git("merge", "--quiet", "--no-ff", "-m", "Merge claude/merged", "claude/merged")
        seed.commit(
            "Park the live branch's notes and an owner follow-up",
            **{
                "handoff__live-work.md": handoff("claude/live"),
                "handoff__owner-steps.md": handoff("none", status="follow-up"),
            },
        )
        seed.git("push", "--quiet", "origin", "main")
        seed.git("checkout", "--quiet", "-b", "claude/live")
        seed.commit("Live work", **{"handoff__live-work.md": handoff("claude/live", body="Half done.")})
        seed.git("push", "--quiet", "origin", "claude/live")
        seed.git("push", "--quiet", "origin", "main:claude/fresh")

        self.clone = Repository(base / "clone")
        subprocess.run(["git", "clone", "--quiet", str(base / "origin.git"), str(self.clone.path)], check=True)
        self.clone.git("checkout", "--quiet", "-b", "claude/current", "origin/main")
        self.base = self.clone.git("merge-base", "origin/main", "HEAD")

    def check(self, branch="claude/current", base=None):
        errors, warnings = merged.check(
            self.clone.path, branch=branch, base=self.base if base is None else base, today=TODAY
        )
        return [(message.path, message.text) for message in errors], [
            (message.path, message.text) for message in warnings
        ]

    def assertErrors(self, expected, branch="claude/current", base=None):
        errors, _ = self.check(branch=branch, base=base)
        self.assertEqual(len(errors), len(expected), errors)
        for (path, text), (expected_path, fragment) in zip(errors, expected, strict=True):
            self.assertEqual(path, expected_path)
            self.assertIn(fragment, text)

    def test_live_current_and_follow_up_files_pass(self):
        self.clone.commit("Start", **{"handoff__current-work.md": handoff("claude/current")})
        self.assertEqual(self.check(), ([], []))

    def test_a_deleted_branch_fails(self):
        self.clone.commit("Stale", **{"handoff__gone-work.md": handoff("claude/never-pushed")})
        self.assertErrors(
            [
                ("handoff/gone-work.md", "names branch claude/never-pushed, which is gone from origin"),
                ("handoff/gone-work.md", "changed on claude/current but names branch claude/never-pushed"),
            ]
        )
        # A file that reached main earlier fails on the first rule alone.
        self.clone.git("push", "--quiet", "origin", "HEAD:main")
        self.clone.git("fetch", "--quiet", "origin")
        self.assertErrors(
            [("handoff/gone-work.md", "names branch claude/never-pushed, which is gone from origin")],
            base=self.clone.git("rev-parse", "HEAD"),
        )

    def test_a_branch_merged_into_main_fails(self):
        self.clone.commit("Stale", **{"handoff__merged-work.md": handoff("none", status="follow-up")})
        self.clone.git("push", "--quiet", "origin", "HEAD:main")
        self.clone.git("fetch", "--quiet", "origin")
        self.clone.commit("Relabel", **{"handoff__merged-work.md": handoff("claude/merged")})
        self.assertErrors(
            [
                ("handoff/merged-work.md", "names branch claude/merged, which is already merged into origin/main"),
                ("handoff/merged-work.md", "changed on claude/current but names branch claude/merged"),
            ]
        )

    def test_a_branch_never_edits_a_live_branchs_file(self):
        self.clone.commit("Edit", **{"handoff__live-work.md": handoff("claude/live", body="Edited elsewhere.")})
        self.assertErrors([("handoff/live-work.md", "changed on claude/current but names branch claude/live")])

    def test_relabelling_a_live_branchs_file_fails(self):
        for branch in ("claude/current", "none"):
            with self.subTest(branch=branch):
                status = "follow-up" if branch == "none" else "in-progress"
                self.clone.commit("Take over", **{"handoff__live-work.md": handoff(branch, status=status)})
                self.assertErrors([("handoff/live-work.md", "belongs to the live branch claude/live")])

    def test_a_merged_branchs_file_may_become_a_follow_up(self):
        self.clone.commit("Stale", **{"handoff__merged-work.md": handoff("claude/merged")})
        self.clone.git("push", "--quiet", "origin", "HEAD:main")
        self.clone.git("fetch", "--quiet", "origin")
        self.base = self.clone.git("merge-base", "origin/main", "HEAD")
        self.assertErrors([("handoff/merged-work.md", "already merged into origin/main")])
        self.clone.commit("Keep the owner step", **{"handoff__merged-work.md": handoff("none", status="follow-up")})
        self.assertEqual(self.check(), ([], []))

    def test_follow_up_files_may_be_edited(self):
        self.clone.commit(
            "Owner did it", **{"handoff__owner-steps.md": handoff("none", status="follow-up", body="One left.")}
        )
        self.assertEqual(self.check(), ([], []))

    def test_any_file_may_be_deleted_or_archived(self):
        self.clone.git("mv", "handoff/live-work.md", "handoff-archive.md")
        self.clone.git("rm", "--quiet", "handoff/owner-steps.md")
        self.clone.commit("Archive")
        self.assertEqual(self.check(), ([], []))

    def test_an_empty_base_checks_only_the_branches(self):
        self.clone.commit("Edit", **{"handoff__live-work.md": handoff("claude/live", body="Edited elsewhere.")})
        self.assertEqual(self.check(base=""), ([], []))
        self.clone.commit("Stale", **{"handoff__gone-work.md": handoff("claude/never-pushed")})
        errors, _ = self.check(base="")
        self.assertEqual([path for path, _ in errors], ["handoff/gone-work.md"])

    def test_an_unknown_base_fails_closed(self):
        self.assertErrors([("BASE", "is not a commit")], base="0" * 40)

    def test_a_branch_still_equal_to_main(self):
        self.clone.git("checkout", "--quiet", "-b", "claude/fresh", "origin/claude/fresh")
        fresh = self.clone.git("rev-parse", "HEAD")
        self.assertEqual(fresh, self.clone.git("rev-parse", "origin/main"))
        self.assertEqual(self.check(branch="claude/fresh", base=fresh), ([], []))
        self.assertEqual(self.check(branch="refs/heads/claude/fresh", base=fresh), ([], []))
        self.clone.commit("Start", **{"handoff__fresh-work.md": handoff("claude/fresh")})
        self.assertEqual(self.check(branch="claude/fresh", base=fresh), ([], []))

    def test_stale_files_only_warn(self):
        self.clone.commit(
            "Old", **{"handoff__owner-steps.md": handoff("none", status="follow-up", updated="2026-11-18")}
        )
        errors, warnings = self.check()
        self.assertEqual(errors, [])
        self.assertEqual(
            warnings, [("handoff/owner-steps.md", "was last updated 15 days ago; refresh it or archive it")]
        )
        self.clone.commit(
            "Recent", **{"handoff__owner-steps.md": handoff("none", status="follow-up", updated="2026-11-19")}
        )
        self.assertEqual(self.check(), ([], []))

    def test_command_line_and_actions_annotations(self):
        self.clone.commit("Stale", **{"handoff__gone-work.md": handoff("claude/never-pushed", updated="2026-10-01")})
        arguments = [
            "--repo",
            str(self.clone.path),
            "--branch",
            "claude/current",
            "--base",
            self.base,
            "--today",
            "2026-12-03",
        ]
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            self.assertEqual(merged.main(arguments), 1)
        self.assertIn("error: handoff/gone-work.md:3: names branch claude/never-pushed", output.getvalue())
        self.assertIn("warning: handoff/gone-work.md:5: was last updated 63 days ago", output.getvalue())
        output = io.StringIO()
        with mock.patch.dict(os.environ, {"GITHUB_ACTIONS": "true"}), contextlib.redirect_stdout(output):
            self.assertEqual(merged.main(arguments), 1)
        self.assertIn("::error file=handoff/gone-work.md,line=3::names branch", output.getvalue())
        self.assertIn("::warning file=handoff/gone-work.md,line=5::was last updated", output.getvalue())
        self.clone.git("rm", "--quiet", "handoff/gone-work.md")
        self.clone.commit("Archive")
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(merged.main(arguments), 0)
            self.assertEqual(merged.main([*arguments[:-4], "--base", "", "--today", "2026-12-03"]), 0)

    def test_output_masks_the_private_name_and_escapes_annotations(self):
        # merged.py runs in the Changes job before //handoff:check can refuse such a name, so it masks it itself.
        name = f"handoff/{PRIVATE}-fix.md"
        self.clone.commit(
            "Badly named",
            **{
                name.replace("/", "__"): handoff(f"claude/{PRIVATE}-fix", updated="2026-10-01"),
                "handoff__odd,name.md": handoff("claude/gone"),
            },
        )
        self.clone.git("push", "--quiet", "origin", "HEAD:claude/listed")
        arguments = ["--repo", str(self.clone.path), "--branch", f"claude/{PRIVATE}-current", "--base", self.base]
        plain = io.StringIO()
        with contextlib.redirect_stdout(plain):
            self.assertEqual(merged.main([*arguments, "--today", "2026-12-03"]), 1)
        actions = io.StringIO()
        with mock.patch.dict(os.environ, {"GITHUB_ACTIONS": "true"}), contextlib.redirect_stdout(actions):
            self.assertEqual(merged.main([*arguments, "--today", "2026-12-03"]), 1)
        self.clone.git("fetch", "--quiet", "origin")
        listing = io.StringIO()
        with contextlib.redirect_stdout(listing):
            self.assertEqual(merged.main(["--repo", str(self.clone.path), "--list"]), 0)
        # A failing assertion prints its operands, so the term is checked first, with a fixed message.
        for label, output in (("plain", plain), ("actions", actions), ("listing", listing)):
            with self.subTest(output=label):
                self.assertFalse(PRIVATE in output.getvalue().lower(), "private term printed")
                self.assertIn("***-fix", output.getvalue())
        self.assertIn("error: handoff/***-fix.md:3: names branch claude/***-fix, which is gone", plain.getvalue())
        self.assertIn("::error file=handoff/***-fix.md,line=3::names branch claude/***-fix", actions.getvalue())
        self.assertIn("::warning file=handoff/***-fix.md,line=5::was last updated", actions.getvalue())
        self.assertIn("::error file=handoff/odd%2Cname.md,line=3::names branch claude/gone", actions.getvalue())

    def test_list_shows_main_and_what_each_branch_adds(self):
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            self.assertEqual(merged.main(["--repo", str(self.clone.path), "--list"]), 0)
        self.assertEqual(
            output.getvalue().splitlines(),
            [
                "ref\tfile\tBranch\tStatus\tUpdated",
                "origin/main\thandoff/live-work.md\tclaude/live\tin-progress\t2026-12-01",
                "origin/main\thandoff/owner-steps.md\tnone\tfollow-up\t2026-12-01",
                "origin/claude/live\thandoff/live-work.md\tclaude/live\tin-progress\t2026-12-01",
            ],
        )

    def test_list_without_handoff_files(self):
        self.clone.git("remote", "remove", "origin")
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            self.assertEqual(merged.main(["--repo", str(self.clone.path), "--list"]), 0)
        self.assertEqual(output.getvalue(), "No handoff files on origin/* branches.\n")


if __name__ == "__main__":
    unittest.main()
