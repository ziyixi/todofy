"""Checks of .github/workflows/infra-auto-apply.yml and .github/scripts/infra_auto.py, the automatic apply of a plan
that removes nothing (infra/README.md "Apply"):
python3 -m unittest discover -s .github/scripts -p test_infra_auto_apply.py

The workflow holds a production token in a public repository and starts without a person, so its shape is pinned
here: a reconcile run on main only, the production environment without a deployment record, the infra-production
group, one apply with `--auto` and none of the dispatch's inputs, and a reconcile check only after an apply that
changed something. The selection's answers are tested with fake GitHub answers and a fake history; the plan gates of
`apply --auto` are tested in infra/tests. Standard library only.
"""

import contextlib
import io
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import infra_auto
import private_lane
import private_source

REPO = Path(__file__).absolute().parents[2]
sys.path.insert(0, str(REPO / "infra" / "scripts"))
import infra_state  # noqa: E402  (standard library only)

WORKFLOW = REPO / infra_auto.WORKFLOW
RECONCILE = REPO / ".github" / "workflows" / "personal-cloud-reconcile.yml"
REPOSITORY = "owner/repo"
RUN = "4242"
# main's linear history, oldest first; HEAD is the checkout.
ORDER = ["a" * 40, "b" * 40, "c" * 40, "d" * 40]
OLD, REVIEWED, GREEN, HEAD = ORDER
GREEN_PATH = f"/repos/{REPOSITORY}/actions/workflows/ci.yml/runs?branch=main&per_page={private_lane.GREEN_RUNS}"
APPLY_BASE = f"/repos/{REPOSITORY}/actions/workflows/infra-apply.yml/runs?branch=main"
# The plain listing (fresh) and the one filtered by status (lagging, reaches further back).
APPLY_PATH = f"{APPLY_BASE}&per_page={infra_auto.APPLY_RUNS}"
APPLY_GREEN_PATH = f"{APPLY_BASE}&status=success&per_page={infra_auto.APPLY_RUNS}"


def code(text: str) -> str:
    """The workflow without comment lines and trailing comments."""
    lines = [re.sub(r"\s+#.*$", "", line) for line in text.splitlines() if not line.lstrip().startswith("#")]
    return "\n".join(lines)


def job(text: str, name: str) -> str:
    return text.split(f"\n  {name}:\n", 1)[1].split("\n\n  ", 1)[0]


def ci_run(identifier: int, head: str, conclusion: str = "success", event: str = "push") -> dict:
    return {
        "id": identifier,
        "head_sha": head,
        "head_branch": "main",
        "event": event,
        "status": "completed",
        "conclusion": conclusion,
    }


def apply_run(
    identifier: int, head: str, event: str = "workflow_dispatch", status: str = "completed", conclusion: str = "success"
) -> dict:
    return {"id": identifier, "head_sha": head, "event": event, "status": status, "conclusion": conclusion}


class FakeApi:
    """GitHub's answers by path; a missing path is a refused read."""

    def __init__(
        self,
        *,
        compared: str = "success",
        result: str = "failure",
        event: str = "push",
        actor: str = "someone",
        ci: list | None = None,
        applies: list | None = None,
    ):
        self.answers: dict[str, object] = {
            f"/repos/{REPOSITORY}/actions/runs/{RUN}": {
                "path": ".github/workflows/personal-cloud-reconcile.yml",
                "event": event,
                "triggering_actor": {"login": actor},
            },
            f"/repos/{REPOSITORY}/actions/runs/{RUN}/jobs?per_page={infra_auto.JOBS_PER_PAGE}": {
                "jobs": [
                    {"name": "Select current main and requested operation", "conclusion": "success"},
                    {"name": infra_auto.INFRA_JOB, "conclusion": compared},
                    {"name": infra_auto.INFRA_RESULT, "conclusion": result},
                ]
            },
            GREEN_PATH: {"workflow_runs": [ci_run(9, HEAD, "failure"), ci_run(8, GREEN)] if ci is None else ci},
            APPLY_PATH: {"workflow_runs": [apply_run(7, REVIEWED)] if applies is None else applies},
            APPLY_GREEN_PATH: {"workflow_runs": []},
        }
        self.requests: list[str] = []

    def __call__(self, path: str) -> object:
        self.requests.append(path)
        if path not in self.answers:
            raise private_source.Refused(private_source.UNAVAILABLE)
        return self.answers[path]


