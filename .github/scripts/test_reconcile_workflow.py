"""Prevent automatic sensitive apply or unverified deployment in the reconciliation workflow."""

import ast
import itertools
import os
import re
import subprocess
import sys
import tempfile
import textwrap
import tomllib
import unittest
from pathlib import Path

REPO = Path(__file__).absolute().parents[2]
sys.path.insert(0, str(REPO / "tools" / "service-catalog"))
import private_lane
from catalog import load_catalog  # noqa: E402
from workflow_sources import evaluate, job_condition, workflow_data

WORKFLOW = REPO / ".github/workflows/personal-cloud-reconcile.yml"
LANE = REPO / ".github/workflows/private-deploy.yml"
CHECKOUT = "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1"


def constant(path, name):
    """A module-level literal, read without importing the tool (its module names are generic)."""
    for node in ast.parse((REPO / path).read_text()).body:
        targets = getattr(node, "targets", None) or [getattr(node, "target", None)]
        if any(isinstance(target, ast.Name) and target.id == name for target in targets):
            if ast.unparse(node.value) == "set()":
                return set()
            return ast.literal_eval(node.value)
    raise AssertionError(f"Missing {name} in {path}")


def job(text, name):
    match = re.search(
        rf"(?ms)^  {re.escape(name)}:\n(.*?)(?=^  [a-z-]+:\n|\Z)",
        text.split("\njobs:\n", 1)[1],
    )
    if match is None:
        raise AssertionError("Missing job " + name)
    return match.group(1)


