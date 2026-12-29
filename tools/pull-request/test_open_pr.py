"""open_pr.py against a synthetic GitHub: a stand-in for the `gh` command, no network."""

import json
import subprocess
import unittest
from unittest import mock

import open_pr

PULL = {"number": 7, "user": {"login": "robot"}, "html_url": "https://example.com/pull/7"}
DONE = "PULL_REQUEST_OPEN number=7 author=robot https://example.com/pull/7"
OWNERS = {"number": 5, "user": {"login": open_pr.OWNER}, "html_url": "https://example.com/pull/5"}


class FakeGithub:
    """Answers `gh api` calls; the pull request appears after `delay` looks that follow the dispatch."""

    def __init__(self, delay: int = 1, *, before: dict | None = None, pushed: bool = True) -> None:
        self.delay = delay
        self.before = before
        self.pushed = pushed
        self.looks: list[str] = []
        self.dispatched: list[dict] = []

    def run(self, command: list[str], **options: object) -> subprocess.CompletedProcess[str]:
        path = command[2]
        if "/branches/" in path and not self.pushed:
            return subprocess.CompletedProcess(command, 1, "", "gh: Branch not found (HTTP 404)")
        if path.endswith("/dispatches"):
            self.dispatched.append(json.loads(str(options["input"])))
            return subprocess.CompletedProcess(command, 0, "", "")
        if "/pulls?" in path:
            self.looks.append(path)
            if self.dispatched:
                self.delay -= 1
            there = PULL if self.dispatched and self.delay <= 0 else self.before
            return subprocess.CompletedProcess(command, 0, json.dumps([there] if there else []), "")
        return subprocess.CompletedProcess(command, 0, "{}", "")


class OpenPullRequest(unittest.TestCase):
    def call(self, github: FakeGithub, body: str = "Why.\n\nMore.", *, draft: bool = False) -> tuple[int, str]:
        with mock.patch.object(open_pr.subprocess, "run", github.run), mock.patch.object(open_pr.sys, "stderr"):
            return open_pr.run("claude/some-work", "Say it", body, draft=draft, sleep=lambda _: None)

    def test_it_starts_the_workflow_on_main_and_waits_for_the_pull_request(self) -> None:
        github = FakeGithub(delay=3)
        self.assertEqual(self.call(github, draft=True), (0, DONE))
        inputs = {"branch": "claude/some-work", "title": "Say it", "body": "Why.\n\nMore.", "draft": "true"}
        self.assertEqual(github.dispatched, [{"ref": "main", "inputs": inputs}])
        self.assertIn("head=ziyixi%3Aclaude%2Fsome-work", github.looks[0])

    def test_an_open_pull_request_is_not_asked_for_again(self) -> None:
        github = FakeGithub(before=PULL)
        self.assertEqual(self.call(github), (0, DONE))
        self.assertEqual(github.dispatched, [])

    def test_one_the_owners_sign_in_opened_is_replaced_and_the_new_number_printed(self) -> None:
        github = FakeGithub(delay=3, before=OWNERS)
        self.assertEqual(self.call(github), (0, DONE))
        self.assertEqual(
            github.dispatched, [{"ref": "main", "inputs": {"branch": "claude/some-work", "replaces": "5"}}]
        )

    def test_a_pull_request_that_does_not_come_is_reported_with_the_workflows_runs(self) -> None:
        status, line = self.call(FakeGithub(delay=10_000))
        self.assertEqual(status, 1)
        self.assertRegex(line, r"^PULL_REQUEST_WAITING branch=claude/some-work https://.*/open-pull-request\.yml$")

    def test_what_cannot_be_opened_is_refused_before_the_workflow_starts(self) -> None:
        for code, github, body in (
            ("NOT_PUSHED", FakeGithub(pushed=False), "x"),
            ("BODY_TOO_LONG", FakeGithub(), "x" * open_pr.MAX_INPUTS),
        ):
            with self.subTest(code=code), self.assertRaisesRegex(open_pr.OpenError, f"^{code}$"):
                self.call(github, body)
            self.assertEqual(github.dispatched, [])


if __name__ == "__main__":
    unittest.main()
