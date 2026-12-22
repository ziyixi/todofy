"""Prevent automatic sensitive apply or unverified deployment in the reconciliation workflow."""

import ast
import itertools
import json
import os
import re
import subprocess
import sys
import tempfile
import textwrap
import tomllib
import unittest
from pathlib import Path

import private_lane
from workflow_sources import evaluate, job_condition, uses_status_function, workflow_data

REPO = Path(__file__).absolute().parents[2]
sys.path.insert(0, str(REPO / "tools" / "service-catalog"))
from catalog import load_catalog  # noqa: E402  # importable once the line above extends sys.path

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
        self.assertEqual(
            generate["with"],
            {
                "source-root": ".",
                "generator-root": ".",
                "private-ssh-key": "${{ secrets.TODOFY_PRIVATE_SSH_KEY }}",
                "output-file": "${{ runner.temp }}/private-catalog.json",
                "source": "released",
                "github-token": "${{ github.token }}",
                "source-sha": "${{ needs.context.outputs.source_sha }}",
            },
        )
        checkout = steps[0]
        self.assertEqual(checkout["with"]["ref"], generate["with"]["source-sha"])

    def test_scheduled_inventory_compares_live_private_sources_without_naming_them(self):
        block = job(self.text, "inventory")
        # Deployment records and CI runs on main, read with the job token only.
        # Each permission may carry its explanatory comment.
        commented = r"(?: #.*)?\n"
        self.assertRegex(
            block,
            r"    permissions:\n      contents: read\n"
            + r"      actions: read"
            + commented
            + r"      deployments: read"
            + commented
            + r"    steps:\n",
        )
        step = block.split("      - name: Compare the live private sources with the pinned gitlink\n", 1)[1]
        step = step.split("\n      - ", 1)[0]
        # Scheduled runs, and the run after a settled or deferred private lane run; the check reads no variable.
        self.assertEqual(
            step,
            "        if: >-\n"
            "          ${{ !cancelled()\n"
            "          && (github.event_name == 'schedule' || needs.context.outputs.lane_result == 'success')\n"
            "          && steps.private_catalog.outcome == 'success' }}\n"
            "        env:\n"
            "          GH_TOKEN: ${{ github.token }}\n"
            "        run: python3 .github/scripts/private_revision.py --source-root . "
            '--catalog-file "$RUNNER_TEMP/private-catalog.json"',
        )
        self.assertIn(
            "      - name: Generate registration from the selected private source\n        id: private_catalog\n", block
        )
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
        # After the Private lane, the only path that releases the private application, and after CI's runs the lane
        # does not follow (a dispatch); the context job picks which completions it follows.
        self.assertEqual(
            workflow_data(WORKFLOW)["on"]["workflow_run"],
            {"workflows": ["CI and deploy", "Private lane"], "branches": ["main"], "types": ["completed"]},
        )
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
        self.assertIn('elif [ "$AUTO_REPAIR" = true ]; then\n            operation=repair', guard)
        self.assertIn('if [ "$GITHUB_EVENT_NAME" = workflow_dispatch ] && [ "$LANE_EVENT" != true ]; then', guard)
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
            self.assertIn('main_sha=$(gh api "repos/$GITHUB_REPOSITORY/git/ref/heads/main" --jq .object.sha)', block)
            self.assertIn('if [ "$EXPECTED_SOURCE" = "$main_sha" ]; then', block)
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
        self.assertIn(
            "    outputs:\n      state: ${{ steps.reconcile.outputs.state }}\n"
            "      superseded: ${{ steps.recheck.outputs.superseded }}\n    steps:\n",
            block,
        )

    def test_infra_apply_is_the_only_approved_infrastructure_write(self):
        """A plan the routine repair does not cover is applied by "Infra apply" with the expect line the infra job
        prints; the reconcile keeps no saved plan, approval environment or apply job of its own."""
        jobs = re.findall(r"(?m)^  ([a-z-]+):$", self.text.split("\njobs:\n", 1)[1])
        self.assertEqual(
            jobs, ["context", "infra", "workers", "record-worker", "vps", "inventory", "infra-result", "lane-result"]
        )
        for forbidden in (
            "reviewed_apply",
            "infra-review",
            "approved-apply",
            "INFRA_REVIEWED_APPLY",
            "plan_key",
            "infra_state.py apply",
        ):
            self.assertNotIn(forbidden, self.text)
        self.assertEqual(self.text.count("infra/scripts/infra_state.py"), 3)
        self.assertEqual(self.text.count("infra/scripts/infra_state.py reconcile"), 1)
        self.assertEqual(self.text.count("infra/scripts/infra_state.py token-check"), 2)

    def test_each_cloudflare_token_is_checked_for_expiry_by_the_job_that_already_holds_it(self):
        # The infrastructure job checks its token unless main moved on while it waited for the lock (it runs nothing).
        for name, token, run, condition in (
            (
                "infra",
                "CLOUDFLARE_API_TOKEN: ${{ secrets.CF_API_TOKEN }}",
                "infra_state.py token-check\n",
                "if: ${{ !cancelled() && steps.recheck.outputs.superseded != 'true' }}",
            ),
            (
                "inventory",
                "CF_DEPLOY_TOKEN: ${{ secrets.CF_DEPLOY_TOKEN }}",
                "infra_state.py token-check --token-env CF_DEPLOY_TOKEN\n",
                "if: ${{ !cancelled() }}",
            ),
        ):
            block = job(self.text, name)
            step = re.split(r"\n      [-#]", block.split("token's expiry\n", 1)[1], maxsplit=1)[0] + "\n"
            self.assertIn(condition, step)
            self.assertIn(token, step)
            self.assertTrue(step.endswith(run), step)

    def test_infrastructure_result_runs_after_the_comparison_but_not_during_resume(self):
        block = job(self.text, "infra-result")
        self.assertIn("needs: [context, infra]", block)
        self.assertIn("always()", block)
        self.assertIn("needs.context.outputs.enabled == 'true'", block)
        self.assertIn("needs.context.outputs.operation != 'resume'", block)
        self.assertIn("INFRA_STATE: ${{ needs.infra.outputs.state }}", block)
        self.assertIn("INFRA_SUPERSEDED: ${{ needs.infra.outputs.superseded }}", block)
        self.assertIn("INFRA_RESULT: ${{ needs.infra.result }}", block)
        for forbidden in ("environment:", "permissions:", "uses:", "secrets.", "gh api"):
            self.assertNotIn(forbidden, block)

    def test_infrastructure_result_rejects_unresolved_or_unknown_states(self):
        """A comparison main moved past under the lock compares nothing and passes, as the context job's newer main
        does; any state the comparison reached is judged as before, so needs_manual and repairable never pass, and a
        job that failed, or a flag without a successful job, has no verified result."""
        block = job(self.text, "infra-result")
        script = textwrap.dedent(block.split("        run: |\n", 1)[1])
        cases = (
            # (state, superseded, the infra job's result, exit)
            ("in_sync", "false", "success", 0),
            ("repaired", "false", "success", 0),
            ("", "true", "success", 0),
            ("needs_manual", "false", "success", 1),
            ("needs_manual", "true", "success", 1),
            ("repairable", "false", "success", 1),
            ("repairable", "true", "success", 1),
            ("", "false", "success", 1),
            ("", "", "failure", 1),
            ("", "true", "failure", 1),
            ("", "true", "cancelled", 1),
            ("", "TRUE", "success", 1),
            ("unknown", "true", "success", 1),
            ("$(printf private_marker)", "", "success", 1),
            ("", "$(printf private_marker)", "success", 1),
        )
        for state, superseded, outcome, expected_exit in cases:
            with (
                self.subTest(state=state, superseded=superseded, result=outcome),
                tempfile.TemporaryDirectory() as directory,
            ):
                summary = Path(directory) / "summary.md"
                result = subprocess.run(
                    ["bash", "-e", "-o", "pipefail", "-c", script],
                    env={
                        "INFRA_STATE": state,
                        "INFRA_SUPERSEDED": superseded,
                        "INFRA_RESULT": outcome,
                        "GITHUB_STEP_SUMMARY": str(summary),
                    },
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertEqual(result.returncode, expected_exit, result.stderr)
                message = summary.read_text()
                self.assertTrue(message.strip())
                self.assertNotIn("private_marker", message + result.stdout + result.stderr)
                if expected_exit == 0 and state:
                    self.assertIn("Infrastructure reconciliation verified", message)
                elif expected_exit == 0:
                    self.assertIn("A newer main revision arrived", message)
                    self.assertNotIn("verified", message)
                else:
                    self.assertIn("::error::", result.stdout)
                    self.assertNotIn("A newer main revision", message)
                if state == "needs_manual":
                    self.assertIn("有待人工处理的计划", message)
                    self.assertIn("Infra apply", message)
                if state == "repairable":
                    self.assertIn("repair", message)
                    self.assertIn("Infra apply", message)

    def test_worker_repair_reuses_last_good_recipe_and_app_locks(self):
        block = job(self.text, "workers")
        self.assertIn("uses: ./.github/workflows/worker-release.yml", block)
        self.assertRegex(
            block, r"permissions:\n      contents: read\n      actions: read(?: #.*)?\n      deployments: write"
        )
        self.assertIn("repair: true", block)
        self.assertIn("check_only: ${{ needs.context.outputs.operation == 'check' }}", block)
        self.assertIn("expected_main_sha: ${{ needs.context.outputs.source_sha }}", block)
        self.assertNotIn("source_sha:", block)
        self.assertIn("fail-fast: false", block)
        self.assertIn("secrets: inherit", block)
        self.assertIn("website-relay", block)

    def test_worker_comparisons_run_daily_and_on_dispatch_but_not_after_ci(self):
        """CI's release jobs verify each Worker they publish; comparing every Worker after each main CI raced the ones
        still deploying. Infrastructure, VPS and registration still follow each successful CI dispatch on main and each
        settled or deferred lane run."""
        self.assertIn("github.event_name != 'workflow_run'", job(self.text, "workers"))
        for name in ("infra", "vps", "inventory", "infra-result"):
            self.assertNotIn("workflow_run", job(self.text, name))

    def test_every_worker_app_is_compared_from_its_first_deploy_on(self):
        """The matrix covers every release app and excludes only CHECK_ONLY apps. Namespace capture may
        remain FIRST_DEPLOY_PENDING through the first release; it does not disable that app's reconciliation."""
        block = job(self.text, "workers")
        matrix = block.split("      matrix:\n", 1)[1].split("\n    permissions:\n", 1)[0]
        workflow = workflow_data(WORKFLOW)
        apps = workflow["jobs"]["workers"]["strategy"]["matrix"]["app"]
        self.assertEqual(set(workflow["jobs"]["workers"]["strategy"]["matrix"]), {"app"})
        # The Worker release units: the catalog's, without the assets-only website and its own release workflow.
        workers = {}
        for worker in load_catalog(REPO).workers:
            workers.setdefault(worker["release"], []).append(worker["config"])
        workers.pop("website")
        self.assertEqual(sorted(apps), sorted(workers))
        # Both lists are generated (tools/service-catalog/ci_jobs.py reconcile_region): a new Worker joins both.
        self.assertEqual(workflow["on"]["workflow_dispatch"]["inputs"]["record_app"]["options"], apps)
        pending = constant("tools/service-catalog/inventory.py", "FIRST_DEPLOY_PENDING")
        scripts = {
            app: {tomllib.loads((REPO / path).read_text())["name"] for path in paths} for app, paths in workers.items()
        }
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

    def test_a_vps_release_comes_only_from_a_green_run_that_built_its_recovery_bundle(self):
        """CI builds the recovery bundle whenever it publishes the paired images, so a run whose bundle failed is not
        green; the Deploy workflow folds only green runs (desired.py) and releases the platform unit from them."""
        text = (REPO / ".github/workflows/ci.yml").read_text()
        bundle = job(text, "vps-bootstrap-bundle")
        self.assertIn("needs.newsletter-deploy.result == 'success'", bundle)
        self.assertIn("needs.platform-image.result == 'success'", bundle)
        self.assertNotIn("VPS_DEPLOY_ENABLED", bundle)
        self.assertNotIn("vps-deploy", text)
        self.assertIn("&status=success", (REPO / "tools/deploy-state/desired.py").read_text())
        deploy = job((REPO / ".github/workflows/deploy.yml").read_text(), "platform-deploy")
        self.assertIn("needs.record.outputs.platform_deploy == 'true'", deploy)
        self.assertIn("newsletter-image: ${{ needs.record.outputs.newsletter_image }}", deploy)

    def test_the_recovery_bundle_carries_the_commits_place_on_main(self):
        """The bundle's sequence.json is the commit's place on main's first-parent chain (contracts/host-converge-v1
        "Intent"), counted in the full history the bundle job checks out; another ref passes an empty define, the
        sentinel no host agent accepts. The commit must be on the first-parent chain of main's live tip, fetched into
        its own ref: actions/checkout points origin/main at the commit itself, so a check against it always passes."""
        checkout = workflow_data(REPO / ".github/workflows/ci.yml")["jobs"]["vps-bootstrap-bundle"]["steps"][0]
        self.assertEqual(checkout["uses"], CHECKOUT)
        self.assertEqual(checkout["with"], {"fetch-depth": "0", "persist-credentials": "false"})
        action = (REPO / ".github/actions/package-vps/action.yml").read_text()
        counted = action.index('if [ "$GITHUB_REF" = refs/heads/main ]; then')
        for line in (
            'test "$(git rev-parse --is-shallow-repository)" = false',
            "git fetch --no-tags --quiet origin +refs/heads/main:refs/remotes/origin/main-tip",
            'git rev-list --first-parent refs/remotes/origin/main-tip > "$RUNNER_TEMP/main-first-parent"',
            'grep -qxF "$GITHUB_SHA" "$RUNNER_TEMP/main-first-parent"',
            "sequence=$(git rev-list --count --first-parent HEAD)",
        ):
            self.assertGreater(action.index(line), counted)
            counted = action.index(line)
        # Never the ref actions/checkout reset to this commit.
        self.assertNotIn("--first-parent origin/main ", action)
        self.assertGreater(action.index('"--define=TODOFY_BUNDLE_SEQUENCE=$sequence"'), counted)
        self.assertIn(
            'ctx.var.get("TODOFY_BUNDLE_SEQUENCE", "")',
            (REPO / "tools/bazel/python/bootstrap_bundle.bzl").read_text(),
        )

    def test_the_recovery_bundle_is_also_packed_as_the_one_tar_ci_publishes_and_signs(self):
        """package-vps packs the bundle it copied out of Bazel into one tar (an uploaded directory loses the files'
        modes) and uploads it as its own artifact, which VPS bundle publish pushes and the VPS host workflow signs;
        the 30-day directory artifact stays as it was."""
        action = workflow_data(REPO / ".github/actions/package-vps/action.yml")
        steps = action["runs"]["steps"]
        names = [step.get("name") or step.get("uses", "").split("@")[0] for step in steps]
        pack = names.index("Pack the bundle as one tar")
        copied = next(index for index, step in enumerate(steps) if 'cp -a "$bundle"' in step.get("run", ""))
        self.assertGreater(pack, copied)
        self.assertEqual(
            steps[pack]["run"],
            'python3 tools/vps-bootstrap/host-bundle/bundle_tar.py --bundle "$RUNNER_TEMP/vps-bootstrap-bundle" '
            '--out "$RUNNER_TEMP/vps-bundle/bundle.tar" --github-output "$GITHUB_OUTPUT"',
        )
        # The tar's digest and size are the action's (so the job's) outputs: the publisher and the signer take only
        # these bytes from the artifact, which any job of the run could replace by name.
        self.assertEqual(steps[pack]["id"], "pack")
        self.assertEqual(
            action["outputs"],
            {
                "bundle-sha256": {
                    "description": "the bundle tar's SHA-256, lowercase hex",
                    "value": "${{ steps.pack.outputs.bundle_sha256 }}",
                },
                "bundle-bytes": {
                    "description": "the bundle tar's size in bytes",
                    "value": "${{ steps.pack.outputs.bundle_bytes }}",
                },
            },
        )
        uploads = [step for step in steps if step.get("uses", "").startswith("actions/upload-artifact@")]
        self.assertEqual(len({step["uses"] for step in uploads}), 1)
        self.assertRegex(uploads[0]["uses"], r"^actions/upload-artifact@[0-9a-f]{40}$")
        self.assertEqual(
            [step["with"] for step in uploads],
            [
                {
                    "name": "vps-bootstrap-${{ github.sha }}",
                    "path": "${{ runner.temp }}/vps-bootstrap-bundle",
                    "if-no-files-found": "error",
                    "retention-days": "30",
                },
                {
                    "name": "vps-bundle-${{ github.sha }}",
                    "path": "${{ runner.temp }}/vps-bundle/bundle.tar",
                    "if-no-files-found": "error",
                    "retention-days": "7",
                },
            ],
        )
        self.assertGreater(steps.index(uploads[1]), pack)
        # Deploy's host converge job acts on the image published from the tar: a failed pack or upload fails the job.
        for step in steps:
            self.assertNotIn("continue-on-error", step)
            self.assertNotIn("if", step)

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
CONCLUSIONS = (
    "success",
    "failure",
    "timed_out",
    "startup_failure",
    "cancelled",
    "skipped",
    "neutral",
    "action_required",
    "stale",
)
DECISIVE = ("success", "failure", "timed_out", "startup_failure", "cancelled")
REPOSITORY = "ziyixi/todofy"


def event_context(
    *,
    event="workflow_run",
    name="Private lane",
    conclusion="success",
    branch="main",
    head_repository=REPOSITORY,
    ref="refs/heads/main",
    run_event="workflow_run",
):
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
    }


