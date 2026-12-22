"""The Private lane workflow: its triggers, job gates, permissions and the inputs that reach each job, on main
(release, Home redeploy, settle) and in a rehearsal.

Job gates are evaluated with workflow_sources.job_condition (GitHub's expression semantics, the implied success()
included, over the whole needs chain), strictly: every truth table sets each context value it reads for each event.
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
from workflow_sources import ROOT, evaluate, job_condition, success_gaps, workflow_data

WORKFLOW = ROOT / ".github/workflows/private-deploy.yml"
SHA = "d" * 40
OTHER = "3" * 40
LANE_JOBS = (
    "select",
    "source",
    "plan",
    "admit",
    "release",
    "home",
    "home-artifact",
    "home-deploy",
    "deferred",
    "settle",
)
JOBS = {*LANE_JOBS, "start-reconcile"}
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
    """Every value the lane's gates read, set for one event: a workflow_run or a schedule has no inputs and only a
    workflow_run has its payload, so the others are null."""
    run = event == "workflow_run"
    inputs = event == "workflow_dispatch"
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
        "inputs.force_home": False if inputs else None,
        "inputs.start_reconcile": False if inputs else None,
    }
    value.update(changes)
    return value


def lane_context(event="workflow_run", **changes):
    """A run on main whose select proceeded and that admit let go in this attempt: it released, Home's inputs
    differed, and Home's archive was built and deployed. Every select output and job result the later gates read."""
    value = event_context(event)
    value.update(
        {
            "needs.select.result": "success",
            "needs.select.outputs.proceed": "true",
            "needs.select.outputs.reason": "ready",
            "needs.select.outputs.source": SHA,
            "needs.select.outputs.shadow_base": OTHER,
            "needs.plan.result": "success",
            "needs.admit.result": "success",
            "needs.admit.outputs.go": "true",
            "needs.admit.outputs.reason": "ready",
            "needs.admit.outputs.attempt": "1",
            "needs.admit.outputs.release_required": "true",
            "needs.release.result": "success",
            "needs.home.result": "success",
            "needs.home.outputs.redeploy": "true",
            "needs.home-artifact.result": "success",
            "needs.home-deploy.result": "success",
        }
    )
    value.update(changes)
    return value


def rehearsal_context(**changes):
    """A dispatch on another ref: select answered `rehearsal`, admit answered, nothing released."""
    value = lane_context(
        "workflow_dispatch",
        **{
            "github.ref": "refs/heads/feature",
            "needs.select.outputs.reason": "rehearsal",
            "needs.release.result": "skipped",
            "needs.home-deploy.result": "skipped",
        },
    )
    value.update(changes)
    return value