class FakeGit(infra_auto.Git):
    def __init__(self, head: str = HEAD, without: frozenset[str] = frozenset()):
        super().__init__(".")
        self.head_sha, self.without = head, without

    def head(self) -> str:
        return self.head_sha

    def is_ancestor(self, older: str, newer: str) -> bool:
        return older in ORDER and newer in ORDER and ORDER.index(older) <= ORDER.index(newer)

    def has(self, commit: str, path: str) -> bool:
        return path == infra_auto.WORKFLOW and commit not in self.without


def environment(**changes: str) -> dict[str, str]:
    value = {
        "GITHUB_REPOSITORY": REPOSITORY,
        "GITHUB_SHA": HEAD,
        "GITHUB_REF": "refs/heads/main",
        "RECONCILE_RUN": RUN,
    }
    value.update(changes)
    return value


class Selection(unittest.TestCase):
    def select(self, api: FakeApi | None = None, git: FakeGit | None = None, **changes: str) -> dict[str, str]:
        return infra_auto.select(environment(**changes), api or FakeApi(), git or FakeGit())

    def test_drift_applies_mains_newest_green_commit(self):
        self.assertEqual(self.select(), {"proceed": "true", "reason": infra_auto.PROCEED, "source": GREEN})

    def test_no_drift_a_failed_comparison_or_a_missing_job_leaves_nothing_to_apply(self):
        for api in (FakeApi(result="success"), FakeApi(compared="failure"), FakeApi(result="skipped")):
            with self.subTest():
                self.assertEqual(self.select(api), {"proceed": "false", "reason": infra_auto.NO_DRIFT})
        api = FakeApi()
        api.answers[f"/repos/{REPOSITORY}/actions/runs/{RUN}/jobs?per_page={infra_auto.JOBS_PER_PAGE}"] = {"jobs": []}
        self.assertEqual(self.select(api)["reason"], infra_auto.NO_DRIFT)

    def test_the_check_after_its_own_apply_never_applies_again(self):
        api = FakeApi(event="workflow_dispatch", actor=infra_auto.SELF)
        self.assertEqual(self.select(api), {"proceed": "false", "reason": infra_auto.OWN_CHECK})
        # A person's dispatch, or the job token's actor on another event, is an ordinary reconcile run.
        self.assertEqual(self.select(FakeApi(event="workflow_dispatch"))["reason"], infra_auto.PROCEED)
        self.assertEqual(self.select(FakeApi(actor=infra_auto.SELF))["reason"], infra_auto.PROCEED)

    def test_no_green_commit_on_the_history_applies_nothing(self):
        api = FakeApi(ci=[ci_run(9, HEAD, "failure"), ci_run(8, GREEN, "cancelled")])
        self.assertEqual(self.select(api), {"proceed": "false", "reason": infra_auto.NOT_GREEN})

    def test_never_behind_the_newest_reviewed_apply(self):
        api = FakeApi(applies=[apply_run(9, HEAD)])
        self.assertEqual(self.select(api), {"proceed": "false", "reason": infra_auto.BEHIND})
        # Only a successful dispatched run is a reviewed apply; with none, any green commit may apply.
        for other in (
            apply_run(9, HEAD, event="workflow_run"),
            apply_run(9, HEAD, conclusion="failure"),
            apply_run(9, HEAD, status="in_progress", conclusion=""),
        ):
            with self.subTest(other=other):
                self.assertEqual(self.select(FakeApi(applies=[other]))["source"], GREEN)
        self.assertEqual(self.select(FakeApi(applies=[]))["source"], GREEN)

    def test_the_reviewed_apply_is_read_past_the_lagging_status_filter(self):
        # A dispatch that just succeeded is only in the plain listing; an older one only in the filtered listing. The
        # newer by run id counts, from either.
        api = FakeApi(applies=[apply_run(9, HEAD), apply_run(8, OLD, conclusion="failure")])
        api.answers[APPLY_GREEN_PATH] = {"workflow_runs": [apply_run(3, OLD)]}
        self.assertEqual(self.select(api), {"proceed": "false", "reason": infra_auto.BEHIND})
        api = FakeApi(applies=[apply_run(8, OLD, conclusion="failure")] * 3)
        api.answers[APPLY_GREEN_PATH] = {"workflow_runs": [apply_run(3, REVIEWED)]}
        self.assertEqual(self.select(api)["source"], GREEN)
        self.assertIn(APPLY_PATH, api.requests)
        self.assertIn(APPLY_GREEN_PATH, api.requests)

    def test_a_commit_without_this_workflow_is_too_old_to_apply_automatically(self):
        git = FakeGit(without=frozenset({GREEN}))
        self.assertEqual(self.select(git=git), {"proceed": "false", "reason": infra_auto.TOO_OLD})

    def test_inputs_and_checkout_are_checked_before_any_read(self):
        for changes in (
            {"GITHUB_REF": "refs/heads/other"},
            {"GITHUB_SHA": "not-a-sha"},
            {"GITHUB_REPOSITORY": "no slash"},
            {"RECONCILE_RUN": "0"},
            {"RECONCILE_RUN": ""},
        ):
            api = FakeApi()
            with self.subTest(changes=changes), self.assertRaisesRegex(infra_auto.Refused, infra_auto.INVALID):
                self.select(api, **changes)
            self.assertEqual(api.requests, [])
        with self.assertRaisesRegex(infra_auto.Refused, infra_auto.INVALID):
            self.select(git=FakeGit(head=GREEN))

    def test_a_failed_read_is_unavailable(self):
        api = FakeApi()
        del api.answers[f"/repos/{REPOSITORY}/actions/runs/{RUN}"]
        with self.assertRaisesRegex(infra_auto.Refused, infra_auto.UNAVAILABLE):
            self.select(api)
        api = FakeApi()
        api.answers[f"/repos/{REPOSITORY}/actions/runs/{RUN}"] = {"path": ".github/workflows/other.yml"}
        with self.assertRaisesRegex(infra_auto.Refused, infra_auto.UNAVAILABLE):
            self.select(api)

    def test_main_writes_the_outputs_and_prints_fixed_codes(self):
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "output"
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                code_ = infra_auto.main(["--github-output", str(output)], environment(), FakeApi(), FakeGit())
            self.assertEqual(code_, 0)
            self.assertEqual(output.read_text(), f"proceed=true\nreason={infra_auto.PROCEED}\nsource={GREEN}\n")
            self.assertEqual(out.getvalue(), f"INFRA_AUTO proceed=true reason={infra_auto.PROCEED} source={GREEN}\n")
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code_ = infra_auto.main([], environment(GITHUB_REF="refs/heads/x"), FakeApi(), FakeGit())
        self.assertEqual((code_, out.getvalue()), (1, f"INFRA_AUTO_ERROR {infra_auto.INVALID}\n"))

    def test_git_reads_whether_a_commit_has_the_workflow(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)

            def git(*arguments: str) -> str:
                return subprocess.run(
                    ["git", "-C", directory, "-c", "user.name=t", "-c", "user.email=t@example.invalid", *arguments],
                    capture_output=True,
                    text=True,
                    check=True,
                ).stdout.strip()

            git("init", "--quiet")
            (root / "a").write_text("a\n")
            git("add", "a")
            git("commit", "--quiet", "-m", "first")
            first = git("rev-parse", "HEAD")
            (root / infra_auto.WORKFLOW).parent.mkdir(parents=True)
            (root / infra_auto.WORKFLOW).write_text("name: x\n")
            git("add", ".")
            git("commit", "--quiet", "-m", "second")
            second = git("rev-parse", "HEAD")
            reader = infra_auto.Git(root)
            self.assertFalse(reader.has(first, infra_auto.WORKFLOW))
            self.assertTrue(reader.has(second, infra_auto.WORKFLOW))
            self.assertFalse(reader.has("f" * 40, infra_auto.WORKFLOW))


