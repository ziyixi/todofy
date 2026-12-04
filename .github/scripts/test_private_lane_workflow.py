"""The Private lane workflow in shadow: its triggers, job gates, permissions and the inputs that reach each job.

Job gates are evaluated with workflow_sources.job_condition (GitHub's expression semantics, the implied success()
included), strictly: every truth table sets each context value it reads for each event.
"""

import json
import os
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import private_lane
from workflow_sources import ROOT, evaluate, job_condition, workflow_data

WORKFLOW = ROOT / ".github/workflows/private-deploy.yml"
SHA = "d" * 40
OTHER = "3" * 40
JOBS = {"select", "plan", "home", "home-artifact", "identity", "report"}
CHECKOUT = "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1"
# The files this change adds; the private-name scan below reads them directly, tracked or not.
# The new sources. The new Markdown (the handoff and the docs section) is not in the audit tests' repository copy:
# //.github/scripts:docs_test scans every Markdown file and //handoff:check_test (R8) every handoff for the name.
NEW_FILES = (
    ".github/workflows/private-deploy.yml",
    ".github/scripts/private_lane.py",
    ".github/scripts/test_private_lane.py",
    ".github/scripts/test_private_lane_workflow.py",
    ".github/scripts/test_workflow_sources.py",
)


def event_context(event="workflow_run", **changes):
    """Every value the lane's gates read, set for one event: a workflow_run has no inputs and a dispatch no
    workflow_run payload, so those are null."""
    run = event == "workflow_run"
    value = {
        "github.repository": "ziyixi/todofy",
        "github.event_name": event,
        "github.ref": "refs/heads/main",
        "github.sha": SHA,
        "github.run_attempt": "1",
        "github.event.workflow_run.conclusion": "success" if run else None,
        "github.event.workflow_run.event": "push" if run else None,
        "github.event.workflow_run.head_branch": "main" if run else None,
        "github.event.workflow_run.head_sha": SHA if run else None,
        "github.event.workflow_run.head_repository.full_name": "ziyixi/todofy" if run else None,
        "inputs.force_home": None if run else False,
        "inputs.calibrate_base": None if run else "",
        "inputs.compare_with": None if run else "",
    }
    value.update(changes)
    return value


def lane_context(event="workflow_run", **changes):
    """A run whose select proceeded on main: every select output and job result the later gates read."""
    value = event_context(event)
    value.update({
        "needs.select.result": "success",
        "needs.select.outputs.mode": "old",
        "needs.select.outputs.proceed": "true",
        "needs.select.outputs.reason": "ready",
        "needs.select.outputs.freeze": "false",
        "needs.select.outputs.attempt": "1",
        "needs.select.outputs.shadow_base": OTHER,
        "needs.plan.result": "success",
        "needs.home.result": "success",
        "needs.home.outputs.redeploy": "false",
    })
    value.update(changes)
    return value