class ReconcileWorkflow(unittest.TestCase):
    def test_inventory_generates_private_registration_from_the_context_source_without_a_secret_fallback(self):
        block = job(self.text, "inventory")
        self.assertIn("environment: production", block)
        self.assertIn("ref: ${{ needs.context.outputs.source_sha }}", block)
        self.assertIn("uses: ./.github/actions/private-catalog", block)
        self.assertIn("source-root: .", block)
        self.assertIn("private-ssh-key: ${{ secrets.TODOFY_PRIVATE_SSH_KEY }}", block)
        self.assertIn("output-file: ${{ runner.temp }}/private-catalog.json", block)
        self.assertIn('inventory.py --private-catalog-file "$RUNNER_TEMP/private-catalog.json"', block)
        self.assertIn('if: always()\n        run: rm -f "$RUNNER_TEMP/private-catalog.json"', block)
        self.assertNotIn("secrets.PRIVATE_CATALOG", block)
        self.assertNotIn("upload-artifact", block)

    def test_inventory_registers_the_newest_released_private_source_of_its_main(self):
        """The registration comes from the private commit Home's release reads: the newest released private source on
        the reconciled main's history, found with the job token; never a repair's recorded commit."""
        steps = workflow_data(WORKFLOW)["jobs"]["inventory"]["steps"]
        generate = next(step for step in steps if step.get("uses") == "./.github/actions/private-catalog")
        self.assertEqual(generate["with"], {
            "source-root": ".",
            "private-ssh-key": "${{ secrets.TODOFY_PRIVATE_SSH_KEY }}",
            "output-file": "${{ runner.temp }}/private-catalog.json",
            "source": "released",
            "github-token": "${{ github.token }}",
            "source-sha": "${{ needs.context.outputs.source_sha }}",
        })
        checkout = steps[0]
        self.assertEqual(checkout["with"]["ref"], generate["with"]["source-sha"])

    def test_scheduled_inventory_compares_live_private_sources_without_naming_them(self):
        block = job(self.text, "inventory")
        # Deployment records and CI runs on main, read with the job token only.
        self.assertIn("    permissions:\n      contents: read\n      actions: read\n      deployments: read\n    steps:\n",
                      block)
        step = block.split("      - name: Compare the live private sources with the pinned gitlink\n", 1)[1]
        step = step.split("\n      - ", 1)[0]
        # Scheduled runs, and the run after a settled or deferred private lane run (new mode only: in old mode the
        # context job skips lane events); the check reads the mode from the same variable as CI and the lane.
        self.assertEqual(
            step,
            "        if: >-\n"
            "          ${{ !cancelled()\n"
            "          && (github.event_name == 'schedule' || needs.context.outputs.lane_result == 'success')\n"
            "          && steps.private_catalog.outcome == 'success' }}\n"
            "        env:\n"
            "          GH_TOKEN: ${{ github.token }}\n"
            "          PRIVATE_LANE: ${{ vars.PRIVATE_LANE }}\n"
            '        run: python3 .github/scripts/private_revision.py --source-root . '
            '--catalog-file "$RUNNER_TEMP/private-catalog.json"',
        )
        self.assertIn("      - name: Generate registration from the selected private source\n"
                      "        id: private_catalog\n", block)
        # The probe address comes from the generated catalogue at run time; removal still follows every outcome.
        self.assertLess(block.index("private_revision.py"), block.index('rm -f "$RUNNER_TEMP/private-catalog.json"'))
        self.assertNotIn("https://", block)

    def test_explicit_record_operation_reuses_only_the_protected_receipt_job(self):
        block = job(self.text, "record-worker")
        self.assertIn("github.event_name == 'workflow_dispatch'", block)
        self.assertIn("needs.context.outputs.operation == 'record'", block)
        self.assertIn("uses: ./.github/workflows/worker-release.yml", block)
        self.assertIn("record_only: true", block)
        self.assertIn("actions: read", block)
        self.assertIn("contents: read", block)
        self.assertIn("deployments: write", block)
        self.assertIn("app: ${{ inputs.record_app }}", block)
        self.assertIn("deployment_id: ${{ inputs.record_deployment_id }}", block)
        self.assertIn("expected_main_sha: ${{ needs.context.outputs.source_sha }}", block)
        self.assertIn("secrets: inherit", block)
        for name in ("infra", "workers", "vps", "inventory", "infra-result"):
            self.assertIn("needs.context.outputs.operation != 'record'", job(self.text, name))

    @classmethod
    def setUpClass(cls):
        cls.text = WORKFLOW.read_text()

    def test_only_manual_schedule_or_current_successful_main_can_start(self):
        triggers = self.text.split("\non:\n", 1)[1].split("\npermissions:\n", 1)[0]
        self.assertIn("schedule:", triggers)
        # After main's CI (old mode) and after the Private lane (new mode); the context job picks by the mode.
        self.assertEqual(workflow_data(WORKFLOW)["on"]["workflow_run"],
                         {"workflows": ["CI and deploy", "Private lane"], "branches": ["main"], "types": ["completed"]})
        self.assertIn("branches: [main]", triggers)
        self.assertIn("types: [completed]", triggers)
        self.assertIn("options: [check, repair, resume, record]", triggers)
        self.assertIn("default: check", triggers)
        for forbidden in (
            "pull_request",
            "pull_request_target",
            "repository_dispatch",
            "issue_comment",
        ):
            self.assertNotIn(forbidden, triggers)
        guard = job(self.text, "context")
        for requirement in (
            "github.ref == 'refs/heads/main'",
            "workflow_run.conclusion == 'success'",
            "workflow_run.head_branch == 'main'",
            "head_repository.full_name == github.repository",
        ):
            self.assertIn(requirement, guard)
        self.assertIn('if [ "$EXPECTED_SOURCE" != "$main_sha" ]', guard)
        self.assertIn("enabled=false", guard)
        self.assertNotIn("secrets.", guard)

    def test_default_checks_and_opt_in_repair_never_auto_resume(self):
        guard = job(self.text, "context")
        self.assertIn("operation=check", guard)
        self.assertIn("vars.PERSONAL_CLOUD_AUTO_REPAIR", guard)
        self.assertIn(
            'elif [ "$AUTO_REPAIR" = true ]; then\n            operation=repair', guard
        )
        self.assertIn('if [ "$GITHUB_EVENT_NAME" = workflow_dispatch ]; then', guard)
        self.assertNotIn("operation=resume", guard)
        for name in ("infra", "workers"):
            self.assertIn("outputs.operation != 'resume'", job(self.text, name))

    def test_runtime_jobs_take_the_existing_locks_and_recheck_main(self):
        for name, group in (
            ("infra", "infra-production"),
            ("vps", "vps-production"),
        ):
            block = job(self.text, name)
            self.assertIn("group: " + group, block)
            self.assertIn("cancel-in-progress: false", block)
            self.assertIn("ref: ${{ needs.context.outputs.source_sha }}", block)
            self.assertIn('test "$EXPECTED_SOURCE" = "$(gh api', block)
            self.assertNotIn("git pull", block)

    def test_infrastructure_inspection_captures_drift_without_approving_it(self):
        block = job(self.text, "infra")
        self.assertIn(
            'if [ "$RECONCILE_OPERATION" = check ]; then args+=(--check-only); fi',
            block,
        )
        self.assertIn("infra_state.py reconcile --environment production", block)
        self.assertIn('--github-output "$GITHUB_OUTPUT"', block)
        self.assertIn(
            'if [ "$status" != 0 ] && [ "$status" != 2 ]; then exit "$status"; fi',
            block,
        )
        self.assertIn("    outputs:\n      state: ${{ steps.reconcile.outputs.state }}\n    steps:\n", block)

    def test_infra_apply_is_the_only_approved_infrastructure_write(self):
        """A plan the routine repair does not cover is applied by "Infra apply" with the expect line the infra job
        prints; the reconcile keeps no saved plan, approval environment or apply job of its own."""
        jobs = re.findall(r"(?m)^  ([a-z-]+):$", self.text.split("\njobs:\n", 1)[1])
        self.assertEqual(jobs, ["context", "infra", "workers", "record-worker", "vps", "inventory", "infra-result",
                                "lane-result"])
        for forbidden in ("reviewed_apply", "infra-review", "approved-apply", "INFRA_REVIEWED_APPLY", "plan_key",
                          "infra_state.py apply"):
            self.assertNotIn(forbidden, self.text)
        self.assertEqual(self.text.count("infra/scripts/infra_state.py"), 1)

    def test_infrastructure_result_runs_after_the_comparison_but_not_during_resume(self):
        block = job(self.text, "infra-result")
        self.assertIn("needs: [context, infra]", block)
        self.assertIn("always()", block)
        self.assertIn("needs.context.outputs.enabled == 'true'", block)
        self.assertIn("needs.context.outputs.operation != 'resume'", block)
        self.assertIn("INFRA_STATE: ${{ needs.infra.outputs.state }}", block)
        for forbidden in ("environment:", "permissions:", "uses:", "secrets.", "gh api"):
            self.assertNotIn(forbidden, block)

    def test_infrastructure_result_rejects_unresolved_or_unknown_states(self):
        block = job(self.text, "infra-result")
        script = textwrap.dedent(block.split("        run: |\n", 1)[1])
        cases = (
            ("in_sync", 0),
            ("repaired", 0),
            ("needs_manual", 1),
            ("repairable", 1),
            ("", 1),
            ("unknown", 1),
            ("$(printf private_marker)", 1),
        )
        for state, expected_exit in cases:
            with (
                self.subTest(state=state),
                tempfile.TemporaryDirectory() as directory,
            ):
                summary = Path(directory) / "summary.md"
                result = subprocess.run(
                    ["bash", "-e", "-o", "pipefail", "-c", script],
                    env={"INFRA_STATE": state, "GITHUB_STEP_SUMMARY": str(summary)},
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertEqual(result.returncode, expected_exit, result.stderr)
                message = summary.read_text()
                self.assertTrue(message.strip())
                self.assertNotIn("private_marker", message + result.stdout + result.stderr)
                if expected_exit == 0:
                    self.assertIn("Infrastructure reconciliation verified", message)
                else:
                    self.assertIn("::error::", result.stdout)
                if state == "needs_manual":
                    self.assertIn("有待人工处理的计划", message)
                    self.assertIn("Infra apply", message)
                if state == "repairable":
                    self.assertIn("repair", message)
                    self.assertIn("Infra apply", message)

    def test_worker_repair_reuses_last_good_recipe_and_app_locks(self):
        block = job(self.text, "workers")
        self.assertIn("uses: ./.github/workflows/worker-release.yml", block)
        self.assertIn("permissions:\n      contents: read\n      actions: read\n      deployments: write", block)
        self.assertIn("repair: true", block)
        self.assertIn(
            "check_only: ${{ needs.context.outputs.operation == 'check' }}", block
        )
        self.assertIn(
            "expected_main_sha: ${{ needs.context.outputs.source_sha }}", block
        )
        self.assertNotIn("source_sha:", block)
        self.assertIn("fail-fast: false", block)
        self.assertIn("secrets: inherit", block)
        self.assertIn("website-relay", block)

    def test_worker_comparisons_run_daily_and_on_dispatch_but_not_after_ci(self):
        """CI's release jobs verify each Worker they publish; comparing every Worker after each main CI raced the ones
        still deploying. Infrastructure, VPS and registration still follow each successful main CI."""
        self.assertIn("github.event_name != 'workflow_run'", job(self.text, "workers"))
        for name in ("infra", "vps", "inventory", "infra-result"):
            self.assertNotIn("workflow_run", job(self.text, name))

    def test_every_worker_app_is_compared_from_its_first_deploy_on(self):
        """The matrix covers every release app and excludes only CHECK_ONLY apps. Namespace capture may
        remain FIRST_DEPLOY_PENDING through the first release; it does not disable that app's reconciliation."""
        block = job(self.text, "workers")
        matrix = block.split("      matrix:\n", 1)[1].split("\n    permissions:\n", 1)[0]
        apps = re.search(r"^        app: \[([^\]]+)\]$", matrix, re.MULTILINE).group(1).split(", ")
        # The Worker release units: the catalog's, without the assets-only website and its own release workflow.
        workers = {}
        for worker in load_catalog(REPO).workers:
            workers.setdefault(worker["release"], []).append(worker["config"])
        workers.pop("website")
        self.assertEqual(sorted(apps), sorted(workers))
        options = re.search(r"^        options: \[([^\]]+)\]$", self.text.split("      record_app:\n", 1)[1], re.MULTILINE)
        self.assertEqual(options.group(1).split(", "), apps)
        pending = constant("tools/service-catalog/inventory.py", "FIRST_DEPLOY_PENDING")
        scripts = {app: {tomllib.loads((REPO / path).read_text())["name"] for path in paths}
                   for app, paths in workers.items()}
        self.assertLessEqual(pending, set().union(*scripts.values()))
        excluded = re.findall(r"^          - app: (\S+)$", matrix, re.MULTILINE)
        self.assertEqual(excluded, [])
        self.assertNotIn("        exclude:", matrix)

    def test_vps_uses_only_typed_api_and_records_actual_evidence(self):
        block = job(self.text, "vps")
        self.assertIn("vars.VPS_DEPLOY_ENABLED == 'true'", block)
        self.assertIn("reconcile_id", block)
        self.assertIn("GITHUB_RUN_ATTEMPT", block)
        self.assertIn('if [ "$operation" = check ]; then operation=plan; fi', block)
        self.assertIn(
            'if [ "$operation" = resume ]; then args+=(--release-name "$RESUME_RELEASE"); fi',
            block,
        )
        self.assertIn('--request-id "$request_id"', block)
        self.assertIn('--evidence-file "$RUNNER_TEMP/vps-release-evidence.json"', block)
        self.assertIn('if [ -f "$RUNNER_TEMP/vps-release-evidence.json" ]; then', block)
        self.assertIn("tools/cloud-release/vps_record.py", block)
        for forbidden in (
            "ssh ",
            "sudo ",
            "kubectl",
            "KUBECONFIG",
            "docker ",
            "-i private",
        ):
            self.assertNotIn(forbidden, block)

    def test_normal_ci_requires_a_recovery_bundle_before_accepting_a_vps_release(self):
        text = (REPO / ".github/workflows/ci.yml").read_text()
        block = job(text, "vps-deploy")
        dependencies = re.search(r"needs: \[([^\]]+)\]", block)
        self.assertIsNotNone(dependencies)
        self.assertIn("vps-bootstrap-bundle", dependencies.group(1).split(", "))
        branches = re.search(
            r"&& \(\((.*?)\n      && needs\.gate\.result", block, re.DOTALL
        )
        self.assertIsNotNone(branches)
        resume, publication = branches.group(1).split("||", 1)
        self.assertIn(
            "github.event_name == 'workflow_dispatch' && inputs.resume_vps_release",
            resume,
        )
        self.assertIn("needs.vps-bootstrap-bundle.result == 'skipped'", resume)
        self.assertNotIn("needs.vps-bootstrap-bundle.result == 'success'", resume)
        self.assertIn(
            "!(github.event_name == 'workflow_dispatch' && inputs.resume_vps_release)",
            publication,
        )
        self.assertIn("needs.vps-bootstrap-bundle.result == 'success'", publication)
        self.assertNotIn("needs.vps-bootstrap-bundle.result == 'skipped'", publication)
        self.assertEqual(block.count("needs.vps-bootstrap-bundle.result"), 2)
        bundle = job(text, "vps-bootstrap-bundle")
        self.assertIn("needs.newsletter-deploy.result == 'success'", bundle)
        self.assertIn("needs.platform-image.result == 'success'", bundle)
        self.assertNotIn("VPS_DEPLOY_ENABLED", bundle)

    def test_inputs_never_reach_shell_code_and_actions_stay_pinned(self):
        in_run = False
        for line in self.text.splitlines():
            if re.match(r"\s+run:", line):
                in_run = True
                self.assertNotIn("${{", line)
            elif in_run and re.match(r"\s+(- name:|- uses:|[a-z_]+:)", line):
                in_run = False
            elif in_run:
                self.assertNotIn("${{ inputs.", line)
        for action in re.findall(r"uses: (\S+)", self.text):
            if action.startswith("./"):
                continue
            self.assertRegex(action, r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+@[0-9a-f]{40}$")
        self.assertNotIn("persist-credentials: true", self.text)
        self.assertNotIn("set -x", self.text)
        self.assertNotRegex(self.text, r"(?m)^\s+GITHUB_(REF|SHA|EVENT_NAME|WORKFLOW):")


# The conclusions GitHub gives a completed run; a lane run with one of DECISIVE has decided something.
CONCLUSIONS = ("success", "failure", "timed_out", "startup_failure", "cancelled", "skipped", "neutral",
               "action_required", "stale")
DECISIVE = ("success", "failure", "timed_out", "startup_failure", "cancelled")
REPOSITORY = "ziyixi/todofy"


def event_context(event="workflow_run", name="CI and deploy", conclusion="success", branch="main",
                  head_repository=REPOSITORY, ref="refs/heads/main", variable=None, run_event="push"):
    """Every value the context job's condition reads, for one event: only a workflow_run has its payload (`run_event`
    is the triggering run's own event)."""
    run = event == "workflow_run"
    return {
        "github.event_name": event,
        "github.ref": ref,
        "github.repository": REPOSITORY,
        "github.event.workflow_run.name": name if run else None,
        "github.event.workflow_run.event": run_event if run else None,
        "github.event.workflow_run.conclusion": conclusion if run else None,
        "github.event.workflow_run.head_branch": branch if run else None,
        "github.event.workflow_run.head_repository.full_name": head_repository if run else None,
        "vars.PRIVATE_LANE": variable,
    }


class ReconcileFollowsTheMode(unittest.TestCase):
    """Which events reconcile follows: in old mode a successful CI run on main, in new mode a completed Private lane
    run on main and a successful CI run on main the lane does not follow (a dispatch); every other event is decided at
    job level, so its run concludes skipped (Home passes over a skipped run, while a success would clear a real
    failure)."""

    @classmethod
    def setUpClass(cls):
        cls.workflow = workflow_data(WORKFLOW)
        cls.jobs = cls.workflow["jobs"]
        cls.condition = cls.jobs["context"]["if"]

    def starts(self, **changes):
        return evaluate(self.condition, event_context(**changes), strict=True) is True

    def test_explicit_rows(self):
        rows = (
            # (variable, workflow, conclusion, branch, head repository, starts)
            # New mode (the default, unset or empty): the lane follows CI push runs, so reconcile does not.
            (None, "CI and deploy", "success", "main", REPOSITORY, False),
            ("", "CI and deploy", "success", "main", REPOSITORY, False),
            ("old", "CI and deploy", "success", "main", REPOSITORY, True),
            ("OLD", "CI and deploy", "success", "main", REPOSITORY, True),
            (None, "CI and deploy", "failure", "main", REPOSITORY, False),
            ("old", "CI and deploy", "failure", "main", REPOSITORY, False),
            ("new", "CI and deploy", "success", "main", REPOSITORY, False),
            ("NEW", "CI and deploy", "success", "main", REPOSITORY, False),
            # Old mode (the rollback, set explicitly): a lane-triggered run concludes skipped.
            ("old", "Private lane", "success", "main", REPOSITORY, False),
            ("old", "Private lane", "failure", "main", REPOSITORY, False),
            ("old", "Private lane", "cancelled", "main", REPOSITORY, False),
            # Unset or empty is new mode: reconcile follows each lane run that decided.
            (None, "Private lane", "success", "main", REPOSITORY, True),
            (None, "Private lane", "failure", "main", REPOSITORY, True),
            ("", "Private lane", "success", "main", REPOSITORY, True),
            ("", "Private lane", "cancelled", "main", REPOSITORY, True),
            (None, "Private lane", "skipped", "main", REPOSITORY, False),
            ("new", "Private lane", "success", "main", REPOSITORY, True),
            ("new", "Private lane", "failure", "main", REPOSITORY, True),
            ("new", "Private lane", "timed_out", "main", REPOSITORY, True),
            ("new", "Private lane", "startup_failure", "main", REPOSITORY, True),
            ("new", "Private lane", "cancelled", "main", REPOSITORY, True),
            # A lane run that skipped every job (a CI completion it does not follow) decides nothing.
            ("new", "Private lane", "skipped", "main", REPOSITORY, False),
            ("new", "Private lane", "neutral", "main", REPOSITORY, False),
            ("new", "Private lane", "action_required", "main", REPOSITORY, False),
            ("new", "Private lane", "stale", "main", REPOSITORY, False),
            # A rehearsal (a dispatch on another ref) and a fork's run.
            ("new", "Private lane", "success", "claude/synthetic", REPOSITORY, False),
            ("new", "Private lane", "failure", "claude/synthetic", REPOSITORY, False),
            ("new", "Private lane", "failure", "main", "synthetic-fork/todofy", False),
            (None, "CI and deploy", "success", "main", "synthetic-fork/todofy", False),
            # Any other workflow's run never starts it.
            ("new", "Synthetic other workflow", "success", "main", REPOSITORY, False),
            (None, "Synthetic other workflow", "success", "main", REPOSITORY, False),
            # A value the mode step refuses (CI then fails before releasing anything) follows neither.
            ("bogus", "CI and deploy", "success", "main", REPOSITORY, False),
            ("bogus", "Private lane", "failure", "main", REPOSITORY, False),
        )
        for variable, name, conclusion, branch, head, expected in rows:
            with self.subTest(variable=variable, name=name, conclusion=conclusion, branch=branch, head=head):
                self.assertIs(self.starts(variable=variable, name=name, conclusion=conclusion, branch=branch,
                                          head_repository=head), expected)
        dispatched = (
            # (variable, conclusion, branch, head repository, starts): a CI dispatch run, which the lane never follows.
            (None, "success", "main", REPOSITORY, True),
            ("", "success", "main", REPOSITORY, True),
            (None, "failure", "main", REPOSITORY, False),
            ("old", "success", "main", REPOSITORY, True),
            ("new", "success", "main", REPOSITORY, True),
            ("new", "failure", "main", REPOSITORY, False),
            ("new", "cancelled", "main", REPOSITORY, False),
            ("new", "success", "claude/synthetic", REPOSITORY, False),
            ("new", "success", "main", "synthetic-fork/todofy", False),
        )
        for variable, conclusion, branch, head, expected in dispatched:
            with self.subTest(dispatch=True, variable=variable, conclusion=conclusion, branch=branch, head=head):
                self.assertIs(self.starts(variable=variable, conclusion=conclusion, branch=branch,
                                          head_repository=head, run_event="workflow_dispatch"), expected)

    def test_mode_by_source_by_conclusion(self):
        """Every combination of mode, source, the source run's event and conclusion, on main and off it, against the
        rule."""
        for variable, name, run_event, conclusion, branch, head in itertools.product(
            (None, "", "old", "new", "OLD", "New", "bogus"),
            ("CI and deploy", "Private lane", "Synthetic other workflow"),
            ("push", "workflow_dispatch", "schedule", "workflow_run"),
            CONCLUSIONS,
            ("main", "claude/synthetic"),
            (REPOSITORY, "synthetic-fork/todofy"),
        ):
            # GitHub compares strings ignoring case; CI's mode step refuses any spelling but `old` and `new`, so CI
            # fails and no lane run follows it. The lane follows CI push runs only, so in new mode reconcile follows
            # CI's other runs itself.
            mode = (variable or private_lane.DEFAULT_MODE).lower()
            on_main = branch == "main" and head == REPOSITORY
            expected = on_main and (
                (name == "CI and deploy" and conclusion == "success" and (mode == "old" or run_event != "push"))
                or (name == "Private lane" and conclusion in DECISIVE and mode == "new")
            )
            with self.subTest(variable=variable, name=name, run_event=run_event, conclusion=conclusion,
                              branch=branch, head=head):
                self.assertIs(self.starts(variable=variable, name=name, conclusion=conclusion, branch=branch,
                                          head_repository=head, run_event=run_event), expected)

    def test_old_mode_set_explicitly_starts_exactly_as_before_the_lane(self):
        """With PRIVATE_LANE=old (the rollback, in any spelling GitHub compares equal), the condition decides every
        event as the condition from before reconcile followed the lane did; unset is new mode and differs."""
        before = (
            "${{ (github.event_name != 'workflow_run' && github.ref == 'refs/heads/main')"
            " || (github.event_name == 'workflow_run'"
            " && github.event.workflow_run.name == 'CI and deploy'"
            " && github.event.workflow_run.conclusion == 'success'"
            " && github.event.workflow_run.head_branch == 'main'"
            " && github.event.workflow_run.head_repository.full_name == github.repository) }}"
        )
        rows = 0
        for variable, event, name, run_event, conclusion, branch, head, ref in itertools.product(
            ("old", "OLD", "Old"),
            ("workflow_run", "schedule", "workflow_dispatch"),
            ("CI and deploy", "Private lane", "Synthetic other workflow"),
            ("push", "workflow_dispatch", "schedule", "workflow_run"),
            CONCLUSIONS,
            ("main", "claude/synthetic"),
            (REPOSITORY, "synthetic-fork/todofy"),
            ("refs/heads/main", "refs/heads/claude/synthetic"),
        ):
            context = event_context(event=event, name=name, conclusion=conclusion, branch=branch,
                                    head_repository=head, ref=ref, variable=variable, run_event=run_event)
            with self.subTest(variable=variable, event=event, name=name, run_event=run_event, conclusion=conclusion,
                              branch=branch, head=head, ref=ref):
                self.assertIs(evaluate(self.condition, context, strict=True) is True,
                              evaluate(before, context, strict=True) is True)
            rows += 1
        self.assertEqual(rows, 3 * 3 * 3 * 4 * len(CONCLUSIONS) * 2 * 2 * 2)
        # Unset is new mode: a CI push run on main no longer starts it, and a decided lane run does.
        unset = event_context(variable=None)
        self.assertIs(evaluate(before, unset, strict=True), True)
        self.assertIs(self.starts(variable=None), False)
        self.assertIs(self.starts(variable=None, name="Private lane"), True)

    def test_a_dispatch_or_the_daily_run_starts_on_main_in_either_mode(self):
        for event, variable, ref in itertools.product(("schedule", "workflow_dispatch"), (None, "old", "new", "bogus"),
                                                      ("refs/heads/main", "refs/heads/claude/synthetic")):
            with self.subTest(event=event, variable=variable, ref=ref):
                self.assertIs(self.starts(event=event, variable=variable, ref=ref), ref == "refs/heads/main")

    def test_the_literal_default_is_the_lanes_default_mode(self):
        """The flip to new by default changed private_lane.DEFAULT_MODE and this literal together."""
        defaults = re.findall(r"\(vars\.PRIVATE_LANE \|\| '([a-z]+)'\)", self.condition)
        self.assertEqual(defaults, [private_lane.DEFAULT_MODE, private_lane.DEFAULT_MODE])
        self.assertEqual(len(re.findall(r"vars\.PRIVATE_LANE", self.condition)), 2)
        # Unset, the default applies: CI events start reconcile in old mode, lane events in new mode.
        self.assertIs(self.starts(variable=None, name="CI and deploy"), private_lane.DEFAULT_MODE == "old")
        self.assertIs(self.starts(variable=None, name="Private lane"), private_lane.DEFAULT_MODE == "new")
        # The default is new: an unset variable follows lane runs, not CI push runs.
        self.assertEqual(defaults, ["new", "new"])

    def test_every_mode_reader_reads_the_same_variable(self):
        """CI's mode step, the lane's select, reconcile's condition and the private revision check."""
        ci = workflow_data(REPO / ".github/workflows/ci.yml")["jobs"]["changes"]["steps"]
        mode_step = next(step for step in ci if step.get("id") == "lane")
        self.assertEqual(mode_step["env"]["PRIVATE_LANE"], "${{ vars.PRIVATE_LANE }}")
        self.assertIn("private_lane.py mode", mode_step["run"])
        select = next(step for step in workflow_data(LANE)["jobs"]["select"]["steps"] if step.get("id") == "select")
        self.assertEqual(select["env"]["PRIVATE_LANE"], "${{ vars.PRIVATE_LANE }}")
        self.assertIn("vars.PRIVATE_LANE", self.condition)
        revision = next(step for step in self.jobs["inventory"]["steps"]
                        if step.get("name") == "Compare the live private sources with the pinned gitlink")
        self.assertEqual(revision["env"]["PRIVATE_LANE"], "${{ vars.PRIVATE_LANE }}")
        # The context's standing step reads it through private_lane.mode, as select and the mode step do.
        standing = next(step for step in self.jobs["context"]["steps"] if step.get("id") == "standing")
        self.assertEqual(standing["env"]["PRIVATE_LANE"], "${{ vars.PRIVATE_LANE }}")
        self.assertIn('mode(environment.get("PRIVATE_LANE", ""))',
                      (REPO / ".github/scripts/private_lane.py").read_text().split("def standing(", 1)[1])
        source = (REPO / ".github/scripts/private_revision.py").read_text()
        self.assertTrue('private_lane.mode(os.environ.get("PRIVATE_LANE", ""))' in source,
                        "the private revision check reads PRIVATE_LANE through private_lane.mode")
        # No reader uses another variable for the mode.
        text = WORKFLOW.read_text()
        self.assertEqual(sorted(set(re.findall(r"\bvars\.([A-Z_]+)", text))),
                         ["PERSONAL_CLOUD_AUTO_REPAIR", "PRIVATE_LANE", "VPS_DEPLOY_ENABLED"])
        self.assertEqual(text.count("vars.PRIVATE_LANE"), 4)

    def outputs(self, lane_result, enabled="false", operation="check"):
        return {
            "github.event_name": "workflow_run",
            "github.event.workflow_run.name": "Private lane",
            "vars.VPS_DEPLOY_ENABLED": "true",
            "needs.context.result": "success",
            "needs.context.outputs.enabled": enabled,
            "needs.context.outputs.operation": operation,
            "needs.context.outputs.lane_result": lane_result,
            "needs.infra.result": "success" if enabled == "true" else "skipped",
        }

    def ran(self, context):
        return {name for name, job in self.jobs.items()
                if name != "context" and job_condition(job, context, jobs=self.jobs)}

    def test_a_failed_lane_run_runs_only_the_lane_result_job(self):
        self.assertEqual(self.ran(self.outputs("failure")), {"lane-result"})
        # A settled or deferred lane run is reconciled like a CI run (no Worker comparison after a release).
        self.assertEqual(self.ran(self.outputs("success", enabled="true")),
                         {"infra", "vps", "inventory", "infra-result", "lane-result"})
        # Main moved on after a settled run: nothing to compare at the old commit; the lane result still passes.
        self.assertEqual(self.ran(self.outputs("success")), {"lane-result"})
        # A run reconcile passes over runs nothing after the context job.
        self.assertEqual(self.ran(self.outputs("")), set())
        # Old mode, after CI: as before this change, without the lane result.
        ci = {**self.outputs("", enabled="true"), "github.event.workflow_run.name": "CI and deploy"}
        self.assertEqual(self.ran(ci), {"infra", "vps", "inventory", "infra-result"})
        # New mode, after a CI dispatch or the daily run while a lane failure stands: the comparisons run and the
        # lane result fails the run.
        self.assertEqual(self.ran({**ci, "needs.context.outputs.lane_result": "failure"}),
                         {"infra", "vps", "inventory", "infra-result", "lane-result"})
        daily = {**self.outputs("failure", enabled="true"), "github.event_name": "schedule",
                 "github.event.workflow_run.name": None}
        self.assertEqual(self.ran(daily), {"infra", "workers", "vps", "inventory", "infra-result", "lane-result"})

    def test_workers_compare_after_the_lanes_daily_run_as_after_the_daily_run(self):
        """In new mode the reconcile after the lane's own daily run is a decisive run every day, newer than the daily
        run's on most days: it compares every Worker as the daily run does, so its success does not clear a Worker
        failure the daily run found. The reconcile after a lane run that CI or a dispatch started, and a CI-triggered
        one, still leave Workers to CI's release jobs. In old mode no lane run starts any job."""
        workers = self.jobs["workers"]

        def compares(event, name, run_event, enabled="true", operation="check", context="success"):
            values = {"github.event_name": event, "github.event.workflow_run.name": name,
                      "github.event.workflow_run.event": run_event, "needs.context.result": context,
                      "needs.context.outputs.enabled": enabled, "needs.context.outputs.operation": operation}
            return job_condition(workers, values, strict=True, jobs=self.jobs)

        rows = (
            # (event, source workflow, the source run's own event, enabled, operation, compares)
            # New mode, the lane's daily run settled or deferred: as the daily run.
            ("workflow_run", "Private lane", "schedule", "true", "check", True),
            ("workflow_run", "Private lane", "schedule", "true", "repair", True),
            # The lane's daily run failed, was passed over, or main moved on: nothing is compared.
            ("workflow_run", "Private lane", "schedule", "false", "check", False),
            # A lane run a CI push run started (its own event is workflow_run), and a lane dispatch.
            ("workflow_run", "Private lane", "workflow_run", "true", "check", False),
            ("workflow_run", "Private lane", "workflow_dispatch", "true", "check", False),
            # CI-triggered runs, whatever CI's own event.
            ("workflow_run", "CI and deploy", "push", "true", "check", False),
            ("workflow_run", "CI and deploy", "workflow_dispatch", "true", "check", False),
            ("workflow_run", "CI and deploy", "schedule", "true", "check", False),
            # The daily run and a dispatch, as before.
            ("schedule", None, None, "true", "check", True),
            ("schedule", None, None, "true", "repair", True),
            ("workflow_dispatch", None, None, "true", "check", True),
            ("workflow_dispatch", None, None, "true", "resume", False),
            ("workflow_dispatch", None, None, "true", "record", False),
        )
        for event, name, run_event, enabled, operation, expected in rows:
            with self.subTest(event=event, name=name, run_event=run_event, enabled=enabled, operation=operation):
                self.assertIs(compares(event, name, run_event, enabled, operation), expected)
        # Every combination against the rule.
        for event, name, run_event, enabled, operation in itertools.product(
            ("schedule", "workflow_dispatch", "workflow_run"),
            ("CI and deploy", "Private lane", "Synthetic other workflow"),
            ("push", "workflow_dispatch", "schedule", "workflow_run"),
            ("true", "false", ""),
            ("check", "repair", "resume", "record"),
        ):
            run = event == "workflow_run"
            name, run_event = (name, run_event) if run else (None, None)
            expected = enabled == "true" and operation in ("check", "repair") and (
                not run or (name == "Private lane" and run_event == "schedule"))
            with self.subTest(event=event, name=name, run_event=run_event, enabled=enabled, operation=operation):
                self.assertIs(compares(event, name, run_event, enabled, operation), expected)
        # Old mode (set explicitly): the lane's daily run starts no reconcile job, so no Worker is compared after it.
        for variable in ("old", "OLD"):
            with self.subTest(variable=variable):
                self.assertIs(self.starts(variable=variable, name="Private lane", run_event="schedule"), False)
                self.assertIs(compares("workflow_run", "Private lane", "schedule", "", "", context="skipped"), False)
        # New mode, also unset or empty (the default): the reconcile after the lane's daily run starts.
        for variable in (None, "", "new"):
            with self.subTest(variable=variable):
                self.assertIs(self.starts(variable=variable, name="Private lane", run_event="schedule"), True)
        # The whole run after the lane's daily run that settled: everything the daily run compares, and the lane result.
        daily_lane = {**self.outputs("success", enabled="true"), "github.event.workflow_run.event": "schedule"}
        self.assertEqual(self.ran(daily_lane), {"infra", "workers", "vps", "inventory", "infra-result", "lane-result"})
        after_ci = {**daily_lane, "github.event.workflow_run.event": "workflow_run"}
        self.assertEqual(self.ran(after_ci), {"infra", "vps", "inventory", "infra-result", "lane-result"})
        self.assertEqual(self.ran({**daily_lane, "needs.context.outputs.enabled": "false",
                                   "needs.infra.result": "skipped"}), {"lane-result"})

    def test_the_lane_result_job_fails_unless_the_run_succeeded(self):
        job = self.jobs["lane-result"]
        self.assertEqual(job["name"], "Require the private lane result")
        self.assertEqual(job["needs"], "context")
        self.assertEqual(job["if"], "needs.context.outputs.lane_result != ''")
        self.assertEqual(job["permissions"], {})
        self.assertEqual(job["steps"][0]["env"], {"LANE_RESULT": "${{ needs.context.outputs.lane_result }}"})
        script = job["steps"][0]["run"]
        for result, expected_exit in (("success", 0), ("failure", 1), ("", 1), ("ignore", 1), ("$(echo x)", 1)):
            with self.subTest(result=result), tempfile.TemporaryDirectory() as directory:
                summary = Path(directory) / "summary.md"
                completed = subprocess.run(["bash", "-e", "-c", script], capture_output=True, text=True, check=False,
                                           env={"PATH": os.environ["PATH"], "LANE_RESULT": result,
                                                "GITHUB_STEP_SUMMARY": str(summary)})
                self.assertEqual(completed.returncode, expected_exit)
                self.assertTrue(summary.read_text().strip())
                self.assertEqual(completed.stdout, "::error::PRIVATE_LANE_FAILED\n" if expected_exit else "")

    def test_the_context_reads_a_lane_run_with_the_lane_script_and_main_checked_out(self):
        context = self.jobs["context"]
        self.assertEqual(context["permissions"], {"contents": "read", "actions": "read"})
        self.assertEqual(context["outputs"]["lane_result"], "${{ steps.context.outputs.lane_result }}")
        lane_event = "github.event_name == 'workflow_run' && github.event.workflow_run.name == 'Private lane'"
        checkout, lane, standing, step = context["steps"]
        self.assertEqual(checkout["uses"], CHECKOUT)
        self.assertEqual(checkout["if"], "github.event_name == 'schedule' || github.event_name == 'workflow_run'")
        self.assertEqual(checkout["with"], {"ref": "${{ github.sha }}", "persist-credentials": "false"})
        self.assertEqual(lane["if"], lane_event)
        self.assertEqual(lane["id"], "lane")
        self.assertEqual(lane["env"], {
            "GH_TOKEN": "${{ github.token }}",
            "LANE_RUN_ID": "${{ github.event.workflow_run.id }}",
            "LANE_RUN_SHA": "${{ github.event.workflow_run.head_sha }}",
        })
        self.assertEqual(lane["run"], 'python3 .github/scripts/private_lane.py reconcile --github-output "$GITHUB_OUTPUT"')
        self.assertEqual(step["id"], "context")
        self.assertEqual(step["env"]["LANE_EVENT"], "${{ " + lane_event + " }}")
        self.assertEqual(step["env"]["LANE_RESULT"], "${{ steps.lane.outputs.result }}")
        self.assertEqual(step["env"]["LANE_STANDING"], "${{ steps.standing.outputs.failed }}")
        # The daily run and a CI-triggered run read whether a lane failure stands; a dispatch and a lane run do not.
        self.assertEqual(standing["id"], "standing")
        self.assertEqual(standing["env"], {"GH_TOKEN": "${{ github.token }}", "PRIVATE_LANE": "${{ vars.PRIVATE_LANE }}"})
        self.assertEqual(standing["run"],
                         'python3 .github/scripts/private_lane.py standing --github-output "$GITHUB_OUTPUT"')
        for event, name, reads in (("schedule", None, True), ("workflow_run", "CI and deploy", True),
                                   ("workflow_run", "Private lane", False), ("workflow_dispatch", None, False)):
            with self.subTest(event=event, name=name):
                values = {"github.event_name": event, "github.event.workflow_run.name": name}
                self.assertIs(evaluate(standing["if"], values, strict=True), reads)
                self.assertIs(evaluate(checkout["if"], values, strict=True), event != "workflow_dispatch")
                self.assertIs(evaluate(lane["if"], values, strict=True), name == "Private lane")
        # The expected source stays the triggering run's commit.
        self.assertEqual(step["env"]["EXPECTED_SOURCE"],
                         "${{ github.event_name == 'workflow_run' && github.event.workflow_run.head_sha || github.sha }}")
        # The lane step runs the script with its arguments only (python3 here is a stub, never the system one).
        with tempfile.TemporaryDirectory() as directory:
            folder = Path(directory)
            stub = folder / "bin" / "python3"
            stub.parent.mkdir()
            record = folder / "arguments"
            stub.write_text('#!/bin/sh\nfor argument in "$@"; do printf \'%s\\n\' "$argument"; done > "$RECORD"\n')
            stub.chmod(0o755)
            for script, operation in ((lane["run"], "reconcile"), (standing["run"], "standing")):
                completed = subprocess.run(["bash", "-e", "-c", script], cwd=REPO, capture_output=True, text=True,
                                           check=False, env={"PATH": f"{stub.parent}{os.pathsep}{os.environ['PATH']}",
                                                             "RECORD": str(record), "GITHUB_OUTPUT": "synthetic-output"})
                self.assertEqual(completed.returncode, 0, completed.stderr)
                self.assertEqual(record.read_text().splitlines(),
                                 [".github/scripts/private_lane.py", operation, "--github-output", "synthetic-output"])

    def run_context(self, environment, main_sha):
        """The context step under bash with a stub `gh` that answers main's head: (exit code, outputs, gh called)."""
        script = next(step for step in self.jobs["context"]["steps"] if step.get("id") == "context")["run"]
        with tempfile.TemporaryDirectory() as directory:
            folder = Path(directory)
            stub = folder / "bin" / "gh"
            stub.parent.mkdir()
            calls = folder / "calls"
            stub.write_text(f'#!/bin/sh\necho called >> "{calls}"\necho {main_sha}\n')
            stub.chmod(0o755)
            output, summary = folder / "output", folder / "summary"
            output.write_text("")
            completed = subprocess.run(
                ["bash", "-e", "-o", "pipefail", "-c", script], capture_output=True, text=True, check=False,
                env={"PATH": f"{stub.parent}{os.pathsep}{os.environ['PATH']}", "GITHUB_OUTPUT": str(output),
                     "GITHUB_STEP_SUMMARY": str(summary), "GITHUB_REPOSITORY": REPOSITORY, "REQUESTED_OPERATION": "",
                     "AUTO_REPAIR": "", **environment},
            )
            values = dict(line.split("=", 1) for line in output.read_text().splitlines())
            return completed.returncode, values, calls.exists()

    def test_the_context_step_turns_the_lane_answer_into_outputs(self):
        sha, newer = "d" * 40, "9" * 40
        lane = {"GITHUB_EVENT_NAME": "workflow_run", "LANE_EVENT": "true", "EXPECTED_SOURCE": sha}
        # A failed lane run: nothing else runs, without reading main.
        self.assertEqual(self.run_context({**lane, "LANE_RESULT": "failure"}, sha),
                         (0, {"lane_result": "failure", "enabled": "false"}, False))
        self.assertEqual(self.run_context({**lane, "LANE_RESULT": "ignore"}, sha), (0, {"enabled": "false"}, False))
        self.assertEqual(self.run_context({**lane, "LANE_RESULT": "success"}, sha),
                         (0, {"lane_result": "success", "enabled": "true", "source_sha": sha, "operation": "check"},
                          True))
        # Settled, but main moved on: the newer commit's own lane run is reconciled.
        self.assertEqual(self.run_context({**lane, "LANE_RESULT": "success"}, newer),
                         (0, {"lane_result": "success", "enabled": "false"}, True))
        for result in ("", "unknown", "success\nenabled=true"):
            with self.subTest(result=result):
                self.assertEqual(self.run_context({**lane, "LANE_RESULT": result}, sha)[0], 1)
        # A CI run, the daily run and a dispatch read no lane answer; with no lane failure standing (or none read, as
        # in a dispatch) they run as before.
        for event in ({"GITHUB_EVENT_NAME": "workflow_run", "LANE_EVENT": "false", "EXPECTED_SOURCE": sha},
                      {"GITHUB_EVENT_NAME": "schedule", "LANE_EVENT": "false", "EXPECTED_SOURCE": sha},
                      {"GITHUB_EVENT_NAME": "workflow_dispatch", "LANE_EVENT": "false", "EXPECTED_SOURCE": sha,
                       "REQUESTED_OPERATION": "check"}):
            for standing in ("false", ""):
                with self.subTest(event=event["GITHUB_EVENT_NAME"], standing=standing):
                    self.assertEqual(self.run_context({**event, "LANE_RESULT": "", "LANE_STANDING": standing}, sha),
                                     (0, {"enabled": "true", "source_sha": sha, "operation": "check"}, True))
            # A lane failure stands (new mode): the comparisons still run and the lane result fails the run, even
            # when main moved on.
            with self.subTest(event=event["GITHUB_EVENT_NAME"], standing="true"):
                self.assertEqual(self.run_context({**event, "LANE_RESULT": "", "LANE_STANDING": "true"}, sha),
                                 (0, {"lane_result": "failure", "enabled": "true", "source_sha": sha,
                                      "operation": "check"}, True))
                self.assertEqual(self.run_context({**event, "LANE_RESULT": "", "LANE_STANDING": "true"}, newer),
                                 (0, {"lane_result": "failure", "enabled": "false"}, True))
            for standing in ("yes", "true\nenabled=true"):
                with self.subTest(event=event["GITHUB_EVENT_NAME"], standing=standing):
                    self.assertEqual(self.run_context({**event, "LANE_RESULT": "", "LANE_STANDING": standing}, sha)[0],
                                     1)
        # A lane run's own answer decides; the standing step does not run for it.
        self.assertEqual(self.run_context({**lane, "LANE_RESULT": "ignore", "LANE_STANDING": "true"}, sha),
                         (0, {"enabled": "false"}, False))


class LaneApi:
    """GitHub's answers about one completed lane run on main: the run, its jobs, the newest lane runs on main (each
    other run with its jobs in `other_jobs`, none by default) and CI's completed runs at its commit."""

    RUN_ID = 8001
    SHA = "d" * 40

    def __init__(self, conclusion="success", jobs=(), lane_runs=None, green=True, other_jobs=None, **run):
        self.run = {"id": self.RUN_ID, "path": ".github/workflows/private-deploy.yml", "head_branch": "main",
                    "head_sha": self.SHA, "head_repository": {"full_name": REPOSITORY}, "status": "completed",
                    "conclusion": conclusion, **run}
        self.jobs = [{"name": name, "conclusion": value} for name, value in jobs]
        self.lane_runs = [{"id": self.RUN_ID, "head_branch": "main", "status": "completed",
                           "conclusion": conclusion}] if lane_runs is None else lane_runs
        self.green = [{"id": 7001, "head_sha": self.SHA, "head_branch": "main", "event": "push",
                       "status": "completed", "conclusion": "success" if green else "failure"}]
        self.other_jobs = {identifier: [{"name": name, "conclusion": value} for name, value in jobs]
                           for identifier, jobs in (other_jobs or {}).items()}

    def __call__(self, path):
        base = "/repos/" + REPOSITORY
        answers = {
            f"{base}/actions/runs/{self.RUN_ID}": self.run,
            f"{base}/actions/runs/{self.RUN_ID}/jobs?filter=latest&per_page=100&page=1": {"jobs": self.jobs},
            **{f"{base}/actions/runs/{run['id']}/jobs?filter=latest&per_page=100&page=1": {
                "jobs": self.other_jobs.get(run["id"], [])} for run in self.lane_runs if run["id"] != self.RUN_ID},
            f"{base}/actions/workflows/private-deploy.yml/runs?branch=main&per_page=30": {
                "workflow_runs": self.lane_runs},
            f"{base}/actions/workflows/ci.yml/runs?head_sha={self.SHA}&status=completed&per_page=50": {
                "workflow_runs": self.green},
        }
        return answers[path]


SELECT = ("Select the private lane run", "success")
PLAN = ("Plan the private release / Plan and check private targets", "success")
ADMIT = (private_lane.ADMIT_JOB, "success")
SKIPPED = {name: (name, "skipped") for name in (private_lane.ADMIT_JOB, private_lane.REPORT_JOB,
                                               private_lane.DEFERRED_JOB, private_lane.SETTLED_JOB)}


NEWER = LaneApi.RUN_ID + 5
EARLIER = LaneApi.RUN_ID - 5


def newer(status="in_progress", conclusion=None, own="failure"):
    return [{"id": NEWER, "head_branch": "main", "status": status, "conclusion": conclusion},
            {"id": LaneApi.RUN_ID, "head_branch": "main", "status": "completed", "conclusion": own}]


def earlier(conclusion, own):
    return [{"id": LaneApi.RUN_ID, "head_branch": "main", "status": "completed", "conclusion": own},
            {"id": EARLIER, "head_branch": "main", "status": "completed", "conclusion": conclusion}]


class LaneContextRows(unittest.TestCase):
    """The context's reading of a lane run (private_lane.reconcile), then the context step itself: which runs
    reconcile follows, which fail it (its own failure, or one that stands), and the rare runs it passes over with
    enabled=false."""

    def answer(self, api):
        environment = {"GITHUB_REPOSITORY": REPOSITORY, "LANE_RUN_ID": str(LaneApi.RUN_ID), "LANE_RUN_SHA": LaneApi.SHA}
        try:
            return private_lane.reconcile(environment, api)
        except private_lane.Refused as refused:
            return str(refused)

    def test_rows(self):
        settled = (SELECT, PLAN, ADMIT, (private_lane.SETTLED_JOB, "success"), SKIPPED[private_lane.DEFERRED_JOB],
                   SKIPPED[private_lane.REPORT_JOB])
        deferred = (SELECT, PLAN, ADMIT, (private_lane.DEFERRED_JOB, "success"), SKIPPED[private_lane.SETTLED_JOB],
                    SKIPPED[private_lane.REPORT_JOB])
        superseded = (SELECT, PLAN, ADMIT, SKIPPED[private_lane.DEFERRED_JOB], SKIPPED[private_lane.SETTLED_JOB],
                      SKIPPED[private_lane.REPORT_JOB])
        # select stopped the run (ci_busy, superseded, ci_not_green, the old-mode daily run): only select ran.
        stopped = (SELECT, *SKIPPED.values())
        shadow = (SELECT, PLAN, SKIPPED[private_lane.ADMIT_JOB], (private_lane.REPORT_JOB, "success"),
                  SKIPPED[private_lane.DEFERRED_JOB], SKIPPED[private_lane.SETTLED_JOB])
        released_then_cancelled = (SELECT, PLAN, ADMIT, ("Private deploy / Release pinned private sources", "cancelled"),
                                   (private_lane.SETTLED_JOB, "failure"))
        admit_failed_then_cancelled = (SELECT, PLAN, (private_lane.ADMIT_JOB, "failure"),
                                       SKIPPED[private_lane.SETTLED_JOB])
        admit_running = (SELECT, PLAN, (private_lane.ADMIT_JOB, None))
        rows = (
            ("settled", LaneApi(jobs=settled), ("success", "settled")),
            ("deferred", LaneApi(jobs=deferred), ("success", "deferred")),
            ("ci_not_green", LaneApi(jobs=settled, green=False), ("ignore", "ci_not_green")),
            ("superseded at admit", LaneApi(jobs=superseded), ("ignore", "superseded")),
            ("ci_busy", LaneApi(jobs=stopped), ("ignore", "stopped")),
            ("old-mode run", LaneApi(jobs=shadow), ("ignore", "shadow")),
            ("failure", LaneApi("failure", jobs=released_then_cancelled), ("failure", "failure")),
            ("timed out", LaneApi("timed_out"), ("failure", "timed_out")),
            ("startup failure", LaneApi("startup_failure"), ("failure", "startup_failure")),
            # A newer run takes over once it decided: past admit, settled or deferred. One that failed keeps the
            # failure standing.
            ("newer run past admit", LaneApi("failure", lane_runs=newer(), other_jobs={NEWER: admit_running}),
             ("ignore", "newer_run")),
            ("newer run settled", LaneApi("failure", lane_runs=newer("completed", "success"),
                                          other_jobs={NEWER: settled}), ("ignore", "newer_run")),
            ("newer run deferred", LaneApi("failure", lane_runs=newer("completed", "success"),
                                           other_jobs={NEWER: deferred}), ("ignore", "newer_run")),
            ("newer run failed", LaneApi("failure", lane_runs=newer("completed", "failure")), ("failure", "standing")),
            # A newer run still queued, or short of admit, may yet be skipped (a CI completion it does not follow) or
            # stopped: the failure is reported, and the newer run's own reconcile clears it once it settles.
            ("newer run queued", LaneApi("failure", lane_runs=newer("queued")), ("failure", "failure")),
            ("newer run selecting", LaneApi("failure", lane_runs=newer(), other_jobs={NEWER: ((SELECT[0], None),)}),
             ("failure", "failure")),
            # A newer run that skipped every job, was replaced while pending, or was stopped, decides nothing.
            ("newer run skipped", LaneApi("failure", lane_runs=newer("completed", "skipped")), ("failure", "failure")),
            ("newer run cancelled", LaneApi("failure", lane_runs=newer("completed", "cancelled")),
             ("failure", "failure")),
            ("newer run stopped", LaneApi("failure", lane_runs=newer("completed", "success"),
                                          other_jobs={NEWER: stopped}), ("failure", "failure")),
            ("cancelled after proceeding", LaneApi("cancelled", jobs=released_then_cancelled),
             ("failure", "cancelled")),
            ("cancelled after admit failed", LaneApi("cancelled", jobs=admit_failed_then_cancelled),
             ("failure", "cancelled")),
            ("cancelled after proceeding, newer run", LaneApi("cancelled", jobs=released_then_cancelled,
                                                              lane_runs=newer(own="cancelled"),
                                                              other_jobs={NEWER: admit_running}),
             ("ignore", "newer_run")),
            # A run it passes over still reports a failure no run since has decided past; one a newer run decided
            # past is passed over.
            ("superseded, earlier failure", LaneApi(jobs=superseded, lane_runs=earlier("failure", "success")),
             ("failure", "standing")),
            ("stopped, earlier failure", LaneApi(jobs=stopped, lane_runs=earlier("timed_out", "success")),
             ("failure", "standing")),
            ("old-mode run, earlier failure", LaneApi(jobs=shadow, lane_runs=earlier("failure", "success")),
             ("failure", "standing")),
            ("cancelled pending, earlier failure", LaneApi("cancelled", lane_runs=earlier("failure", "cancelled")),
             ("failure", "standing")),
            ("stopped, earlier settled", LaneApi(jobs=stopped, lane_runs=earlier("success", "success"),
                                                 other_jobs={EARLIER: settled}), ("ignore", "stopped")),
            ("stopped, earlier failure, newer settled",
             LaneApi(jobs=stopped, lane_runs=[*newer("completed", "success", own="success")[:1],
                                              *earlier("failure", "success")], other_jobs={NEWER: settled}),
             ("ignore", "stopped")),
            # Replaced while pending: no job ran.
            ("cancelled pending", LaneApi("cancelled"), ("ignore", "not_proceeded")),
            ("cancelled during select", LaneApi("cancelled", jobs=(("Select the private lane run", "cancelled"),)),
             ("ignore", "not_proceeded")),
            ("running again", LaneApi(status="in_progress", conclusion=None), ("ignore", "running")),
            # A rehearsal never reaches the step (the job-level condition needs main); a run that is not the lane's
            # own on main fails closed.
            ("rehearsal", LaneApi(head_branch="claude/synthetic"), "PRIVATE_LANE_EVENT_INVALID"),
            ("other workflow", LaneApi(path=".github/workflows/ci.yml"), "PRIVATE_LANE_EVENT_INVALID"),
            ("other commit", LaneApi(head_sha="9" * 40), "PRIVATE_LANE_EVENT_INVALID"),
            ("fork", LaneApi(head_repository={"full_name": "synthetic-fork/todofy"}), "PRIVATE_LANE_EVENT_INVALID"),
            ("skipped", LaneApi("skipped", jobs=stopped), "PRIVATE_LANE_EVENT_INVALID"),
        )
        context = ReconcileFollowsTheMode()
        context.jobs = workflow_data(WORKFLOW)["jobs"]
        for label, api, expected in rows:
            with self.subTest(row=label):
                answer = self.answer(api)
                self.assertEqual(answer, expected)
                if not isinstance(answer, tuple):
                    continue
                # Every ignore is enabled=false without a lane result; only a failure fails the run.
                code, outputs, _ = context.run_context({"GITHUB_EVENT_NAME": "workflow_run", "LANE_EVENT": "true",
                                                        "EXPECTED_SOURCE": LaneApi.SHA, "LANE_RESULT": answer[0]},
                                                       LaneApi.SHA)
                self.assertEqual(code, 0)
                self.assertEqual(outputs.get("lane_result", ""), "" if answer[0] == "ignore" else answer[0])
                self.assertEqual(outputs["enabled"], "true" if answer[0] == "success" else "false")


class HomeReportsReconcile(unittest.TestCase):
    def test_home_watches_reconcile_runs_the_lane_starts(self):
        """A failed lane run reaches the owner through Home's reconcile item, not a watch of the lane itself: Home
        watches this workflow, counts runs another workflow's completion started, and passes over skipped runs."""
        source = (REPO / "dashboard/worker/src/github-actions.ts").read_text()
        table = source.split("export const ACTIONS_WORKFLOWS = [", 1)[1].split("] as const;", 1)[0]
        self.assertIn("{ file: '" + WORKFLOW.name + "', code: 'actions_reconcile_failed' }", table)
        self.assertNotIn(LANE.name, table)
        events = re.search(r"const SELF_EVENTS: ReadonlySet<string> = new Set\(\[([^\]]*)\]\)", source).group(1)
        self.assertIn("'workflow_run'", events)
        failed = re.search(r"export const ACTIONS_FAILED_CONCLUSIONS = \[([^\]]*)\]", source).group(1)
        self.assertEqual(failed, "'failure', 'timed_out', 'startup_failure'")
        self.assertIn("const decisive = (run: ListedRun): boolean => run.conclusion === 'success' "
                      "|| failed(run.conclusion);", source)
