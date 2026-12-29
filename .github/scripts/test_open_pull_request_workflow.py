"""The Open pull request workflow's steps against a stand-in for `gh`: what they ask GitHub for, and what is left when
GitHub refuses. Standard library and the locked PyYAML (workflow_sources.workflow_data) only."""

import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path

from workflow_sources import workflow_data

REPO = Path(__file__).absolute().parents[2]
WORKFLOW = REPO / ".github/workflows/open-pull-request.yml"
# Notes each call, answers a look at the replaced pull request, and opens none while the file `refuse` is there.
GH = """#!/usr/bin/env python3
import json, os, sys
from pathlib import Path
here = Path(os.environ["FAKE"])
args = sys.argv[1:]
given = sys.stdin.read() if "--input" in args else ""
with (here / "calls").open("a") as calls:
    calls.write(json.dumps([args, given]) + "\\n")
if "-X" not in args:
    print(os.environ["REPLACED"])
elif args[1:4] == ["-X", "POST", "repos/o/r/pulls"]:
    if (here / "refuse").exists():
        sys.exit(1)
    print("https://example.com/pull/8")
"""


class OpenPullRequestWorkflow(unittest.TestCase):
    def setUp(self) -> None:
        self.jobs = workflow_data(WORKFLOW)["jobs"]
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.here = Path(folder.name)
        (self.here / "gh").write_text(GH)
        (self.here / "gh").chmod(0o755)

    def run_job(self, job: str, **values: str) -> tuple[int, list[tuple[list[str], str]]]:
        (step,) = self.jobs[job]["steps"]
        text = {"BRANCH": "codex/some-work", "TITLE": "Say `it`", "BODY": 'Why.\n\n$(more) "x"', "DRAFT": "true"}
        self.assertEqual({"GH_TOKEN", "REPLACES", *text}, set(step["env"]))
        environment = {
            "PATH": f"{self.here}{os.pathsep}{os.environ['PATH']}",
            "FAKE": str(self.here),
            "REPLACED": "open codex/some-work",
            "GITHUB_REPOSITORY": "o/r",
            "GITHUB_REPOSITORY_OWNER": "o",
            "REPLACES": "",
            **text,
            **values,
        }
        command = ["bash", "--noprofile", "--norc", "-eo", "pipefail", "-c", step["run"]]
        status = subprocess.run(command, env=environment, capture_output=True, check=False).returncode
        calls = self.here / "calls"
        return status, [tuple(json.loads(line)) for line in calls.read_text().splitlines()]

    def changes(self, calls: list[tuple[list[str], str]]) -> list[str]:
        """The calls that change something, as `<method> <path>` with the state they set."""
        return [
            " ".join([args[2], args[3], *(arg for arg in args if arg.startswith("state="))])
            for args, _ in calls
            if "-X" in args
        ]

    def test_a_dispatch_opens_the_pull_request_with_the_text_as_it_is(self) -> None:
        status, ((args, _),) = self.run_job("open")
        self.assertEqual((status, args[3]), (0, "repos/o/r/pulls"))
        for field in (
            "base=main",
            "head=o:codex/some-work",
            "title=Say `it`",
            'body=Why.\n\n$(more) "x"',
            "draft=true",
        ):
            self.assertIn(field, args)

    def test_the_owners_pull_request_is_handed_to_the_dispatch_on_main(self) -> None:
        status, ((args, given),) = self.run_job("hand-over", REPLACES="7")
        self.assertEqual((status, args[3]), (0, "repos/o/r/actions/workflows/open-pull-request.yml/dispatches"))
        inputs = {"branch": "codex/some-work", "title": "Say `it`", "body": 'Why.\n\n$(more) "x"', "draft": "true"}
        self.assertEqual(json.loads(given), {"ref": "main", "inputs": {**inputs, "replaces": "7"}})
        self.assertEqual({*inputs, "replaces"}, set(workflow_data(WORKFLOW)["on"]["workflow_dispatch"]["inputs"]))

    def test_the_replaced_one_closes_first_and_names_the_new_one(self) -> None:
        status, calls = self.run_job("open", REPLACES="7")
        self.assertEqual(status, 0)
        self.assertEqual(
            self.changes(calls),
            ["PATCH repos/o/r/pulls/7 state=closed", "POST repos/o/r/pulls", "POST repos/o/r/issues/7/comments"],
        )
        self.assertIn("Go on in https://example.com/pull/8: ", " ".join(calls[-1][0]))

    def test_the_replaced_one_opens_again_when_github_refuses_the_new_one(self) -> None:
        (self.here / "refuse").touch()
        status, calls = self.run_job("open", REPLACES="7")
        self.assertEqual(status, 1)
        self.assertEqual(
            self.changes(calls),
            ["PATCH repos/o/r/pulls/7 state=closed", "POST repos/o/r/pulls", "PATCH repos/o/r/pulls/7 state=open"],
        )

    def test_one_that_merged_meanwhile_or_is_another_branchs_is_left_alone(self) -> None:
        for replaced in ("closed codex/some-work", "open codex/other-work"):
            with self.subTest(replaced=replaced):
                status, calls = self.run_job("open", REPLACES="7", REPLACED=replaced)
                self.assertEqual((status, self.changes(calls)), (0, []))

    def test_only_a_dispatch_on_main_gets_the_token(self) -> None:
        self.assertEqual(
            self.jobs["open"]["if"], "github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main'"
        )
        self.assertEqual(self.jobs["hand-over"]["permissions"], {"actions": "write"})
        self.assertNotIn("secrets.", json.dumps(self.jobs["hand-over"]))
        for condition in ("user.login == github.repository_owner", "head.repo.full_name == github.repository"):
            self.assertIn(condition, self.jobs["hand-over"]["if"])


if __name__ == "__main__":
    unittest.main()