class Workflow(unittest.TestCase):
    def setUp(self):
        self.workflow = workflow_data(WORKFLOW)
        self.jobs = self.workflow["jobs"]
        self.ci = workflow_data(ROOT / ".github/workflows/ci.yml")

    def runs(self, job, context, **options):
        return job_condition(self.jobs[job], context, strict=True, **options)

    def steps(self, job):
        return self.jobs[job].get("steps", [])

    def test_triggers_are_exactly_the_main_ci_completion_and_a_dispatch(self):
        self.assertEqual(self.workflow["name"], "Private lane")
        self.assertEqual(self.workflow["on"], {
            "workflow_run": {"workflows": [self.ci["name"]], "branches": ["main"], "types": ["completed"]},
            "workflow_dispatch": {"inputs": {
                "force_home": {"description": "Treat Home's private inputs as changed, so Home's artifact is built",
                               "type": "boolean", "default": "false"},
                "calibrate_base": {
                    "description": "Calibration only; a full public commit on the ref's history to plan the private "
                                   "release from", "type": "string", "default": ""},
                "compare_with": {
                    "description": "Calibration only; a full private commit on the private main to compare Home's "
                                   "private inputs with", "type": "string", "default": ""},
            }},
        })
        self.assertEqual(self.ci["name"], "CI and deploy")

    def test_workflow_permissions_concurrency_and_jobs(self):
        self.assertEqual(self.workflow["permissions"], {"contents": "read"})
        self.assertEqual(self.workflow["concurrency"],
                         {"group": "private-lane-${{ github.ref }}", "cancel-in-progress": "false"})
        self.assertEqual(set(self.jobs), JOBS)
        names = {job.get("name") for job in self.jobs.values()}
        self.assertNotIn("CI gate", names)
        # Nothing deploys: no Worker release, no environment, no job named for a deploy.
        for name, job in self.jobs.items():
            with self.subTest(job=name):
                self.assertNotIn("environment", job)
                self.assertNotEqual(job.get("uses"), "./.github/workflows/worker-release.yml")
                self.assertNotIn("deploy", name)
                self.assertNotIn("deploy", job.get("name", "").lower())
        # Only Home's archive is uploaded, and nothing in the lane downloads or deploys it.
        self.assertEqual([name for name, job in self.jobs.items() if "upload-artifact" in json.dumps(job)],
                         ["home-artifact"])
        self.assertNotIn("download-artifact", WORKFLOW.read_text())

    def test_every_job_declares_the_minimum_it_needs(self):
        publisher = workflow_data(ROOT / ".github/workflows/private-release.yml")
        self.assertEqual({name: job["permissions"] for name, job in self.jobs.items()}, {
            "select": {"contents": "read", "actions": "read", "deployments": "read"},
            "plan": self.ci["jobs"]["private"]["permissions"],
            "home": {"contents": "read"},
            "home-artifact": {"contents": "read"},
            # Exactly the permissions of ci.yml's existing private-release callers.
            "identity": self.ci["jobs"]["private-deploy"]["permissions"],
            "report": {"contents": "read"},
        })
        self.assertEqual(self.jobs["plan"]["permissions"], {"contents": "read", "packages": "read"})
        self.assertEqual(self.jobs["identity"]["permissions"], self.ci["jobs"]["observer-access"]["permissions"])
        self.assertEqual(self.jobs["identity"]["permissions"], publisher["permissions"])
        self.assertEqual([name for name, job in self.jobs.items() if "id-token" in job["permissions"]], ["identity"])
        for name, job in self.jobs.items():
            if "steps" in job:
                with self.subTest(job=name):
                    self.assertRegex(job["timeout-minutes"], r"^[0-9]+$")
                    self.assertEqual(job["runs-on"], "ubuntu-24.04")

    def test_select_runs_only_for_a_dispatch_or_a_successful_main_push_ci_run_at_mains_head(self):
        self.assertEqual(self.jobs["select"].get("needs"), None)
        rows = [
            ({}, True),
            ({"github.event.workflow_run.conclusion": "failure"}, False),
            ({"github.event.workflow_run.conclusion": "cancelled"}, False),
            ({"github.event.workflow_run.conclusion": "skipped"}, False),
            ({"github.event.workflow_run.conclusion": "timed_out"}, False),
            ({"github.event.workflow_run.conclusion": "action_required"}, False),
            ({"github.event.workflow_run.conclusion": None}, False),
            # A fork's pull request can have the head branch main: neither the event nor the head repository passes.
            ({"github.event.workflow_run.event": "pull_request"}, False),
            ({"github.event.workflow_run.event": "pull_request",
              "github.event.workflow_run.head_repository.full_name": "synthetic-fork/todofy"}, False),
            ({"github.event.workflow_run.head_repository.full_name": "synthetic-fork/todofy"}, False),
            ({"github.event.workflow_run.event": "workflow_dispatch"}, False),
            ({"github.event.workflow_run.head_branch": "feature"}, False),
            ({"github.event.workflow_run.head_branch": None}, False),
            # Superseded: main moved on before the event fired.
            ({"github.event.workflow_run.head_sha": OTHER}, False),
            ({"github.repository": "synthetic-fork/todofy"}, False),
        ]
        for changes, expected in rows:
            with self.subTest(changes=changes):
                self.assertIs(self.runs("select", event_context(**changes)), expected)
        # A dispatch on any ref (select itself tells main from a rehearsal); never in a fork.
        self.assertTrue(self.runs("select", event_context("workflow_dispatch")))
        self.assertTrue(self.runs("select", event_context("workflow_dispatch", **{"github.ref": "refs/heads/x"})))
        self.assertFalse(self.runs("select", event_context("workflow_dispatch",
                                                           **{"github.repository": "synthetic-fork/todofy"})))
        for event in ("push", "pull_request", "schedule", "pull_request_target"):
            with self.subTest(event=event):
                self.assertFalse(self.runs("select", event_context(event)))

    def test_every_job_is_gated_on_this_repository(self):
        for name in JOBS - {"select"}:
            with self.subTest(job=name):
                self.assertIn("github.repository == 'ziyixi/todofy'", self.jobs[name]["if"])
                self.assertFalse(self.runs(name, lane_context(**{"github.repository": "synthetic-fork/todofy"}),
                                           cancelled=False))

    def test_identity_runs_only_after_a_main_ci_run_in_old_mode_outside_the_freeze_and_never_on_a_dispatch(self):
        self.assertTrue(self.runs("identity", lane_context()))
        for changes in (
            {"needs.select.result": "failure"},
            {"needs.select.result": "skipped"},
            {"needs.select.outputs.mode": "new"},
            {"needs.select.outputs.mode": None},
            {"needs.select.outputs.proceed": "false"},
            {"needs.select.outputs.reason": "ci_busy"},
            {"needs.select.outputs.reason": "ci_not_green"},
            {"needs.select.outputs.reason": "rehearsal"},
            {"needs.select.outputs.reason": "private_busy"},
            {"needs.select.outputs.reason": "superseded"},
            {"needs.select.outputs.freeze": "true"},
            {"needs.select.outputs.freeze": ""},
            # `Re-run failed jobs` keeps the earlier attempt's select answer.
            {"github.run_attempt": "2"},
            {"needs.select.outputs.attempt": "2"},
            {"needs.select.outputs.attempt": ""},
            {"needs.select.outputs.attempt": None},
            {"github.ref": "refs/heads/feature"},
        ):
            with self.subTest(changes=changes):
                self.assertFalse(self.runs("identity", lane_context(**changes)))
        # `Re-run all jobs` runs select again, which decides afresh in the new attempt.
        self.assertTrue(self.runs("identity", lane_context(**{"github.run_attempt": "2",
                                                               "needs.select.outputs.attempt": "2"})))
        # Of select's reasons only `ready` reaches the check; the shadow jobs follow `proceed`.
        for reason in private_lane.REASONS:
            proceed = "true" if reason in private_lane.PROCEEDS else "false"
            with self.subTest(reason=reason):
                context = lane_context(**{"needs.select.outputs.reason": reason,
                                          "needs.select.outputs.proceed": proceed})
                self.assertIs(self.runs("identity", context), reason == "ready")
                self.assertIs(self.runs("home", context), proceed == "true")
                self.assertIs(self.runs("report", context), proceed == "true")
        # No dispatch reaches it, whatever select answered and whatever the inputs were.
        for inputs in ({}, {"inputs.force_home": True},
                       {"inputs.calibrate_base": OTHER, "inputs.compare_with": OTHER}):
            with self.subTest(inputs=inputs):
                self.assertFalse(self.runs("identity", lane_context("workflow_dispatch", **inputs)))

    def test_identity_calls_the_publisher_with_constants_and_mains_gitlink_only(self):
        identity = self.jobs["identity"]
        caller = self.ci["jobs"]["private-deploy"]
        self.assertEqual(identity["uses"], "./.github/workflows/private-release.yml")
        self.assertEqual(identity["needs"], "select")
        self.assertNotIn("steps", identity)
        self.assertEqual(identity["with"], {"revision": "${{ needs.select.outputs.revision }}",
                                            "operation": "k3s-check"})
        self.assertEqual(identity["secrets"], caller["secrets"])
        self.assertEqual(identity["secrets"], self.ci["jobs"]["observer-access"]["secrets"])
        self.assertEqual(len(identity["secrets"]), 8)
        # Nothing an event or a dispatch supplies reaches revision, operation, expect or manifests.
        text = json.dumps({key: identity.get(key) for key in ("with", "if", "secrets")})
        self.assertNotIn("inputs.", text)
        self.assertNotRegex(text, r"github\.event\.")
        self.assertNotIn("expect", identity["with"])
        self.assertNotIn("manifests", identity["with"])
        # select's revision is the gitlink private_lane.py reads at the checked-out github.sha.
        select = self.jobs["select"]
        self.assertEqual(select["outputs"]["revision"], "${{ steps.select.outputs.revision }}")
        step = next(step for step in self.steps("select") if step.get("id") == "select")
        self.assertNotIn("revision", json.dumps(step.get("env", {})).lower())

    def test_the_lane_calls_the_private_publisher_only_from_identity_and_fetches_private_code_only_through_actions(self):
        callers = [name for name, job in self.jobs.items() if job.get("uses") == "./.github/workflows/private-release.yml"]
        self.assertEqual(callers, ["identity"])
        self.assertEqual([name for name, job in self.jobs.items() if job.get("uses") == "./.github/workflows/private-check.yml"],
                         ["plan"])
        for name, job in self.jobs.items():
            for step in job.get("steps", []):
                with self.subTest(job=name, step=step.get("name") or step.get("uses")):
                    self.assertNotEqual(step.get("uses"), "./.github/actions/private-checkout")
        catalogues = [step for step in self.steps("home") if step.get("uses") == "./.github/actions/private-catalog"]
        self.assertEqual(len(catalogues), 2)

    def test_plan_runs_from_the_shadow_base_and_is_skipped_from_the_source_itself(self):
        plan = self.jobs["plan"]
        self.assertEqual(plan["uses"], "./.github/workflows/private-check.yml")
        self.assertEqual(plan["needs"], "select")
        self.assertEqual(plan["with"], {
            "revision": "${{ needs.select.outputs.revision }}",
            "base": "${{ needs.select.outputs.shadow_base }}",
            "verified": "true",
        })
        self.assertEqual(plan["secrets"], self.ci["jobs"]["private"]["secrets"])
        self.assertTrue(self.runs("plan", lane_context()))
        self.assertFalse(self.runs("plan", lane_context(**{"needs.select.outputs.shadow_base": SHA})))
        self.assertFalse(self.runs("plan", lane_context(**{"needs.select.outputs.proceed": "false"})))
        self.assertFalse(self.runs("plan", lane_context(**{"needs.select.result": "failure"})))
        # A rehearsal and a dispatch plan too.
        self.assertTrue(self.runs("plan", lane_context("workflow_dispatch",
                                                       **{"needs.select.outputs.reason": "rehearsal"})))

    def test_home_compares_two_relative_private_checkouts_and_outputs_only_redeploy(self):
        home = self.jobs["home"]
        self.assertEqual(home["outputs"], {"redeploy": "${{ steps.home.outputs.redeploy }}"})
        self.assertTrue(self.runs("home", lane_context()))
        self.assertFalse(self.runs("home", lane_context(**{"needs.select.outputs.proceed": "false"})))
        steps = self.steps("home")
        catalogues = [step for step in steps if step.get("uses") == "./.github/actions/private-catalog"]
        for step, side, revision in zip(catalogues, "rh", ("home_revision", "home_before"), strict=True):
            with self.subTest(side=side):
                catalogue, policy = private_lane.HOME_FILES[side]
                self.assertEqual(step["if"], "steps.plan.outputs.compare == 'true'")
                self.assertEqual(step["with"], {
                    "source-root": f".lane/{side}",
                    "private-ssh-key": "${{ secrets.TODOFY_PRIVATE_SSH_KEY }}",
                    "output-file": "${{ runner.temp }}/" + catalogue,
                    "ops-policy-file": "${{ runner.temp }}/" + policy,
                    "source": "gitlink",
                    "github-token": "",
                    "source-sha": "",
                    "revision": "${{ needs.select.outputs." + revision + " }}",
                })
                self.assertFalse(Path(step["with"]["source-root"]).is_absolute())
                self.assertNotIn("..", step["with"]["source-root"])
        action = workflow_data(ROOT / ".github/actions/private-catalog/action.yml")
        for step in catalogues:
            self.assertEqual(set(step["with"]), set(action["inputs"]))
        plan, compare, cleanup = (next(step for step in steps if step.get("id") == "plan"),
                                  next(step for step in steps if step.get("id") == "home"), steps[-1])
        self.assertLess(steps.index(plan), steps.index(catalogues[0]))
        self.assertLess(steps.index(catalogues[1]), steps.index(compare))
        lane_inputs = {
            "LANE_HOME_REVISION": "${{ needs.select.outputs.home_revision }}",
            "LANE_HOME_BEFORE": "${{ needs.select.outputs.home_before }}",
            "LANE_FORCE_HOME": "${{ needs.select.outputs.force_home }}",
        }
        self.assertEqual(plan["env"], lane_inputs)
        self.assertEqual(compare["env"], lane_inputs)
        self.assertEqual(cleanup["if"], "always()")
        self.assertIn("rm -rf .lane\n", cleanup["run"])
        for name in (*private_lane.HOME_FILES["r"], *private_lane.HOME_FILES["h"]):
            self.assertIn(f'"$RUNNER_TEMP/{name}"', cleanup["run"])

    def test_the_cleanup_removes_the_checkouts_and_generated_files(self):
        cleanup = self.steps("home")[-1]["run"]
        with tempfile.TemporaryDirectory() as directory:
            workspace, runner = Path(directory) / "workspace", Path(directory) / "runner"
            (workspace / ".lane/r/private").mkdir(parents=True)
            (workspace / ".lane/h/private").mkdir(parents=True)
            (workspace / ".lane/r/private/synthetic").write_text("synthetic")
            runner.mkdir()
            names = (*private_lane.HOME_FILES["r"], *private_lane.HOME_FILES["h"])
            for name in names:
                (runner / name).write_text("synthetic")
            (runner / "kept.json").write_text("synthetic")
            result = subprocess.run(["bash", "-e", "-c", cleanup], cwd=workspace, capture_output=True, text=True,
                                    env={"PATH": os.environ["PATH"], "RUNNER_TEMP": str(runner)}, check=False)
            self.assertEqual((result.returncode, result.stdout, result.stderr), (0, "", ""))
            self.assertFalse((workspace / ".lane").exists())
            self.assertEqual([path.name for path in runner.iterdir()], ["kept.json"])

    def test_home_artifact_builds_only_when_home_would_redeploy(self):
        self.assertEqual(self.jobs["home-artifact"]["needs"], ["select", "home"])
        self.assertTrue(self.runs("home-artifact", lane_context(**{"needs.home.outputs.redeploy": "true"})))
        for changes in ({"needs.home.outputs.redeploy": "false"},
                        {"needs.home.outputs.redeploy": "true", "needs.home.result": "failure"},
                        {"needs.home.outputs.redeploy": "true", "needs.select.outputs.proceed": "false"}):
            with self.subTest(changes=changes):
                self.assertFalse(self.runs("home-artifact", lane_context(**changes)))
        # The same archive and name as ci.yml's private Home artifact.
        steps = self.steps("home-artifact")
        ci_steps = self.ci["jobs"]["private-home-artifact"]["steps"]
        build = next(step for step in steps if step.get("name") == "Build the checked Home archive")
        self.assertEqual(build["run"], next(step["run"] for step in ci_steps
                                            if step.get("name") == "Build the checked Home archive"))
        upload = steps[-1]
        self.assertEqual(upload["with"], {**ci_steps[-1]["with"], "name": "worker-dashboard-${{ steps.tree.outputs.tree }}"})
        tree = next(step for step in steps if step.get("id") == "tree")
        self.assertEqual(tree["run"], """printf 'tree=%s\\n' "$(git rev-parse 'HEAD^{tree}')" >> "$GITHUB_OUTPUT\"""")

    def test_report_runs_after_select_proceeded_whatever_plan_and_home_did(self):
        report = self.jobs["report"]
        self.assertEqual(report["needs"], ["select", "plan", "home"])
        for changes in ({}, {"needs.plan.result": "skipped"}, {"needs.plan.result": "failure"},
                        {"needs.home.result": "failure"}, {"needs.home.result": "skipped"}):
            with self.subTest(changes=changes):
                self.assertTrue(self.runs("report", lane_context(**changes)))
        self.assertFalse(self.runs("report", lane_context(), cancelled=True))
        self.assertFalse(self.runs("report", lane_context(**{"needs.select.outputs.proceed": "false"})))
        self.assertFalse(self.runs("report", lane_context(**{"needs.select.result": "failure"})))
        step = self.steps("report")[-1]
        self.assertEqual(step["env"], {
            "LANE_PLAN_RESULT": "${{ needs.plan.result }}",
            "LANE_RELEASE_REQUIRED": "${{ needs.plan.outputs.release_required }}",
            "LANE_SHADOW_BASE": "${{ needs.select.outputs.shadow_base }}",
            "LANE_HOME_RESULT": "${{ needs.home.result }}",
            "LANE_REDEPLOY": "${{ needs.home.outputs.redeploy }}",
            "LANE_OLD_RELEASE": "${{ needs.select.outputs.old_release }}",
            "LANE_OLD_HOME": "${{ needs.select.outputs.old_home }}",
            "LANE_FORCE_HOME": "${{ needs.select.outputs.force_home }}",
            "LANE_HOME_BEFORE": "${{ needs.select.outputs.home_before }}",
            "LANE_HOME_AFTER": "${{ needs.select.outputs.home_after }}",
            "LANE_HOME_REVISION": "${{ needs.select.outputs.home_revision }}",
        })
        check = workflow_data(ROOT / ".github/workflows/private-check.yml")
        self.assertIn("release_required", check["on"]["workflow_call"]["outputs"])

    def test_select_publishes_every_decision_and_reads_inputs_only_through_its_environment(self):
        select = self.jobs["select"]
        self.assertEqual(select["outputs"], {key: "${{ steps.select.outputs." + key + " }}"
                                             for key in private_lane.OUTPUTS})
        step = next(step for step in self.steps("select") if step.get("id") == "select")
        self.assertEqual(step["env"], {
            "GH_TOKEN": "${{ github.token }}",
            "LANE_CI_RUN_ID": "${{ github.event.workflow_run.id }}",
            "LANE_FORCE_HOME": "${{ inputs.force_home }}",
            "LANE_CALIBRATE_BASE": "${{ inputs.calibrate_base }}",
            "LANE_COMPARE_WITH": "${{ inputs.compare_with }}",
        })
        # The inputs and the event appear nowhere else: not in another job, step or script.
        text = WORKFLOW.read_text()
        self.assertEqual(len(re.findall(r"\binputs\.", text)), 3)
        self.assertEqual(sorted(re.findall(r"github\.event\.[a-z_.]+", text)), sorted([
            "github.event.workflow_run.conclusion", "github.event.workflow_run.event",
            "github.event.workflow_run.head_branch", "github.event.workflow_run.head_repository.full_name",
            "github.event.workflow_run.head_sha", "github.event.workflow_run.id",
        ]))

    def test_no_run_script_interpolates_an_expression(self):
        for name, job in self.jobs.items():
            for step in job.get("steps", []):
                if "run" in step:
                    with self.subTest(job=name, step=step.get("name")):
                        self.assertNotIn("${{", step["run"])
                        self.assertNotRegex(step["run"], r"inputs\.|github\.event")

    def test_every_checkout_is_mains_head_without_credentials(self):
        checkouts = 0
        for name, job in self.jobs.items():
            for step in job.get("steps", []):
                if step.get("uses", "").startswith("actions/checkout@"):
                    checkouts += 1
                    with self.subTest(job=name):
                        self.assertEqual(step["uses"], CHECKOUT)
                        self.assertEqual(step["with"]["ref"], "${{ github.sha }}")
                        self.assertEqual(step["with"]["persist-credentials"], "false")
                        self.assertEqual(step["with"].get("submodules", "false"), "false")
                        self.assertEqual(set(step["with"]) - {"ref", "persist-credentials", "fetch-depth"}, set())
                elif "uses" in step and not step["uses"].startswith("./"):
                    self.assertRegex(step["uses"], r"^[\w./-]+@[0-9a-f]{40}$")
        self.assertEqual(checkouts, 4)
        self.assertNotIn("head_sha }}", WORKFLOW.read_text())

    def run_step(self, job, step_id, environment, *, real=False):
        """A lane step's script under bash. `python3` is never the system Python: a stub records the arguments, or
        with `real` a shim runs this test's interpreter."""
        step = next(step for step in self.steps(job) if step.get("id") == step_id)
        with tempfile.TemporaryDirectory() as directory:
            folder = Path(directory)
            stub = folder / "bin" / "python3"
            stub.parent.mkdir()
            record = folder / "arguments"
            if real:
                stub.write_text(f'#!/bin/sh\nexec {sys.executable} "$@"\n')
            else:
                stub.write_text('#!/bin/sh\nfor argument in "$@"; do printf \'%s\\n\' "$argument"; done > "$RECORD"\n')
            stub.chmod(0o755)
            output = folder / "output"
            output.write_text("")
            result = subprocess.run(
                ["bash", "-e", "-c", step["run"]], cwd=ROOT, capture_output=True, text=True, check=False,
                env={"PATH": f"{stub.parent}{os.pathsep}{os.environ['PATH']}", "RECORD": str(record),
                     "GITHUB_OUTPUT": str(output), **environment},
            )
            arguments = record.read_text().splitlines() if record.exists() else None
            return result, arguments, output.read_text(), str(output)

    def test_each_script_step_runs_its_private_lane_operation(self):
        for job, step_id, operation in (("select", "select", "select"), ("home", "plan", "home-plan"),
                                        ("home", "home", "home-compare")):
            with self.subTest(operation=operation):
                result, arguments, _, output = self.run_step(job, step_id, {})
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(arguments, [".github/scripts/private_lane.py", operation, "--github-output", output])
        report = self.steps("report")[-1]
        self.assertEqual(report["run"], 'python3 .github/scripts/private_lane.py report --github-output "$GITHUB_OUTPUT"')

    def test_the_home_steps_hand_their_boolean_to_the_job_output(self):
        first, second = "a" * 40, "b" * 40
        environment = {"LANE_HOME_REVISION": first, "LANE_HOME_BEFORE": second, "LANE_FORCE_HOME": "false"}
        result, _, output, _ = self.run_step("home", "plan", environment, real=True)
        self.assertEqual((result.returncode, result.stdout, output), (0, "", "compare=true\n"))
        with tempfile.TemporaryDirectory() as runner:
            for side, content in (("r", b"lane"), ("h", b"home")):
                for name in private_lane.HOME_FILES[side]:
                    (Path(runner) / name).write_bytes(content)
            result, _, output, _ = self.run_step("home", "home", {**environment, "RUNNER_TEMP": runner}, real=True)
        self.assertEqual((result.returncode, result.stdout, output),
                         (0, "PRIVATE_LANE_HOME redeploy=true\n", "redeploy=true\n"))

    def test_home_does_not_watch_the_lane_yet(self):
        # Home reads the newest completed runs of its watched workflows; the lane joins them in a later change.
        source = (ROOT / "dashboard/worker/src/github-actions.ts").read_text()
        table = source.split("export const ACTIONS_WORKFLOWS = [", 1)[1].split("] as const;", 1)[0]
        self.assertNotIn(WORKFLOW.name, table)

    def test_the_new_files_use_no_private_application_name(self):
        forbidden, repository = "quan" + "t", "todofy" + "-private"
        for relative in NEW_FILES:
            with self.subTest(path=relative):
                text = (ROOT / relative).read_text().lower()
                self.assertTrue(forbidden not in text, "a new file names the private application")
                self.assertTrue(repository not in text, "a new file names the private repository")

    def test_the_select_condition_reads_as_actions_reads_it(self):
        # The folded multi-line condition parses as one expression (no stray token after a line break).
        condition = self.jobs["select"]["if"]
        self.assertIn("\n", condition)
        self.assertIs(evaluate(condition, event_context(), strict=True), True)


if __name__ == "__main__":
    unittest.main()
