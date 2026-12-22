"""Exercise the actual publication conditions with synthetic Actions job results."""

import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import private_lane
from test_private_checkout import run_checkout
from workflow_sources import evaluate, job_condition, truthy, workflow_data

ROOT = Path(__file__).absolute().parents[2]
ENTRY_STEP = "Run the pinned private release entry point"
ADMINISTRATION_STEP = "Run the pinned private entry point as the administration user"


class PrivateReleaseWorkflow(unittest.TestCase):
    def test_artifact_check_is_manual_and_reuses_checked_main_private_context(self):
        operations = workflow_data(ROOT / ".github/workflows/private-ops.yml")
        self.assertIn("artifact-check", operations["on"]["workflow_dispatch"]["inputs"]["operation"]["options"])
        self.assertIn("github.ref == 'refs/heads/main'", operations["jobs"]["operate"]["if"])
        self.assertEqual(operations["jobs"]["operate"]["uses"], "./.github/workflows/private-release.yml")

    def setUp(self):
        self.jobs = workflow_data(ROOT / ".github/workflows/ci.yml")["jobs"]
        self.deploy = workflow_data(ROOT / ".github/workflows/deploy.yml")["jobs"]
        self.context = {
            "github.repository": "ziyixi/todofy",
            "github.ref": "refs/heads/main",
            "github.event_name": "push",
            "github.run_id": "current-run",
            "inputs.app": "all",
            "needs.changes.result": "success",
            "needs.gate.result": "success",
            "needs.changes.outputs.artifact_run_id": "checked-branch-run",
        }
        # The record job answers for every unit: `false` for each one this Deploy run has nothing to release for.
        outputs = self.deploy["record"]["outputs"]
        self.unselected = {f"needs.record.outputs.{key}": "false" for key in outputs if key.endswith("_deploy")}
        # Deploy on main after a record job that selected the platform release from a green commit.
        self.record = self.unselected | {
            "github.repository": "ziyixi/todofy",
            "github.ref": "refs/heads/main",
            "needs.record.result": "success",
            "needs.record.outputs.platform_deploy": "true",
            "needs.record.outputs.platform_source": "d" * 40,
            "needs.record.outputs.platform_gitlink": "c" * 40,
        }

    def condition(self, job, expression=None, *, cancelled=False):
        """Whether Actions runs CI's `job` (workflow_sources.job_condition), or the value of another `expression` of it
        (workflow_sources.evaluate), with GitHub's semantics; a result of the job's needs a test leaves unset is
        `skipped`, and any other unset value is null."""
        definition = self.jobs[job]
        needs = [definition["needs"]] if isinstance(definition["needs"], str) else definition["needs"]
        context = {f"needs.{name}.result": "skipped" for name in needs} | self.context
        if expression is None:
            return job_condition(definition, context, cancelled=cancelled)
        return evaluate(expression, context, needs=needs, cancelled=cancelled)

    def deployed(self, job, expression=None, values=None):
        """Whether Deploy runs its `job` (deploy.yml) after `self.record`, or the value of another `expression` of it;
        a result of the job's needs a test leaves unset is `skipped`, and `values` override."""
        definition = self.deploy[job]
        context = {f"needs.{name}.result": "skipped" for name in definition["needs"]} | self.record | (values or {})
        if expression is None:
            return job_condition(definition, context)
        return evaluate(expression, context, needs=definition["needs"])

    def step(self, expression, *, cancelled=False):
        """The value of a private-release.yml step's `if` for the operation in `inputs.operation`."""
        return evaluate(expression, self.context, needs=[], cancelled=cancelled)

    @staticmethod
    def private_callers(jobs):
        return [name for name, job in jobs.items() if job.get("uses") == "./.github/workflows/private-release.yml"]

    def home(self, outputs: dict[str, str], expression=None, **context):
        """Deploy's Home release (`dashboard-deploy` in deploy.yml) on main after a record job that wrote `outputs`;
        every controlled unit before it is selected by none. Other context entries override."""
        definition = self.deploy["dashboard-deploy"]
        values = {f"needs.{name}.result": "skipped" for name in definition["needs"]}
        values |= self.unselected | {"github.ref": "refs/heads/main", "needs.record.result": "success"}
        values |= {f"needs.record.outputs.{key}": value for key, value in outputs.items()} | context
        if expression is None:
            return job_condition(definition, values)
        return evaluate(expression, values, needs=definition["needs"])

    def test_ci_releases_nothing_and_home_needs_no_private_release(self):
        """CI only checks and builds: it calls no private release and no Worker release but the recipe's check-only
        preflights. Deploy's private-release.yml callers are the cluster-only Observer workload access and Data-plane
        tunnel secret sync before a VPS rollout; the Private lane, after a green run, is the only path that releases
        the private application, and Home's deploy needs no private release."""
        self.assertNotIn("private-deploy", self.jobs)
        self.assertEqual(self.private_callers(self.jobs), [])
        self.assertEqual(self.private_callers(self.deploy), ["observer-access", "services-tunnel-secret"])
        self.assertEqual(self.worker_deploys(), {})
        # Deploy releases Home (deploy.yml), never CI, and its release reads no private job.
        for jobs, expected in ((self.jobs, []), (self.deploy, ["dashboard-deploy"])):
            self.assertEqual(
                [
                    name
                    for name, job in jobs.items()
                    if job.get("uses") == "./.github/workflows/worker-release.yml" and job["with"]["app"] == "dashboard"
                ],
                expected,
            )
        home = self.deploy["dashboard-deploy"]
        self.assertFalse({"private", "private-deploy", "recall-extension-release"} & set(home["needs"]))
        self.assertNotIn("needs.private.", home["if"])
        self.assertTrue(self.home({"dashboard_deploy": "true", "dashboard_private_pending": "false"}))

    def worker_deploys(self):
        return {
            name: job["with"]["app"]
            for name, job in self.jobs.items()
            if job.get("uses") == "./.github/workflows/worker-release.yml"
            and job["with"].get("check_only", "false") == "false"
        }

    def test_a_changed_recipe_only_preflights_in_ci_and_a_failed_preflight_keeps_its_run_from_deploy(self):
        """CI releases no Worker. A changed shared recipe runs its other users' check-only preflights on main after the
        gate; a failed one fails the run, and Deploy folds only successful runs (desired.py asks for status=success),
        so the recipe reaches no Worker, its canary included, until every preflight passed."""
        self.assertEqual(self.worker_deploys(), {})
        self.assertIn(self.jobs["worker-recipe-check"]["with"]["check_only"], (True, "true"))
        self.context["needs.changes.outputs.recipe_check"] = "true"
        self.assertTrue(self.condition("worker-recipe-check"))
        self.context["needs.gate.result"] = "failure"
        self.assertFalse(self.condition("worker-recipe-check"))
        self.context["needs.gate.result"] = "success"
        for value in ("false", ""):
            self.context["needs.changes.outputs.recipe_check"] = value
            self.assertFalse(self.condition("worker-recipe-check"), value)
        self.assertIn("&status=success", (ROOT / "tools/deploy-state/desired.py").read_text())

    def test_a_failed_recipe_check_holds_home(self):
        """A recipe-only change releases only the canary in CI. After a failed check the CI run fails, and Deploy
        (desired.py) folds only successful runs, so Home and every other controlled Worker stay where they are; no
        Deploy job reads the check itself, and Home needs no CI job."""
        for name, job in self.deploy.items():
            with self.subTest(job=name):
                self.assertNotIn("worker-recipe-check", str(job.get("needs", [])) + job.get("if", ""))
        self.assertTrue(set(self.deploy["dashboard-deploy"]["needs"]) <= set(self.deploy))

    def test_a_deploy_job_reads_a_held_predecessor_by_its_selection_never_by_a_skip(self):
        """In Deploy a selected release that failed, was cancelled or was skipped holds every job that needs it, so
        `result == 'skipped'` never stands for "not selected": each job asks the record instead
        (`needs.<unit>-deploy.result == 'success' || needs.record.outputs.<unit>_deploy == 'false'`)."""
        held = re.compile(
            r"needs\.([a-z-]+)\.result == 'success' \|\| needs\.record\.outputs\.([a-z_]+)_deploy == 'false'"
        )
        pairs = 0
        for name, job in self.deploy.items():
            condition = job.get("if", "")
            with self.subTest(job=name):
                self.assertNotRegex(condition, r"needs\.[a-z-]+\.result == 'skipped'")
            for need, unit in held.findall(condition):
                pairs += 1
                with self.subTest(job=name, need=need):
                    self.assertEqual(need, unit.replace("_", "-") + "-deploy")
        self.assertGreater(pairs, 10)

    def test_a_vps_rollout_does_not_pass_a_selected_fleet_deploy_that_did_not_succeed(self):
        """The VPS rollouts wait for the Fleet consumer when Deploy releases it in the same run: a Fleet deploy that
        failed, was cancelled or was skipped keeps their signed releases off the ledger the daemon pulls (and so holds
        their releases), so a new observer never arrives before its receiver; Fleet not selected lets them go ahead."""
        values = {
            "needs.record.outputs.codex_gateway_deploy": "true",
            "needs.record.outputs.kv_store_deploy": "true",
            "needs.record.outputs.fleet_deploy": "true",
            "needs.vps-authorize.result": "success",
            "needs.vps-authorize.outputs.platform_entry": "{}",
            "needs.vps-authorize.outputs.codex_gateway_entry": "{}",
            "needs.vps-authorize.outputs.kv_store_entry": "{}",
            "needs.observer-access.result": "success",
            "needs.services-tunnel-secret.result": "success",
        }
        rollouts = ("platform-rollout", "codex-gateway-rollout", "kv-store-rollout")
        for result, expected in (("success", True), ("failure", False), ("cancelled", False), ("skipped", False)):
            for job in rollouts:
                with self.subTest(fleet=result, job=job):
                    self.assertEqual(
                        self.deployed(job, values=values | {"needs.fleet-deploy.result": result}), expected
                    )
        values["needs.record.outputs.fleet_deploy"] = "false"
        for job in rollouts:
            with self.subTest(fleet="not selected", job=job):
                self.assertTrue(self.deployed(job, values=values))
        # A unit the signing job left out (superseded, or not released) stays off the ledger and is not asked for.
        for job, key in zip(rollouts, ("platform", "codex_gateway", "kv_store"), strict=True):
            with self.subTest(unsigned=job):
                self.assertFalse(self.deployed(job, values=values | {f"needs.vps-authorize.outputs.{key}_entry": ""}))
                self.assertFalse(self.deployed(job, values=values | {"needs.vps-authorize.result": "failure"}))
        for job in ("platform-deploy", "codex-gateway-deploy", "kv-store-deploy"):
            ledger = job.removesuffix("-deploy") + "-rollout"
            with self.subTest(release=job):
                self.assertTrue(self.deployed(job, values=values | {f"needs.{ledger}.result": "success"}))
                self.assertFalse(self.deployed(job, values=values | {f"needs.{ledger}.result": "skipped"}))

    def test_a_private_only_selection_leaves_home_to_the_lane(self):
        """A private release input without a Home change deploys no Home in CI and builds no private Home archive:
        the Private lane builds Home's archive itself and compares Home's private inputs after its release. Deploy's
        Home release reads no private plan."""
        self.assertNotIn("private-home-artifact", self.jobs)
        self.assertNotIn("dashboard-deploy", self.jobs)
        self.assertNotIn("release_required", self.deploy["dashboard-deploy"]["if"])

    def test_the_lane_waits_for_every_deploy_job_that_takes_the_private_release_lock(self):
        """The lane's admit defers a release while a Deploy run on main has reached a job that holds or waits for the
        private-production lock (private_lane.LOCK_JOBS in private_lane.LOCK_WORKFLOW): exactly the names of Deploy's
        private-release.yml callers, in the order they run. The second needs the first, so the two never compete for
        the group's one pending entry."""
        self.assertEqual(private_lane.LOCK_WORKFLOW, "deploy.yml")
        callers = [self.deploy[name] for name in self.private_callers(self.deploy)]
        self.assertEqual(tuple(job["name"] for job in callers), private_lane.LOCK_JOBS)
        publisher = workflow_data(ROOT / ".github/workflows/private-release.yml")
        self.assertEqual(publisher["concurrency"], {"group": "private-production", "cancel-in-progress": "false"})
        self.assertEqual(set(self.deploy["services-tunnel-secret"]["needs"]), {"record", "observer-access"})
        self.assertTrue(self.deployed("services-tunnel-secret", values={"needs.observer-access.result": "success"}))
        for status in ("failure", "cancelled", "skipped"):
            with self.subTest(observer_access=status):
                self.assertFalse(
                    self.deployed("services-tunnel-secret", values={"needs.observer-access.result": status})
                )

    def test_observer_access_precedes_every_selected_vps_publication(self):
        """Deploy applies the Observer workload access and syncs the tunnel secret from the platform release's own
        commit and private pin before the VPS rollout; either one not succeeding holds it."""
        access = self.deploy["observer-access"]
        self.assertEqual(set(access["needs"]), {"record"})
        self.assertEqual(access["uses"], "./.github/workflows/private-release.yml")
        self.assertEqual(
            access["with"],
            {
                "revision": "${{ needs.record.outputs.platform_gitlink }}",
                "source": "${{ needs.record.outputs.platform_source }}",
                "operation": "k3s-apply",
                "manifests": "platform/k3s/observer-discovery",
            },
        )
        self.assertEqual(self.deployed("observer-access", access["with"]["revision"]), "c" * 40)
        self.assertEqual(self.deployed("observer-access", access["with"]["source"]), "d" * 40)
        publisher = workflow_data(ROOT / ".github/workflows/private-release.yml")
        self.assertEqual(access["permissions"], publisher["permissions"])
        self.assertEqual(publisher["concurrency"]["cancel-in-progress"], "false")
        rollout = self.deploy["platform-rollout"]
        self.assertTrue({"fleet-deploy", "observer-access", "services-tunnel-secret"} <= set(rollout["needs"]))
        ready = {
            "needs.observer-access.result": "success",
            "needs.services-tunnel-secret.result": "success",
            "needs.vps-authorize.result": "success",
            "needs.vps-authorize.outputs.platform_entry": "{}",
        }
        self.assertTrue(self.deployed("observer-access"))
        self.assertTrue(self.deployed("services-tunnel-secret", values=ready))
        self.assertTrue(self.deployed("platform-rollout", values=ready))
        for job in ("observer-access", "services-tunnel-secret"):
            for status in ("failure", "cancelled", "skipped"):
                with self.subTest(job=job, result=status):
                    self.assertFalse(self.deployed("platform-rollout", values=ready | {f"needs.{job}.result": status}))
        for field, value in (
            ("needs.record.result", "failure"),
            ("github.ref", "refs/heads/codex/synthetic"),
            ("github.repository", "synthetic/fork"),
            # A VPS switch that is off: the record selects no platform release (desired.py DEPLOY_VPS_DISABLED).
            ("needs.record.outputs.platform_deploy", "false"),
        ):
            with self.subTest(field=field):
                self.assertFalse(self.deployed("observer-access", values={field: value}))

    def test_existing_home_selection_keeps_its_checked_artifact(self):
        """Deploy releases Home from the commit and the run holding its archive that its record named, and only once
        Home's pinned private source is released (the lane does that first); an unknown answer holds it."""
        outputs = {"dashboard_deploy": "true", "dashboard_run": "checked-run", "dashboard_source": "c" * 40}
        artifact = self.deploy["dashboard-deploy"]["with"]["artifact_run_id"]
        source = self.deploy["dashboard-deploy"]["with"]["source_sha"]
        self.assertEqual(self.home(outputs | {"dashboard_private_pending": "false"}, artifact), "checked-run")
        self.assertEqual(self.home(outputs | {"dashboard_private_pending": "false"}, source), "c" * 40)
        self.assertTrue(self.home(outputs | {"dashboard_private_pending": "false"}))
        for pending in ("true", ""):
            with self.subTest(pending=pending):
                self.assertFalse(self.home(outputs | {"dashboard_private_pending": pending}))
        self.assertFalse(self.home(outputs))

    def test_native_cluster_operations_skip_unrelated_tool_setup(self):
        publisher = workflow_data(ROOT / ".github/workflows/private-release.yml")
        steps = publisher["jobs"]["release"]["steps"]
        setup = [
            step
            for step in steps
            if step.get("uses", "").startswith(
                (
                    "./.github/actions/setup-bazel",
                    "actions/setup-node@",
                    "opentofu/setup-opentofu@",
                )
            )
        ]
        self.assertEqual(len(setup), 3)
        cluster_only = {
            "artifact-check",
            "k3s-check",
            "k3s-plan",
            "k3s-apply",
            "k3s-cutover",
            "k3s-sync-services-tunnel",
            "restore-check",
            "runtime-restart",
            "runtime-terminate",
            "private-migration-gates",
            "private-migration-gates-report",
            "private-migration-rehearse",
        }
        for operation in (
            *cluster_only,
            "release",
            "publish",
            "finish-worker",
            "verify",
            "infra-plan",
            "infra-apply",
            "notes-infra-plan",
            "notes-infra-apply",
            "notes-release",
            "graph-infra-plan",
            "graph-infra-apply",
            "graph-release",
            "data-check",
            "private-migration-cutover",
            "private-migration-rollback",
            "k3s-future",
        ):
            self.context["inputs.operation"] = operation
            with self.subTest(operation=operation):
                selected = [self.step(step["if"]) if step.get("if") else True for step in setup]
                self.assertEqual(selected, [operation not in cluster_only] * 3)
        entry = next(step for step in steps if step.get("name") == ENTRY_STEP)
        self.assertNotIn("if", entry)
        self.assertIn('python3 private/ci/release.py --operation "$PRIVATE_RELEASE_OPERATION"', entry["run"])

    def test_only_the_v4_gate_operations_upload_and_only_their_ciphertext(self):
        publisher = workflow_data(ROOT / ".github/workflows/private-release.yml")
        steps = publisher["jobs"]["release"]["steps"]
        uploads = [step for step in steps if "upload-artifact" in step.get("uses", "")]
        # The only other upload is a failed operation's sealed log (the test below).
        self.assertEqual(
            sorted(step["with"]["path"] for step in uploads),
            ["${{ runner.temp }}/private-failure-logs.bin", "${{ runner.temp }}/private-migration-gates-report.cms"],
        )
        upload = next(
            step for step in uploads if step.get("name") == "Preserve only the encrypted migration gate report"
        )
        entry = next(step for step in steps if step.get("name") == ENTRY_STEP)
        # It follows the entry point, which writes the ciphertext; the runner log file is removed before it.
        self.assertEqual(steps.index(upload), steps.index(entry) + 1)
        self.assertIn("trap 'rm -f \"$log\"' EXIT", entry["run"])
        self.assertEqual(upload["uses"], "actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9")
        self.assertEqual(
            upload["with"],
            {
                "name": "private-migration-gates-report",
                "path": "${{ runner.temp }}/private-migration-gates-report.cms",
                "retention-days": "3",
                "if-no-files-found": "ignore",
            },
        )
        for operation in (
            "private-migration-gates",
            "private-migration-gates-report",
            "private-migration-rehearse",
            "private-migration-cutover",
            "private-migration-rollback",
            "release",
            "publish",
            "finish-worker",
            "verify",
            "data-check",
            "restore-check",
            "infra-apply",
            "k3s-apply",
            "k3s-future",
        ):
            self.context["inputs.operation"] = operation
            for cancelled in (False, True):
                with self.subTest(operation=operation, cancelled=cancelled):
                    expected = operation.startswith("private-migration-") and not cancelled
                    # A failed gate run still uploads the partial report its operation encrypted.
                    self.assertEqual(self.step(upload["if"], cancelled=cancelled), expected)

    def test_branch_and_document_only_changes_do_not_publish(self):
        outputs = {"dashboard_deploy": "true", "dashboard_private_pending": "false"}
        self.assertFalse(self.home(outputs, **{"github.ref": "refs/heads/codex/synthetic-review"}))
        self.assertTrue(self.home(outputs))
        # A unit that runs what it should (a document-only change moves none) is not released.
        self.assertFalse(self.home(outputs | {"dashboard_deploy": "false"}))
        self.assertFalse(self.home(outputs, **{"needs.record.result": "failure"}))

    def test_a_controlled_unit_selected_before_home_holds_it_until_it_succeeds(self):
        """Home binds the controlled Workers' Ops: each one Deploy releases in the same run goes first, and a failed
        one holds Home; one it does not release does not."""
        outputs = {"dashboard_deploy": "true", "dashboard_private_pending": "false", "tasks_deploy": "true"}
        for result, expected in (("success", True), ("failure", False), ("cancelled", False), ("skipped", False)):
            with self.subTest(result=result):
                self.assertEqual(self.home(outputs, **{"needs.tasks-deploy.result": result}), expected)
        outputs["tasks_deploy"] = "false"
        self.assertTrue(self.home(outputs, **{"needs.tasks-deploy.result": "skipped"}))

    def operate(
        self,
        directory,
        operation,
        status,
        output,
        *,
        diagnostic_failure=False,
        settings=None,
        keep_blocked=False,
        workflow="private-release.yml",
        job="release",
        step=ENTRY_STEP,
    ):
        """Run the publisher's real step with a stand-in entry point that prints `output` and exits `status`.

        Returns the step's result, whether the entry point's stdout and stderr were the runner file, and whether
        that file is left behind. A failed operation's kept log is under RUNNER_TEMP/private-failure-logs; with
        `keep_blocked` a file stands in that directory's place."""
        publisher = workflow_data(ROOT / ".github/workflows" / workflow)
        script = next(item for item in publisher["jobs"][job]["steps"] if item.get("name") == step)["run"]
        temporary = Path(directory)
        (temporary / "entry-output").write_text(output)
        python = temporary / "python3"
        python.write_text(
            "#!/bin/sh\n"
            'if [ "$1" = tools/bazel/ci/private_diagnostics.py ]; then\n'
            '  if [ "$SYNTHETIC_DIAGNOSTIC_FAILURE" = true ]; then\n'
            "    echo synthetic-private-helper-error >&2; exit 9\n"
            "  fi\n"
            '  exec "$SYNTHETIC_PYTHON" "$@"\n'
            "fi\n"
            '[ "$1" = tools/bazel/ci/private_failure_logs.py ] && exec "$SYNTHETIC_PYTHON" "$@"\n'
            '[ "$1" = private/ci/release.py ] && [ "$2" = --operation ] && '
            '[ "$3" = "$PRIVATE_RELEASE_OPERATION" ] || exit 99\n'
            '[ "${PRIVATE_PARENT_SHA-unset}" = unset ] || [ "$GITHUB_SHA" = "$PRIVATE_PARENT_SHA" ] || exit 98\n'
            'echo "synthetic-private-runtime" >&2\n'
            'cat "$RUNNER_TEMP/entry-output"\n'
            '"$SYNTHETIC_PYTHON" -c "$SYNTHETIC_CAPTURED"\n'
            'exit "$SYNTHETIC_STATUS"\n'
        )
        python.chmod(0o755)
        log = temporary / "private-operation.log"
        log.unlink(missing_ok=True)
        captured = temporary / "captured"
        captured.unlink(missing_ok=True)
        kept = temporary / "private-failure-logs"
        shutil.rmtree(kept, ignore_errors=True)
        kept.unlink(missing_ok=True)
        if keep_blocked:
            kept.write_text("")
        result = subprocess.run(
            ["bash", "-e", "-c", script],
            env={
                # A runner does not set PYTHONSAFEPATH, so the step's own tools import their neighbours.
                **{key: value for key, value in os.environ.items() if key != "PYTHONSAFEPATH"},
                "PATH": f"{temporary}{os.pathsep}{os.environ['PATH']}",
                "RUNNER_TEMP": str(temporary),
                "PRIVATE_RELEASE_OPERATION": operation,
                "PRIVATE_DEPLOY_VARS": "{}",
                "K3S_CLUSTER_CA": "c3ludGhldGlj",
                **(settings or {}),
                "SYNTHETIC_STATUS": str(status),
                "SYNTHETIC_DIAGNOSTIC_FAILURE": str(diagnostic_failure).lower(),
                "SYNTHETIC_PYTHON": sys.executable,
                "SYNTHETIC_CAPTURED": (
                    "import os; log = os.stat(os.environ['RUNNER_TEMP'] + '/private-operation.log'); "
                    "same = all(os.path.samestat(os.fstat(fd), log) for fd in (1, 2)); "
                    "open(os.environ['RUNNER_TEMP'] + '/captured', 'w').write(str(same))"
                ),
            },
            capture_output=True,
            text=True,
            check=False,
        )
        return result, captured.exists() and captured.read_text() == "True", log.exists()

    def test_every_operation_captures_private_output_and_preserves_the_exit_status(self):
        private_output = '{"event":"synthetic","source":"synthetic-private-source"}\n'
        operations = (
            "artifact-check",
            "release",
            "publish",
            "finish-worker",
            "verify",
            "data-check",
            "restore-check",
            "runtime-restart",
            "runtime-terminate",
            "private-migration-gates",
            "private-migration-gates-report",
            "private-migration-rehearse",
            "private-migration-cutover",
            "private-migration-rollback",
            "infra-plan",
            "infra-apply",
            "k3s-check",
            "k3s-plan",
            "k3s-apply",
            "not-an-operation",
        )
        with tempfile.TemporaryDirectory() as directory:
            for operation in operations:
                for status in (0, 7):
                    with self.subTest(operation=operation, status=status):
                        result, captured, left = self.operate(directory, operation, status, private_output)
                        self.assertEqual(result.returncode, status)
                        outcome = (
                            "PRIVATE_ARTIFACT_CHECK"
                            if operation == "artifact-check"
                            else "PRIVATE_PUBLICATION"
                            if operation in {"release", "publish", "finish-worker"}
                            else "PRIVATE_OPERATION"
                        )
                        expected = f"::error::{outcome}_FAILED\n" if status else f"::notice::{outcome}_COMPLETE\n"
                        self.assertEqual(result.stdout + result.stderr, expected)
                        # The entry point wrote only to the runner file, which the step then removed.
                        self.assertEqual((captured, left), (True, False))

    def test_an_installing_operation_refuses_to_start_without_its_secret_settings(self):
        installing = ("release", "finish-worker", "private-migration-cutover", "private-migration-rollback")
        with tempfile.TemporaryDirectory() as directory:
            for operation in installing:
                for setting in ("PRIVATE_DEPLOY_VARS", "K3S_CLUSTER_CA"):
                    with self.subTest(operation=operation, setting=setting):
                        # GitHub passes a missing secret as an empty string.
                        result, captured, left = self.operate(
                            directory, operation, 0, "synthetic\n", settings={setting: ""}
                        )
                        self.assertEqual(result.returncode, 1)
                        self.assertEqual(result.stdout + result.stderr, f"::error::{setting}_MISSING\n")
                        # The entry point never ran.
                        self.assertEqual((captured, left), (False, False))
            # Every other operation keeps running without them, as before.
            for operation in ("k3s-check", "verify", "publish", "infra-plan"):
                with self.subTest(operation=operation):
                    result, _, _ = self.operate(
                        directory,
                        operation,
                        0,
                        "synthetic\n",
                        settings={"PRIVATE_DEPLOY_VARS": "", "K3S_CLUSTER_CA": ""},
                    )
                    self.assertEqual(result.returncode, 0)
        workflow = (ROOT / ".github/workflows/private-release.yml").read_text()
        self.assertIn("PRIVATE_DEPLOY_VARS: ${{ secrets.PRIVATE_DEPLOY_VARS }}", workflow)
        self.assertIn("K3S_CLUSTER_CA: ${{ secrets.K3S_CLUSTER_CA }}", workflow)

    def test_infrastructure_secrets_and_deploy_settings_reach_only_the_operations_that_keep_them(self):
        """Mirrors the pinned entry point's NEEDS table (ci/release.py): the infrastructure secrets go only to an
        operation that keeps them, the deploy settings only to one that installs the workload, and a cluster-only
        caller passes neither, so those runners never hold them."""
        optional = {"CF_API_TOKEN", "INFRA_STATE_PASSPHRASE", "INFRA_TFVARS", "PRIVATE_DEPLOY_VARS"}
        # The Kubernetes API transport's own token is optional: the transport presents the deployment token without it.
        transport = {"K3S_ACCESS_CLIENT_ID", "K3S_ACCESS_CLIENT_SECRET"}
        declared = workflow_data(ROOT / ".github/workflows/private-release.yml")["on"]["workflow_call"]["secrets"]
        extra_optional = {"PRIVATE_RECOVERY_SECRETS", "FLEET_REPORT_HMAC_KEY", "private_ledger_key"}
        for name, spec in declared.items():
            with self.subTest(secret=name):
                self.assertEqual(
                    spec["required"],
                    str(name not in optional | transport | extra_optional).lower(),
                )
        passed = {name: f"${{{{ secrets.{name} }}}}" for name in transport}
        for path, job in (
            (".github/workflows/deploy.yml", "observer-access"),
            (".github/workflows/deploy.yml", "services-tunnel-secret"),
            (".github/workflows/private-ops.yml", "operate"),
            (".github/workflows/private-deploy.yml", "release"),
        ):
            with self.subTest(caller=job):
                caller = workflow_data(ROOT / path)["jobs"][job]["secrets"]
                self.assertEqual({name: caller.get(name) for name in transport}, passed)
        self.assertFalse(optional & set(self.deploy["observer-access"]["secrets"]))
        self.assertEqual(self.deploy["observer-access"]["with"]["operation"], "k3s-apply")
        self.assertEqual(optional & set(self.deploy["services-tunnel-secret"]["secrets"]), {"CF_API_TOKEN"})
        self.assertEqual(self.deploy["services-tunnel-secret"]["with"]["operation"], "k3s-sync-services-tunnel")
        settings = {"release", "finish-worker", "private-migration-cutover", "private-migration-rollback"}
        infra = settings | {
            "infra-plan",
            "infra-apply",
            "verify",
            "notes-infra-plan",
            "notes-infra-apply",
            "notes-release",
            "graph-infra-plan",
            "graph-infra-apply",
            "graph-release",
        }
        entry = ROOT / "private/ci/release.py"
        if entry.is_file():
            import ast

            tree = ast.parse(entry.read_text())
            table = next(
                node.value
                for node in tree.body
                if isinstance(node, ast.Assign) and getattr(node.targets[0], "id", "") == "NEEDS"
            )
            needs = {
                key.value: "INFRA" in {name.id for name in ast.walk(value) if isinstance(name, ast.Name)}
                for key, value in zip(table.keys, table.values, strict=True)
            }
            self.assertEqual({op for op, uses in needs.items() if uses and not op.startswith("qua" + "nt-")}, infra)
        ops = workflow_data(ROOT / ".github/workflows/private-ops.yml")
        options = ops["on"]["workflow_dispatch"]["inputs"]["operation"]["options"]
        step = next(step for step in ops["jobs"]["context"]["steps"] if step.get("id") == "needs")
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "output"
            for operation in options:
                with self.subTest(operation=operation):
                    output.write_text("")
                    subprocess.run(
                        ["bash", "-e", "-c", step["run"]],
                        env={"OPERATION": operation, "GITHUB_OUTPUT": str(output), "PATH": os.environ["PATH"]},
                        check=True,
                    )
                    self.assertEqual(
                        output.read_text(),
                        f"infra={str(operation in infra).lower()}\nsettings={str(operation in settings).lower()}\n",
                    )
        secrets = ops["jobs"]["operate"]["secrets"]
        for name in ("CF_API_TOKEN", "INFRA_STATE_PASSPHRASE", "INFRA_TFVARS"):
            self.assertEqual(secrets[name], f"${{{{ needs.context.outputs.infra == 'true' && secrets.{name} || '' }}}}")
        self.assertEqual(
            secrets["PRIVATE_DEPLOY_VARS"],
            "${{ needs.context.outputs.settings == 'true' && secrets.PRIVATE_DEPLOY_VARS || '' }}",
        )
        deploy = workflow_data(ROOT / ".github/workflows/private-deploy.yml")["jobs"]["release"]
        self.assertNotIn("operation", deploy["with"])  # the default, release, keeps all of them
        self.assertTrue(optional <= set(deploy["secrets"]))

    def test_only_a_release_holds_the_ledger_key_and_its_last_step_says_what_it_did(self):
        """The private repository's ledger (private/ci/ledger.py): only `release` passes or reads the optional write
        key; the job's last step and, for the release agent's phase documents, the release itself hold it. The last
        step prints a fixed code when there is no key or no document; otherwise it publishes the runner file the
        entry point wrote, then removes it."""
        path = ROOT / ".github/workflows/private-release.yml"
        workflow = workflow_data(path)
        self.assertEqual(workflow["on"]["workflow_call"]["secrets"]["private_ledger_key"]["required"], "false")
        steps = workflow["jobs"]["release"]["steps"]
        step = steps[-1]
        self.assertEqual(step["name"], "Record the release on the private ledger")
        self.assertEqual(step["if"], "inputs.operation == 'release'")
        self.assertEqual(step["env"]["PRIVATE_LEDGER_KEY"], "${{ secrets.private_ledger_key }}")
        entry = next(step for step in steps if step.get("name") == ENTRY_STEP)
        self.assertEqual(entry["env"]["PRIVATE_LEDGER_FILE"], step["env"]["PRIVATE_LEDGER_FILE"])
        self.assertEqual(
            entry["env"]["PRIVATE_LEDGER_KEY"],
            "${{ inputs.operation == 'release' && secrets.private_ledger_key || '' }}",
        )
        self.assertEqual(path.read_text().count("secrets.private_ledger_key"), 2)
        ops = workflow_data(ROOT / ".github/workflows/private-ops.yml")["jobs"]["operate"]["secrets"]
        self.assertEqual(
            ops["private_ledger_key"], "${{ inputs.operation == 'release' && secrets.TODOFY_PRIVATE_LEDGER_KEY || '' }}"
        )
        for job in ("observer-access", "services-tunnel-secret"):
            self.assertNotIn("private_ledger_key", self.deploy[job]["secrets"])
        with tempfile.TemporaryDirectory() as directory:
            temporary = Path(directory)
            calls = temporary / "calls"
            fake = temporary / "python3"
            fake.write_text(f'#!/bin/sh\necho "$*" >> "{calls}"\necho PRIVATE_LEDGER_PUBLISHED {"a" * 40}\n')
            fake.chmod(0o755)
            document = temporary / "private-ledger.json"
            for key, content, output in (
                ("", "{}", "::notice::PRIVATE_LEDGER_UNCONFIGURED\n"),
                ("synthetic-key", "", "::notice::PRIVATE_LEDGER_NO_DOCUMENT\n"),
                ("synthetic-key", "{}", f"PRIVATE_LEDGER_PUBLISHED {'a' * 40}\n"),
            ):
                with self.subTest(key=bool(key), document=bool(content)):
                    calls.write_text("")
                    document.write_text(content)
                    result = subprocess.run(
                        ["bash", "-e", "-c", step["run"]],
                        env={
                            "PRIVATE_LEDGER_FILE": str(document),
                            "PRIVATE_LEDGER_KEY": key,
                            "PATH": f"{temporary}{os.pathsep}{os.environ['PATH']}",
                        },
                        capture_output=True,
                        text=True,
                        check=False,
                    )
                    self.assertEqual((result.returncode, result.stdout + result.stderr), (0, output))
                    self.assertFalse(document.exists())
                    published = key and content
                    self.assertEqual(
                        calls.read_text(), f"private/ci/ledger.py publish --file {document}\n" if published else ""
                    )
            # The release agent's document and key, when the release left them, join the same command and are removed.
            wanted, key_file = temporary / "private-desired.json", temporary / "private-recipient.pem"
            for name, value in (("PRIVATE_DESIRED_FILE", wanted), ("PRIVATE_RECIPIENT_FILE", key_file)):
                self.assertEqual(step["env"][name], entry["env"][name])
                self.assertEqual(Path(value).name, Path(step["env"][name].split("/")[-1]).name)
            calls.write_text("")
            document.write_text("{}")
            wanted.write_text("{}")
            key_file.write_text("synthetic-public-key")
            result = subprocess.run(
                ["bash", "-e", "-c", step["run"]],
                env={
                    "PRIVATE_LEDGER_FILE": str(document),
                    "PRIVATE_DESIRED_FILE": str(wanted),
                    "PRIVATE_RECIPIENT_FILE": str(key_file),
                    "PRIVATE_LEDGER_KEY": "synthetic-key",
                    "PATH": f"{temporary}{os.pathsep}{os.environ['PATH']}",
                },
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(result.returncode, 0)
            self.assertEqual(
                calls.read_text(),
                f"private/ci/ledger.py publish --file {document} --desired {wanted} --recipient {key_file}\n",
            )
            self.assertEqual([path.exists() for path in (document, wanted, key_file)], [False, False, False])

    def test_only_fixed_shape_plan_results_reach_the_public_log(self):
        fingerprint = "create=1,update=12@0123456789abcdef"
        plan = (
            "Private infrastructure plan: " + fingerprint + '\n{"create":1,"update":12}\nsynthetic-private-resource\n'
        )
        k3s = (
            '{"event":"k3s_operation","operation":"plan","rendered_sha256":"'
            + "a" * 64
            + '","rendered_bytes":42,"changed":%s}\n'
        )
        removed = '{"event":"k3s_cutover","binding":"removed"}\n'
        cutover = '{"event":"k3s_operation","operation":"cutover","scope":"release","removed":%s}\n'
        cases = [
            (
                "infra-plan",
                0,
                plan,
                "::notice::PRIVATE_INFRA_PLAN=" + fingerprint + "\n::notice::PRIVATE_OPERATION_COMPLETE\n",
            ),
            # A refused apply still shows the fresh plan it compared, then fails with the entry point's status.
            (
                "infra-apply",
                7,
                plan,
                "::notice::PRIVATE_INFRA_PLAN=" + fingerprint + "\n::error::PRIVATE_OPERATION_FAILED\n",
            ),
            (
                "infra-plan",
                0,
                "Private infrastructure plan: synthetic-private-name@0123456789abcdef\n",
                "::notice::PRIVATE_OPERATION_COMPLETE\n",
            ),
            (
                "infra-plan",
                0,
                "Private infrastructure plan: " + fingerprint + " synthetic-private-name\n",
                "::notice::PRIVATE_OPERATION_COMPLETE\n",
            ),
            ("k3s-plan", 0, k3s % "true", "::notice::PRIVATE_K3S_PLAN_CHANGED\n::notice::PRIVATE_OPERATION_COMPLETE\n"),
            (
                "k3s-plan",
                0,
                k3s % "false",
                "::notice::PRIVATE_K3S_PLAN_UNCHANGED\n::notice::PRIVATE_OPERATION_COMPLETE\n",
            ),
            ("k3s-plan", 7, k3s % "true", "::error::PRIVATE_OPERATION_FAILED\n"),
            ("k3s-plan", 0, k3s % '"synthetic-private-name"', "::notice::PRIVATE_OPERATION_COMPLETE\n"),
            ("k3s-apply", 0, k3s % "true", "::notice::PRIVATE_OPERATION_COMPLETE\n"),
            # The cutover shows its one irreversible step, also when the check after it fails.
            (
                "k3s-cutover",
                0,
                removed + cutover % "true",
                "::notice::PRIVATE_K3S_CUTOVER_BINDING_REMOVED\n::notice::PRIVATE_OPERATION_COMPLETE\n",
            ),
            (
                "k3s-cutover",
                7,
                removed,
                "::notice::PRIVATE_K3S_CUTOVER_BINDING_REMOVED\n::error::PRIVATE_OPERATION_FAILED\n",
            ),
            ("k3s-cutover", 0, cutover % "false", "::notice::PRIVATE_OPERATION_COMPLETE\n"),
            ("k3s-cutover", 7, "synthetic-private-name\n", "::error::PRIVATE_OPERATION_FAILED\n"),
            ("k3s-cutover", 7, " " + removed, "::error::PRIVATE_OPERATION_FAILED\n"),
            (
                "k3s-plan",
                0,
                removed + k3s % "true",
                "::notice::PRIVATE_K3S_PLAN_CHANGED\n::notice::PRIVATE_OPERATION_COMPLETE\n",
            ),
            ("verify", 0, plan + k3s % "true", "::notice::PRIVATE_OPERATION_COMPLETE\n"),
            # The second application's state shows its plan the same way, for the same reviewed apply.
            (
                "notes-infra-plan",
                0,
                plan,
                "::notice::PRIVATE_INFRA_PLAN=" + fingerprint + "\n::notice::PRIVATE_OPERATION_COMPLETE\n",
            ),
            (
                "notes-infra-apply",
                7,
                plan,
                "::notice::PRIVATE_INFRA_PLAN=" + fingerprint + "\n::error::PRIVATE_OPERATION_FAILED\n",
            ),
            ("notes-release", 0, plan, "::notice::PRIVATE_OPERATION_COMPLETE\n"),
            # And the third's.
            (
                "graph-infra-plan",
                0,
                plan,
                "::notice::PRIVATE_INFRA_PLAN=" + fingerprint + "\n::notice::PRIVATE_OPERATION_COMPLETE\n",
            ),
            (
                "graph-infra-apply",
                7,
                plan,
                "::notice::PRIVATE_INFRA_PLAN=" + fingerprint + "\n::error::PRIVATE_OPERATION_FAILED\n",
            ),
            ("graph-release", 0, plan, "::notice::PRIVATE_OPERATION_COMPLETE\n"),
        ]
        with tempfile.TemporaryDirectory() as directory:
            for operation, status, output, expected in cases:
                with self.subTest(operation=operation, status=status, output=output):
                    result, _, _ = self.operate(directory, operation, status, output)
                    self.assertEqual(result.returncode, status)
                    self.assertEqual(result.stdout + result.stderr, expected)

    def test_failed_publication_exposes_only_reviewed_generic_causes(self):
        cases = (
            ("private_release_failed_bazel_build", True),
            ("private_release_failed_bazel_cquery", True),
            ("private_release_failed_bazel_query", True),
            ("PRIVATE_RELEASE_FAILED", True),
            ("private_release_failed_bazel_run", True),
            ("private_release_failed_docker_login", True),
            ("private_release_failed_command", True),
            ("private_worker_bundle_over_budget", True),
            ("private_worker_configuration_mismatch", True),
            ("private_image_visibility_required", True),
            ("private_package_bootstrap_required", True),
            ("private_release_busy", True),
            ("private_release_requires_main_ci", True),
            ("private_release_revision_mismatch", True),
            ("private_release_ci_not_green", True),
            ("release_dependency_http_403", True),
            ("private_synthetic_resource", False),
            ("PRIVATE_RELEASE_FAILED synthetic-secret", False),
            ("private_release_failed_bazel_build synthetic-secret", False),
            ("private_release_failed_bazel_build\x1b[0m", False),
            ("release_dependency_http_403 synthetic-secret", False),
            ("release_dependency_http_4033", False),
        )
        with tempfile.TemporaryDirectory() as directory:
            for code, exposed in cases:
                with self.subTest(code=code):
                    result, captured, left = self.operate(directory, "release", 7, code + "\n")
                    expected = f"::error::PRIVATE_CAUSE={code}\n" if exposed else ""
                    expected += "::error::PRIVATE_PUBLICATION_FAILED\n"
                    self.assertEqual((result.returncode, result.stdout + result.stderr), (7, expected))
                    self.assertEqual((captured, left), (True, False))

    def test_the_release_agents_outcome_reaches_the_log_only_as_a_generic_code(self):
        """The release agent's step after a verified release (private/agent/lane.py) never fails it: its
        outcome is a notice, and only an AGENT_/DESIRED_/K3S_ code passes the boundary as it is."""
        line = '{"event": "private_agent", "outcome": "%s"}\n'
        with tempfile.TemporaryDirectory() as directory:
            for output, status, expected in (
                (line % "AGENT_INSTALLED", 0, "::notice::PRIVATE_AGENT=AGENT_INSTALLED\n"),
                (line % "K3S_CLUSTER_AUTHORITY_MISSING", 0, "::notice::PRIVATE_AGENT=K3S_CLUSTER_AUTHORITY_MISSING\n"),
                (line % "private_release_failed_bazel_build", 0, "::notice::PRIVATE_AGENT=OTHER\n"),
                (line % "AGENT_X synthetic-secret", 0, ""),
                ("", 0, ""),
            ):
                with self.subTest(output=output):
                    result, captured, left = self.operate(directory, "release", status, output)
                    self.assertEqual(
                        (result.returncode, result.stdout + result.stderr),
                        (0, expected + "::notice::PRIVATE_PUBLICATION_COMPLETE\n"),
                    )
                    self.assertEqual((captured, left), (True, False))
        entry = next(
            step
            for step in workflow_data(ROOT / ".github/workflows/private-release.yml")["jobs"]["release"]["steps"]
            if step.get("name") == ENTRY_STEP
        )
        self.assertEqual(
            entry["env"]["PRIVATE_AGENT_READ_KEY"],
            "${{ inputs.operation == 'release' && secrets.private_ssh_key || '' }}",
        )

    def test_failed_operation_projects_only_bounded_http_metadata(self):
        metadata = {
            "event": "private_dependency_http_error",
            "dependency": "collector",
            "method": "GET",
            "status": 530,
            "response": "html",
            "cf_challenge": False,
            "cf_error_code": 1033,
            "message": "synthetic-private-token and https://synthetic-private.invalid",
        }
        cases = (
            ({}, "collector,GET,530,1033"),
            ({"dependency": "worker", "method": "POST", "cf_error_code": 1016}, "worker,POST,530,1016"),
            ({"dependency": "synthetic-private"}, None),
            ({"method": "synthetic-private"}, None),
            ({"status": "530 synthetic-private"}, None),
            ({"cf_challenge": "synthetic-private"}, None),
            ({"cf_error_code": 10330}, "collector,GET,530,"),
            ({"cf_error_code": "1033 synthetic-private"}, "collector,GET,530,"),
            ({"status": 403, "cf_error_code": None}, "collector,GET,403,"),
        )
        with tempfile.TemporaryDirectory() as directory:
            for changes, projection in cases:
                with self.subTest(changes=changes):
                    event = {key: value for key, value in {**metadata, **changes}.items() if value is not None}
                    output = json.dumps(event) + "\nprivate_release_not_observed\n"
                    for status in (0, 7):
                        result, captured, left = self.operate(directory, "release", status, output)
                        expected = f"::error::PRIVATE_HTTP={projection}\n" if status and projection else ""
                        expected += (
                            "::error::PRIVATE_PUBLICATION_FAILED\n"
                            if status
                            else "::notice::PRIVATE_PUBLICATION_COMPLETE\n"
                        )
                        self.assertEqual((result.returncode, result.stdout + result.stderr), (status, expected))
                        self.assertEqual((captured, left), (True, False))

    def test_runtime_diagnostics_survive_the_boundary_without_private_values_or_counts(self):
        tail = {
            "available": True,
            "line_count": 9,
            "codes": {"STORAGE_RECOVERY_REQUIRED": 2},
            "exception_classes": {"duckdb_memory": 1},
            "durable_failures": {"causes": {}},
            "traceback_count": 1,
            "raw": "synthetic-private-token https://synthetic-private.invalid SELECT secret",
        }
        event = {
            "event": "private_ingress_collector_logs_probe",
            "phase": "before_rollout",
            "available": True,
            "current": tail,
            "previous": {"available": False},
        }
        notices = "".join(
            "::notice::PRIVATE_DIAGNOSTIC=BEFORE_ROLLOUT,ACTIVE_LOG," + code + "\n"
            for code in ("DATABASE_MEMORY", "RECOVERY_REQUIRED", "TRACEBACK_PRESENT")
        )
        with tempfile.TemporaryDirectory() as directory:
            for status in (0, 7):
                result, captured, left = self.operate(directory, "release", status, json.dumps(event) + "\n")
                terminal = (
                    "::error::PRIVATE_PUBLICATION_FAILED\n" if status else "::notice::PRIVATE_PUBLICATION_COMPLETE\n"
                )
                self.assertEqual((result.returncode, result.stdout + result.stderr), (status, notices + terminal))
                self.assertEqual((captured, left), (True, False))

    def test_diagnostic_failure_preserves_publication_status_and_cleans_the_private_log(self):
        with tempfile.TemporaryDirectory() as directory:
            for status in (0, 7):
                with self.subTest(status=status):
                    result, captured, left = self.operate(
                        directory,
                        "release",
                        status,
                        "synthetic-private-output\n",
                        diagnostic_failure=True,
                    )
                    terminal = (
                        "::error::PRIVATE_PUBLICATION_FAILED\n"
                        if status
                        else "::notice::PRIVATE_PUBLICATION_COMPLETE\n"
                    )
                    expected = "::notice::PRIVATE_DIAGNOSTIC_UNAVAILABLE\n" + terminal
                    self.assertEqual((result.returncode, result.stdout + result.stderr), (status, expected))
                    self.assertEqual((captured, left), (True, False))

    def test_a_failed_operation_keeps_its_log_without_its_secrets_for_the_seal(self):
        """The entry step keeps a failed operation's log (only then) in the directory the seal reads, after
        dropping the mask commands and replacing every masked value and secret variable's value; keeping prints
        nothing, and a log it cannot keep gives one fixed notice and leaves the status as it was."""
        output = (
            "::add-mask::synthetic-derived-credential\n"
            "authorized with synthetic-derived-credential\n"
            "token synthetic-cloudflare-api-token deploy synthetic-deploy-setting\n"
            "synthetic-private-source failed verification\n"
        )
        settings = {
            "CLOUDFLARE_API_TOKEN": "synthetic-cloudflare-api-token",
            "PRIVATE_DEPLOY_VARS": json.dumps({"SYNTHETIC": "synthetic-deploy-setting"}),
        }
        with tempfile.TemporaryDirectory() as directory:
            kept = Path(directory) / "private-failure-logs"
            for operation in ("release", "k3s-apply"):
                for status in (0, 7):
                    with self.subTest(operation=operation, status=status):
                        result, captured, left = self.operate(directory, operation, status, output, settings=settings)
                        outcome = "PRIVATE_PUBLICATION" if operation == "release" else "PRIVATE_OPERATION"
                        terminal = f"::error::{outcome}_FAILED\n" if status else f"::notice::{outcome}_COMPLETE\n"
                        self.assertEqual((result.returncode, result.stdout + result.stderr), (status, terminal))
                        self.assertEqual((captured, left), (True, False))
                        if not status:
                            self.assertFalse(kept.exists(), "a successful operation kept its log")
                            continue
                        self.assertEqual(sorted(path.name for path in kept.iterdir()), ["operation.log"])
                        self.assertEqual(
                            (kept / "operation.log").read_text(),
                            "synthetic-private-runtime\n"
                            "authorized with ***\n"
                            "token *** deploy ***\n"
                            "synthetic-private-source failed verification\n",
                        )
            result, captured, left = self.operate(directory, "release", 7, output, keep_blocked=True)
            self.assertEqual(
                (result.returncode, result.stdout + result.stderr),
                (7, "::notice::PRIVATE_FAILURE_LOGS_NOT_KEPT\n::error::PRIVATE_PUBLICATION_FAILED\n"),
            )
            self.assertEqual((captured, left), (True, False))
            # The administration workflow keeps its failed operation's log the same way.
            administration = {"workflow": "private-admin.yml", "job": "administer", "step": ADMINISTRATION_STEP}
            scope = "::notice::PRIVATE_DIAGNOSTIC=K3S,SCOPE,ADMINISTRATION\n"
            identity = '{"event": "k3s_identity", "scope": "administration"}\n'
            for status in (0, 7):
                with self.subTest(workflow="private-admin.yml", status=status):
                    result, captured, left = self.operate(
                        directory, "k3s-apply", status, identity + output, settings=settings, **administration
                    )
                    terminal = (
                        "::error::PRIVATE_OPERATION_FAILED\n" if status else "::notice::PRIVATE_OPERATION_COMPLETE\n"
                    )
                    self.assertEqual((result.returncode, result.stdout + result.stderr), (status, scope + terminal))
                    self.assertEqual((captured, left), (True, False))
                    self.assertEqual(kept.exists(), bool(status))
                    if status:
                        self.assertNotIn("synthetic-cloudflare-api-token", (kept / "operation.log").read_text())
                        self.assertNotIn("synthetic-derived-credential", (kept / "operation.log").read_text())

    def test_every_secret_of_the_entry_step_is_one_that_keeping_redacts(self):
        """Every value the entry step takes from a secret or the job's token sits in a variable whose name the
        keeping tool treats as a secret, so a new secret cannot reach the kept log by its name alone."""
        pattern = subprocess.run(
            [sys.executable, "-c", "import private_failure_logs as logs; print(logs.SECRET_NAME.pattern)"],
            cwd=ROOT / "tools/bazel/ci",
            env={key: value for key, value in os.environ.items() if key != "PYTHONSAFEPATH"},
            capture_output=True,
            text=True,
            check=True,
        ).stdout.strip()
        for workflow, job, name, least in (
            ("private-release.yml", "release", ENTRY_STEP, 10),
            ("private-admin.yml", "administer", ADMINISTRATION_STEP, 6),
        ):
            with self.subTest(workflow=workflow):
                steps = workflow_data(ROOT / ".github/workflows" / workflow)["jobs"][job]["steps"]
                entry = next(step for step in steps if step.get("name") == name)
                secret = [key for key, value in entry["env"].items() if re.search(r"secrets\.|github\.token", value)]
                self.assertGreaterEqual(len(secret), least)
                self.assertEqual([key for key in secret if not re.search(pattern, key)], [])

    def test_a_failed_operation_uploads_only_its_sealed_log_kept_three_days(self):
        """After the entry step and the gate report, a failed job seals the kept directory exactly as a failing
        Private Bazel job does (that seal's own test covers it) and uploads only the sealed file under a name unique
        to the operation and attempt; a successful or cancelled job runs neither, and the ledger step stays last."""
        steps = workflow_data(ROOT / ".github/workflows/private-release.yml")["jobs"]["release"]["steps"]
        names = [step.get("name") for step in steps]
        seal = names.index("Seal the kept private failure output")
        entry = names.index(ENTRY_STEP)
        self.assertEqual(names[entry + 1], "Preserve only the encrypted migration gate report")
        self.assertEqual(seal, entry + 2)
        self.assertEqual(names[seal + 2 :], ["Record the release on the private ledger"])
        check = workflow_data(ROOT / ".github/workflows/private-check.yml")["jobs"]["plan"]["steps"]
        self.assertEqual(
            steps[seal]["run"], next(step for step in check if step.get("name") == steps[seal]["name"])["run"]
        )
        self.assertEqual(steps[seal]["env"], {"PRIVATE_REVISION": "${{ inputs.revision }}"})
        upload = steps[seal + 1]
        self.assertEqual(upload["uses"], "actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9")
        self.assertEqual(
            upload["with"],
            {
                "name": "private-failure-logs-${{ inputs.operation }}-${{ github.run_attempt }}",
                "path": "${{ runner.temp }}/private-failure-logs.bin",
                "retention-days": "3",
                "if-no-files-found": "ignore",
            },
        )
        for step in (steps[seal], upload):
            self.assertEqual(step["if"], "failure()")
        # The administration workflow's job ends with the same two failure steps, followed by the host-arm dispatch.
        steps = workflow_data(ROOT / ".github/workflows/private-admin.yml")["jobs"]["administer"]["steps"]
        names = [step.get("name") for step in steps]
        seal_idx = names.index(ADMINISTRATION_STEP) + 1
        self.assertEqual(
            names[seal_idx:],
            [
                "Seal the kept private failure output",
                "Preserve only the sealed private failure output",
                "Dispatch VPS host converge after arm",
            ],
        )
        self.assertEqual(
            steps[seal_idx]["run"],
            next(step for step in check if step.get("name") == steps[seal_idx]["name"])["run"],
        )
        self.assertEqual(steps[seal_idx]["env"], {"PRIVATE_REVISION": "${{ steps.source.outputs.revision }}"})
        self.assertEqual(
            (steps[seal_idx + 1]["uses"], steps[seal_idx + 1]["with"]),
            (upload["uses"], upload["with"]),
        )
        for step in steps[seal_idx : seal_idx + 2]:
            self.assertEqual(step["if"], "failure()")
        self.assertEqual(
            steps[-1]["if"],
            "inputs.operation == 'host-arm' && steps.administer.outputs.armed == 'true'",
        )

    def test_private_history_fetches_only_pinned_ancestries_and_imports_a_divergent_base(self):
        check = workflow_data(ROOT / ".github/workflows/private-check.yml")["jobs"]["plan"]
        private_checkouts = [
            step for step in check["steps"] if step.get("uses") == "./.github/actions/private-checkout"
        ]
        self.assertEqual(len(private_checkouts), 2)
        for step in private_checkouts:
            self.assertEqual(step["with"]["history"], "ancestry")
            self.assertEqual(step["with"]["ssh-key"], "${{ secrets.private_ssh_key }}")
        # A main run, and a caller that requires it, take the pinned commit only from the private main; a branch push,
        # simulated below, takes any.
        self.assertEqual(
            private_checkouts[0]["with"]["branch"],
            "${{ (inputs.require_on_main || github.ref == 'refs/heads/main') && 'main' || 'any' }}",
        )
        self.assertEqual(private_checkouts[1]["with"]["branch"], "any")
        self.assertEqual(private_checkouts[0]["with"]["revision"], "${{ inputs.revision }}")
        self.assertEqual(private_checkouts[0]["with"]["path"], "private")
        self.assertEqual(private_checkouts[1]["with"]["revision"], "${{ steps.baseline.outputs.revision }}")
        self.assertEqual(private_checkouts[1]["with"]["path"], ".private-baseline")
        importer = next(
            step for step in check["steps"] if step.get("name") == "Import the pinned baseline ancestry locally"
        )
        self.assertEqual(private_checkouts[1]["if"], importer["if"])
        self.assertEqual(
            importer["if"],
            "steps.baseline.outputs.revision != '' && steps.baseline.outputs.revision != inputs.revision",
        )
        baseline = next(step for step in check["steps"] if step.get("id") == "baseline")
        baseline_program = baseline["run"].split("python3 - <<'PY'\n", 1)[1].rsplit("\nPY", 1)[0]
        with tempfile.TemporaryDirectory() as directory:
            temporary = Path(directory)
            source, parent = temporary / "source", temporary / "parent"
            source.mkdir()
            parent.mkdir()
            environment = {
                **os.environ,
                "GIT_AUTHOR_NAME": "Synthetic",
                "GIT_COMMITTER_NAME": "Synthetic",
                "GIT_AUTHOR_EMAIL": "synthetic@example.invalid",
                "GIT_COMMITTER_EMAIL": "synthetic@example.invalid",
            }

            def git(*args, cwd=source):
                return subprocess.run(
                    ["git", *args], cwd=cwd, env=environment, capture_output=True, text=True, check=True
                ).stdout.strip()

            def commit(text):
                (source / "source.txt").write_text(text)
                git("add", "source.txt")
                git("commit", "--quiet", "-m", "synthetic change")
                return git("rev-parse", "HEAD")

            git("init", "--quiet")
            common = commit("common")
            git("checkout", "--quiet", "-b", "synthetic-baseline")
            base_private = commit("baseline")
            git("tag", "synthetic-unrelated-tag")
            git("checkout", "--quiet", "-b", "synthetic-current", common)
            current_private = commit("current")
            for step, revision in zip(private_checkouts, (current_private, base_private), strict=True):
                # The workflow's own quiet fetch, served from the synthetic source instead of GitHub.
                result, calls, _ = run_checkout(
                    parent,
                    temporary,
                    source,
                    revision=revision,
                    path=step["with"]["path"],
                    history=step["with"]["history"],
                    branch="any",
                )
                self.assertEqual((result.returncode, result.stdout + result.stderr, len(calls)), (0, "", 1))
                checkout = parent / step["with"]["path"]
                self.assertEqual(git("rev-parse", "HEAD", cwd=checkout), revision)
                self.assertEqual(git("rev-parse", "--is-shallow-repository", cwd=checkout), "false")
                self.assertEqual(git("for-each-ref", "--format=%(refname)", cwd=checkout), "")
                git("cat-file", "-e", common + "^{commit}", cwd=checkout)
            missing = subprocess.run(
                ["git", "cat-file", "-e", base_private + "^{commit}"],
                cwd=parent / "private",
                capture_output=True,
                check=False,
            )
            self.assertNotEqual(missing.returncode, 0)
            result = subprocess.run(
                ["bash", "-e", "-c", importer["run"]],
                cwd=parent,
                env={**environment, "BASE_PRIVATE_REVISION": base_private, "RUNNER_TEMP": str(temporary)},
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(result.stdout + result.stderr, "")
            git("cat-file", "-e", base_private + "^{commit}", cwd=parent / "private")
            git("cat-file", "-e", current_private + "^{commit}", cwd=parent / "private")
            self.assertEqual(git("for-each-ref", "--format=%(refname)", cwd=parent / "private"), "")

            git("init", "--quiet", cwd=parent)
            git("update-index", "--add", "--cacheinfo", f"160000,{base_private},private", cwd=parent)
            git("commit", "--quiet", "-m", "synthetic baseline", cwd=parent)
            base_parent = git("rev-parse", "HEAD", cwd=parent)
            output = temporary / "output"
            for base, expected, status in ((base_parent, base_private, 0), ("", "", 0), ("not-a-sha", "", 1)):
                output.write_text("")
                result = subprocess.run(
                    [sys.executable, "-c", baseline_program],
                    cwd=parent,
                    env={**environment, "BASE_SHA": base, "GITHUB_OUTPUT": str(output)},
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertEqual(result.returncode, status, result.stderr)
                self.assertEqual(output.read_text(), f"revision={expected}\n" if not status else "")
                self.assertEqual(result.stdout + result.stderr, "PRIVATE_BASE_INVALID\n" if status else "")

    def test_the_pinned_private_revision_moves_only_forward_from_the_bases_gitlink(self):
        """Right after the baseline import, the forward check requires the base's gitlink to be the pinned commit or
        one of its ancestors ('when-base' passes a base that pins none, 'required' refuses it), validates every value
        and prints one fixed code; '' (the default) skips the step."""
        check = workflow_data(ROOT / ".github/workflows/private-check.yml")
        declared = check["on"]["workflow_call"]["inputs"]["forward"]
        self.assertEqual(declared, {"type": "string", "required": "false", "default": ""})
        steps = check["jobs"]["plan"]["steps"]
        names = [step.get("name") for step in steps]
        name = "Require the pinned private revision forward of the base"
        self.assertEqual(names.count(name), 1)
        step = steps[names.index(name)]
        self.assertEqual(names.index(name), names.index("Import the pinned baseline ancestry locally") + 1)
        self.assertEqual(names.index(name) + 1, names.index("Verify the parent submodule revision"))
        self.assertEqual(
            step["env"],
            {
                "PRIVATE_PIN_FORWARD": "${{ inputs.forward }}",
                "PRIVATE_REVISION": "${{ inputs.revision }}",
                "BASE_PRIVATE_REVISION": "${{ steps.baseline.outputs.revision }}",
            },
        )
        for key in ("with", "uses", "shell", "continue-on-error"):
            self.assertNotIn(key, step)
        self.assertNotIn("${{", step["run"])
        # It runs whether or not the plan is verified; only an empty `forward` skips it.
        for forward, runs in (("", False), ("when-base", True), ("required", True), ("bogus", True)):
            for verified in (False, True):
                with self.subTest(forward=forward, verified=verified):
                    context = {"inputs.forward": forward, "inputs.verified": verified}
                    self.assertIs(truthy(evaluate(step["if"], context)), runs)
        with tempfile.TemporaryDirectory() as directory:
            work = Path(directory) / "work"
            private = work / "private"
            private.mkdir(parents=True)
            environment = {
                **os.environ,
                "GIT_CONFIG_NOSYSTEM": "1",
                "GIT_CONFIG_GLOBAL": os.devnull,
                "GIT_AUTHOR_NAME": "Synthetic",
                "GIT_COMMITTER_NAME": "Synthetic",
                "GIT_AUTHOR_EMAIL": "synthetic@example.invalid",
                "GIT_COMMITTER_EMAIL": "synthetic@example.invalid",
            }

            def git(*args):
                return subprocess.run(
                    ["git", *args], cwd=private, env=environment, capture_output=True, text=True, check=True
                ).stdout.strip()

            def commit(text):
                (private / "source.txt").write_text(text)
                git("add", "source.txt")
                git("commit", "--quiet", "-m", "synthetic-private-subject")
                return git("rev-parse", "HEAD")

            git("init", "--quiet", "-b", "synthetic-private-main")
            older = commit("older")
            pinned = commit("pinned")
            git("checkout", "--quiet", "-b", "synthetic-other", older)
            divergent = commit("divergent")
            git("checkout", "--quiet", "--detach", pinned)
            rows = (
                # forward, base gitlink, pinned commit -> exit status and the whole log
                ("when-base", older, pinned, 0, "PRIVATE_PIN_FORWARD\n"),
                ("required", older, pinned, 0, "PRIVATE_PIN_FORWARD\n"),
                ("required", pinned, pinned, 0, "PRIVATE_PIN_FORWARD\n"),
                ("when-base", pinned, older, 1, "::error::PRIVATE_PIN_NOT_FORWARD\n"),
                ("required", pinned, older, 1, "::error::PRIVATE_PIN_NOT_FORWARD\n"),
                ("when-base", divergent, pinned, 1, "::error::PRIVATE_PIN_NOT_FORWARD\n"),
                ("required", "f" * 40, pinned, 1, "::error::PRIVATE_PIN_NOT_FORWARD\n"),
                ("when-base", "", pinned, 0, "PRIVATE_PIN_FORWARD_NO_BASE\n"),
                ("required", "", pinned, 1, "::error::PRIVATE_PIN_BASE_MISSING\n"),
                ("when-base", older.upper(), pinned, 1, "::error::PRIVATE_PIN_INPUT_INVALID\n"),
                ("required", older[:12], pinned, 1, "::error::PRIVATE_PIN_INPUT_INVALID\n"),
                ("required", older, "HEAD", 1, "::error::PRIVATE_PIN_INPUT_INVALID\n"),
                ("when-base", "", "", 1, "::error::PRIVATE_PIN_INPUT_INVALID\n"),
                ("", older, pinned, 1, "::error::PRIVATE_PIN_INPUT_INVALID\n"),
                ("REQUIRED", older, pinned, 1, "::error::PRIVATE_PIN_INPUT_INVALID\n"),
                ("true", older, pinned, 1, "::error::PRIVATE_PIN_INPUT_INVALID\n"),
            )
            for forward, base, revision, status, log in rows:
                with self.subTest(forward=forward, base=base, revision=revision):
                    # With no `shell:` (private-check.yml sets none), Actions runs a `run` block with bash -e.
                    result = subprocess.run(
                        ["bash", "-e", "-c", step["run"]],
                        cwd=work,
                        env={
                            **environment,
                            "PRIVATE_PIN_FORWARD": forward,
                            "PRIVATE_REVISION": revision,
                            "BASE_PRIVATE_REVISION": base,
                        },
                        capture_output=True,
                        text=True,
                        check=False,
                    )
                    self.assertEqual((result.returncode, result.stdout + result.stderr), (status, log))
            # The check reads and writes no ref.
            self.assertEqual(
                git("for-each-ref", "--format=%(refname)"),
                "refs/heads/synthetic-other\nrefs/heads/synthetic-private-main",
            )

    def test_the_callers_choose_the_forward_check_and_the_main_requirement(self):
        """ci.yml's private check moves the pin only forward from its base when the base pins one, with its needs
        unchanged; the Private lane's plan, on its source's tree, requires a base gitlink to move forward from and the
        pinned commit on the private main. No other caller passes either input. Only the lane reads whether the release
        inputs changed, so only it asks for `release`."""
        ci = workflow_data(ROOT / ".github/workflows/ci.yml")["jobs"]
        lane = workflow_data(ROOT / ".github/workflows/private-deploy.yml")["jobs"]
        callers = {
            (name, workflow): job
            for workflow, jobs in (("ci.yml", ci), ("private-deploy.yml", lane))
            for name, job in jobs.items()
            if job.get("uses") == "./.github/workflows/private-check.yml"
        }
        self.assertEqual(
            set(callers), {("private", "ci.yml"), ("private-order", "ci.yml"), ("plan", "private-deploy.yml")}
        )
        self.assertEqual(ci["private"]["needs"], "private-prep")
        # The order run checks the merge base's tree, so it neither moves the pin nor needs it on the private main.
        self.assertEqual(
            ci["private-order"]["with"],
            {
                "revision": "${{ needs.private-prep.outputs.private_sha }}",
                "base": "${{ needs.private-prep.outputs.base }}",
                "order": "true",
                "slots": "${{ needs.private-prep.outputs.private_order_slots }}",
            },
        )
        self.assertEqual(
            ci["private"]["with"],
            {
                "revision": "${{ needs.private-prep.outputs.private_sha }}",
                "base": "${{ needs.private-prep.outputs.base }}",
                "verified": "${{ needs.private-prep.outputs.private_verified == 'true' }}",
                "ancestor": "${{ needs.private-prep.outputs.private_ancestor }}",
                "merged": "${{ needs.private-prep.outputs.private_merged }}",
                "slots": "${{ needs.private-prep.outputs.private_slots }}",
                "forward": "when-base",
            },
        )
        self.assertEqual(
            lane["plan"]["with"],
            {
                "revision": "${{ needs.select.outputs.revision }}",
                "base": "${{ needs.select.outputs.shadow_base }}",
                "verified": "true",
                "release": "true",
                "require_on_main": "true",
                "forward": "required",
                "source": "${{ needs.select.outputs.source }}",
            },
        )
        for workflow in sorted((ROOT / ".github/workflows").glob("*.yml")):
            text = workflow.read_text()
            with self.subTest(workflow=workflow.name):
                if workflow.name not in ("ci.yml", "private-deploy.yml", "private-check.yml"):
                    self.assertNotIn("require_on_main", text)
                    self.assertNotRegex(text, r"\bforward:")

    def test_only_a_release_that_must_move_forward_checks_its_source(self):
        """private-release.yml's source defaults to the caller's commit and require_forward to false; the Private lane's
        release passes its source and true, Private operations passes the newest green commit and requires the forward
        check exactly for the operations that write a release record (`release`, `finish-worker`), and CI's Observer
        workload access and tunnel secret sync in Deploy pass the platform release's source and no forward check."""
        publisher = workflow_data(ROOT / ".github/workflows/private-release.yml")
        inputs = publisher["on"]["workflow_call"]["inputs"]
        self.assertNotIn("require_current_main", inputs)
        self.assertEqual(inputs["source"], {"type": "string", "default": ""})
        self.assertEqual(inputs["require_forward"], {"type": "boolean", "default": "false"})
        passed = {}
        for workflow in sorted((ROOT / ".github/workflows").glob("*.yml")):
            for name, job in workflow_data(workflow).get("jobs", {}).items():
                if job.get("uses") == "./.github/workflows/private-release.yml":
                    given = job.get("with", {})
                    passed[(workflow.name, name)] = (given.get("source"), given.get("require_forward"))
        self.assertEqual(
            passed,
            {
                ("deploy.yml", "observer-access"): ("${{ needs.record.outputs.platform_source }}", None),
                ("deploy.yml", "services-tunnel-secret"): ("${{ needs.record.outputs.platform_source }}", None),
                ("private-deploy.yml", "release"): ("${{ needs.select.outputs.source }}", "true"),
                ("private-ops.yml", "operate"): (
                    "${{ needs.context.outputs.source }}",
                    "${{ inputs.operation == 'release' || inputs.operation == 'finish-worker' }}",
                ),
            },
        )
        operations = workflow_data(ROOT / ".github/workflows/private-ops.yml")
        expression = operations["jobs"]["operate"]["with"]["require_forward"]
        for operation in operations["on"]["workflow_dispatch"]["inputs"]["operation"]["options"]:
            with self.subTest(operation=operation):
                self.assertIs(
                    evaluate(expression, {"inputs.operation": operation}), operation in ("release", "finish-worker")
                )
        context = operations["jobs"]["context"]
        self.assertEqual(context["permissions"], {"contents": "read", "actions": "read"})
        self.assertEqual(context["outputs"]["source"], "${{ steps.source.outputs.source }}")
        checkout = context["steps"][0]
        self.assertEqual(checkout["with"]["ref"], "${{ github.sha }}")
        self.assertEqual(checkout["with"]["fetch-depth"], "0")
        select = context["steps"][1]
        self.assertEqual(select["id"], "source")
        self.assertEqual(select["env"], {"GH_TOKEN": "${{ github.token }}"})
        self.assertEqual(
            select["run"], 'python3 .github/scripts/private_lane.py source --github-output "$GITHUB_OUTPUT"'
        )

    def test_the_forward_check_runs_in_the_lock_before_the_source_and_any_private_action(self):
        """The release job checks out the caller's commit, then (when asked, inside the private-production lock) runs
        private_source.py forward on the source, and only then moves to the source's tree for the private checkout
        and the entry point, which checks that same source."""
        publisher = workflow_data(ROOT / ".github/workflows/private-release.yml")
        self.assertEqual(publisher["concurrency"], {"group": "private-production", "cancel-in-progress": "false"})
        steps = publisher["jobs"]["release"]["steps"]
        first, guard, source, private = steps[:4]
        self.assertEqual(first["uses"].split("@")[0], "actions/checkout")
        self.assertEqual(first["with"], {"persist-credentials": "false"})
        self.assertNotIn("if", first)
        self.assertEqual(guard["name"], "Require the source on main and forward of the newest release")
        self.assertEqual(guard["if"], "inputs.require_forward")
        self.assertEqual(
            guard["env"],
            {"GH_TOKEN": "${{ github.token }}", "PRIVATE_PARENT_SHA": "${{ inputs.source || github.sha }}"},
        )
        self.assertEqual(
            guard["run"], 'python3 .github/scripts/private_source.py forward --source-sha "$PRIVATE_PARENT_SHA"'
        )
        for key in ("with", "uses", "shell", "continue-on-error"):
            self.assertNotIn(key, guard)
        for required in (True, False):
            with self.subTest(require_forward=required):
                self.assertIs(truthy(evaluate(guard["if"], {"inputs.require_forward": required})), required)
        self.assertEqual(source["uses"], first["uses"])
        self.assertEqual(source["with"], {"ref": "${{ inputs.source }}", "persist-credentials": "false"})
        caller, other = "a" * 40, "b" * 40
        for given, checks_out in (("", False), (caller, False), (other, True)):
            with self.subTest(source=given):
                context = {"inputs.source": given, "github.sha": caller}
                self.assertIs(truthy(evaluate(source["if"], context)), checks_out)
                self.assertEqual(evaluate(guard["env"]["PRIVATE_PARENT_SHA"], context), given or caller)
        self.assertEqual(private["uses"], "./.github/actions/private-checkout")
        entry = next(step for step in steps if step.get("name") == ENTRY_STEP)
        self.assertEqual(entry["env"]["PRIVATE_PARENT_SHA"], guard["env"]["PRIVATE_PARENT_SHA"])
        # The private entry point's checked source is GITHUB_SHA: the source, not the caller's commit.
        self.assertIn(
            'GITHUB_SHA="$PRIVATE_PARENT_SHA" python3 private/ci/release.py --operation "$PRIVATE_RELEASE_OPERATION"',
            entry["run"],
        )
        with tempfile.TemporaryDirectory() as directory:
            settings = {"PRIVATE_PARENT_SHA": other, "GITHUB_SHA": caller}
            result, captured, left = self.operate(directory, "release", 0, "", settings=settings)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            # The stand-in exits 98 unless it sees GITHUB_SHA equal to the source.
            self.assertEqual((captured, left), (True, False))

    def test_only_the_dispatch_only_administration_workflow_mints_the_administration_identity(self):
        """The cluster maps a token to its administration user only when the job is private-admin.yml's own (the
        job_workflow_ref claim): the workflow must stay dispatch-only, on main, in the production environment, with
        the cluster's settings and the private key alone, and run nothing but the administrator operations."""
        path = ROOT / ".github/workflows/private-admin.yml"
        workflow = workflow_data(path)
        self.assertEqual(set(workflow["on"]), {"workflow_dispatch"})
        self.assertEqual(
            workflow["on"]["workflow_dispatch"]["inputs"]["operation"]["options"],
            ["k3s-check", "k3s-plan", "k3s-apply", "k3s-restart", "k3s-enable-kv-store", "host-arm"],
        )
        self.assertEqual(set(workflow["on"]["workflow_dispatch"]["inputs"]), {"operation", "workload"})
        # The break-glass restart names a workload from a fixed list; the private code refuses any other.
        self.assertEqual(
            workflow["on"]["workflow_dispatch"]["inputs"]["workload"]["options"],
            ["newsletter", "codex-gateway", "kv-store"],
        )
        self.assertEqual(workflow["permissions"], {})
        self.assertNotEqual(workflow["concurrency"]["group"], "private-production")
        self.assertEqual(set(workflow["jobs"]), {"administer"})
        job = workflow["jobs"]["administer"]
        self.assertNotIn("uses", job)
        self.assertEqual(job["environment"], "production")
        self.assertEqual(job["if"], "github.repository == 'ziyixi/todofy' && github.ref == 'refs/heads/main'")
        self.assertEqual(
            job["permissions"],
            {
                "contents": "read",
                "actions": "write",
                "attestations": "read",
                "checks": "read",
                "id-token": "write",
            },
        )
        # The newest green commit on the dispatched commit's history, read with the caller's scripts; then the job
        # works on that commit's tree and its gitlink, and the entry point checks that same source.
        checkout, select, move = job["steps"][:3]
        self.assertEqual(
            checkout["with"], {"ref": "${{ github.sha }}", "fetch-depth": "0", "persist-credentials": "false"}
        )
        self.assertEqual(select["id"], "source")
        self.assertEqual(select["env"], {"GH_TOKEN": "${{ github.token }}"})
        self.assertEqual(
            select["run"], 'python3 .github/scripts/private_lane.py source --github-output "$GITHUB_OUTPUT"'
        )
        self.assertEqual(move["env"], {"PRIVATE_PARENT_SHA": "${{ steps.source.outputs.source }}"})
        self.assertEqual(move["run"], 'git checkout --quiet --detach "$PRIVATE_PARENT_SHA"')
        text = path.read_text()
        self.assertEqual(
            set(re.findall(r"secrets\.([A-Z0-9_]+)", text)),
            {
                "TODOFY_PRIVATE_SSH_KEY",
                "K3S_CLUSTER_CA",
                "PLATFORM_ACCESS_CLIENT_ID",
                "PLATFORM_ACCESS_CLIENT_SECRET",
                "K3S_ACCESS_CLIENT_ID",
                "K3S_ACCESS_CLIENT_SECRET",
            },
        )
        entry = next(step for step in job["steps"] if step.get("name") == ADMINISTRATION_STEP)
        self.assertEqual(entry["id"], "administer")
        self.assertEqual(entry["env"]["PRIVATE_K3S_MANIFESTS"], "private/k3s/release-identity")
        self.assertEqual(entry["env"]["PRIVATE_RELEASE_OPERATION"], "${{ inputs.operation }}")
        self.assertEqual(entry["env"]["PRIVATE_K3S_WORKLOAD"], "${{ inputs.workload }}")
        self.assertEqual(entry["env"]["PRIVATE_HOST_ARM_IMAGE"], "${{ steps.bundle.outputs.image }}")
        self.assertEqual(entry["env"]["PRIVATE_PARENT_SHA"], "${{ steps.source.outputs.source }}")
        self.assertEqual(entry["env"]["PRIVATE_REVISION"], "${{ steps.source.outputs.revision }}")
        self.assertIn('GITHUB_SHA="$PRIVATE_PARENT_SHA" python3 private/ci/release.py', entry["run"])
        bundle = next(step for step in job["steps"] if step.get("id") == "bundle")
        self.assertEqual(bundle["if"], "inputs.operation == 'host-arm'")
        self.assertIn("python3 tools/deploy-state/host_input.py --latest-bundle", bundle["run"])
        private = next(step for step in job["steps"] if step.get("uses") == "./.github/actions/private-checkout")
        self.assertEqual(private["with"]["branch"], "main")
        self.assertEqual(private["with"]["revision"], "${{ steps.source.outputs.revision }}")
        # No other workflow calls it or names it: its job alone carries its job_workflow_ref.
        for other in (ROOT / ".github/workflows").glob("*.yml"):
            if other != path:
                with self.subTest(workflow=other.name):
                    self.assertNotIn("private-admin.yml", other.read_text())

    def test_the_administration_workflow_runs_only_its_operations_and_keeps_private_output(self):
        private_output = (
            '{"event": "k3s_identity", "scope": "administration"}\n'
            '{"event":"k3s_operation","operation":"plan","rendered_sha256":"a","rendered_bytes":1,"changed":true}\n'
            '{"event":"host_arm","code":"ARMED","detail":"","floor_epoch":1,"floor_sequence":42,"mode":"first","sequence":42}\n'
            '{"event":"k3s_operation","operation":"host_arm","code":"ARMED","mode":"first","sequence":42,"floor_epoch":1,"floor_sequence":42}\n'
            '{"event":"synthetic","source":"synthetic-private-source"}\n'
        )
        options = {"workflow": "private-admin.yml", "job": "administer", "step": ADMINISTRATION_STEP}
        with tempfile.TemporaryDirectory() as directory:
            for operation in ("k3s-check", "k3s-plan", "k3s-apply", "k3s-restart", "k3s-enable-kv-store", "host-arm"):
                for status in (0, 7):
                    with self.subTest(operation=operation, status=status):
                        gh_out = Path(directory) / f"out-{operation}-{status}"
                        gh_out.unlink(missing_ok=True)
                        result, captured, left = self.operate(
                            directory,
                            operation,
                            status,
                            private_output,
                            settings={"GITHUB_OUTPUT": str(gh_out)},
                            **options,
                        )
                        self.assertEqual(result.returncode, status)
                        plan = "::notice::PRIVATE_K3S_PLAN_CHANGED\n" if operation == "k3s-plan" and not status else ""
                        arm = "::notice::PRIVATE_HOST_ARM=ARMED\n" if operation == "host-arm" and not status else ""
                        diags = (
                            "::notice::PRIVATE_DIAGNOSTIC=HOST_ARM,CODE,ARMED\n"
                            "::notice::PRIVATE_DIAGNOSTIC=HOST_ARM,MODE,FIRST\n"
                            "::notice::PRIVATE_DIAGNOSTIC=K3S,SCOPE,ADMINISTRATION\n"
                        )
                        final = (
                            "::error::PRIVATE_OPERATION_FAILED\n"
                            if status
                            else "::notice::PRIVATE_OPERATION_COMPLETE\n"
                        )
                        self.assertEqual(result.stdout + result.stderr, plan + arm + diags + final)
                        self.assertNotIn("synthetic-private", result.stdout + result.stderr)
                        self.assertEqual((captured, left), (True, False))
                        if operation == "host-arm" and not status:
                            self.assertEqual(gh_out.read_text(), "armed=true\n")
                        else:
                            self.assertFalse(gh_out.exists())
            for operation in ("k3s-cutover", "release", "infra-apply", ""):
                with self.subTest(operation=operation):
                    result, captured, left = self.operate(directory, operation, 0, private_output, **options)
                    self.assertEqual(result.returncode, 1)
                    self.assertEqual(
                        result.stdout + result.stderr, "::error::PRIVATE_ADMINISTRATION_OPERATION_INVALID\n"
                    )
                    self.assertEqual((captured, left), (False, False))

    def test_public_workflows_and_tools_use_no_private_app_name(self):
        forbidden = "quan" + "t"
        result = subprocess.run(
            ["git", "grep", "-i", "-w", forbidden, "--", ".github", "tools"],
            cwd=ROOT,
            capture_output=True,
            text=True,
            check=False,
        )
        prefix_result = subprocess.run(
            ["git", "grep", "-i", forbidden, "--", ".github", "tools"],
            cwd=ROOT,
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual((result.returncode, result.stdout), (1, ""))
        self.assertEqual((prefix_result.returncode, prefix_result.stdout), (1, ""))


if __name__ == "__main__":
    unittest.main()
