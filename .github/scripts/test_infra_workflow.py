"""Checks of .github/workflows/infra-apply.yml, the apply of infra/ (infra/README.md "Apply"): python3 -m unittest
discover -s .github/scripts

A manual dispatch only, main only in the production environment and the infra-production concurrency group, one step
that runs `infra_state.py apply` (its backup, gates and saved-plan apply are tested in infra/tests), the dispatch inputs
through the environment only. The drift report is the infra job of personal-cloud-reconcile.yml
(test_reconcile_workflow.py) and the automatic apply of a plan that removes nothing is the infra-deploy job of
deploy.yml, which starts without a person (class Automatic); no other workflow runs the state driver. Both applies hold
a production token in a public repository, so their shape is pinned here. The workflows are read as text (no YAML
library on the runner's python3).
Standard library only, Python 3.9+.
"""

import re
import sys
import unittest
from pathlib import Path

REPO = Path(__file__).absolute().parents[2]
sys.path.insert(0, str(REPO / "infra" / "scripts"))
import infra_state  # noqa: E402  (standard library only)
import platform_export  # noqa: E402

WORKFLOWS = REPO / ".github" / "workflows"
APPLY = WORKFLOWS / "infra-apply.yml"
RECONCILE = WORKFLOWS / "personal-cloud-reconcile.yml"
DEPLOY = WORKFLOWS / "deploy.yml"


def code(text: str) -> str:
    """The workflow without comment lines and trailing comments (a `# v7` after a SHA stays out)."""
    lines = []
    for line in text.splitlines():
        if line.lstrip().startswith("#"):
            continue
        lines.append(re.sub(r"\s+#.*$", "", line))
    return "\n".join(lines)