class Workflow(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.code = code(WORKFLOW.read_text())
        cls.apply = job(cls.code, "apply")
        cls.check = job(cls.code, "check")

    def test_a_completed_reconcile_run_on_main_only(self):
        on = self.code.split("\non:\n", 1)[1].split("\npermissions:", 1)[0]
        trigger = "  workflow_run:\n    workflows: [Personal cloud reconcile]\n"
        self.assertEqual(on, trigger + "    branches: [main]\n    types: [completed]\n")
        self.assertIn("github.ref == 'refs/heads/main'", self.apply)
        self.assertIn("github.event.workflow_run.head_branch == 'main'", self.apply)
        self.assertIn("github.event.workflow_run.head_repository.full_name == github.repository", self.apply)
        self.assertIn("github.event.workflow_run.conclusion == 'failure'", self.apply)
        self.assertNotIn("inputs.", self.code)
        self.assertNotIn("vars.", self.code)

    def test_the_script_recognises_this_workflow_by_its_name(self):
        self.assertEqual(re.findall(r"(?m)^name: (.+)$", self.code), [infra_state.AUTO_WORKFLOW])
        self.assertEqual(infra_state.AUTO_EVENT, "workflow_run")
        self.assertNotRegex(self.code, r"GITHUB_(REF|EVENT_NAME|WORKFLOW):")

    def test_production_without_a_deployment_in_the_shared_group(self):
        self.assertIn("    environment:\n      name: production\n      deployment: false\n", self.apply)
        self.assertIn("    concurrency:\n      group: infra-production\n      cancel-in-progress: false\n", self.apply)
        self.assertIn("    permissions:\n      contents: read\n      actions: read\n    outputs:", self.apply)
        self.assertEqual(self.code.split("\npermissions:\n", 1)[1].split("\n\n", 1)[0], "  contents: read")

    def test_one_automatic_apply_with_the_secrets_and_none_of_the_dispatchs_inputs(self):
        runs = re.findall(r"run: (.+)", self.apply)
        self.assertEqual(
            runs[:3],
            [
                'python3 .github/scripts/infra_auto.py --github-output "$GITHUB_OUTPUT"',
                'git checkout --quiet --detach "$SOURCE"',
                (
                    "python3 infra/scripts/infra_state.py apply --environment production --auto "
                    '--github-output "$GITHUB_OUTPUT"'
                ),
            ],
        )
        self.assertEqual(
            sorted(re.findall(r"secrets\.([A-Z0-9_]+)", self.code)),
            ["CF_API_TOKEN", "INFRA_STATE_PASSPHRASE", "INFRA_TFVARS"],
        )
        for name in infra_state.AUTO_INPUTS:
            with self.subTest(name=name):
                self.assertNotIn(name, self.code)
        self.assertEqual(self.apply.count("if: steps.select.outputs.proceed == 'true'"), 3)
        self.assertNotRegex(self.code, r"run: .*\$\{\{")
        self.assertIn("fetch-depth: 0", self.apply)
        self.assertIn("ref: ${{ github.sha }}", self.apply)

    def test_actions_are_pinned_and_match_the_reconciles_infra_job(self):
        infra_job = code(RECONCILE.read_text()).split("\n  infra:\n", 1)[1].split("\n  workers:\n", 1)[0]
        self.assertEqual(re.findall(r"uses: (\S+)", self.apply), re.findall(r"uses: (\S+)", infra_job))
        self.assertEqual(self.apply.count("persist-credentials: false"), 1)
        self.assertNotIn("uses:", self.check)

    def test_the_check_follows_only_an_apply_that_changed_something(self):
        self.assertIn("    needs: apply\n    if: needs.apply.outputs.state == 'applied'\n", self.check)
        self.assertIn("    permissions:\n      actions: write\n    steps:", self.check)
        self.assertNotIn("secrets.", self.check)
        self.assertEqual(
            re.findall(r"run: (.+)", self.check),
            ['gh workflow run personal-cloud-reconcile.yml --repo "$GITHUB_REPOSITORY" --ref main -f operation=check'],
        )
        self.assertIn("state: ${{ steps.apply.outputs.state }}", self.apply)


if __name__ == "__main__":
    unittest.main()