class Workflow(unittest.TestCase):
    def setUp(self):
        self.workflow = workflow_data(WORKFLOW)
        self.jobs = self.workflow["jobs"]
        self.ci = workflow_data(ROOT / ".github/workflows/ci.yml")
        # The Deploy workflow releases Home from desired.json; the lane's redeploy uses the same recipe call.
        self.deploy = workflow_data(ROOT / ".github/workflows/deploy.yml")

    def runs(self, job, context, **options):
        """Whether Actions runs `job`, its status functions reading every job in its needs chain as GitHub does."""
        return job_condition(self.jobs[job], context, strict=True, jobs=self.jobs, **options)

    def steps(self, job):
        return self.jobs[job].get("steps", [])

    def test_triggers_are_exactly_the_main_ci_completion_the_daily_backstop_and_a_dispatch(self):
        self.assertEqual(self.workflow["name"], "Private lane")
        self.assertEqual(
            self.workflow["on"],
            {
                "workflow_run": {"workflows": [self.ci["name"]], "branches": ["main"], "types": ["completed"]},
                # Daily at 07:23 PST / 08:23 PDT: picks up a release a busy lock deferred.
                "schedule": [{"cron": "23 15 * * *"}],
                # The one input that reaches the lane's decisions, and Deploy's request for the reconcile after the run.
                "workflow_dispatch": {
                    "inputs": {
                        "force_home": {
                            "description": "Treat Home's private inputs as changed, so Home's artifact is built",
                            "type": "boolean",
                            "default": "false",
                        },
                        "start_reconcile": {
                            "description": "Start Personal cloud reconcile at the end (Deploy sets it; GitHub starts "
                            "none after a job token's run)",
                            "type": "boolean",
                            "default": "false",
                        },
                    }
                },
            },
        )
        self.assertEqual(self.ci["name"], "CI and deploy")

    def test_workflow_permissions_concurrency_and_jobs(self):
        self.assertEqual(self.workflow["permissions"], {"contents": "read"})
        self.assertEqual(set(self.workflow["concurrency"]), {"group", "cancel-in-progress"})
        self.assertEqual(self.workflow["concurrency"]["cancel-in-progress"], "false")
        self.assertEqual(set(self.jobs), JOBS)
        names = {job.get("name") for job in self.jobs.values()}
        self.assertNotIn("CI gate", names)
        # Only the release and Home's redeploy deploy, each through its reusable workflow (whose own job holds
        # the environment): no other Worker release, no environment here, no other job named for a deploy.
        self.assertEqual(
            [name for name, job in self.jobs.items() if job.get("uses") == "./.github/workflows/worker-release.yml"],
            ["home-deploy"],
        )
        self.assertEqual(
            {
                name: job["name"]
                for name, job in self.jobs.items()
                if "deploy" in name or "deploy" in job.get("name", "").lower()
            },
            {"release": "Private deploy", "home-deploy": "Dashboard deploy"},
        )
        for name, job in self.jobs.items():
            with self.subTest(job=name):
                self.assertNotIn("environment", job)
        # Only Home's archive is uploaded, and nothing in the lane downloads or deploys it.
        self.assertEqual(
            [name for name, job in self.jobs.items() if "upload-artifact" in json.dumps(job)], ["home-artifact"]
        )
        self.assertNotIn("download-artifact", WORKFLOW.read_text())

    def test_every_job_declares_the_minimum_it_needs(self):
        publisher = workflow_data(ROOT / ".github/workflows/private-release.yml")
        self.assertEqual(
            {name: job["permissions"] for name, job in self.jobs.items()},
            {
                "select": {"contents": "read", "actions": "read", "deployments": "read"},
                "source": {},
                "plan": self.ci["jobs"]["private"]["permissions"],
                "admit": {"contents": "read", "actions": "read"},
                # Exactly Private release's permissions, which Deploy's Observer workload access declares too.
                "release": publisher["permissions"],
                "home": {"contents": "read"},
                "home-artifact": {"contents": "read"},
                # Exactly the permissions of deploy.yml's Home deploy.
                "home-deploy": self.deploy["jobs"]["dashboard-deploy"]["permissions"],
                "deferred": {},
                "settle": {"contents": "read"},
                "start-reconcile": {"actions": "write"},
            },
        )
        self.assertEqual(self.jobs["plan"]["permissions"], {"contents": "read", "packages": "read"})
        self.assertEqual(self.jobs["release"]["permissions"], self.deploy["jobs"]["observer-access"]["permissions"])
        self.assertEqual(
            self.jobs["release"]["permissions"],
            {"contents": "read", "checks": "read", "packages": "write", "deployments": "write", "id-token": "write"},
        )
        self.assertEqual(
            self.jobs["home-deploy"]["permissions"], {"contents": "read", "actions": "read", "deployments": "write"}
        )
        self.assertEqual([name for name, job in self.jobs.items() if "id-token" in job["permissions"]], ["release"])
        self.assertEqual(
            sorted(name for name, job in self.jobs.items() if "write" in job["permissions"].values()),
            ["home-deploy", "release", "start-reconcile"],
        )
        for name, job in self.jobs.items():
            if "steps" in job:
                with self.subTest(job=name):
                    self.assertRegex(job["timeout-minutes"], r"^[0-9]+$")
                    self.assertEqual(job["runs-on"], "ubuntu-24.04")

    def test_select_runs_only_for_a_dispatch_or_a_successful_main_push_ci_run(self):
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
            (
                {
                    "github.event.workflow_run.event": "pull_request",
                    "github.event.workflow_run.head_repository.full_name": "synthetic-fork/todofy",
                },
                False,
            ),
            ({"github.event.workflow_run.head_repository.full_name": "synthetic-fork/todofy"}, False),
            ({"github.event.workflow_run.event": "workflow_dispatch"}, False),
            ({"github.event.workflow_run.head_branch": "feature"}, False),
            ({"github.event.workflow_run.head_branch": None}, False),
            # main moved on before the event fired: the run still releases the newest green commit.
            ({"github.event.workflow_run.head_sha": OTHER}, True),
            ({"github.repository": "synthetic-fork/todofy"}, False),
        ]
        for changes, expected in rows:
            with self.subTest(changes=changes):
                self.assertIs(self.runs("select", event_context(**changes)), expected)
        # A dispatch on any ref (select itself tells main from a rehearsal) and the daily run; never in a fork.
        self.assertTrue(self.runs("select", event_context("workflow_dispatch")))
        self.assertTrue(self.runs("select", event_context("workflow_dispatch", **{"github.ref": "refs/heads/x"})))
        self.assertTrue(self.runs("select", event_context("schedule")))
        self.assertFalse(
            self.runs("select", event_context("workflow_dispatch", **{"github.repository": "synthetic-fork/todofy"}))
        )
        self.assertFalse(
            self.runs("select", event_context("schedule", **{"github.repository": "synthetic-fork/todofy"}))
        )
        for event in ("push", "pull_request", "pull_request_target", "repository_dispatch"):
            with self.subTest(event=event):
                self.assertFalse(self.runs("select", event_context(event)))

    def group(self, context):
        """The concurrency group Actions puts a run in for `context`."""
        return evaluate(self.workflow["concurrency"]["group"], {**context, "github.run_id": "4242"}, strict=True)

    def test_a_run_that_cannot_release_never_replaces_a_pending_one(self):
        """GitHub groups a run before any job decides, and a run joining a group replaces the one pending there. A
        run that may release or redeploy Home (the daily run and every dispatch) joins the ref's group; a CI
        completion select skips can do neither and takes a group of its own."""
        main, idle = "private-lane-refs/heads/main", "private-lane-idle-4242"
        workflow_runs = [
            ({}, main),
            ({"github.event.workflow_run.conclusion": "failure"}, idle),
            ({"github.event.workflow_run.conclusion": "cancelled"}, idle),
            ({"github.event.workflow_run.conclusion": "skipped"}, idle),
            # A CI dispatch (of `all`, or of one app such as Home) or a pull request run on main.
            ({"github.event.workflow_run.event": "workflow_dispatch"}, idle),
            ({"github.event.workflow_run.event": "pull_request"}, idle),
            # main moved on before the event fired: the run still releases, so it joins main's group.
            ({"github.event.workflow_run.head_sha": OTHER}, main),
            ({"github.event.workflow_run.head_repository.full_name": "synthetic-fork/todofy"}, idle),
        ]
        for changes, expected in workflow_runs:
            with self.subTest(changes=changes):
                context = event_context(**changes)
                self.assertEqual(self.group(context), expected)
                # Exactly the CI completions select proceeds from join main's group.
                self.assertIs(self.runs("select", context), expected == main)
        self.assertEqual(self.group(event_context("schedule")), main)
        dispatches = [
            ({}, main),
            ({"inputs.force_home": True}, main),
            ({"github.ref": "refs/heads/feature"}, "private-lane-refs/heads/feature"),
            ({"github.ref": "refs/heads/feature", "inputs.force_home": True}, "private-lane-refs/heads/feature"),
        ]
        for changes, expected in dispatches:
            with self.subTest(event="workflow_dispatch", changes=changes):
                self.assertEqual(self.group(event_context("workflow_dispatch", **changes)), expected)
        # No repository variable picks a group, or anything else in the lane.
        self.assertNotRegex(WORKFLOW.read_text(), r"\bvars\.")

    def test_no_job_reads_success_below_a_job_that_runs_past_a_skip(self):
        """GitHub's success(), stated or implied by a bare condition, reads the whole needs chain: a job below admit
        or home (which run past a skipped plan or release) states !cancelled() and its needs' results instead."""
        self.assertEqual(success_gaps(self.jobs), [])
        self.assertEqual(success_gaps(self.ci["jobs"]), [])
        for name in ("release", "home-artifact", "home-deploy", "deferred"):
            with self.subTest(job=name):
                condition = re.sub(r"\s+", " ", self.jobs[name]["if"])
                self.assertTrue(condition.startswith("!cancelled() && github.repository == 'ziyixi/todofy'"))
                for need in self.jobs[name]["needs"]:
                    self.assertIn(f"needs.{need}.result == 'success'", condition)

    def test_every_job_is_gated_on_this_repository(self):
        for name in JOBS - {"select"}:
            for context in (lane_context, rehearsal_context):
                with self.subTest(job=name, context=context.__name__):
                    self.assertIn("github.repository == 'ziyixi/todofy'", self.jobs[name]["if"])
                    self.assertFalse(
                        self.runs(name, context(**{"github.repository": "synthetic-fork/todofy"}), cancelled=False)
                    )

    def test_the_lane_calls_the_private_publisher_only_from_release_and_fetches_private_code_only_through_actions(self):
        callers = [
            name for name, job in self.jobs.items() if job.get("uses") == "./.github/workflows/private-release.yml"
        ]
        self.assertEqual(callers, ["release"])
        self.assertEqual(
            [name for name, job in self.jobs.items() if job.get("uses") == "./.github/workflows/private-check.yml"],
            ["plan"],
        )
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
        # The pinned commit must be on the private main (a rehearsal's too) and descend from the base's gitlink, which
        # the base must have.
        self.assertEqual(
            plan["with"],
            {
                "source": "${{ needs.select.outputs.source }}",
                "revision": "${{ needs.select.outputs.revision }}",
                "base": "${{ needs.select.outputs.shadow_base }}",
                "verified": "true",
                "release": "true",
                "require_on_main": "true",
                "forward": "required",
            },
        )
        self.assertEqual(plan["secrets"], self.ci["jobs"]["private"]["secrets"])
        self.assertTrue(self.runs("plan", lane_context()))
        self.assertFalse(self.runs("plan", lane_context(**{"needs.select.outputs.shadow_base": SHA})))
        # From the source, not the run's commit: an older source that is the released parent plans nothing.
        older = {"needs.select.outputs.source": OTHER, "needs.select.outputs.shadow_base": OTHER}
        self.assertFalse(self.runs("plan", lane_context(**older)))
        self.assertTrue(self.runs("plan", lane_context(**{**older, "needs.select.outputs.shadow_base": SHA})))
        # private-check.yml plans at the source it is handed (empty is the caller's commit, CI's call).
        check = workflow_data(ROOT / ".github/workflows/private-check.yml")
        self.assertEqual(
            check["on"]["workflow_call"]["inputs"]["source"], {"type": "string", "required": "false", "default": ""}
        )
        self.assertNotIn("source", self.ci["jobs"]["private"]["with"])
        for job in ("plan", "shards"):
            checkout = next(step for step in check["jobs"][job]["steps"] if step.get("uses", "").startswith(CHECKOUT))
            self.assertEqual(checkout["with"]["ref"], "${{ inputs.source }}")
        self.assertFalse(self.runs("plan", lane_context(**{"needs.select.outputs.proceed": "false"})))
        self.assertFalse(self.runs("plan", lane_context(**{"needs.select.result": "failure"})))
        # A rehearsal and a dispatch plan too.
        self.assertTrue(
            self.runs("plan", lane_context("workflow_dispatch", **{"needs.select.outputs.reason": "rehearsal"}))
        )

    def test_home_compares_two_relative_private_checkouts_and_outputs_its_decision_and_r(self):
        home = self.jobs["home"]
        self.assertEqual(
            home["outputs"],
            {
                "redeploy": "${{ steps.home.outputs.redeploy }}",
                "reason": "${{ steps.home.outputs.reason }}",
                "revision": "${{ steps.plan.outputs.revision }}",
            },
        )
        self.assertTrue(self.runs("home", lane_context()))
        self.assertFalse(self.runs("home", lane_context(**{"needs.select.outputs.proceed": "false"})))
        steps = self.steps("home")
        catalogues = [step for step in steps if step.get("uses") == "./.github/actions/private-catalog"]
        # The lane's side is R as the plan step resolved it (after this run's release); Home's side its receipt's.
        for step, side, revision in zip(
            catalogues, "rh", ("steps.plan.outputs.revision", "needs.select.outputs.home_before"), strict=True
        ):
            with self.subTest(side=side):
                catalogue, policy = private_lane.HOME_FILES[side]
                self.assertEqual(step["if"], "steps.plan.outputs.compare == 'true'")
                self.assertEqual(
                    step["with"],
                    {
                        "source-root": f".lane/{side}",
                        # One generator, the run's source's, for both sides: the digests differ only by the private
                        # commits.
                        "generator-root": ".lane/source",
                        "private-ssh-key": "${{ secrets.TODOFY_PRIVATE_SSH_KEY }}",
                        "output-file": "${{ runner.temp }}/" + catalogue,
                        "ops-policy-file": "${{ runner.temp }}/" + policy,
                        "source": "gitlink",
                        "github-token": "",
                        "source-sha": "",
                        "revision": "${{ " + revision + " }}",
                    },
                )
                self.assertFalse(Path(step["with"]["source-root"]).is_absolute())
                self.assertNotIn("..", step["with"]["source-root"])
        action = workflow_data(ROOT / ".github/actions/private-catalog/action.yml")
        for step in catalogues:
            self.assertEqual(set(step["with"]), set(action["inputs"]))
        plan, compare, cleanup = (
            next(step for step in steps if step.get("id") == "plan"),
            next(step for step in steps if step.get("id") == "home"),
            steps[-1],
        )
        self.assertLess(steps.index(plan), steps.index(catalogues[0]))
        self.assertLess(steps.index(catalogues[1]), steps.index(compare))
        lane_inputs = {
            "LANE_RELEASE_RESULT": "${{ needs.release.result }}",
            "LANE_GITLINK": "${{ needs.select.outputs.revision }}",
            "LANE_HOME_REVISION": "${{ needs.select.outputs.home_revision }}",
            "LANE_HOME_BEFORE": "${{ needs.select.outputs.home_before }}",
            "LANE_HOME_OWED": "${{ needs.select.outputs.home_owed }}",
            "LANE_FORCE_HOME": "${{ needs.select.outputs.force_home }}",
        }
        self.assertEqual(plan["env"], lane_inputs)
        self.assertEqual(compare["env"], lane_inputs)
        self.assertEqual(cleanup["if"], "always()")
        self.assertIn("rm -rf .lane\n", cleanup["run"])
        for name in (*private_lane.HOME_FILES["r"], *private_lane.HOME_FILES["h"]):
            self.assertIn(f'"$RUNNER_TEMP/{name}"', cleanup["run"])

    def test_home_compares_with_the_generator_of_the_source_home_is_deployed_from(self):
        """Home's deploy writes its catalogue with the generator of the source it releases (worker-release.yml's
        .release-source), so the comparison runs that source's generator, never the run's own newer one: a newer
        generator's extra fields would make the digests differ where Home's deploy changes nothing, or hide a change."""
        steps = self.steps("home")
        checkout = next(step for step in steps if step.get("with", {}).get("path") == ".lane/source")
        catalogues = [step for step in steps if step.get("uses") == "./.github/actions/private-catalog"]
        self.assertEqual(checkout["uses"], CHECKOUT)
        self.assertEqual(checkout["if"], "steps.plan.outputs.compare == 'true'")
        self.assertEqual(
            checkout["with"],
            {"ref": "${{ needs.select.outputs.source }}", "path": ".lane/source", "persist-credentials": "false"},
        )
        # The same commit the lane builds Home's archive from and deploys Home with.
        source = next(step for step in self.steps("home-artifact") if step.get("uses") == CHECKOUT)
        self.assertEqual(source["with"]["ref"], checkout["with"]["ref"])
        self.assertEqual(self.jobs["home-deploy"]["with"]["source_sha"], checkout["with"]["ref"])
        release = workflow_data(ROOT / ".github/workflows/worker-release.yml")["jobs"]["release"]["steps"]
        deployed = next(step for step in release if step.get("uses") == "./.github/actions/private-catalog")
        self.assertEqual(deployed["with"]["generator-root"], deployed["with"]["source-root"])
        # Both sides run it, after it is checked out, and the cleanup removes it with the private checkouts.
        self.assertEqual(len(catalogues), 2)
        for step in catalogues:
            with self.subTest(source_root=step["with"]["source-root"]):
                self.assertEqual(step["with"]["generator-root"], checkout["with"]["path"])
                self.assertLess(steps.index(checkout), steps.index(step))
        self.assertTrue(checkout["with"]["path"].startswith(".lane/"))
        self.assertIn("rm -rf .lane\n", steps[-1]["run"])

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
            result = subprocess.run(
                ["bash", "-e", "-c", cleanup],
                cwd=workspace,
                capture_output=True,
                text=True,
                env={"PATH": os.environ["PATH"], "RUNNER_TEMP": str(runner)},
                check=False,
            )
            self.assertEqual((result.returncode, result.stdout, result.stderr), (0, "", ""))
            self.assertFalse((workspace / ".lane").exists())
            self.assertEqual([path.name for path in runner.iterdir()], ["kept.json"])

    def test_home_artifact_builds_only_when_home_would_redeploy(self):
        self.assertEqual(self.jobs["home-artifact"]["needs"], ["select", "home"])
        # Nothing to release (Home owed, its inputs differ, or forced), from the source itself too, and a rehearsal:
        # the skipped release and plan above home do not skip Home's archive.
        no_release = {"needs.release.result": "skipped", "needs.admit.outputs.release_required": "false"}
        for context in (
            lane_context(**no_release),
            lane_context(**no_release, **{"needs.plan.result": "skipped"}),
            lane_context("schedule", **no_release),
            lane_context("workflow_dispatch", **no_release, **{"inputs.force_home": True}),
            lane_context(),
            rehearsal_context(),
            rehearsal_context(**{"inputs.force_home": True}),
        ):
            with self.subTest(context=context):
                self.assertTrue(self.runs("home-artifact", context))
        for changes in (
            {"needs.home.outputs.redeploy": "false"},
            {"needs.home.outputs.redeploy": "true", "needs.home.result": "failure"},
            {"needs.home.outputs.redeploy": "true", "needs.home.result": "skipped"},
            {"needs.home.outputs.redeploy": "true", "needs.select.outputs.proceed": "false"},
            {"needs.home.outputs.redeploy": "true", "needs.select.result": "failure"},
        ):
            with self.subTest(changes=changes):
                self.assertFalse(self.runs("home-artifact", lane_context(**changes)))
        self.assertFalse(self.runs("home-artifact", lane_context(), cancelled=True))
        # CI's Worker archive build and upload for Home, named for the tree the recipe downloads.
        steps = self.steps("home-artifact")
        ci_steps = self.ci["jobs"]["artifacts"]["steps"]
        build = next(step for step in steps if step.get("name") == "Build the checked Home archive")
        ci_build = next(step for step in ci_steps if step.get("name") == "Build the declared Worker archives")
        # From the run's source, the commit the lane's Dashboard deploy releases: that source's own artifact.py, which
        # may predate `build-all`, so the lane keeps the one-app `build` (same stamp and options, artifact.py).
        self.assertEqual(
            build["run"],
            'python3 tools/cloud-release/artifact.py build --app dashboard --sha "$LANE_SOURCE" \\\n'
            '  --target //dashboard --directory "$RUNNER_TEMP/worker-artifact"\n',
        )
        self.assertIn('python3 tools/cloud-release/artifact.py build-all --sha "$GITHUB_SHA"', ci_build["run"])
        self.assertEqual(build["env"], {"LANE_SOURCE": "${{ needs.select.outputs.source }}"})
        upload = steps[-1]
        ci_upload = next(
            step
            for step in ci_steps
            if step.get("uses", "").startswith("actions/upload-artifact@")
            and step.get("if") == "matrix.kind == 'worker' && contains(matrix.apps, 'dashboard')"
        )
        self.assertEqual(upload["uses"], ci_upload["uses"])
        self.assertEqual(
            upload["with"],
            {
                **ci_upload["with"],
                "name": "worker-dashboard-${{ steps.tree.outputs.tree }}",
                "path": "${{ runner.temp }}/worker-artifact",
            },
        )
        tree = next(step for step in steps if step.get("id") == "tree")
        self.assertEqual(tree["run"], """printf 'tree=%s\\n' "$(git rev-parse 'HEAD^{tree}')" >> "$GITHUB_OUTPUT\"""")
        recipe = workflow_data(ROOT / ".github/workflows/worker-release.yml")
        download = next(
            step
            for step in recipe["jobs"]["release"]["steps"]
            if step.get("uses", "").startswith("actions/download-artifact@")
        )
        self.assertEqual(download["with"]["name"], "worker-${{ inputs.app }}-${{ steps.tree.outputs.tree }}")

    def test_admit_runs_on_main_and_in_rehearsals_once_the_plan_answered(self):
        admit = self.jobs["admit"]
        self.assertEqual(admit["needs"], ["select", "plan"])
        self.assertEqual(
            admit["outputs"],
            {key: "${{ steps.admit.outputs." + key + " }}" for key in ("go", "reason", "attempt", "release_required")},
        )
        for changes in ({}, {"needs.plan.result": "skipped"}):
            for context in (lane_context, rehearsal_context):
                with self.subTest(changes=changes, context=context.__name__):
                    self.assertTrue(self.runs("admit", context(**changes)))
        self.assertTrue(self.runs("admit", lane_context("schedule")))
        self.assertTrue(self.runs("admit", lane_context("workflow_dispatch")))
        for changes in (
            {"needs.plan.result": "failure"},
            {"needs.plan.result": "cancelled"},
            {"needs.select.outputs.proceed": "false"},
            {"needs.select.result": "failure"},
        ):
            with self.subTest(changes=changes):
                self.assertFalse(self.runs("admit", lane_context(**changes)))
        self.assertFalse(self.runs("admit", lane_context(), cancelled=True))
        step = next(step for step in self.steps("admit") if step.get("id") == "admit")
        self.assertEqual(
            step["env"],
            {
                "GH_TOKEN": "${{ github.token }}",
                "LANE_SOURCE": "${{ needs.select.outputs.source }}",
                "LANE_PLAN_RESULT": "${{ needs.plan.result }}",
                "LANE_RELEASE_REQUIRED": "${{ needs.plan.outputs.release_required }}",
                "LANE_RELEASE_DEFERRED": "${{ needs.select.outputs.release_deferred }}",
                "LANE_SHADOW_BASE": "${{ needs.select.outputs.shadow_base }}",
            },
        )
        check = workflow_data(ROOT / ".github/workflows/private-check.yml")
        self.assertIn("release_required", check["on"]["workflow_call"]["outputs"])

    def test_release_runs_only_on_main_when_admit_went_in_this_attempt(self):
        self.assertEqual(self.jobs["release"]["needs"], ["select", "admit"])
        for event in ("workflow_run", "workflow_dispatch", "schedule"):
            with self.subTest(event=event):
                self.assertTrue(self.runs("release", lane_context(event)))
        self.assertTrue(self.runs("release", lane_context("workflow_dispatch", **{"inputs.force_home": True})))
        # `Re-run all jobs` admits afresh in the new attempt.
        self.assertTrue(
            self.runs("release", lane_context(**{"github.run_attempt": "2", "needs.admit.outputs.attempt": "2"}))
        )
        for changes in (
            {"github.ref": "refs/heads/feature"},
            {"needs.select.outputs.proceed": "false"},
            {"needs.select.result": "failure"},
            {"needs.admit.result": "failure", "needs.admit.outputs.go": ""},
            {"needs.admit.result": "skipped", "needs.admit.outputs.go": ""},
            {"needs.admit.outputs.go": "false"},
            # `Re-run failed jobs` keeps the earlier attempt's admit answer.
            {"github.run_attempt": "2"},
            {"needs.admit.outputs.attempt": "2"},
            {"needs.admit.outputs.attempt": ""},
            {"needs.admit.outputs.release_required": "false"},
            {"needs.admit.outputs.release_required": ""},
        ):
            with self.subTest(changes=changes):
                self.assertFalse(self.runs("release", lane_context(**changes)))
        self.assertFalse(self.runs("release", lane_context(), cancelled=True))
        for reason in private_lane.ADMIT_REASONS:
            with self.subTest(reason=reason):
                context = lane_context(
                    **{
                        "needs.admit.outputs.reason": reason,
                        "needs.admit.outputs.go": "true" if reason == "ready" else "false",
                    }
                )
                self.assertIs(self.runs("release", context), reason == "ready")

    def test_release_calls_the_publisher_with_the_sources_gitlink_only(self):
        release = self.jobs["release"]
        publisher = workflow_data(ROOT / ".github/workflows/private-release.yml")
        self.assertEqual(release["uses"], "./.github/workflows/private-release.yml")
        # A release (the publisher's default operation) of the source's gitlink from the source, which must still be on
        # main and forward of the newest release when the release holds the lock.
        self.assertEqual(
            release["with"],
            {
                "revision": "${{ needs.select.outputs.revision }}",
                "source": "${{ needs.select.outputs.source }}",
                "require_forward": "true",
            },
        )
        self.assertLessEqual(set(release["with"]), set(publisher["on"]["workflow_call"]["inputs"]))
        self.assertEqual(publisher["on"]["workflow_call"]["inputs"]["operation"]["default"], "release")
        # Every secret the publisher requires and the optional Kubernetes API transport pair, which is all CI's
        # cluster-only Observer workload access hands it (the same values), and the optional infrastructure inputs a
        # release keeps. The optional recovery secret goes only from the operations workflow, the one caller of the
        # operation that reads it. The optional ledger key goes with every release: only that step reads it.
        declared = publisher["on"]["workflow_call"]["secrets"]
        required = {name for name, spec in declared.items() if spec["required"] == "true"}
        infrastructure = {"CF_API_TOKEN", "INFRA_STATE_PASSPHRASE", "INFRA_TFVARS", "PRIVATE_DEPLOY_VARS"}
        transport = {"K3S_ACCESS_CLIENT_ID", "K3S_ACCESS_CLIENT_SECRET"}
        self.assertEqual(
            set(declared) - required,
            infrastructure | transport | {"PRIVATE_RECOVERY_SECRETS", "FLEET_REPORT_HMAC_KEY", "private_ledger_key"},
        )
        self.assertEqual(
            set(release["secrets"]),
            required | transport | infrastructure | {"FLEET_REPORT_HMAC_KEY", "private_ledger_key"},
        )
        self.assertEqual(release["secrets"]["private_ledger_key"], "${{ secrets.TODOFY_PRIVATE_LEDGER_KEY }}")
        self.assertNotIn("PRIVATE_RECOVERY_SECRETS", release["secrets"])
        self.assertEqual(
            release["secrets"]["FLEET_REPORT_HMAC_KEY"],
            "${{ secrets.FLEET_REPORT_HMAC_KEY }}",
        )
        observer = self.deploy["jobs"]["observer-access"]["secrets"]
        self.assertEqual(set(observer), required | transport)
        self.assertEqual({name: release["secrets"][name] for name in observer}, observer)
        self.assertEqual(len(release["secrets"]), 12)
        operations = workflow_data(ROOT / ".github/workflows/private-ops.yml")["jobs"]["operate"]["secrets"]
        self.assertEqual(set(operations), set(declared))
        self.assertEqual(
            operations["PRIVATE_RECOVERY_SECRETS"],
            "${{ inputs.operation == 'notes-release' && secrets.PRIVATE_RECOVERY_SECRETS || '' }}",
        )
        self.assertEqual(
            operations["FLEET_REPORT_HMAC_KEY"],
            "${{ inputs.operation == 'graph-release' && vars.KV_STORE_DEPLOY_ENABLED == 'true'"
            " && secrets.FLEET_REPORT_HMAC_KEY || '' }}",
        )
        self.assertNotIn("steps", release)
        text = json.dumps({key: release.get(key) for key in ("with", "secrets", "if")})
        self.assertNotIn("inputs.", text)
        self.assertNotRegex(text, r"github\.event\.")
        # select's revision is the gitlink private_lane.py reads at the source, on the checked-out history.
        self.assertEqual(self.jobs["select"]["outputs"]["revision"], "${{ steps.select.outputs.revision }}")
        step = next(step for step in self.steps("select") if step.get("id") == "select")
        self.assertNotIn("revision", json.dumps(step.get("env", {})).lower())

    def test_home_runs_after_admit_went_and_a_needed_release(self):
        self.assertEqual(self.jobs["home"]["needs"], ["select", "admit", "release"])
        rows = [
            ({}, True),
            ({"needs.release.result": "skipped", "needs.admit.outputs.release_required": "false"}, True),
            # A needed release that did not run (another attempt) or did not succeed never reaches Home.
            ({"needs.release.result": "skipped"}, False),
            ({"needs.release.result": "failure"}, False),
            ({"needs.release.result": "cancelled"}, False),
            ({"needs.admit.outputs.go": "false"}, False),
            (
                {
                    "needs.admit.outputs.go": "false",
                    "needs.release.result": "skipped",
                    "needs.admit.outputs.release_required": "false",
                },
                False,
            ),
            ({"needs.admit.result": "failure", "needs.admit.outputs.go": "", "needs.release.result": "skipped"}, False),
            ({"needs.admit.result": "skipped", "needs.admit.outputs.go": "", "needs.release.result": "skipped"}, False),
            ({"needs.select.outputs.proceed": "false"}, False),
            ({"needs.select.result": "failure"}, False),
        ]
        for changes, expected in rows:
            with self.subTest(changes=changes):
                self.assertIs(self.runs("home", lane_context(**changes)), expected)
        self.assertFalse(self.runs("home", lane_context(), cancelled=True))

    def test_home_deploy_needs_main_proceed_admit_this_attempt_and_a_redeploy(self):
        deploy = self.jobs["home-deploy"]
        self.assertEqual(deploy["needs"], ["select", "admit", "home", "home-artifact"])
        self.assertTrue(self.runs("home-deploy", lane_context()))
        # Nothing to release (Home owed a deferred deploy, its inputs differ, or forced): the skipped release, and a
        # plan skipped from the source itself, above home do not skip Home's deploy.
        no_release = {"needs.release.result": "skipped", "needs.admit.outputs.release_required": "false"}
        for context in (
            lane_context(**no_release),
            lane_context(**no_release, **{"needs.plan.result": "skipped"}),
            lane_context("schedule", **no_release),
            lane_context("workflow_dispatch", **no_release, **{"inputs.force_home": True}),
        ):
            with self.subTest(context=context):
                self.assertTrue(self.runs("home-deploy", context))
        self.assertTrue(self.runs("home-deploy", lane_context("schedule")))
        self.assertTrue(self.runs("home-deploy", lane_context("workflow_dispatch", **{"inputs.force_home": True})))
        for changes in (
            {"github.ref": "refs/heads/feature"},
            {"needs.select.outputs.proceed": "false"},
            {"needs.select.result": "failure"},
            {"needs.admit.outputs.go": "false"},
            {"needs.admit.result": "failure", "needs.admit.outputs.go": ""},
            {"github.run_attempt": "2"},
            {"needs.admit.outputs.attempt": "2"},
            {"needs.home.outputs.redeploy": "false"},
            {"needs.home.outputs.redeploy": ""},
            {"needs.home.result": "failure"},
            {"needs.home-artifact.result": "failure"},
            {"needs.home-artifact.result": "skipped"},
            {"needs.home-artifact.result": "cancelled"},
            {"needs.home.result": "skipped"},
            {"needs.admit.result": "skipped", "needs.admit.outputs.go": ""},
        ):
            with self.subTest(changes=changes):
                self.assertFalse(self.runs("home-deploy", lane_context(**changes)))
        self.assertFalse(self.runs("home-deploy", lane_context(), cancelled=True))
        # Deploy's Home deploy recipe, from this run's archive, with main still here and CI green here required.
        caller = self.deploy["jobs"]["dashboard-deploy"]
        self.assertEqual(deploy["uses"], caller["uses"])
        self.assertEqual(deploy["secrets"], caller["secrets"])
        self.assertEqual(deploy["permissions"], caller["permissions"])
        # From the run's source: on main, CI green there, and never older than Home's release (`forward_only`).
        self.assertEqual(
            deploy["with"],
            {
                "app": "dashboard",
                "source_sha": "${{ needs.select.outputs.source }}",
                "artifact_run_id": "${{ github.run_id }}",
                "forward_only": "true",
                "require_ci_success": "true",
            },
        )
        recipe = workflow_data(ROOT / ".github/workflows/worker-release.yml")
        self.assertLessEqual(set(deploy["with"]), set(recipe["on"]["workflow_call"]["inputs"]))
        self.assertNotIn("inputs.", json.dumps(deploy))
        self.assertNotRegex(json.dumps(deploy["with"]), r"github\.event\.")
        # The archive home-artifact uploads is the one the recipe downloads from this run.
        self.assertEqual(
            self.steps("home-artifact")[-1]["with"]["name"], "worker-dashboard-${{ steps.tree.outputs.tree }}"
        )

    def test_no_release_or_home_deploy_without_a_proceeding_select_and_a_green_admit_whatever_force_or_owed(self):
        """A red CI run (select skipped), a run select stopped, or one admit refused (CI red at the commit, main moved,
        busy) neither releases nor deploys Home, even with force_home or a Home deploy owed."""
        forced = {
            "inputs.force_home": True,
            "needs.select.outputs.force_home": "true",
            "needs.select.outputs.home_owed": "true",
            "needs.home.outputs.redeploy": "true",
        }
        stopped = {
            "needs.admit.result": "skipped",
            "needs.admit.outputs.go": "",
            "needs.admit.outputs.reason": "",
            "needs.admit.outputs.attempt": "",
            "needs.admit.outputs.release_required": "",
            "needs.release.result": "skipped",
            "needs.home.result": "skipped",
            "needs.home-artifact.result": "skipped",
        }
        rows = [
            {"needs.select.result": "skipped", "needs.select.outputs.proceed": "", **stopped},
            {"needs.select.outputs.proceed": "false", "needs.select.outputs.reason": "ci_busy", **stopped},
            {"needs.select.outputs.proceed": "false", "needs.select.outputs.reason": "ci_not_green", **stopped},
            {"needs.select.outputs.proceed": "false", "needs.select.outputs.reason": "superseded", **stopped},
        ]
        for reason in ("ci_not_green", "superseded", "busy"):
            rows.append(
                {
                    "needs.admit.outputs.go": "false",
                    "needs.admit.outputs.reason": reason,
                    "needs.release.result": "skipped",
                    "needs.home.result": "skipped",
                    "needs.home-artifact.result": "skipped",
                }
            )
        for changes in rows:
            for event in ("workflow_run", "workflow_dispatch", "schedule"):
                context = lane_context(
                    event,
                    **{
                        **(
                            forced
                            if event == "workflow_dispatch"
                            else {key: value for key, value in forced.items() if not key.startswith("inputs.")}
                        ),
                        **changes,
                    },
                )
                with self.subTest(changes=changes, event=event):
                    for name in ("release", "home", "home-artifact", "home-deploy"):
                        self.assertFalse(self.runs(name, context), name)

    def test_a_rehearsal_reaches_admit_home_and_settle_and_never_releases_or_deploys(self):
        for go in ("true", "false"):
            for redeploy in ("true", "false"):
                for required in ("true", "false"):
                    context = rehearsal_context(
                        **{
                            "needs.admit.outputs.go": go,
                            "needs.admit.outputs.reason": "ready" if go == "true" else "busy",
                            "needs.admit.outputs.release_required": required,
                            "needs.home.outputs.redeploy": redeploy,
                            "needs.home-artifact.result": "success" if redeploy == "true" else "skipped",
                            "inputs.force_home": True,
                        }
                    )
                    with self.subTest(go=go, redeploy=redeploy, release_required=required):
                        self.assertTrue(self.runs("admit", context))
                        self.assertTrue(self.runs("plan", context))
                        self.assertTrue(self.runs("home", context))
                        self.assertIs(self.runs("home-artifact", context), redeploy == "true")
                        self.assertTrue(self.runs("settle", context))
                        for name in ("release", "home-deploy"):
                            self.assertFalse(self.runs(name, context), name)
                        self.assertIs(self.runs("deferred", context), go == "false")

    def test_release_and_home_deploy_never_run_off_main_or_off_attempt(self):
        """Over every combination of ref, attempt and admit answer, the two production jobs run only on main, when
        admit went in this attempt."""
        refs = ("refs/heads/main", "refs/heads/feature", "refs/heads/main-copy", "refs/tags/v1")
        for ref in refs:
            for run_attempt, admitted in (("1", "1"), ("2", "1"), ("1", "2"), ("1", "")):
                for go in ("true", "false", ""):
                    for force_home in (True, False):
                        context = lane_context(
                            "workflow_dispatch",
                            **{
                                "github.ref": ref,
                                "github.run_attempt": run_attempt,
                                "inputs.force_home": force_home,
                                "needs.admit.outputs.attempt": admitted,
                                "needs.admit.outputs.go": go,
                            },
                        )
                        allowed = ref == "refs/heads/main" and run_attempt == admitted and go == "true"
                        with self.subTest(ref=ref, attempt=(run_attempt, admitted), go=go, force_home=force_home):
                            self.assertIs(self.runs("release", context), allowed)
                            self.assertIs(self.runs("home-deploy", context), allowed)

    def test_deferred_reports_only_a_busy_lock(self):
        deferred = self.jobs["deferred"]
        self.assertEqual(deferred["needs"], ["select", "admit"])
        self.assertEqual(deferred["permissions"], {})
        self.assertEqual(private_lane.DEFERRALS, ("busy",))
        for reason in private_lane.ADMIT_REASONS:
            with self.subTest(reason=reason):
                context = lane_context(
                    **{
                        "needs.admit.outputs.reason": reason,
                        "needs.admit.outputs.go": "true" if reason == "ready" else "false",
                    }
                )
                self.assertIs(self.runs("deferred", context), reason in private_lane.DEFERRALS)
        self.assertFalse(
            self.runs(
                "deferred", lane_context(**{"needs.admit.result": "failure", "needs.admit.outputs.reason": "busy"})
            )
        )
        self.assertFalse(
            self.runs("deferred", lane_context(**{"needs.admit.result": "skipped", "needs.admit.outputs.reason": ""}))
        )
        # A deferral is reported whether or not the plan ran (from the source itself it is skipped).
        self.assertTrue(
            self.runs(
                "deferred",
                lane_context(
                    **{
                        "needs.plan.result": "skipped",
                        "needs.admit.outputs.reason": "busy",
                        "needs.admit.outputs.go": "false",
                    }
                ),
            )
        )
        self.assertFalse(self.runs("deferred", lane_context(**{"needs.admit.outputs.reason": "busy"}), cancelled=True))
        step = deferred["steps"][0]
        self.assertEqual(step["env"], {"LANE_ADMIT_REASON": "${{ needs.admit.outputs.reason }}"})
        for reason, code, line in (
            ("busy", 0, "::notice::PRIVATE_LANE_DEFERRED reason=busy\n"),
            ("ready", 1, "::error::PRIVATE_LANE_INPUT_INVALID\n"),
            ("superseded", 1, "::error::PRIVATE_LANE_INPUT_INVALID\n"),
            ("busy\n::error::x", 1, "::error::PRIVATE_LANE_INPUT_INVALID\n"),
            ("", 1, "::error::PRIVATE_LANE_INPUT_INVALID\n"),
        ):
            with self.subTest(reason=reason):
                result = subprocess.run(
                    ["bash", "-e", "-c", step["run"]],
                    capture_output=True,
                    text=True,
                    env={"PATH": os.environ["PATH"], "LANE_ADMIT_REASON": reason},
                    check=False,
                )
                self.assertEqual((result.returncode != 0, result.stdout), (bool(code), line))

    def test_settle_evaluates_every_proceeded_run_but_a_superseded_or_deferred_one(self):
        settle = self.jobs["settle"]
        self.assertEqual(
            settle["needs"], ["select", "plan", "admit", "release", "home", "home-artifact", "home-deploy"]
        )
        # always(): a failed or cancelled release, or a cancelled run, still settles (and fails).
        for changes in (
            {},
            {"needs.release.result": "cancelled"},
            {"needs.release.result": "failure"},
            {"needs.home.result": "failure"},
            {"needs.admit.result": "failure"},
            {"needs.admit.outputs.reason": "ci_not_green", "needs.admit.outputs.go": "false"},
            {"needs.plan.result": "failure"},
            {"needs.home-deploy.result": "failure"},
        ):
            with self.subTest(changes=changes):
                self.assertTrue(self.runs("settle", lane_context(**changes)))
        self.assertTrue(self.runs("settle", lane_context(), cancelled=True))
        for reason in ("superseded", "busy"):
            with self.subTest(reason=reason):
                self.assertFalse(
                    self.runs(
                        "settle",
                        lane_context(**{"needs.admit.outputs.reason": reason, "needs.admit.outputs.go": "false"}),
                    )
                )
                self.assertTrue(
                    self.runs(
                        "settle",
                        rehearsal_context(**{"needs.admit.outputs.reason": reason, "needs.admit.outputs.go": "false"}),
                    )
                )
        for changes in (
            {"needs.select.outputs.proceed": "false"},
            {"needs.select.result": "failure"},
            {"needs.select.result": "skipped"},
        ):
            with self.subTest(changes=changes):
                self.assertFalse(self.runs("settle", lane_context(**changes)))
        step = next(step for step in self.steps("settle") if step.get("id") == "settle")
        self.assertEqual(
            step["env"],
            {
                "LANE_REASON": "${{ needs.select.outputs.reason }}",
                "LANE_SOURCE": "${{ needs.select.outputs.source }}",
                "LANE_PLAN_RESULT": "${{ needs.plan.result }}",
                "LANE_RELEASE_REQUIRED": "${{ needs.plan.outputs.release_required }}",
                "LANE_RELEASE_DEFERRED": "${{ needs.select.outputs.release_deferred }}",
                "LANE_SHADOW_BASE": "${{ needs.select.outputs.shadow_base }}",
                "LANE_ADMIT_RESULT": "${{ needs.admit.result }}",
                "LANE_ADMIT_GO": "${{ needs.admit.outputs.go }}",
                "LANE_RELEASE_RESULT": "${{ needs.release.result }}",
                "LANE_GITLINK": "${{ needs.select.outputs.revision }}",
                "LANE_HOME_REVISION": "${{ needs.select.outputs.home_revision }}",
                "LANE_HOME_RESULT": "${{ needs.home.result }}",
                "LANE_HOME_USED": "${{ needs.home.outputs.revision }}",
                "LANE_REDEPLOY": "${{ needs.home.outputs.redeploy }}",
                "LANE_HOME_REASON": "${{ needs.home.outputs.reason }}",
                "LANE_HOME_ARTIFACT_RESULT": "${{ needs.home-artifact.result }}",
                "LANE_HOME_DEPLOY_RESULT": "${{ needs.home-deploy.result }}",
            },
        )
        # The real script on the job's environment: a run that released and redeployed Home settles; the same run
        # with its release cancelled does not.
        settled = {
            "LANE_REASON": "ready",
            "GITHUB_SHA": SHA,
            "LANE_SOURCE": SHA,
            "LANE_PLAN_RESULT": "success",
            "LANE_RELEASE_REQUIRED": "true",
            "LANE_SHADOW_BASE": OTHER,
            "LANE_ADMIT_RESULT": "success",
            "LANE_ADMIT_GO": "true",
            "LANE_RELEASE_RESULT": "success",
            "LANE_GITLINK": "a" * 40,
            "LANE_HOME_REVISION": "b" * 40,
            "LANE_HOME_RESULT": "success",
            "LANE_HOME_USED": "a" * 40,
            "LANE_REDEPLOY": "true",
            "LANE_HOME_REASON": "digest",
            "LANE_HOME_ARTIFACT_RESULT": "success",
            "LANE_HOME_DEPLOY_RESULT": "success",
        }
        result, _, output, _ = self.run_step("settle", "settle", settled, real=True)
        self.assertEqual(
            (result.returncode, result.stdout, output),
            (0, "::notice::PRIVATE_LANE_SETTLED release=true redeploy=true home=digest\n", "settled=true\n"),
        )
        result, _, output, _ = self.run_step(
            "settle", "settle", {**settled, "LANE_RELEASE_RESULT": "cancelled"}, real=True
        )
        self.assertEqual((result.returncode, result.stdout, output), (1, "::error::PRIVATE_LANE_NOT_SETTLED\n", ""))

    def test_select_publishes_every_decision_and_reads_inputs_only_through_its_environment(self):
        select = self.jobs["select"]
        self.assertEqual(
            select["outputs"], {key: "${{ steps.select.outputs." + key + " }}" for key in private_lane.OUTPUTS}
        )
        step = next(step for step in self.steps("select") if step.get("id") == "select")
        self.assertEqual(
            step["env"],
            {
                "GH_TOKEN": "${{ github.token }}",
                "LANE_CI_RUN_ID": "${{ github.event.workflow_run.id }}",
                "LANE_FORCE_HOME": "${{ inputs.force_home }}",
            },
        )
        # The dispatch input reaches select's environment only, and the event its gate, the concurrency group and
        # select's environment: not another job, step, with-dict, condition or script. The other input is only the
        # condition of the job that starts the reconcile. No repository variable is read.
        text = WORKFLOW.read_text()
        header, body = text.split("\njobs:\n", 1)
        group = self.workflow["concurrency"]["group"]
        self.assertIn(group.splitlines()[-1], header)
        self.assertEqual(re.findall(r"\binputs\.[a-z_]+", text), ["inputs.force_home", "inputs.start_reconcile"])
        self.assertIn("&& inputs.start_reconcile", self.jobs["start-reconcile"]["if"])
        self.assertEqual(re.findall(r"\binputs\.[a-z_]+", json.dumps(step["env"])), ["inputs.force_home"])
        self.assertNotRegex(text, r"\bvars\.")
        self.assertEqual(
            sorted(set(re.findall(r"github\.event\.[a-z_.]+", header))),
            [
                "github.event.workflow_run.conclusion",
                "github.event.workflow_run.event",
                "github.event.workflow_run.head_repository.full_name",
            ],
        )
        self.assertEqual(
            sorted(re.findall(r"github\.event\.[a-z_.]+", body)),
            sorted(
                [
                    "github.event.workflow_run.conclusion",
                    "github.event.workflow_run.event",
                    "github.event.workflow_run.head_branch",
                    "github.event.workflow_run.head_repository.full_name",
                    "github.event.workflow_run.id",
                ]
            ),
        )

    def test_a_run_deploy_started_starts_its_reconcile_whatever_it_concluded(self):
        """GitHub starts no workflow after a run a job token dispatched, so such a run dispatches the reconcile that
        every other lane run starts by completing. No other run does, or its reconcile would run twice."""
        job = self.jobs["start-reconcile"]
        self.assertEqual(job["needs"], list(LANE_JOBS))
        started = {"inputs.start_reconcile": True}
        for result in ("success", "failure", "cancelled", "skipped"):
            results = {f"needs.{name}.result": result for name in LANE_JOBS}
            for cancelled in (False, True):
                with self.subTest(result=result, cancelled=cancelled):
                    context = lane_context("workflow_dispatch", **results, **started)
                    self.assertTrue(self.runs("start-reconcile", context, cancelled=cancelled))
        for label, context in (
            ("an operator's dispatch", lane_context("workflow_dispatch")),
            ("after CI", lane_context()),
            ("the daily run", lane_context("schedule")),
            ("a rehearsal", rehearsal_context(**started)),
        ):
            with self.subTest(label=label):
                self.assertFalse(self.runs("start-reconcile", context, cancelled=False))
        # Deploy, the only workflow that starts the lane with its job token, sets the input.
        [start] = self.deploy["jobs"]["private-deploy"]["steps"]
        self.assertIn('"inputs[start_reconcile]=true"', start["run"])

    def test_the_start_of_the_reconcile_names_the_run_and_never_fails_it(self):
        [step] = self.steps("start-reconcile")
        inputs = workflow_data(ROOT / ".github/workflows/personal-cloud-reconcile.yml")["on"]["workflow_dispatch"]
        self.assertEqual(step["env"], {"GH_TOKEN": "${{ github.token }}"})
        dispatch = (
            "api -X POST repos/o/r/actions/workflows/personal-cloud-reconcile.yml/dispatches -f ref=main"
            f" -f inputs[lane_run]=7 -f inputs[lane_sha]={SHA}"
        )
        self.assertLessEqual({"lane_run", "lane_sha"}, set(inputs["inputs"]))
        # (the attempts that fail, the calls made, the log line)
        for failures, calls, line in (
            (0, 1, "PRIVATE_LANE_RECONCILE_STARTED run=7"),
            (2, 3, "PRIVATE_LANE_RECONCILE_STARTED run=7"),
            (3, 3, "::warning::PRIVATE_LANE_RECONCILE_NOT_STARTED"),
        ):
            with self.subTest(failures=failures), tempfile.TemporaryDirectory() as directory:
                folder = Path(directory)
                (folder / "sleep").write_text("#!/bin/sh\n")
                (folder / "gh").write_text(
                    f'#!/bin/sh\necho "$*" >> "{folder}/calls"\n[ "$(wc -l < "{folder}/calls")" -gt {failures} ]\n'
                )
                for name in ("sleep", "gh"):
                    (folder / name).chmod(0o755)
                result = subprocess.run(
                    ["bash", "-e", "-c", step["run"]],
                    env={
                        "PATH": f"{folder}{os.pathsep}{os.environ['PATH']}",
                        "GITHUB_REPOSITORY": "o/r",
                        "GITHUB_RUN_ID": "7",
                        "GITHUB_SHA": SHA,
                    },
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual((folder / "calls").read_text().splitlines(), [dispatch] * calls)
                self.assertEqual(result.stdout, line + "\n")

    def test_no_run_script_interpolates_an_expression(self):
        for name, job in self.jobs.items():
            for step in job.get("steps", []):
                if "run" in step:
                    with self.subTest(job=name, step=step.get("name")):
                        self.assertNotIn("${{", step["run"])
                        self.assertNotRegex(step["run"], r"inputs\.|github\.event")

    def test_every_checkout_is_the_runs_commit_or_its_source_without_credentials(self):
        checkouts = []
        for name, job in self.jobs.items():
            for step in job.get("steps", []):
                if step.get("uses", "").startswith("actions/checkout@"):
                    path = step["with"].get("path", ".")
                    checkouts.append((name, path))
                    with self.subTest(job=name, path=path):
                        self.assertEqual(step["uses"], CHECKOUT)
                        # The lane's own scripts come from the run's commit; Home's archive is built from the source,
                        # and so is the generator the Home comparison runs.
                        from_source = name == "home-artifact" or path == ".lane/source"
                        expected = "${{ needs.select.outputs.source }}" if from_source else "${{ github.sha }}"
                        self.assertEqual(step["with"]["ref"], expected)
                        self.assertEqual(step["with"]["persist-credentials"], "false")
                        self.assertEqual(step["with"].get("submodules", "false"), "false")
                        self.assertEqual(
                            set(step["with"]) - {"ref", "persist-credentials", "fetch-depth", "path"}, set()
                        )
                elif "uses" in step and not step["uses"].startswith("./"):
                    self.assertRegex(step["uses"], r"^[\w./-]+@[0-9a-f]{40}$")
        # select, admit, home (the run's commit, then the source for its generator), home-artifact and settle.
        self.assertEqual(
            checkouts,
            [
                ("select", "."),
                ("admit", "."),
                ("home", "."),
                ("home", ".lane/source"),
                ("home-artifact", "."),
                ("settle", "."),
            ],
        )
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
                ["bash", "-e", "-c", step["run"]],
                cwd=ROOT,
                capture_output=True,
                text=True,
                check=False,
                env={
                    "PATH": f"{stub.parent}{os.pathsep}{os.environ['PATH']}",
                    "RECORD": str(record),
                    "GITHUB_OUTPUT": str(output),
                    **environment,
                },
            )
            arguments = record.read_text().splitlines() if record.exists() else None
            return result, arguments, output.read_text(), str(output)

    def test_each_script_step_runs_its_private_lane_operation(self):
        for job, step_id, operation in (
            ("select", "select", "select"),
            ("home", "plan", "home-plan"),
            ("home", "home", "home-compare"),
            ("admit", "admit", "admit"),
            ("settle", "settle", "settle"),
        ):
            with self.subTest(operation=operation):
                result, arguments, _, output = self.run_step(job, step_id, {})
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(arguments, [".github/scripts/private_lane.py", operation, "--github-output", output])
        scripts = [
            step["run"]
            for job in self.jobs.values()
            for step in job.get("steps", [])
            if "private_lane.py" in step.get("run", "")
        ]
        self.assertEqual(len(scripts), 5)

    def test_the_home_steps_hand_their_boolean_to_the_job_output(self):
        first, second = "a" * 40, "b" * 40
        environment = {
            "LANE_RELEASE_RESULT": "skipped",
            "LANE_GITLINK": OTHER,
            "LANE_HOME_REVISION": first,
            "LANE_HOME_BEFORE": second,
            "LANE_HOME_OWED": "false",
            "LANE_FORCE_HOME": "false",
        }
        result, _, output, _ = self.run_step("home", "plan", environment, real=True)
        self.assertEqual((result.returncode, result.stdout, output), (0, "", f"compare=true\nrevision={first}\n"))
        with tempfile.TemporaryDirectory() as runner:
            for side, content in (("r", b"lane"), ("h", b"home")):
                for name in private_lane.HOME_FILES[side]:
                    (Path(runner) / name).write_bytes(content)
            result, _, output, _ = self.run_step("home", "home", {**environment, "RUNNER_TEMP": runner}, real=True)
        self.assertEqual(
            (result.returncode, result.stdout, output),
            (0, "PRIVATE_LANE_HOME redeploy=true reason=digest\n", "redeploy=true\nreason=digest\n"),
        )
        # After this run's release, R is the released gitlink, not the previously released commit.
        result, _, output, _ = self.run_step(
            "home", "plan", {**environment, "LANE_RELEASE_RESULT": "success"}, real=True
        )
        self.assertEqual((result.returncode, output), (0, f"compare=true\nrevision={OTHER}\n"))
        # A failed or cancelled release never reaches Home.
        for release in ("failure", "cancelled", ""):
            with self.subTest(release=release):
                result, _, output, _ = self.run_step(
                    "home", "plan", {**environment, "LANE_RELEASE_RESULT": release}, real=True
                )
                self.assertEqual(
                    (result.returncode, result.stdout, output), (1, "::error::PRIVATE_LANE_HOME_INVALID\n", "")
                )

    def test_home_does_not_watch_the_lane(self):
        # Home reads the newest completed runs of its watched workflows. A failed lane run reaches it through Personal
        # cloud reconcile, which follows the lane (test_reconcile_workflow), so the lane is not one of them.
        copy = json.loads((ROOT / "dashboard/worker/src/actions-workflows.json").read_text())
        self.assertNotIn(WORKFLOW.name, [entry["file"] for entry in copy["workflows"]])
        # It must stay enabled all the same.
        self.assertIn(WORKFLOW.name, copy["enabled"])

    def test_the_new_files_use_no_private_application_name(self):
        forbidden, repository = "quan" + "t", "todofy" + "-private"
        for relative in NEW_FILES:
            with self.subTest(path=relative):
                text = (ROOT / relative).read_text().lower()
                self.assertTrue(forbidden not in text, "a new file names the private application")
                self.assertTrue(repository not in text, "a new file names the private repository")

    def test_the_source_job_names_the_runs_source_for_every_proceeding_run(self):
        source = self.jobs["source"]
        self.assertEqual(source["needs"], "select")
        self.assertEqual(source["name"], private_lane.SOURCE_JOB + " ${{ needs.select.outputs.source }}")
        self.assertEqual(source["permissions"], {})
        for context in (lane_context(), lane_context("schedule"), rehearsal_context()):
            with self.subTest(context=context["github.event_name"]):
                self.assertTrue(self.runs("source", context))
        self.assertFalse(self.runs("source", lane_context(**{"needs.select.outputs.proceed": "false"})))
        # The name private_lane.lane_source reads back.
        named = private_lane.SOURCE_JOB + " " + SHA
        api = lambda path: {"jobs": [{"name": named, "status": "completed"}]}  # noqa: E731
        self.assertEqual(private_lane.lane_source(api, "ziyixi/todofy", {"id": 1, "head_sha": OTHER}), SHA)
        self.assertNotIn("${{", source["steps"][0]["run"])

    def test_a_host_converge_reads_the_lanes_admit_and_release_by_name(self):
        """host-lock (Deploy's host converge job) waits while a lane run is at its admit or release job, read by
        name from this file's runs; the release job calls the private publisher, whose own job is listed under it."""
        self.assertEqual(private_lane.LANE_FILE, WORKFLOW.name)
        self.assertEqual(self.jobs["admit"]["name"], private_lane.ADMIT_JOB)
        self.assertEqual(self.jobs["release"]["name"], private_lane.RELEASE_JOB)
        self.assertEqual(self.jobs["release"]["uses"], "./.github/workflows/private-release.yml")
        self.assertEqual(private_lane.ADMIN_WORKFLOW, "private-admin.yml")
        self.assertTrue((WORKFLOW.parent / private_lane.ADMIN_WORKFLOW).is_file())

    def test_the_select_condition_reads_as_actions_reads_it(self):
        # The folded multi-line condition parses as one expression (no stray token after a line break).
        condition = self.jobs["select"]["if"]
        self.assertIn("\n", condition)
        self.assertIs(evaluate(condition, event_context(), strict=True), True)


if __name__ == "__main__":
    unittest.main()