class InfraApplyWorkflow(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.text = APPLY.read_text()
        cls.code = code(cls.text)

    def test_a_manual_dispatch_only_with_its_inputs(self):
        on = self.code.split("\non:\n", 1)[1].split("\npermissions:", 1)[0]
        self.assertTrue(on.startswith("  workflow_dispatch:\n    inputs:\n"), on)
        self.assertEqual(
            re.findall(r"(?m)^      ([a-z0-9_]+):$", on),
            ["expect", "confirm_destructive", "export_handoff", "export_recipient_sha256"],
        )
        # The handoff is off unless a dispatch asks for it.
        self.assertRegex(on, r"export_handoff:\n(?:        .+\n)*?        default: false\n        type: boolean\n")
        # GitHub cannot require one input only with another: the description says so, and the script refuses an
        # export without the fingerprint (platform_export.RECIPIENT_SHA256_REQUIRED) or without a recipient key
        # (platform_export.RECIPIENT_MISSING), whichever of the flag and the key says an export is asked for.
        self.assertRegex(on, r"export_recipient_sha256:\n        description: Required with export_handoff\. ")
        for asked in ({"VPS_BOOTSTRAP_CERT": "x"}, {"INFRA_EXPORT_HANDOFF": "true"}):
            with self.subTest(asked=asked):
                self.assertEqual(platform_export.recipient_problem(asked), "PLATFORM_EXPORT_RECIPIENT_SHA256_REQUIRED")
        self.assertEqual(
            platform_export.recipient_problem({"INFRA_EXPORT_HANDOFF": "true", "VPS_BOOTSTRAP_CERT_SHA256": "0" * 64}),
            "PLATFORM_EXPORT_RECIPIENT_MISSING",
        )
        self.assertRegex(on, r"expect:\n(?:        .+\n)*?        required: true\n")
        self.assertRegex(on, r"confirm_destructive:\n(?:        .+\n)*?        default: ''\n")
        for trigger in (
            "push",
            "schedule",
            "pull_request",
            "workflow_run",
            "issue_comment",
            "repository_dispatch",
            "workflow_call",
        ):
            with self.subTest(trigger=trigger):
                self.assertNotRegex(on, rf"(?m)^  {trigger}:")

    def test_production_on_main_only_in_the_shared_concurrency_group(self):
        self.assertRegex(
            self.code, r"\nconcurrency:\n  group: infra-production\n  cancel-in-progress: false\n  queue: max\n"
        )
        self.assertIn("    if: github.ref == 'refs/heads/main'\n", self.code)
        self.assertEqual(re.findall(r"environment: (\S+)", self.code), ["production"])
        self.assertRegex(self.code, r"\npermissions:\n  contents: read\n")
        self.assertNotRegex(self.code, r"(?m)^[ \t]+permissions:")
        self.assertEqual(re.findall(r"(?m)^  ([a-z-]+):$", self.code.split("\njobs:\n", 1)[1]), ["apply"])

    def test_one_step_runs_the_gated_apply_and_nothing_else(self):
        runs = re.findall(r"run: (.+)", self.code)
        self.assertEqual(runs, ["python3 infra/scripts/infra_state.py apply --environment production"])
        for word in (
            "tofu apply",
            "auto-approve",
            "tofu import",
            "tofu state",
            "tofu show",
            "destroy",
            "taint",
            "force-unlock",
            "cache@",
            "GITHUB_OUTPUT",
            "set -x",
            "-target",
        ):
            with self.subTest(word=word):
                self.assertNotIn(word, self.code)
        self.assertIn("tofu_wrapper: false", self.code)

    def test_secrets_and_inputs_reach_the_script_through_the_environment_only(self):
        self.assertEqual(
            sorted(set(re.findall(r"secrets\.([A-Z0-9_]+)", self.code))),
            ["CF_API_TOKEN", "INFRA_STATE_PASSPHRASE", "INFRA_TFVARS"],
        )
        self.assertIn("INFRA_APPLY_EXPECT: ${{ inputs.expect }}\n", self.code)
        self.assertIn("INFRA_CONFIRM_DESTRUCTIVE: ${{ inputs.confirm_destructive }}\n", self.code)
        # The flag reaches the script as well as the key, so an export asked for with the variable empty is refused.
        self.assertIn(f"{platform_export.EXPORT_ENV}: ${{{{ inputs.export_handoff }}}}\n", self.code)
        self.assertIn("VPS_BOOTSTRAP_CERT: ${{ inputs.export_handoff && vars.VPS_BOOTSTRAP_CERT || '' }}\n", self.code)
        self.assertIn("VPS_BOOTSTRAP_CERT_SHA256: ${{ inputs.export_recipient_sha256 }}\n", self.code)
        self.assertEqual(len(re.findall(r"inputs\.", self.code)), 6 + len(platform_export.ARTIFACTS))
        self.assertEqual(set(re.findall(r"vars\.([A-Z0-9_]+)", self.code)), {"VPS_BOOTSTRAP_CERT"})
        self.assertNotRegex(self.code, r"run: .*\$\{\{")

    def test_actions_are_pinned_by_sha_and_match_the_reconciles_infra_job(self):
        uses = re.findall(r"uses: (\S+)", self.code)
        infra_job = code(RECONCILE.read_text()).split("\n  infra:\n", 1)[1].split("\n  workers:\n", 1)[0]
        shared = re.findall(r"uses: (\S+)", infra_job)
        self.assertEqual(len(shared), 2)
        self.assertEqual(uses[: len(shared)], shared)
        # Conditional local Bazel setup (only for HPKE handoff encryption) and one upload of each encrypted handoff.
        self.assertEqual(
            uses[len(shared) :],
            [
                "./.github/actions/setup-bazel",
                *(
                    ["actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9"]
                    * len(platform_export.ARTIFACTS)
                ),
            ],
        )
        self.assertEqual(
            re.findall(r"path: \$\{\{ runner\.temp \}\}/(\S+)", self.code), list(platform_export.ARTIFACTS.values())
        )
        self.assertIn("path: ${{ runner.temp }}/platform-bootstrap.hpke", self.code)
        self.assertIn("path: ${{ runner.temp }}/platform-services-bootstrap.hpke", self.code)
        self.assertIn("path: ${{ runner.temp }}/codex-gateway-bootstrap.hpke", self.code)
        self.assertIn("path: ${{ runner.temp }}/k3s-api-bootstrap.hpke", self.code)
        self.assertIn("path: ${{ runner.temp }}/kv-store-bootstrap.hpke", self.code)
        self.assertIn("path: ${{ runner.temp }}/personal-mcp-ops-bootstrap.hpke", self.code)
        self.assertIn("path: ${{ runner.temp }}/tasks-mac-bootstrap.hpke", self.code)
        self.assertIn("retention-days: 1", self.code)
        # Bazel setup and uploads run only when the dispatch asks for the handoff.
        self.assertEqual(
            self.code.count("if: inputs.export_handoff && vars.VPS_BOOTSTRAP_CERT != ''"),
            1 + len(platform_export.ARTIFACTS),
        )
        self.assertNotIn("if: vars.", self.code)
        for action in uses:
            with self.subTest(action=action):
                if action.startswith("./.github/actions/"):
                    self.assertEqual(action, "./.github/actions/setup-bazel")
                else:
                    self.assertRegex(action, r"^[\w.-]+/[\w.-]+@[0-9a-f]{40}$")
        self.assertIn("persist-credentials: false", self.code)

    def test_the_script_recognises_this_workflow_by_its_name(self):
        """infra_state.py apply refuses unless GITHUB_WORKFLOW is this workflow's name (and main, workflow_dispatch)."""
        self.assertEqual(re.findall(r"(?m)^name: (.+)$", self.code), [infra_state.APPLY_WORKFLOW])
        # The reconcile's copy-ready dispatch names this file; its one input there is `expect`.
        self.assertEqual(APPLY.name, infra_state.APPLY_WORKFLOW_FILE)
        self.assertIn("      expect:\n", self.code)
        self.assertEqual(infra_state.APPLY_EVENT, "workflow_dispatch")
        self.assertEqual(infra_state.APPLY_REF, "refs/heads/main")
        self.assertNotRegex(
            self.code, r"GITHUB_(REF|EVENT_NAME|WORKFLOW):"
        )  # the runner's own values, never overridden

    def test_only_this_workflow_and_the_reconcile_run_the_state_driver(self):
        """One drift report (the reconcile's `reconcile`), one approved write (this workflow's `apply`) and one
        automatic write of a plan that removes nothing (`apply --auto`); the reconcile also runs the read-only token
        expiry check, once with each token."""
        callers = {
            path.name: re.findall(r"infra/scripts/infra_state\.py (\S+)", code(path.read_text()))
            for path in sorted(WORKFLOWS.glob("*.yml"))
        }
        self.assertEqual(
            {name: found for name, found in callers.items() if found},
            {
                "infra-apply.yml": ["apply"],
                "deploy.yml": ["apply"],
                "personal-cloud-reconcile.yml": ["reconcile", "token-check", "token-check"],
            },
        )


class Automatic(unittest.TestCase):
    """Deploy's own apply (`apply --auto`, whose plan gates are tested in infra/tests) and the check after it."""

    @classmethod
    def setUpClass(cls):
        cls.code = code(DEPLOY.read_text())
        jobs = cls.code.split("\njobs:\n", 1)[1]
        cls.apply, cls.check = (
            re.split(r"\n  [a-z][a-z-]*:\n", jobs.split(f"\n  {name}:\n", 1)[1], maxsplit=1)[0]
            for name in ("infra-deploy", "infra-check")
        )

    def test_the_script_recognises_deploy_by_its_name_on_main(self):
        self.assertEqual(re.findall(r"(?m)^name: (.+)$", self.code), [infra_state.AUTO_WORKFLOW])
        self.assertNotRegex(self.code, r"GITHUB_(REF|EVENT_NAME|WORKFLOW):")
        self.assertIn(
            "    if: github.ref == 'refs/heads/main' && needs.record.outputs.infra_deploy == 'true'\n", self.apply
        )

    def test_production_without_a_deployment_in_the_shared_group(self):
        self.assertIn("    environment:\n      name: production\n      deployment: false\n", self.apply)
        self.assertIn(
            "    concurrency:\n      group: infra-production\n      cancel-in-progress: false\n      queue: max\n",
            self.apply,
        )
        self.assertRegex(self.apply, r"    permissions:\n      contents: read\s*\n      actions: read\s*\n    outputs:")

    def test_one_automatic_apply_of_the_recorded_commit_with_none_of_the_dispatchs_inputs(self):
        self.assertEqual(
            re.findall(r"run: (.+)", self.apply),
            [
                "|",
                (
                    "python3 infra/scripts/infra_state.py apply --environment production --auto "
                    '--github-output "$GITHUB_OUTPUT"'
                ),
                'echo "::notice::INFRA_PLAN_HELD"',
            ],
        )
        self.assertIn("ref: ${{ needs.record.outputs.infra_source }}", self.apply)
        self.assertEqual(
            sorted(re.findall(r"secrets\.([A-Z0-9_]+)", self.apply)),
            ["CF_API_TOKEN", "INFRA_STATE_PASSPHRASE", "INFRA_TFVARS"],
        )
        for name in infra_state.AUTO_INPUTS:
            with self.subTest(name=name):
                self.assertNotIn(name, self.code)

    def test_no_other_job_of_deploy_names_the_infrastructure_token(self):
        rest = self.code.replace(self.apply, "")
        users = [job for job in re.split(r"\n(?=  [a-z][a-z-]*:\n)", rest) if "secrets.CF_API_TOKEN" in job]
        self.assertEqual([job.split(":", 1)[0].strip() for job in users], ["services-tunnel-secret"])

    def test_actions_are_pinned_and_match_the_reconciles_infra_job(self):
        infra_job = code(RECONCILE.read_text()).split("\n  infra:\n", 1)[1].split("\n  workers:\n", 1)[0]
        self.assertEqual(re.findall(r"uses: (\S+)", self.apply), re.findall(r"uses: (\S+)", infra_job))
        self.assertEqual(self.apply.count("persist-credentials: false"), 1)
        self.assertNotIn("uses:", self.check)

    def test_the_check_follows_only_an_apply_that_changed_something(self):
        """And not when this run starts the private lane, whose own reconcile compares the infrastructure."""
        self.assertIn("    needs: [record, infra-deploy]\n", self.check)
        self.assertIn(
            "    if: needs.infra-deploy.outputs.state == 'applied' && needs.record.outputs.private_deploy != 'true'\n",
            self.check,
        )
        self.assertNotIn("secrets.", self.check)
        self.assertEqual(
            re.findall(r"run: (.+)", self.check),
            ['gh workflow run personal-cloud-reconcile.yml --repo "$GITHUB_REPOSITORY" --ref main -f operation=check'],
        )
        self.assertIn("state: ${{ steps.apply.outputs.state }}", self.apply)


if __name__ == "__main__":
    unittest.main()