class ReconcileFollowsTheLane(unittest.TestCase):
    """Which events reconcile follows: a Private lane run on main that decided, a successful CI run on main the lane
    does not follow (a dispatch), the daily run and a dispatch on main; every other event is decided at job level, so
    its run concludes skipped (Home passes over a skipped run, while a success would clear a real failure)."""

    @classmethod
    def setUpClass(cls):
        cls.workflow = workflow_data(WORKFLOW)
        cls.jobs = cls.workflow["jobs"]
        cls.condition = cls.jobs["context"]["if"]

    def starts(self, **changes):
        return evaluate(self.condition, event_context(**changes), strict=True) is True

    def test_explicit_rows(self):
        rows = (
            # (workflow, the source run's own event, conclusion, branch, head repository, starts)
            # Each lane run on main that decided, whatever started it (a CI push run, its daily run, a dispatch).
            ("Private lane", "workflow_run", "success", "main", REPOSITORY, True),
            ("Private lane", "workflow_run", "failure", "main", REPOSITORY, True),
            ("Private lane", "workflow_run", "timed_out", "main", REPOSITORY, True),
            ("Private lane", "workflow_run", "startup_failure", "main", REPOSITORY, True),
            ("Private lane", "workflow_run", "cancelled", "main", REPOSITORY, True),
            ("Private lane", "schedule", "success", "main", REPOSITORY, True),
            ("Private lane", "workflow_dispatch", "failure", "main", REPOSITORY, True),
            # A lane run that skipped every job (a CI completion it does not follow) decides nothing.
            ("Private lane", "workflow_run", "skipped", "main", REPOSITORY, False),
            ("Private lane", "workflow_run", "neutral", "main", REPOSITORY, False),
            ("Private lane", "workflow_run", "action_required", "main", REPOSITORY, False),
            ("Private lane", "workflow_run", "stale", "main", REPOSITORY, False),
            # A rehearsal (a dispatch on another ref) and a fork's run.
            ("Private lane", "workflow_dispatch", "success", "claude/synthetic", REPOSITORY, False),
            ("Private lane", "workflow_dispatch", "failure", "claude/synthetic", REPOSITORY, False),
            ("Private lane", "workflow_run", "failure", "main", "synthetic-fork/todofy", False),
            # A successful CI run on main the lane does not follow: a dispatch (app=all, one application, or a held VPS
            # release resumed), or any other event but push.
            ("CI and deploy", "workflow_dispatch", "success", "main", REPOSITORY, True),
            ("CI and deploy", "schedule", "success", "main", REPOSITORY, True),
            # A CI push run never starts it: its completion starts the lane, whose completion is followed instead.
            ("CI and deploy", "push", "success", "main", REPOSITORY, False),
            ("CI and deploy", "push", "failure", "main", REPOSITORY, False),
            # A CI dispatch that did not succeed, on another branch, or a fork's.
            ("CI and deploy", "workflow_dispatch", "failure", "main", REPOSITORY, False),
            ("CI and deploy", "workflow_dispatch", "cancelled", "main", REPOSITORY, False),
            ("CI and deploy", "workflow_dispatch", "timed_out", "main", REPOSITORY, False),
            ("CI and deploy", "workflow_dispatch", "skipped", "main", REPOSITORY, False),
            ("CI and deploy", "workflow_dispatch", "success", "claude/synthetic", REPOSITORY, False),
            ("CI and deploy", "workflow_dispatch", "success", "main", "synthetic-fork/todofy", False),
            ("CI and deploy", "push", "success", "main", "synthetic-fork/todofy", False),
            # Any other workflow's run never starts it.
            ("Synthetic other workflow", "workflow_dispatch", "success", "main", REPOSITORY, False),
            ("Synthetic other workflow", "push", "success", "main", REPOSITORY, False),
        )
        for name, run_event, conclusion, branch, head, expected in rows:
            with self.subTest(name=name, run_event=run_event, conclusion=conclusion, branch=branch, head=head):
                self.assertIs(
                    self.starts(
                        name=name, run_event=run_event, conclusion=conclusion, branch=branch, head_repository=head
                    ),
                    expected,
                )

    def test_source_by_event_by_conclusion(self):
        """Every combination of source, the source run's event and conclusion, on main and off it, against the
        rule. The lane follows CI's push runs only, so reconcile follows CI's other successful runs itself."""
        for name, run_event, conclusion, branch, head in itertools.product(
            ("CI and deploy", "Private lane", "Synthetic other workflow"),
            ("push", "workflow_dispatch", "schedule", "workflow_run"),
            CONCLUSIONS,
            ("main", "claude/synthetic"),
            (REPOSITORY, "synthetic-fork/todofy"),
        ):
            on_main = branch == "main" and head == REPOSITORY
            expected = on_main and (
                (name == "CI and deploy" and conclusion == "success" and run_event != "push")
                or (name == "Private lane" and conclusion in DECISIVE)
            )
            with self.subTest(name=name, run_event=run_event, conclusion=conclusion, branch=branch, head=head):
                self.assertIs(
                    self.starts(
                        name=name, conclusion=conclusion, branch=branch, head_repository=head, run_event=run_event
                    ),
                    expected,
                )

    def test_a_dispatch_or_the_daily_run_starts_on_main(self):
        for event, ref in itertools.product(
            ("schedule", "workflow_dispatch"), ("refs/heads/main", "refs/heads/claude/synthetic")
        ):
            with self.subTest(event=event, ref=ref):
                self.assertIs(self.starts(event=event, ref=ref), ref == "refs/heads/main")

    def test_reconcile_reads_no_mode_variable(self):
        """The private lane is the only path, so nothing in reconcile, the lane or the private revision check reads
        which path the private release takes."""
        text = WORKFLOW.read_text()
        self.assertEqual(
            sorted(set(re.findall(r"\bvars\.([A-Z_]+)", text))), ["PERSONAL_CLOUD_AUTO_REPAIR", "VPS_DEPLOY_ENABLED"]
        )
        self.assertNotIn("PRIVATE_LANE:", text)
        self.assertNotRegex(LANE.read_text(), r"\bvars\.")
        revision = next(
            step
            for step in self.jobs["inventory"]["steps"]
            if step.get("name") == "Compare the live private sources with the pinned gitlink"
        )
        self.assertEqual(revision["env"], {"GH_TOKEN": "${{ github.token }}"})
        standing = next(step for step in self.jobs["context"]["steps"] if step.get("id") == "standing")
        self.assertEqual(standing["env"], {"GH_TOKEN": "${{ github.token }}"})
        standing_source = (REPO / ".github/scripts/private_lane.py").read_text().split("def standing(", 1)[1]
        self.assertNotIn("PRIVATE_LANE", standing_source.split("\ndef ", 1)[0])
        self.assertNotIn("PRIVATE_LANE", (REPO / ".github/scripts/private_revision.py").read_text())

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
        return {
            name for name, job in self.jobs.items() if name != "context" and job_condition(job, context, jobs=self.jobs)
        }

    def test_a_failed_lane_run_runs_only_the_lane_result_job(self):
        self.assertEqual(self.ran(self.outputs("failure")), {"lane-result"})
        # A settled or deferred lane run is reconciled without a Worker comparison: each Worker CI published was
        # verified by its own release job.
        self.assertEqual(
            self.ran(self.outputs("success", enabled="true")),
            {"infra", "vps", "inventory", "infra-result", "lane-result"},
        )
        # Main moved on after a settled run: nothing to compare at the old commit; the lane result still passes.
        self.assertEqual(self.ran(self.outputs("success")), {"lane-result"})
        # A run reconcile passes over runs nothing after the context job.
        self.assertEqual(self.ran(self.outputs("")), set())
        # After a successful CI dispatch on main: infrastructure, the VPS and registration, without the Workers (CI's
        # release jobs verified each one it published) or the lane result.
        ci = {
            **self.outputs("", enabled="true"),
            "github.event.workflow_run.name": "CI and deploy",
            "github.event.workflow_run.event": "workflow_dispatch",
        }
        self.assertEqual(self.ran(ci), {"infra", "vps", "inventory", "infra-result"})
        # Main moved on after that CI run: nothing is compared.
        self.assertEqual(
            self.ran({**ci, "needs.context.outputs.enabled": "false", "needs.infra.result": "skipped"}), set()
        )
        # After a CI dispatch or the daily run while a lane failure stands: the comparisons run and the lane result
        # fails the run.
        self.assertEqual(
            self.ran({**ci, "needs.context.outputs.lane_result": "failure"}),
            {"infra", "vps", "inventory", "infra-result", "lane-result"},
        )
        # The private revision check runs after a settled or deferred lane run and daily, never after CI (a CI dispatch
        # releases nothing private), whether or not a lane failure stands.
        revision = next(
            step
            for step in self.jobs["inventory"]["steps"]
            if step.get("name") == "Compare the live private sources with the pinned gitlink"
        )
        for event, name, lane_result, expected in (
            ("workflow_run", "CI and deploy", "", False),
            ("workflow_run", "CI and deploy", "failure", False),
            ("workflow_run", "Private lane", "success", True),
            ("schedule", None, "", True),
            ("schedule", None, "failure", True),
            ("workflow_dispatch", None, "", False),
        ):
            with self.subTest(revision=True, event=event, name=name, lane_result=lane_result):
                values = {
                    "github.event_name": event,
                    "github.event.workflow_run.name": name,
                    "needs.context.outputs.lane_result": lane_result,
                    "steps.private_catalog.outcome": "success",
                }
                self.assertIs(evaluate(revision["if"], values, strict=True) is True, expected)
        daily = {
            **self.outputs("failure", enabled="true"),
            "github.event_name": "schedule",
            "github.event.workflow_run.name": None,
        }
        self.assertEqual(self.ran(daily), {"infra", "workers", "vps", "inventory", "infra-result", "lane-result"})
        # A dispatch reads no lane result.
        dispatch = {**daily, "github.event_name": "workflow_dispatch", "needs.context.outputs.lane_result": ""}
        self.assertEqual(self.ran(dispatch), {"infra", "workers", "vps", "inventory", "infra-result"})

    def test_workers_compare_after_the_lanes_daily_run_as_after_the_daily_run(self):
        """The reconcile after the lane's own daily run is a decisive run every day, newer than the daily run's on
        most days: it compares every Worker as the daily run does, so its success does not clear a Worker failure the
        daily run found. The reconcile after a lane run that CI or a dispatch started, and a CI-triggered one, still
        leave Workers to CI's release jobs."""
        workers = self.jobs["workers"]

        def compares(event, name, run_event, enabled="true", operation="check", *, context="success", lane_run=None):
            values = {
                "inputs.lane_run": lane_run,
                "github.event_name": event,
                "github.event.workflow_run.name": name,
                "github.event.workflow_run.event": run_event,
                "needs.context.result": context,
                "needs.context.outputs.enabled": enabled,
                "needs.context.outputs.operation": operation,
            }
            return job_condition(workers, values, strict=True, jobs=self.jobs)

        rows = (
            # (event, source workflow, the source run's own event, enabled, operation, compares)
            # The lane's daily run settled or deferred: as the daily run.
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
            ("workflow_run", "CI and deploy", "workflow_dispatch", "true", "repair", False),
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
        # A dispatch from a lane run Deploy started compares what the reconcile after any other lane run compares.
        self.assertIs(compares("workflow_dispatch", None, None, lane_run=""), True)
        for operation in ("check", "repair"):
            self.assertIs(compares("workflow_dispatch", None, None, operation=operation, lane_run="7"), False)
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
            expected = (
                enabled == "true"
                and operation in ("check", "repair")
                and (not run or (name == "Private lane" and run_event == "schedule"))
            )
            with self.subTest(event=event, name=name, run_event=run_event, enabled=enabled, operation=operation):
                self.assertIs(compares(event, name, run_event, enabled, operation), expected)
        # The reconcile after the lane's daily run starts.
        self.assertIs(self.starts(name="Private lane", run_event="schedule"), True)
        # The whole run after the lane's daily run that settled: everything the daily run compares, and the lane result.
        daily_lane = {**self.outputs("success", enabled="true"), "github.event.workflow_run.event": "schedule"}
        self.assertEqual(self.ran(daily_lane), {"infra", "workers", "vps", "inventory", "infra-result", "lane-result"})
        after_ci = {**daily_lane, "github.event.workflow_run.event": "workflow_run"}
        self.assertEqual(self.ran(after_ci), {"infra", "vps", "inventory", "infra-result", "lane-result"})
        self.assertEqual(
            self.ran({**daily_lane, "needs.context.outputs.enabled": "false", "needs.infra.result": "skipped"}),
            {"lane-result"},
        )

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
                completed = subprocess.run(
                    ["bash", "-e", "-c", script],
                    capture_output=True,
                    text=True,
                    check=False,
                    env={"PATH": os.environ["PATH"], "LANE_RESULT": result, "GITHUB_STEP_SUMMARY": str(summary)},
                )
                self.assertEqual(completed.returncode, expected_exit)
                self.assertTrue(summary.read_text().strip())
                self.assertEqual(completed.stdout, "::error::PRIVATE_LANE_FAILED\n" if expected_exit else "")

    def test_the_context_reads_a_lane_run_with_the_lane_script_and_main_checked_out(self):
        context = self.jobs["context"]
        self.assertEqual(context["permissions"], {"contents": "read", "actions": "read"})
        self.assertEqual(context["outputs"]["lane_result"], "${{ steps.context.outputs.lane_result }}")
        lane_event = (
            "inputs.lane_run != '' || (github.event_name == 'workflow_run' && "
            "github.event.workflow_run.name == 'Private lane')"
        )
        checkout, wait, lane, standing, step = context["steps"]
        self.assertEqual(checkout["uses"], CHECKOUT)
        self.assertEqual(checkout["with"], {"ref": "${{ github.sha }}", "persist-credentials": "false"})
        self.assertEqual(" ".join(lane["if"].split()), lane_event)
        self.assertEqual(lane["id"], "lane")
        self.assertEqual(
            lane["env"],
            {
                "GH_TOKEN": "${{ github.token }}",
                "LANE_RUN_ID": "${{ inputs.lane_run || github.event.workflow_run.id }}",
                "LANE_RUN_SHA": "${{ inputs.lane_sha || github.event.workflow_run.head_sha }}",
            },
        )
        self.assertEqual(
            lane["run"], 'python3 .github/scripts/private_lane.py reconcile --github-output "$GITHUB_OUTPUT"'
        )
        self.assertEqual(step["id"], "context")
        self.assertEqual(step["env"]["LANE_EVENT"], "${{ " + lane_event + " }}")
        self.assertEqual(step["env"]["LANE_RESULT"], "${{ steps.lane.outputs.result }}")
        self.assertEqual(step["env"]["LANE_STANDING"], "${{ steps.standing.outputs.failed }}")
        # The daily run and a CI-triggered run read whether a lane failure stands; a dispatch and a lane run do not. A
        # dispatch that names the lane run that started it reads that run, once it completed.
        self.assertEqual(standing["id"], "standing")
        self.assertEqual(standing["env"], {"GH_TOKEN": "${{ github.token }}"})
        self.assertEqual(
            standing["run"], 'python3 .github/scripts/private_lane.py standing --github-output "$GITHUB_OUTPUT"'
        )
        for event, name, lane_run, reads in (
            ("schedule", None, None, True),
            ("workflow_run", "CI and deploy", None, True),
            ("workflow_run", "Private lane", None, False),
            ("workflow_dispatch", None, "", False),
            ("workflow_dispatch", None, "7", False),
        ):
            with self.subTest(event=event, name=name, lane_run=lane_run):
                follows = name == "Private lane" or lane_run == "7"
                values = {
                    "github.event_name": event,
                    "github.event.workflow_run.name": name,
                    "github.event.workflow_run.head_sha": "source run" if event == "workflow_run" else None,
                    "github.sha": "main",
                    "inputs.lane_run": lane_run,
                    "inputs.lane_sha": "lane run" if lane_run else lane_run,
                }
                self.assertIs(evaluate(standing["if"], values, strict=True), reads)
                self.assertIs(evaluate(checkout["if"], values, strict=True), reads or follows)
                self.assertIs(evaluate(wait["if"], values, strict=True), lane_run == "7")
                self.assertIs(evaluate(lane["if"], values, strict=True), follows)
                self.assertIs(evaluate(step["env"]["LANE_EVENT"], values, strict=True), follows)
                # The expected source stays the commit of the run this one follows.
                source = "lane run" if lane_run else "source run" if event == "workflow_run" else "main"
                self.assertEqual(evaluate(step["env"]["EXPECTED_SOURCE"], values, strict=True), source)
        # The lane step runs the script with its arguments only (python3 here is a stub, never the system one).
        with tempfile.TemporaryDirectory() as directory:
            folder = Path(directory)
            stub = folder / "bin" / "python3"
            stub.parent.mkdir()
            record = folder / "arguments"
            stub.write_text('#!/bin/sh\nfor argument in "$@"; do printf \'%s\\n\' "$argument"; done > "$RECORD"\n')
            stub.chmod(0o755)
            for script, operation in ((lane["run"], "reconcile"), (standing["run"], "standing")):
                completed = subprocess.run(
                    ["bash", "-e", "-c", script],
                    cwd=REPO,
                    capture_output=True,
                    text=True,
                    check=False,
                    env={
                        "PATH": f"{stub.parent}{os.pathsep}{os.environ['PATH']}",
                        "RECORD": str(record),
                        "GITHUB_OUTPUT": "synthetic-output",
                    },
                )
                self.assertEqual(completed.returncode, 0, completed.stderr)
                self.assertEqual(
                    record.read_text().splitlines(),
                    [".github/scripts/private_lane.py", operation, "--github-output", "synthetic-output"],
                )

    def test_a_dispatch_waits_for_the_lane_run_that_started_it(self):
        [wait] = [step for step in self.jobs["context"]["steps"] if step.get("if") == "inputs.lane_run != ''"]
        self.assertEqual(wait["env"], {"GH_TOKEN": "${{ github.token }}", "LANE_RUN_ID": "${{ inputs.lane_run }}"})
        self.assertNotIn("${{", wait["run"])
        # (the input, the run's status in each read, the exit code, the reads made, the log line)
        for lane_run, answers, code, reads, line in (
            ("7", ["completed"], 0, 1, ""),
            ("7", ["in_progress", "", "completed"], 0, 3, ""),
            ("7", ["in_progress"] * 30, 1, 20, "::error::PRIVATE_LANE_STILL_RUNNING\n"),
            ("7/jobs", ["completed"], 1, 0, "::error::PRIVATE_LANE_INPUT_INVALID\n"),
            ("7\n8", ["completed"], 1, 0, "::error::PRIVATE_LANE_INPUT_INVALID\n"),
            ("0", ["completed"], 1, 0, "::error::PRIVATE_LANE_INPUT_INVALID\n"),
        ):
            with self.subTest(lane_run=lane_run, code=code, reads=reads), tempfile.TemporaryDirectory() as directory:
                folder = Path(directory)
                calls = folder / "calls"
                calls.write_text("")
                (folder / "answers").write_text("".join(f"{answer}\n" for answer in answers))
                (folder / "sleep").write_text("#!/bin/sh\n")
                # An empty answer is a read that failed.
                (folder / "gh").write_text(
                    f'#!/bin/sh\necho "$*" >> "{calls}"\n'
                    f'answer=$(sed -n "$(wc -l < "{calls}" | tr -d " ")p" "{folder}/answers")\n'
                    '[ -n "$answer" ] && echo "$answer"\n'
                )
                for name in ("sleep", "gh"):
                    (folder / name).chmod(0o755)
                result = subprocess.run(
                    ["bash", "-e", "-c", wait["run"]],
                    env={
                        "PATH": f"{folder}{os.pathsep}{os.environ['PATH']}",
                        "GITHUB_REPOSITORY": "o/r",
                        "LANE_RUN_ID": lane_run,
                    },
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertEqual((result.returncode, result.stdout), (code, line), result.stderr)
                self.assertEqual(calls.read_text(), "api repos/o/r/actions/runs/7 --jq .status\n" * reads)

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
                ["bash", "-e", "-o", "pipefail", "-c", script],
                capture_output=True,
                text=True,
                check=False,
                env={
                    "PATH": f"{stub.parent}{os.pathsep}{os.environ['PATH']}",
                    "GITHUB_OUTPUT": str(output),
                    "GITHUB_STEP_SUMMARY": str(summary),
                    "GITHUB_REPOSITORY": REPOSITORY,
                    "REQUESTED_OPERATION": "",
                    "AUTO_REPAIR": "",
                    **environment,
                },
            )
            values = dict(line.split("=", 1) for line in output.read_text().splitlines())
            return completed.returncode, values, calls.exists()

    def test_the_context_step_turns_the_lane_answer_into_outputs(self):
        sha, newer = "d" * 40, "9" * 40
        lane = {"GITHUB_EVENT_NAME": "workflow_run", "LANE_EVENT": "true", "EXPECTED_SOURCE": sha}
        # A failed lane run: nothing else runs, without reading main.
        self.assertEqual(
            self.run_context({**lane, "LANE_RESULT": "failure"}, sha),
            (0, {"lane_result": "failure", "enabled": "false"}, False),
        )
        self.assertEqual(self.run_context({**lane, "LANE_RESULT": "ignore"}, sha), (0, {"enabled": "false"}, False))
        self.assertEqual(
            self.run_context({**lane, "LANE_RESULT": "success"}, sha),
            (0, {"lane_result": "success", "enabled": "true", "source_sha": sha, "operation": "check"}, True),
        )
        # Settled, but main moved on: the newer commit's own lane run is reconciled.
        self.assertEqual(
            self.run_context({**lane, "LANE_RESULT": "success"}, newer),
            (0, {"lane_result": "success", "enabled": "false"}, True),
        )
        for result in ("", "unknown", "success\nenabled=true"):
            with self.subTest(result=result):
                self.assertEqual(self.run_context({**lane, "LANE_RESULT": result}, sha)[0], 1)
        # A CI run, the daily run and a dispatch read no lane answer; with no lane failure standing (or none read, as
        # in a dispatch) they run as before.
        for event in (
            {"GITHUB_EVENT_NAME": "workflow_run", "LANE_EVENT": "false", "EXPECTED_SOURCE": sha},
            {"GITHUB_EVENT_NAME": "schedule", "LANE_EVENT": "false", "EXPECTED_SOURCE": sha},
            {
                "GITHUB_EVENT_NAME": "workflow_dispatch",
                "LANE_EVENT": "false",
                "EXPECTED_SOURCE": sha,
                "REQUESTED_OPERATION": "check",
            },
        ):
            for standing in ("false", ""):
                with self.subTest(event=event["GITHUB_EVENT_NAME"], standing=standing):
                    self.assertEqual(
                        self.run_context({**event, "LANE_RESULT": "", "LANE_STANDING": standing}, sha),
                        (0, {"enabled": "true", "source_sha": sha, "operation": "check"}, True),
                    )
            # A lane failure stands: the comparisons still run and the lane result fails the run, even when main
            # moved on.
            with self.subTest(event=event["GITHUB_EVENT_NAME"], standing="true"):
                self.assertEqual(
                    self.run_context({**event, "LANE_RESULT": "", "LANE_STANDING": "true"}, sha),
                    (0, {"lane_result": "failure", "enabled": "true", "source_sha": sha, "operation": "check"}, True),
                )
                self.assertEqual(
                    self.run_context({**event, "LANE_RESULT": "", "LANE_STANDING": "true"}, newer),
                    (0, {"lane_result": "failure", "enabled": "false"}, True),
                )
            for standing in ("yes", "true\nenabled=true"):
                with self.subTest(event=event["GITHUB_EVENT_NAME"], standing=standing):
                    self.assertEqual(
                        self.run_context({**event, "LANE_RESULT": "", "LANE_STANDING": standing}, sha)[0], 1
                    )
        # A dispatch from a lane run Deploy started is that lane run's reconcile: the lane answer decides, and the
        # operation is the automatic one, never the dispatch input's default.
        started = {**lane, "GITHUB_EVENT_NAME": "workflow_dispatch", "REQUESTED_OPERATION": "check"}
        for auto_repair, operation in (("", "check"), ("true", "repair")):
            with self.subTest(auto_repair=auto_repair):
                self.assertEqual(
                    self.run_context({**started, "LANE_RESULT": "success", "AUTO_REPAIR": auto_repair}, sha),
                    (0, {"lane_result": "success", "enabled": "true", "source_sha": sha, "operation": operation}, True),
                )
        self.assertEqual(
            self.run_context({**started, "LANE_RESULT": "failure"}, sha),
            (0, {"lane_result": "failure", "enabled": "false"}, False),
        )
        # A lane run's own answer decides; the standing step does not run for it.
        self.assertEqual(
            self.run_context({**lane, "LANE_RESULT": "ignore", "LANE_STANDING": "true"}, sha),
            (0, {"enabled": "false"}, False),
        )


class LaneApi:
    """GitHub's answers about one completed lane run on main: the run, its jobs, the newest lane runs on main (each
    other run with its jobs in `other_jobs`, none by default) and CI's completed runs at its commit."""

    RUN_ID = 8001
    SHA = "d" * 40

    def __init__(self, conclusion="success", jobs=(), lane_runs=None, green=True, other_jobs=None, **run):
        self.run = {
            "id": self.RUN_ID,
            "path": ".github/workflows/private-deploy.yml",
            "head_branch": "main",
            "head_sha": self.SHA,
            "head_repository": {"full_name": REPOSITORY},
            "status": "completed",
            "conclusion": conclusion,
            **run,
        }
        self.jobs = [{"name": name, "conclusion": value} for name, value in jobs]
        self.lane_runs = (
            [{"id": self.RUN_ID, "head_branch": "main", "status": "completed", "conclusion": conclusion}]
            if lane_runs is None
            else lane_runs
        )
        self.green = [
            {
                "id": 7001,
                "head_sha": self.SHA,
                "head_branch": "main",
                "event": "push",
                "status": "completed",
                "conclusion": "success" if green else "failure",
            }
        ]
        self.other_jobs = {
            identifier: [{"name": name, "conclusion": value} for name, value in jobs]
            for identifier, jobs in (other_jobs or {}).items()
        }

    def __call__(self, path):
        base = "/repos/" + REPOSITORY
        answers = {
            f"{base}/actions/runs/{self.RUN_ID}": self.run,
            f"{base}/actions/runs/{self.RUN_ID}/jobs?filter=latest&per_page=100&page=1": {"jobs": self.jobs},
            **{
                f"{base}/actions/runs/{run['id']}/jobs?filter=latest&per_page=100&page=1": {
                    "jobs": self.other_jobs.get(run["id"], [])
                }
                for run in self.lane_runs
                if run["id"] != self.RUN_ID
            },
            f"{base}/actions/workflows/private-deploy.yml/runs?branch=main&per_page=30": {
                "workflow_runs": self.lane_runs
            },
            f"{base}/actions/workflows/ci.yml/runs?head_sha={self.SHA}&per_page=50": {"workflow_runs": self.green},
        }
        return answers[path]


SELECT = ("Select the private lane run", "success")
PLAN = ("Plan the private release / Plan and check private targets", "success")
ADMIT = (private_lane.ADMIT_JOB, "success")
SKIPPED = {
    name: (name, "skipped") for name in (private_lane.ADMIT_JOB, private_lane.DEFERRED_JOB, private_lane.SETTLED_JOB)
}
# A job of the lane runs from before the lane released, which only compared: such a run decided nothing.
EARLIER_REPORT = "Report the shadow comparison"


NEWER = LaneApi.RUN_ID + 5
EARLIER = LaneApi.RUN_ID - 5


def newer(status="in_progress", conclusion=None, own="failure"):
    return [
        {"id": NEWER, "head_branch": "main", "status": status, "conclusion": conclusion},
        {"id": LaneApi.RUN_ID, "head_branch": "main", "status": "completed", "conclusion": own},
    ]


def earlier(conclusion, own):
    return [
        {"id": LaneApi.RUN_ID, "head_branch": "main", "status": "completed", "conclusion": own},
        {"id": EARLIER, "head_branch": "main", "status": "completed", "conclusion": conclusion},
    ]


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
        settled = (SELECT, PLAN, ADMIT, (private_lane.SETTLED_JOB, "success"), SKIPPED[private_lane.DEFERRED_JOB])
        deferred = (SELECT, PLAN, ADMIT, (private_lane.DEFERRED_JOB, "success"), SKIPPED[private_lane.SETTLED_JOB])
        superseded = (SELECT, PLAN, ADMIT, SKIPPED[private_lane.DEFERRED_JOB], SKIPPED[private_lane.SETTLED_JOB])
        # select stopped the run (ci_busy, superseded, ci_not_green): only select ran.
        stopped = (SELECT, *SKIPPED.values())
        # A run from before the lane released: its admit skipped, it only compared.
        compared = (
            SELECT,
            PLAN,
            SKIPPED[private_lane.ADMIT_JOB],
            (EARLIER_REPORT, "success"),
            SKIPPED[private_lane.DEFERRED_JOB],
            SKIPPED[private_lane.SETTLED_JOB],
        )
        released_then_cancelled = (
            SELECT,
            PLAN,
            ADMIT,
            ("Private deploy / Release pinned private sources", "cancelled"),
            (private_lane.SETTLED_JOB, "failure"),
        )
        admit_failed_then_cancelled = (
            SELECT,
            PLAN,
            (private_lane.ADMIT_JOB, "failure"),
            SKIPPED[private_lane.SETTLED_JOB],
        )
        admit_running = (SELECT, PLAN, (private_lane.ADMIT_JOB, None))
        rows = (
            ("settled", LaneApi(jobs=settled), ("success", "settled")),
            ("deferred", LaneApi(jobs=deferred), ("success", "deferred")),
            ("ci_not_green", LaneApi(jobs=settled, green=False), ("ignore", "ci_not_green")),
            ("superseded at admit", LaneApi(jobs=superseded), ("ignore", "superseded")),
            ("ci_busy", LaneApi(jobs=stopped), ("ignore", "stopped")),
            ("run from before the lane released", LaneApi(jobs=compared), ("ignore", "stopped")),
            ("failure", LaneApi("failure", jobs=released_then_cancelled), ("failure", "failure")),
            ("timed out", LaneApi("timed_out"), ("failure", "timed_out")),
            ("startup failure", LaneApi("startup_failure"), ("failure", "startup_failure")),
            # A newer run takes over once it decided: past admit, settled or deferred. One that failed keeps the
            # failure standing.
            (
                "newer run past admit",
                LaneApi("failure", lane_runs=newer(), other_jobs={NEWER: admit_running}),
                ("ignore", "newer_run"),
            ),
            (
                "newer run settled",
                LaneApi("failure", lane_runs=newer("completed", "success"), other_jobs={NEWER: settled}),
                ("ignore", "newer_run"),
            ),
            (
                "newer run deferred",
                LaneApi("failure", lane_runs=newer("completed", "success"), other_jobs={NEWER: deferred}),
                ("ignore", "newer_run"),
            ),
            ("newer run failed", LaneApi("failure", lane_runs=newer("completed", "failure")), ("failure", "standing")),
            # A newer run still queued, or short of admit, may yet be skipped (a CI completion it does not follow) or
            # stopped: the failure is reported, and the newer run's own reconcile clears it once it settles.
            ("newer run queued", LaneApi("failure", lane_runs=newer("queued")), ("failure", "failure")),
            (
                "newer run selecting",
                LaneApi("failure", lane_runs=newer(), other_jobs={NEWER: ((SELECT[0], None),)}),
                ("failure", "failure"),
            ),
            # A newer run that skipped every job, was replaced while pending, or was stopped, decides nothing.
            ("newer run skipped", LaneApi("failure", lane_runs=newer("completed", "skipped")), ("failure", "failure")),
            (
                "newer run cancelled",
                LaneApi("failure", lane_runs=newer("completed", "cancelled")),
                ("failure", "failure"),
            ),
            (
                "newer run stopped",
                LaneApi("failure", lane_runs=newer("completed", "success"), other_jobs={NEWER: stopped}),
                ("failure", "failure"),
            ),
            (
                "cancelled after proceeding",
                LaneApi("cancelled", jobs=released_then_cancelled),
                ("failure", "cancelled"),
            ),
            (
                "cancelled after admit failed",
                LaneApi("cancelled", jobs=admit_failed_then_cancelled),
                ("failure", "cancelled"),
            ),
            (
                "cancelled after proceeding, newer run",
                LaneApi(
                    "cancelled",
                    jobs=released_then_cancelled,
                    lane_runs=newer(own="cancelled"),
                    other_jobs={NEWER: admit_running},
                ),
                ("ignore", "newer_run"),
            ),
            # A run it passes over still reports a failure no run since has decided past; one a newer run decided
            # past is passed over.
            (
                "superseded, earlier failure",
                LaneApi(jobs=superseded, lane_runs=earlier("failure", "success")),
                ("failure", "standing"),
            ),
            (
                "stopped, earlier failure",
                LaneApi(jobs=stopped, lane_runs=earlier("timed_out", "success")),
                ("failure", "standing"),
            ),
            (
                "run from before the lane released, earlier failure",
                LaneApi(jobs=compared, lane_runs=earlier("failure", "success")),
                ("failure", "standing"),
            ),
            (
                "cancelled pending, earlier failure",
                LaneApi("cancelled", lane_runs=earlier("failure", "cancelled")),
                ("failure", "standing"),
            ),
            (
                "stopped, earlier settled",
                LaneApi(jobs=stopped, lane_runs=earlier("success", "success"), other_jobs={EARLIER: settled}),
                ("ignore", "stopped"),
            ),
            (
                "stopped, earlier failure, newer settled",
                LaneApi(
                    jobs=stopped,
                    lane_runs=[*newer("completed", "success", own="success")[:1], *earlier("failure", "success")],
                    other_jobs={NEWER: settled},
                ),
                ("ignore", "stopped"),
            ),
            # Replaced while pending: no job ran.
            ("cancelled pending", LaneApi("cancelled"), ("ignore", "not_proceeded")),
            (
                "cancelled during select",
                LaneApi("cancelled", jobs=(("Select the private lane run", "cancelled"),)),
                ("ignore", "not_proceeded"),
            ),
            ("running again", LaneApi(status="in_progress", conclusion=None), ("ignore", "running")),
            # A rehearsal never reaches the step (the job-level condition needs main); a run that is not the lane's
            # own on main fails closed.
            ("rehearsal", LaneApi(head_branch="claude/synthetic"), "PRIVATE_LANE_EVENT_INVALID"),
            ("other workflow", LaneApi(path=".github/workflows/ci.yml"), "PRIVATE_LANE_EVENT_INVALID"),
            ("other commit", LaneApi(head_sha="9" * 40), "PRIVATE_LANE_EVENT_INVALID"),
            ("fork", LaneApi(head_repository={"full_name": "synthetic-fork/todofy"}), "PRIVATE_LANE_EVENT_INVALID"),
            ("skipped", LaneApi("skipped", jobs=stopped), "PRIVATE_LANE_EVENT_INVALID"),
        )
        context = ReconcileFollowsTheLane()
        context.jobs = workflow_data(WORKFLOW)["jobs"]
        for label, api, expected in rows:
            with self.subTest(row=label):
                answer = self.answer(api)
                self.assertEqual(answer, expected)
                if not isinstance(answer, tuple):
                    continue
                # Every ignore is enabled=false without a lane result; only a failure fails the run.
                code, outputs, _ = context.run_context(
                    {
                        "GITHUB_EVENT_NAME": "workflow_run",
                        "LANE_EVENT": "true",
                        "EXPECTED_SOURCE": LaneApi.SHA,
                        "LANE_RESULT": answer[0],
                    },
                    LaneApi.SHA,
                )
                self.assertEqual(code, 0)
                self.assertEqual(outputs.get("lane_result", ""), "" if answer[0] == "ignore" else answer[0])
                self.assertEqual(outputs["enabled"], "true" if answer[0] == "success" else "false")


class HomeReportsReconcile(unittest.TestCase):
    def test_home_watches_reconcile_runs_the_lane_starts(self):
        """A failed lane run reaches the owner through Home's reconcile item, not a watch of the lane itself: Home
        watches this workflow, counts runs another workflow's completion started, and passes over skipped runs."""
        source = (REPO / "dashboard/worker/src/github-actions.ts").read_text()
        copy = json.loads((REPO / "dashboard/worker/src/actions-workflows.json").read_text())
        codes = {entry["file"]: entry["code"] for entry in copy["workflows"]}
        self.assertEqual(codes.get(WORKFLOW.name), "actions_reconcile_failed")
        self.assertNotIn(LANE.name, codes)
        events = re.search(r"const SELF_EVENTS: ReadonlySet<string> = new Set\(\[([^\]]*)\]\)", source).group(1)
        self.assertIn("'workflow_run'", events)
        failed = re.search(r"export const ACTIONS_FAILED_CONCLUSIONS = \[([^\]]*)\]", source).group(1)
        self.assertEqual(failed, "'failure', 'timed_out', 'startup_failure'")
        self.assertIn(
            "const decisive = (run: ListedRun): boolean => run.conclusion === 'success' || failed(run.conclusion);",
            source,
        )


RELEASE = REPO / ".github/workflows/worker-release.yml"
REVIEWED, MOVED = "d" * 40, "e" * 40
# control.main prepare with a GitHub that answers only main's head, and a receipt reader that names a last verified
# release: (exit code, GITHUB_OUTPUT, what it printed). Its module names are generic, so it runs in a child process.
PREPARE = """
import io
import json
import os
import sys
import tempfile
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0, "tools/cloud-release")
import control

head, reviewed, arguments = sys.argv[1], sys.argv[2], json.loads(sys.argv[3])

class Github:
    def call(self, path, **options):
        assert options.get("method", "GET") == "GET" and path == "/repos/example/cloud/git/ref/heads/main", path
        return {"object": {"sha": head}}

with tempfile.TemporaryDirectory() as directory:
    output, environment = Path(directory) / "output", Path(directory) / "environment"
    inputs = {"GITHUB_REPOSITORY": "example/cloud", "GITHUB_REF": "refs/heads/main", "GITHUB_SHA": reviewed,
              "GITHUB_OUTPUT": str(output), "GITHUB_ENV": str(environment)}
    printed = io.StringIO()
    with patch.dict(os.environ, inputs), patch.object(control, "Api", return_value=Github()), \\
         patch.object(control, "last_good", return_value={"sha": "c" * 40}), \\
         patch.object(control, "receipt", side_effect=AssertionError("no receipt is read")), \\
         patch.object(sys, "argv", ["control.py", *arguments]), redirect_stdout(printed):
        code = control.main()
    print(json.dumps([code, output.read_text() if output.exists() else "", printed.getvalue()]))
"""


def step_runs(step, values):
    """Whether Actions runs a step after every earlier step succeeded: its `if`, with `success() &&` in front when it
    calls no status function."""
    expression = step.get("if", "success()").strip()
    if expression.startswith("${{") and expression.endswith("}}"):
        expression = expression[3:-2].strip()
    if not uses_status_function(expression):
        expression = "success() && (" + expression + ")"
    return evaluate(expression, values, needs=[], strict=True) is True


class SupersededWhileWaiting(unittest.TestCase):
    """Main moved on while a comparison job waited for its lock (infrastructure, the VPS, each Worker): the job records
    superseded=true, runs nothing more and succeeds, as the context job passes over a newer main before any lock; a
    real failure still fails, and so does a lane failure that stands, a resume or a receipt completion."""

    @classmethod
    def setUpClass(cls):
        cls.jobs = workflow_data(WORKFLOW)["jobs"]
        cls.release = workflow_data(RELEASE)["jobs"]

    def recheck(self, name, main_sha, *, expected=REVIEWED, operation="check", gh_exit=0):
        """The job's recheck step under bash -e (Actions' default shell) with a stub `gh` that answers main's head:
        (exit code, outputs, summary, stdout)."""
        step = next(step for step in self.jobs[name]["steps"] if step.get("id") == "recheck")
        with tempfile.TemporaryDirectory() as directory:
            folder = Path(directory)
            stub = folder / "bin" / "gh"
            stub.parent.mkdir()
            stub.write_text(f"#!/bin/sh\necho '{main_sha}'\nexit {gh_exit}\n")
            stub.chmod(0o755)
            output, summary = folder / "output", folder / "summary"
            completed = subprocess.run(
                ["bash", "-e", "-c", step["run"]],
                capture_output=True,
                text=True,
                check=False,
                env={
                    "PATH": f"{stub.parent}{os.pathsep}{os.environ['PATH']}",
                    "GITHUB_OUTPUT": str(output),
                    "GITHUB_STEP_SUMMARY": str(summary),
                    "GITHUB_REPOSITORY": REPOSITORY,
                    "EXPECTED_SOURCE": expected,
                    "RECONCILE_OPERATION": operation,
                },
            )
            outputs = dict(line.split("=", 1) for line in output.read_text().splitlines()) if output.exists() else {}
            return completed.returncode, outputs, summary.read_text() if summary.exists() else "", completed.stdout

    def test_the_recheck_steps_mark_a_newer_main_superseded(self):
        lock = {"infra": "infrastructure lock", "vps": "VPS lock"}
        for name in ("infra", "vps"):
            step = next(step for step in self.jobs[name]["steps"] if step.get("id") == "recheck")
            self.assertEqual(step["env"]["EXPECTED_SOURCE"], "${{ needs.context.outputs.source_sha }}")
            self.assertEqual(self.jobs[name]["steps"].index(step), 2)
            for operation in ("check", "repair"):
                with self.subTest(job=name, operation=operation):
                    # Main is still the revision the run compares: the comparison goes on.
                    self.assertEqual(
                        self.recheck(name, REVIEWED, operation=operation), (0, {"superseded": "false"}, "", "")
                    )
                    # Main moved on: superseded, said in the summary.
                    code, outputs, summary, _ = self.recheck(name, MOVED, operation=operation)
                    self.assertEqual((code, outputs), (0, {"superseded": "true"}))
                    self.assertIn("A newer main revision arrived while this job waited for the " + lock[name], summary)
            # A real failure still fails, and never as superseded: an unreadable or failed read, or no source.
            for main_sha, expected, gh_exit in (
                (MOVED, REVIEWED, 1),
                (REVIEWED, REVIEWED, 1),
                ("null", REVIEWED, 0),
                ("", REVIEWED, 0),
                (MOVED.upper(), REVIEWED, 0),
                (MOVED[:39], REVIEWED, 0),
                (MOVED, "", 0),
                (MOVED, REVIEWED.upper(), 0),
            ):
                with self.subTest(job=name, main=main_sha, expected=expected, gh_exit=gh_exit):
                    code, outputs, summary, _ = self.recheck(name, main_sha, expected=expected, gh_exit=gh_exit)
                    self.assertNotEqual(code, 0)
                    self.assertEqual(outputs, {})
                    self.assertNotIn("A newer main revision", summary)
        # A resume the owner asked for fails when main moved on, so it is dispatched again; on the same main it goes on.
        self.assertEqual(self.recheck("vps", REVIEWED, operation="resume"), (0, {"superseded": "false"}, "", ""))
        code, outputs, summary, stdout = self.recheck("vps", MOVED, operation="resume")
        self.assertEqual((code, outputs, stdout), (1, {}, "::error::RECONCILE_MAIN_CHANGED\n"))
        self.assertIn("resume", summary)
        self.assertEqual(
            self.jobs["vps"]["steps"][2]["env"]["RECONCILE_OPERATION"], "${{ needs.context.outputs.operation }}"
        )

    def test_a_superseded_comparison_runs_nothing_after_its_recheck(self):
        for name, values in (
            ("infra", {"steps.reconcile.outcome": "skipped"}),
            ("vps", {}),
        ):
            steps = self.jobs[name]["steps"]
            later = steps[steps.index(next(step for step in steps if step.get("id") == "recheck")) + 1 :]
            with self.subTest(job=name):
                self.assertTrue(later)
                for step in later:
                    self.assertFalse(step_runs(step, {**values, "steps.recheck.outputs.superseded": "true"}), step)
                    # Main is still the run's revision: every step runs as before.
                    current = {
                        **values,
                        "steps.recheck.outputs.superseded": "false",
                        "steps.reconcile.outcome": "success",
                    }
                    self.assertTrue(step_runs(step, current), step)
        # The infrastructure job hands the flag to Require resolved infrastructure drift.
        self.assertEqual(self.jobs["infra"]["outputs"]["superseded"], "${{ steps.recheck.outputs.superseded }}")

    def prepare(self, arguments, main_sha):
        result = subprocess.run(
            [sys.executable, "-c", PREPARE, main_sha, REVIEWED, json.dumps(arguments)],
            cwd=REPO,
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        return tuple(json.loads(result.stdout.splitlines()[-1]))

    def source_arguments(self, job_name, caller):
        """The arguments the recipe's source step gives control.py for reconcile's call (python3 here is a stub that
        records them, never the system one)."""
        step = next(step for step in self.release[job_name]["steps"] if step.get("id") == "source")
        inputs = self.jobs[caller]["with"]
        self.assertEqual(inputs["expected_main_sha"], "${{ needs.context.outputs.source_sha }}")
        environment = {
            "RELEASE_APP": "watch",
            "RELEASE_SOURCE": "",
            "RELEASE_EXPECTED_MAIN": REVIEWED,
            "RELEASE_DEPLOYMENT_ID": "7",
            "RELEASE_REPAIR": inputs.get("repair", "false"),
            "RELEASE_CHECK_ONLY": "false",
            "RELEASE_REQUIRE_CI_SUCCESS": "false",
            "RELEASE_FORWARD_ONLY": "false",
        }
        with tempfile.TemporaryDirectory() as directory:
            stub = Path(directory) / "bin" / "python3"
            stub.parent.mkdir()
            record = Path(directory) / "arguments"
            stub.write_text('#!/bin/sh\nfor argument in "$@"; do printf \'%s\\n\' "$argument"; done > "$RECORD"\n')
            stub.chmod(0o755)
            completed = subprocess.run(
                ["bash", "-e", "-c", step["run"]],
                cwd=REPO,
                capture_output=True,
                text=True,
                check=False,
                env={"PATH": f"{stub.parent}{os.pathsep}{os.environ['PATH']}", "RECORD": str(record), **environment},
            )
            self.assertEqual(completed.returncode, 0, completed.stderr)
            arguments = record.read_text().splitlines()
        self.assertEqual(arguments[:2], ["tools/cloud-release/control.py", "prepare"])
        return arguments[1:]

    def test_a_worker_comparison_main_moved_past_succeeds_without_comparing(self):
        """Reconcile's Worker comparison runs the shared recipe as a repair for the reviewed main revision; prepare,
        under the app's lock, finds main moved on, answers superseded=true, and every step that compares, builds,
        deploys or records skips. The release recipe's other callers never ask, so a release still never deploys a
        superseded source."""
        self.assertEqual(self.jobs["workers"]["with"]["repair"], "true")
        arguments = self.source_arguments("release", "workers")
        self.assertIn("--repair", arguments)
        self.assertEqual(arguments[arguments.index("--expected-main-sha") + 1], REVIEWED)
        code, outputs, printed = self.prepare(arguments, MOVED)
        self.assertEqual((code, outputs), (0, f"source_sha={REVIEWED}\nsuperseded=true\n"))
        self.assertEqual(printed, json.dumps({"event": "reconcile_superseded", "app": "watch"}) + "\n")
        # Main is still the reviewed revision: the last verified source, compared as before.
        self.assertEqual(self.prepare(arguments, REVIEWED), (0, f"source_sha={'c' * 40}\nsuperseded=false\n", ""))
        steps = self.release["release"]["steps"]
        later = steps[steps.index(next(step for step in steps if step.get("id") == "source")) + 1 :]
        kept = {"Read the selected source's code tree", "Remove the generated private registration"}
        apps = self.jobs["workers"]["strategy"]["matrix"]["app"]
        for app in apps:
            values = {
                "inputs.app": app,
                "inputs.repair": True,
                "steps.source.outputs.superseded": "true",
                "steps.preflight.outputs.required": "",
            }
            ran = [step for step in later if step_runs(step, values)]
            with self.subTest(app=app):
                for step in ran:
                    self.assertTrue(
                        step.get("name") in kept or step.get("uses", "").startswith("actions/checkout@"), step
                    )
                    self.assertNotIn("control.py", step.get("run", ""))
                    self.assertNotIn("check_connections.py", step.get("run", ""))
        # Every caller but reconcile leaves the reviewed main revision unset, so prepare never answers superseded=true
        # for a release (a forward release's own superseded answer is the Private lane's, test_release.py).
        for workflow in sorted((REPO / ".github/workflows").glob("*.yml")):
            if workflow.name in (WORKFLOW.name, RELEASE.name):
                continue
            with self.subTest(workflow=workflow.name):
                self.assertNotIn("expected_main_sha", workflow.read_text())

    def test_a_receipt_completion_main_moved_past_still_fails(self):
        arguments = self.source_arguments("record", "record-worker")
        self.assertIn("--record-only", arguments)
        self.assertNotIn("--repair", arguments)
        code, outputs, printed = self.prepare(arguments, MOVED)
        self.assertEqual((code, outputs), (1, ""))
        self.assertEqual(printed, json.dumps({"error_code": "RECONCILE_MAIN_CHANGED"}) + "\n")

    def test_the_lane_result_still_fails_a_run_whose_comparisons_were_superseded(self):
        """Require the private lane result reads only the context's lane result: a superseded comparison never
        hides a lane failure that stands."""
        lane = self.jobs["lane-result"]
        self.assertEqual(lane["needs"], "context")
        self.assertNotIn("superseded", json.dumps(lane))
        for lane_result in ("failure", "success"):
            values = {
                "github.event_name": "schedule",
                "github.event.workflow_run.name": None,
                "vars.VPS_DEPLOY_ENABLED": "true",
                "needs.context.result": "success",
                "needs.context.outputs.enabled": "true",
                "needs.context.outputs.operation": "check",
                "needs.context.outputs.lane_result": lane_result,
                "needs.infra.result": "success",
            }
            with self.subTest(lane_result=lane_result):
                self.assertTrue(job_condition(lane, values, jobs=self.jobs))
                self.assertTrue(job_condition(self.jobs["infra-result"], values, jobs=self.jobs))
