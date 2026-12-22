"""The public name check, on synthetic parent and private repositories with a synthetic word list."""

from __future__ import annotations

import contextlib
import io
import json
import subprocess
import tempfile
import unittest
from pathlib import Path

import public_names

WORDS = {"version": 1, "words": ["widget", "side-panel", "fog"], "branches": ["fix/old-widget-layout"]}
NAMES = {"version": 1, "names": ["acmeapp", "night market"], "hosts": ["api.acme.example"]}


def run(root: Path, *args: str) -> str:
    return subprocess.run(["git", "-C", str(root), *args], capture_output=True, text=True, check=True).stdout.strip()


class PublicNamesTest(unittest.TestCase):
    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name) / "parent"
        self.private = self.root / "private"
        (self.private / "ci").mkdir(parents=True)
        for repository in (self.private, self.root):
            run(repository, "init", "-q", "-b", "main")
            run(repository, "config", "user.name", "Synthetic fixture")
            run(repository, "config", "user.email", "fixture@example.invalid")
            run(repository, "config", "commit.gpgsign", "false")
        self.lists(WORDS, NAMES)
        self.commit(self.private, "Synthetic private commit")
        self.base = self.commit(self.root, "Synthetic base")
        run(self.root, "update-ref", "refs/remotes/origin/main", "HEAD")

    def lists(self, words: object, names: object) -> None:
        (self.private / "ci/public-names.json").write_text(json.dumps(words))
        (self.private / "ci/handoff-deny.json").write_text(json.dumps(names))

    def commit(self, root: Path, title: str) -> str:
        run(root, "add", "--all")
        run(root, "commit", "--allow-empty", "-qm", title)
        return run(root, "rev-parse", "HEAD")

    def move_pin(self, title: str = "Synthetic pin") -> str:
        self.commit(self.private, "Synthetic private change")
        return self.commit(self.root, title)

    def main(self, *args: str, environment: dict[str, str] | None = None) -> tuple[int, list[str]]:
        output = io.StringIO()
        with contextlib.redirect_stdout(output), contextlib.redirect_stderr(output):
            code = public_names.main(list(args), root=self.root, environment=environment or {"GITHUB_ACTIONS": "true"})
        return code, output.getvalue().splitlines()

    def branch(self, name: str, *titles: str, base: str | None = None) -> tuple[int, list[str]]:
        listing = self.root.parent / "titles.txt"
        listing.write_text("".join(f"{title}\n" for title in titles))
        return self.main(
            "branch", "--branch", name, "--base", self.base if base is None else base, "--titles", str(listing)
        )

    def test_a_feature_word_fails_only_on_a_branch_that_moves_the_pin(self) -> None:
        self.assertEqual(self.branch("feat/widget-size"), (0, ["PUBLIC_NAMES_OK names=1 pin=same"]))
        self.move_pin()
        for name in ("feat/widget-size", "feat/Widgets", "side_panel", "fix/sidepanel", "feat/newWidgetSize"):
            with self.subTest(name=name):
                code, lines = self.branch(name)
                self.assertEqual((code, lines[0]), (1, "::error::PUBLIC_NAMES_PRIVATE_WORD where=branch"))
                self.assertIn("rule PUBLIC-NAMES", lines[1])
                self.assertEqual(len(lines), 2)
        for name in ("claude/project-thread-fogx1", "feat/widgetry", "chore/pin-update", "fix/panel-side"):
            with self.subTest(name=name):
                self.assertEqual(self.branch(name), (0, ["PUBLIC_NAMES_OK names=1 pin=moved"]))

    def test_an_application_name_always_fails(self) -> None:
        for name in ("fix/acmeapp-login", "night-market"):
            with self.subTest(name=name):
                self.assertEqual(self.branch(name)[0], 1)

    def test_titles_are_judged_too_and_no_word_is_printed(self) -> None:
        self.move_pin()
        code, lines = self.branch("claude/pin", "Update the private pin", "Clear the fog", "", "Fix AcmeApp")
        self.assertEqual(code, 1)
        self.assertEqual(lines[:2], ["::error::PUBLIC_NAMES_PRIVATE_WORD where=title"] * 2)
        self.assertNotRegex("\n".join(lines).lower(), "fog|acme")
        self.assertEqual(
            self.branch("claude/pin", "Update the private pin"), (0, ["PUBLIC_NAMES_OK names=2 pin=moved"])
        )

    def test_renovate_and_the_excused_branches_pass(self) -> None:
        self.move_pin()
        self.assertEqual(self.branch("renovate/widget-2.x", "Update widget")[0], 0)
        self.assertEqual(self.branch("fix/old-widget-layout", "Update the pin")[0], 0)
        self.assertEqual(self.branch("fix/old-widget-layout", "Fix the widget")[0], 1)

    def test_a_branch_without_a_base_counts_as_moving_the_pin(self) -> None:
        self.assertEqual(self.branch("feat/widget-size", base="")[0], 1)

    def test_main_lists_the_commits_whose_titles_name_a_feature(self) -> None:
        self.commit(self.root, "Rename a public widget")
        found = self.move_pin("Pin a clearer widget")
        self.move_pin("Pin a private component")
        run(self.root, "update-ref", "refs/remotes/origin/main", "HEAD")
        self.assertEqual(
            self.main("main", "--since", self.base), (1, [found[:12], "PUBLIC_NAMES_MAIN commits=3 findings=1"])
        )
        self.assertEqual(self.main("main", "--since", found), (0, ["PUBLIC_NAMES_MAIN commits=1 findings=0"]))

    def test_show_names_the_word_outside_actions_only(self) -> None:
        self.move_pin()
        arguments = ("branch", "--branch", "feat/widget", "--base", self.base, "--show")
        code, lines = self.main(*arguments, environment={"HOME": "/synthetic"})
        self.assertEqual((code, lines[0]), (1, "::error::PUBLIC_NAMES_PRIVATE_WORD where=branch word=widget"))
        self.assertEqual(self.main(*arguments), (2, ["::error::PUBLIC_NAMES_FAILED"]))

    def test_anything_unreadable_fails_with_the_fixed_code_alone(self) -> None:
        failed = (2, ["::error::PUBLIC_NAMES_FAILED"])
        self.assertEqual(self.branch("claude/pin", base="main"), failed)
        self.assertEqual(self.branch("claude/pin", base="0" * 40), failed)
        broken: list[tuple[object, object]] = [
            ({**WORDS, "version": 2}, NAMES),
            ({**WORDS, "extra": []}, NAMES),
            ({**WORDS, "words": []}, NAMES),
            ({**WORDS, "words": ["-"]}, NAMES),
            ({**WORDS, "branches": "fix/x"}, NAMES),
            ([], NAMES),
            (WORDS, {"version": 1}),
        ]
        for words, names in broken:
            with self.subTest(words=words, names=names):
                self.lists(words, names)
                self.assertEqual(self.branch("claude/pin"), failed)
        (self.private / "ci/public-names.json").unlink()
        self.assertEqual(self.branch("claude/pin"), failed)


if __name__ == "__main__":
    unittest.main()
