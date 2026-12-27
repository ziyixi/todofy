"""Checks of .github/workflows/deploy-state.yml and config/github-variables.toml (tools/deploy-state/README.md).

The declared variables are every variable a workflow or action reads, no more; the workflow passes each one by name to
the record step and to no other step; only the record job on main writes, and only its own branch through the API; the
settings job only starts the workflows that publish settings, and settings.yml reads there which release's reader has to
accept a budget; a fresh account's bootstrap writes each variable it creates in the scope the file declares. Standard
library and the locked PyYAML (workflow_sources.workflow_data) only.
"""

import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import tomllib
import unittest
from pathlib import Path

from workflow_sources import evaluate, job_condition, workflow_data

REPO = Path(__file__).absolute().parents[2]
WORKFLOW = REPO / ".github" / "workflows" / "deploy-state.yml"
DECLARED = REPO / "config" / "github-variables.toml"
READ = re.compile(r"(?<![\w./-])vars\.([A-Za-z_]\w*)")
# The VPS services Flux releases, which tools/cloud-release/deployments.py reads from the same files.
VPS_UNITS = tuple(sorted(path.parent.name for path in (REPO / "platform/k3s").glob("*/release.properties")))


def declared() -> dict[str, dict]:
    return tomllib.loads(DECLARED.read_text())["variables"]


class DeclaredVariables(unittest.TestCase):
    def test_every_variable_a_workflow_reads_is_declared_and_nothing_else(self):
        sources = sorted([*(REPO / ".github/workflows").glob("*.yml"), *(REPO / ".github/actions").rglob("*.yml")])
        read = {name for path in sources if path != WORKFLOW for name in READ.findall(path.read_text())}
        self.assertEqual(set(declared()), read)

    def test_each_declaration_is_sorted_and_explained(self):
        names = list(declared())
        self.assertEqual(names, sorted(names))
        for name, table in declared().items():
            with self.subTest(name=name):
                self.assertTrue(table["why"].strip())
                self.assertIn(table["scope"], {"repository", "environment"})

    def test_a_fresh_account_creates_each_variable_in_the_declared_scope(self):
        sys.path.insert(0, str(REPO / "tools/cloud-bootstrap"))
        try:
            import github_config
            import private_input
        finally:
            sys.path.remove(str(REPO / "tools/cloud-bootstrap"))
        tables = declared()
        created = {name: "repository" for name in github_config.DEFAULT_VARIABLES} | {
            name: "environment" for name in github_config.ENVIRONMENT_VARIABLES
        }
        # The derived variables are repository variables (github_config.initialize's extra_variables).
        created |= {
            name: "repository" for name in private_input.derived_variables({"DASHBOARD_OPS_FIX_GRANT_KEY": "0" * 64})
        }
        for name, scope in created.items():
            with self.subTest(name=name):
                self.assertEqual(tables[name]["scope"], scope)


class ReconcileNames(unittest.TestCase):
    """The ledger finds the reconcile's verdict by job and step name (tools/deploy-state/state.py)."""

    def test_the_ledger_names_the_reconcile_jobs_and_its_compare_step(self):
        text = (REPO / "tools/deploy-state/state.py").read_text()
        match = re.search(r'^INFRA_JOB, INFRA_RESULT = "([^"]+)", "([^"]+)"$', text, re.MULTILINE)
        compare = re.search(r'^INFRA_COMPARE = "([^"]+)"$', text, re.MULTILINE)
        assert match is not None and compare is not None
        jobs = {
            job.get("name"): job
            for job in workflow_data(REPO / ".github/workflows/personal-cloud-reconcile.yml")["jobs"].values()
        }
        self.assertIn(match[2], jobs)
        steps = [step.get("name") for step in jobs[match[1]]["steps"]]
        self.assertIn(compare[1], steps)


class DeployStateWorkflow(unittest.TestCase):
    text: str
    data: dict
    jobs: dict

    @classmethod
    def setUpClass(cls):
        cls.text = WORKFLOW.read_text()
        cls.data = workflow_data(WORKFLOW)
        cls.jobs = cls.data["jobs"]

    def step(self, job: str) -> dict:
        [step] = [step for step in self.jobs[job]["steps"] if "run" in step]
        return step

    def test_runs_after_main_releases_reconcile_and_infra_apply_on_a_schedule_and_on_demand(self):
        on = self.data["on"]
        self.assertEqual(
            on["workflow_run"]["workflows"],
            ["CI and deploy", "Deploy", "Private lane", "Personal cloud reconcile", "Infra apply"],
        )
        self.assertEqual(on["workflow_run"]["branches"], ["main"])
        self.assertIn("schedule", on)
        self.assertIn("workflow_dispatch", on)
        self.assertEqual(self.data["permissions"], {"contents": "read"})
        self.assertEqual(self.data["concurrency"]["cancel-in-progress"], "false")

    def test_the_record_job_passes_every_declared_variable_by_name(self):
        env = self.step("record")["env"]
        passed = {
            key.removeprefix("DEPLOY_STATE_VAR_"): value for key, value in env.items() if key.startswith("DEPLOY")
        }
        self.assertEqual(passed, {name: "${{ vars." + name + " }}" for name in declared()})
        self.assertEqual(set(READ.findall(self.text)), set(declared()))
        self.assertEqual(self.text.count("vars."), len(declared()))
        self.assertNotIn("toJSON(vars)", self.text)

    def test_only_the_record_job_on_main_writes_and_it_records_no_deployment(self):
        record, read = self.jobs["record"], self.jobs["read"]
        self.assertIn("github.ref == 'refs/heads/main'", record["if"])
        self.assertIn("github.event.workflow_run.conclusion != 'skipped'", record["if"])
        self.assertEqual(read["if"], "github.ref != 'refs/heads/main'")
        self.assertEqual(record["environment"], {"name": "production", "deployment": "false"})
        self.assertEqual(record["permissions"], {"contents": "write", "deployments": "read", "actions": "read"})
        self.assertEqual(read["permissions"], {"contents": "read", "deployments": "read", "actions": "read"})
        self.assertNotIn("environment", read)
        self.assertEqual(
            self.step("record")["run"],
            'python3 tools/deploy-state/state.py --variables --publish --github-output "$GITHUB_OUTPUT"',
        )
        self.assertEqual(self.step("read")["run"], "python3 tools/deploy-state/state.py")
        self.assertNotIn("DEPLOY_STATE_VAR_", str(read))
        for job in (record, read):
            checkout = job["steps"][0]
            self.assertTrue(checkout["uses"].startswith("actions/checkout@"))
            self.assertEqual(checkout["with"]["persist-credentials"], "false")
            self.assertNotIn("secrets.", str(job))

    def test_a_run_that_records_nothing_never_replaces_a_waiting_one(self):
        """GitHub groups a run before any job decides, and a run joining a group replaces the one waiting there."""
        ended = {
            "github.event_name": "workflow_run",
            "github.ref": "refs/heads/main",
            "github.repository": "ziyixi/todofy",
            "github.run_id": "4242",
            "github.event.workflow_run.conclusion": "success",
            "github.event.workflow_run.head_branch": "main",
            "github.event.workflow_run.head_repository.full_name": "ziyixi/todofy",
        }
        main, idle = "deploy-state-refs/heads/main", "deploy-state-idle-4242"
        for changes, expected in (
            ({}, main),
            ({"github.event.workflow_run.conclusion": "failure"}, main),
            ({"github.event.workflow_run.conclusion": "cancelled"}, main),
            ({"github.event.workflow_run.conclusion": "skipped"}, idle),
            ({"github.event.workflow_run.head_branch": "a-branch"}, idle),
            ({"github.event.workflow_run.head_repository.full_name": "synthetic-fork/todofy"}, idle),
        ):
            with self.subTest(changes=changes):
                context = {**ended, **changes}
                self.assertEqual(evaluate(self.data["concurrency"]["group"], context, strict=True), expected)
                # Exactly the runs that record join main's group.
                self.assertIs(job_condition(self.jobs["record"], context, strict=True), expected == main)
        for event, ref in (("schedule", "main"), ("workflow_dispatch", "main"), ("push", "a-branch")):
            context = {"github.event_name": event, "github.ref": f"refs/heads/{ref}", "github.run_id": "4242"}
            self.assertEqual(
                evaluate(self.data["concurrency"]["group"], context, strict=True), f"deploy-state-refs/heads/{ref}"
            )

    def test_a_release_restarts_the_settings_workflows_that_may_wait_for_it(self):
        settings, step = self.jobs["settings"], self.step("settings")
        # The record of a run whose variables differ is still written, so a failed record does not hold a setting back.
        self.assertEqual(settings["needs"], "record")
        self.assertEqual(settings["if"], "${{ !cancelled() && needs.record.outputs.settings != '' }}")
        self.assertEqual(settings["permissions"], {"actions": "write"})
        self.assertEqual(self.jobs["record"]["outputs"], {"settings": "${{ steps.record.outputs.settings }}"})
        self.assertNotIn("${{", step["run"])
        source = (REPO / "tools/deploy-state/state.py").read_text()
        named = re.search(r"^SETTINGS_WORKFLOWS = \{\n(.*?)^\}", source, re.MULTILINE | re.DOTALL)
        assert named is not None
        workflows = re.findall(r'^    "([\w-]+\.yml)":', named[1], re.MULTILINE)
        self.assertEqual(workflows, ["settings.yml"])
        for name in workflows:
            self.assertIn("workflow_dispatch", workflow_data(REPO / ".github/workflows" / name)["on"])
        with tempfile.TemporaryDirectory() as folder:
            calls, gh = Path(folder) / "calls", Path(folder) / "gh"
            gh.write_text('#!/bin/sh\necho "$@" >> "$CALLS"\n')
            gh.chmod(0o755)
            env = {
                "PATH": folder + ":" + os.environ["PATH"],
                "CALLS": str(calls),
                "GITHUB_REPOSITORY": "owner/cloud",
                "WORKFLOWS": " ".join(workflows),
            }
            subprocess.run(["bash", "-e", "-c", step["run"]], env=env, check=True, capture_output=True)
            self.assertEqual(
                calls.read_text().splitlines(),
                [
                    f"api -X POST repos/owner/cloud/actions/workflows/{name}/dispatches -f ref=main"
                    for name in workflows
                ],
            )

    def test_the_trigger_paths_cover_what_the_job_runs(self):
        paths = self.data["on"]["push"]["paths"]
        for path in (".github/workflows/deploy-state.yml", "config/github-variables.toml", "tools/deploy-state/**"):
            self.assertIn(path, paths)
        source = (REPO / "tools/deploy-state/state.py").read_text()
        for module in re.findall(r"^from (\w+) import", source, re.MULTILINE):
            if (REPO / "tools/cloud-release" / (module + ".py")).exists():
                self.assertIn("tools/cloud-release/" + module + ".py", paths)


class SettingsReadTheRunningRelease(unittest.TestCase):
    """settings.yml's Router job has the reader of the release in production read a budget before it writes it."""

    jobs: dict

    @classmethod
    def setUpClass(cls):
        cls.jobs = workflow_data(REPO / ".github/workflows/settings.yml")["jobs"]

    def test_github_is_read_only_through_actions_that_ask_again(self):
        """A bare `git fetch` asks once, without signing in: a passing 403 failed a run. In the partial clone that the
        checkout leaves, `git show` asks GitHub as well, and a pipe hid that it failed."""
        for name, job in self.jobs.items():
            for step in job["steps"]:
                with self.subTest(job=name, step=step.get("name", step.get("uses"))):
                    self.assertNotRegex(step.get("run", ""), r"\bgit\s+(?:clone|fetch|pull|show|cat-file|ls-remote)\b")

    def test_the_budget_is_read_by_the_reader_of_the_recorded_release(self):
        records, find, reader, write = self.jobs["model-router"]["steps"][-4:]
        for step in (records, reader):
            self.assertTrue(step["uses"].startswith("actions/checkout@"))
            self.assertEqual(step["with"]["persist-credentials"], "false")
        self.assertEqual(records["with"]["ref"], "deploy-state")
        module = reader["with"]["sparse-checkout"]
        self.assertTrue((REPO / module.removeprefix("/")).is_file())
        self.assertIn('--reader "$READER"', write["run"])
        output = f"steps.{find['id']}.outputs.source"
        for source, path in (("a" * 40, reader["with"]["path"] + module), ("", "")):
            with self.subTest(source=source):
                context = {output: source}
                self.assertEqual(evaluate(reader["with"]["ref"], context, strict=True), source)
                self.assertIs(evaluate(reader["if"], context, strict=True), bool(source))
                self.assertEqual(evaluate(write["env"]["READER"], context, strict=True), path)

    @unittest.skipUnless(shutil.which("jq"), "no jq")
    def test_a_record_that_cannot_be_read_stops_the_job(self):
        records, find = self.jobs["model-router"]["steps"][-4:-2]
        self.assertEqual(records["with"]["sparse-checkout"], "/releases.json")
        released = {"units": {"model-router": {"source": "a" * 40}}}
        cases = ((json.dumps(released), "source=" + "a" * 40), ('{"units": {}}', "source="), ("{", None), (None, None))
        for record, expected in cases:
            with self.subTest(record=record), tempfile.TemporaryDirectory() as folder:
                output, checkout = Path(folder) / "output", Path(folder) / records["with"]["path"]
                output.touch()
                checkout.mkdir()
                if record is not None:
                    (checkout / "releases.json").write_text(record)
                env = {"PATH": os.environ["PATH"], "GITHUB_OUTPUT": str(output)}
                done = subprocess.run(
                    ["bash", "-e", "-c", find["run"]], cwd=folder, env=env, check=False, capture_output=True
                )
                self.assertEqual(done.returncode == 0, expected is not None)
                self.assertEqual(output.read_text(), "" if expected is None else expected + "\n")


class DeployWorkflow(unittest.TestCase):
    text: str
    data: dict
    jobs: dict
    """.github/workflows/deploy.yml records desired.json (tools/deploy-state/desired.py) from main's green CI plans."""

    path = REPO / ".github" / "workflows" / "deploy.yml"

    @classmethod
    def setUpClass(cls):
        cls.text = cls.path.read_text()
        cls.data = workflow_data(cls.path)
        cls.jobs = cls.data["jobs"]

    def step(self, job: str) -> dict:
        [step] = [step for step in self.jobs[job]["steps"] if "run" in step]
        return step

    def test_runs_after_main_ci_hourly_and_on_demand_one_at_a_time(self):
        on = self.data["on"]
        ci = workflow_data(REPO / ".github/workflows/ci.yml")
        self.assertEqual(on["workflow_run"], {"workflows": [ci["name"]], "branches": ["main"], "types": ["completed"]})
        self.assertIn("schedule", on)
        self.assertIn("workflow_dispatch", on)
        self.assertEqual(self.data["permissions"], {"contents": "read"})
        self.assertEqual(self.data["concurrency"]["cancel-in-progress"], "false")

    def test_it_reads_the_plans_ci_uploads_by_the_names_ci_gives_them(self):
        """desired.py lists ci.yml's runs and reads each one's `bazel-plan-<tree>` artifact (its bazel-plan.json)."""
        source = (REPO / "tools/deploy-state/desired.py").read_text()
        self.assertIn('CI_WORKFLOW = "ci.yml"', source)
        self.assertIn("artifacts?name=bazel-plan-{run['tree']}", source)
        uploads = [
            step["with"]
            for step in workflow_data(REPO / ".github/workflows/ci.yml")["jobs"]["changes"]["steps"]
            if str(step.get("uses", "")).startswith("actions/upload-artifact@")
        ]
        self.assertEqual(
            [(upload["name"], upload["path"]) for upload in uploads],
            [("bazel-plan-${{ steps.tree.outputs.tree }}", "bazel-plan.json")],
        )

    def test_only_the_record_job_on_main_writes_with_no_secret_variable_or_environment(self):
        record, read = self.jobs["record"], self.jobs["read"]
        self.assertIn("github.ref == 'refs/heads/main'", record["if"])
        self.assertIn("github.event.workflow_run.conclusion != 'skipped'", record["if"])
        self.assertEqual(read["if"], "github.ref != 'refs/heads/main'")
        self.assertEqual(
            record["permissions"],
            {"contents": "write", "deployments": "read", "actions": "read", "attestations": "read"},
        )
        self.assertEqual(
            read["permissions"], {"contents": "read", "deployments": "read", "actions": "read", "attestations": "read"}
        )
        [plan, _] = [step for step in record["steps"] if "run" in step]
        self.assertEqual(
            plan["run"], 'python3 tools/deploy-state/desired.py --publish --github-output "$GITHUB_OUTPUT"'
        )
        self.assertEqual(self.step("read")["run"], "python3 tools/deploy-state/desired.py")
        # The only variable: the VPS switch, by name, in the record step (desired.py VPS_SWITCH).
        self.assertEqual(set(re.findall(r"vars\.([A-Z0-9_]+)", self.text)), {"VPS_DEPLOY_ENABLED"})
        self.assertEqual(plan["env"]["VPS_DEPLOY_ENABLED"], "${{ vars.VPS_DEPLOY_ENABLED }}")
        self.assertNotIn("toJSON", self.text)
        for job in (record, read):
            self.assertNotIn("secrets.", str(job))
            self.assertNotIn("environment", job)
            self.assertEqual(job["steps"][0]["with"]["persist-credentials"], "false")
        # Every other job is a release: through the shared recipe or the private publisher (each holds the production
        # environment), a VPS release in the production environment (published for Flux), the website's dispatch, or the
        # apply of infra/ (test_infra_workflow.py).
        others = {
            name for name, job in self.jobs.items() if job.get("uses") != "./.github/workflows/worker-release.yml"
        }
        self.assertEqual(
            others,
            {
                "record",
                "read",
                "infra-deploy",
                "infra-check",
                "observer-access",
                "services-tunnel-secret",
                *(f"{unit}-deploy" for unit in VPS_UNITS),
                "website-deploy",
                "private-deploy",
                "failed-releases",
                "schedules",
                "resume",
                "observe",
            },
        )
        # The run fails while a unit waits after a failed release, with nothing but the unit names it is given.
        failed = self.jobs["failed-releases"]
        self.assertEqual((failed["needs"], failed["permissions"]), ("record", {}))
        self.assertEqual(failed["if"], "github.ref == 'refs/heads/main' && needs.record.outputs.failed != ''")
        self.assertEqual(failed["steps"][0]["env"], {"FAILED": "${{ needs.record.outputs.failed }}"})
        self.assertTrue(failed["steps"][0]["run"].rstrip().endswith("exit 1"))
        self.assertNotIn("uses", str(failed["steps"]))
        for name in ("observer-access", "services-tunnel-secret"):
            self.assertEqual(self.jobs[name]["uses"], "./.github/workflows/private-release.yml")
        for unit in VPS_UNITS:
            job = self.jobs[unit + "-deploy"]
            self.assertEqual(job["environment"], "production")
            self.assertEqual(job["concurrency"], {"group": unit + "-production", "cancel-in-progress": "false"})

    def test_a_flux_release_is_attested_before_flux_can_see_it(self):
        """A VPS release's job pushes the released commit's manifests under the commit's own tag, attests them, and only
        then moves the tag Flux reads. Every step after the check runs
        only for a release the check did not find superseded."""
        for unit in VPS_UNITS:
            with self.subTest(unit=unit):
                key, job = unit.replace("-", "_"), self.jobs[unit + "-deploy"]
                self.assertEqual(
                    job["permissions"],
                    {
                        "contents": "read",
                        "actions": "read",
                        "packages": "write",
                        "id-token": "write",
                        "attestations": "write",
                        "deployments": "write",
                    },
                )
                _, release = job["steps"]
                self.assertEqual(release["uses"], "./.github/actions/deploy-flux")
                self.assertEqual(release["with"]["unit"], unit)
                self.assertEqual(release["with"]["source-sha"], f"${{{{ needs.record.outputs.{key}_source }}}}")
                self.assertEqual(release["with"]["image"], f"${{{{ needs.record.outputs.{key}_image }}}}")
        steps = workflow_data(REPO / ".github/actions/deploy-flux/action.yml")["runs"]["steps"]
        names = [step.get("name", step.get("uses", "").split("@")[0]) for step in steps]
        order = [
            "Check the commit and fill in its release",
            "Refuse to delete an object nothing marks for deletion",
            "Push the release's manifests",
            "actions/attest-build-provenance",
            "Hand the release to Flux",
            "Wait until the cluster runs the release",
            "Record the running release",
        ]
        self.assertEqual([name for name in names if name in order], order)
        self.assertEqual(steps[0]["with"]["ref"], "${{ inputs.source-sha }}")
        for step in steps[names.index(order[0]) + 1 :]:
            if step.get("name") != "Log out":
                self.assertEqual(step["if"], "steps.prepare.outputs.release == 'true'")
        removals, push, hand = (steps[names.index(name)]["run"] for name in (order[1], order[2], order[4]))
        self.assertIn('pull artifact "oci://$name:release-$UNIT"', removals)
        self.assertIn("tools/flux-release/removals.py", removals)
        self.assertIn('push artifact "oci://$name:release-$UNIT-$SOURCE"', push)
        self.assertNotIn("--tag", push)
        self.assertIn('--tag "release-$UNIT"', hand)
        attest = steps[names.index(order[3])]["with"]
        self.assertEqual(attest["subject-digest"], "${{ steps.push.outputs.digest }}")
        self.assertEqual(attest["push-to-registry"], "true")

    def test_content_comparison_is_limited_to_public_image_and_manifest_releases(self):
        """Extra release inputs or a Secret synchronization require another decision before a rollout can be omitted."""
        for directory in ("tools/deploy-state", "tools/cloud-release"):
            if str(REPO / directory) not in sys.path:
                sys.path.insert(0, str(REPO / directory))
        import same_content

        self.assertEqual(set(same_content.BUILD_INFO), set(VPS_UNITS) - {"platform"})
        self.assertIn("services-tunnel-secret", self.jobs["platform-deploy"]["needs"])
        self.assertIn("observer-access", self.jobs["platform-deploy"]["needs"])
        action = workflow_data(REPO / ".github/actions/deploy-flux/action.yml")
        inputs = {"unit", "source-sha", "image", "platform-access-client-id", "platform-access-client-secret"}
        self.assertEqual(set(action["inputs"]), inputs)
        steps = action["runs"]["steps"]
        reads = [step["name"] for step in steps if "inputs.platform-access-" in str(step)]
        self.assertEqual(reads, ["Wait until the cluster runs the release"])
        self.assertEqual(steps[0]["with"]["sparse-checkout"], "/platform/k3s/${{ inputs.unit }}/")
        for unit, path in same_content.BUILD_INFO.items():
            with self.subTest(unit=unit):
                job = self.jobs[unit + "-deploy"]
                self.assertTrue(set(job["needs"]).isdisjoint({"services-tunnel-secret", "observer-access"}))
                self.assertEqual(set(job["steps"][-1]["with"]), inputs)
                build = (REPO / unit / "BUILD.bazel").read_text()
                self.assertNotRegex(build, r"\brelease_inputs\s*=")
                override = re.search(r'build_info\s*=\s*"([^"]+)"', build)
                self.assertEqual(path, override[1] if override else f"opt/{unit}/build-info.json")
        kit = (REPO / "tools/service-kit/python_image.bzl").read_text()
        self.assertEqual(re.findall(r"release_inputs\s*=\s*\[([^\]]*)\]", kit), ['":declaration"'])
        self.assertIn('service_check(name = "declaration", app = "app.toml"', kit)

    def test_the_record_names_each_controlled_units_release_and_holds_home_for_the_private_lane(self):
        """The record job's outputs are release_plan's, per controlled unit; Home also needs its private source
        released, and a failed read of that counts as pending (Home stays due)."""
        for directory in ("tools/deploy-state", "tools/cloud-release", "tools/bazel/ci"):
            if str(REPO / directory) not in sys.path:
                sys.path.insert(0, str(REPO / directory))
        import deployments
        import desired
        import state

        self.assertEqual(deployments.VPS_UNITS, VPS_UNITS)
        units = set(state.units()) | {state.WEBSITE, desired.PRIVATE}
        vps = set(VPS_UNITS)
        keys = {f"{unit.replace('-', '_')}_{field}" for unit in units - vps for field in ("deploy", "source", "run")}
        keys |= {f"{unit.replace('-', '_')}_{field}" for unit in vps for field in ("deploy", "source", "image")}
        keys |= {"platform_gitlink"}
        # Units waiting after a failed release (desired.py main); Workers without a release so far (release_plan).
        keys |= {"failed", "unreleased"}
        # The apply of infra/, which has no archive of a CI run.
        keys |= {"infra_deploy", "infra_source"}
        outputs = self.jobs["record"]["outputs"]
        self.assertEqual(set(outputs), keys | {"dashboard_private_pending"})
        for key in keys:
            self.assertEqual(outputs[key], f"${{{{ steps.record.outputs.{key} }}}}")
        self.assertEqual(
            {name.removesuffix("-deploy") for name in self.jobs}
            - {"record", "read", "infra-check", "failed-releases", "schedules", "resume", "observe"},
            units | {"infra", "observer-access", "services-tunnel-secret"},
        )
        pending = next(step for step in self.jobs["record"]["steps"] if step.get("id") == "pending")
        self.assertEqual(pending["if"], "steps.record.outputs.dashboard_deploy == 'true'")
        self.assertTrue(pending["run"].startswith("pending=true\n"))
        self.assertIn("python3 .github/scripts/private_source.py pending", pending["run"])
        self.assertEqual(outputs["dashboard_private_pending"], "${{ steps.pending.outputs.pending }}")
        self.assertIn("needs.record.outputs.dashboard_private_pending == 'false'", self.jobs["dashboard-deploy"]["if"])
        sparse = self.jobs["record"]["steps"][0]["with"]["sparse-checkout"]
        self.assertIn("/.github/scripts/private_source.py", sparse.splitlines())
        # The private application: Deploy only starts the private lane on main, after its own lock users, with no
        # secret, and never while a lane run is queued or running.
        lane = self.jobs["private-deploy"]
        self.assertEqual(
            (lane["needs"], lane["permissions"]),
            (["record", "services-tunnel-secret"], {"actions": "write"}),
        )
        self.assertIn("needs.record.outputs.private_deploy == 'true'", lane["if"])
        self.assertIn("!cancelled()", lane["if"])
        self.assertNotIn("secrets.", str(lane))
        [start] = lane["steps"]
        self.assertIn("actions/workflows/private-deploy.yml/dispatches", start["run"])
        self.assertIn('if [ "$busy" -eq 0 ]; then', start["run"])

    # The in-flight checks' list reads: (job, step, the listing it reads).
    IN_FLIGHT = (
        ("website-deploy", "Look for a website release in flight", "website-release.yml/runs?per_page=20"),
        (
            "private-deploy",
            "Start the private lane unless a run is in flight",
            "private-deploy.yml/runs?branch=main&per_page=20",
        ),
    )
    BUSY = '[.workflow_runs[] | select(.status != "completed")] | length'

    def in_flight(
        self, job: str, name: str, listing: str, runs: list[dict]
    ) -> tuple[subprocess.CompletedProcess, list[str], str]:
        """Run the step with a stand-in gh that answers the plain listing with `runs` (counted with BUSY, as gh's --jq
        would) and records every call; returns the result, the calls and the step's outputs."""
        [step] = [step for step in self.jobs[job]["steps"] if step.get("name") == name]
        with tempfile.TemporaryDirectory() as directory:
            temporary = Path(directory)
            (temporary / "runs.json").write_text(json.dumps({"workflow_runs": runs}))
            busy = sum(run["status"] != "completed" for run in runs)
            gh = temporary / "gh"
            gh.write_text(
                "#!/bin/sh\n"
                f'echo "$*" >> "{temporary}/calls"\n'
                f'if [ "$2" = "repos/o/r/actions/workflows/{listing}" ] && [ "$3" = --jq ] \\\n'
                f"  && [ \"$4\" = '{self.BUSY}' ]; then\n"
                f"  echo {busy}\n"
                "fi\n"
            )
            gh.chmod(0o755)
            output = temporary / "output"
            output.write_text("")
            result = subprocess.run(
                ["bash", "-e", "-c", step["run"]],
                env={
                    "PATH": f"{temporary}{os.pathsep}{os.environ['PATH']}",
                    "GITHUB_REPOSITORY": "o/r",
                    "GITHUB_OUTPUT": str(output),
                    "PRIVATE_SOURCE": "a" * 40,
                },
                capture_output=True,
                text=True,
                check=False,
            )
            calls = (temporary / "calls").read_text().splitlines() if (temporary / "calls").exists() else []
            return result, calls, output.read_text()

    def test_the_in_flight_checks_read_the_plain_run_list_and_judge_each_run_by_its_status(self):
        """GitHub's status-filtered run listing can lag the runs by half an hour and more, so the website release and
        the private lane are judged in flight from one plain listing by their runs' own status: any run not
        completed, whatever its other status, holds the dispatch."""
        completed = {"status": "completed", "conclusion": "success"}
        for job, name, listing in self.IN_FLIGHT:
            for runs in (
                [],
                [completed],
                [completed, {"status": "queued"}],
                [{"status": "in_progress"}],
                [{"status": "waiting"}],
            ):
                busy = any(run["status"] != "completed" for run in runs)
                with self.subTest(job=job, runs=runs):
                    result, calls, outputs = self.in_flight(job, name, listing, runs)
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertEqual(calls[0], f"api repos/o/r/actions/workflows/{listing} --jq {self.BUSY}")
                    self.assertFalse([call for call in calls if "status=" in call])
                    count = sum(run["status"] != "completed" for run in runs)
                    if job == "website-deploy":
                        self.assertEqual(calls[1:], [])
                        self.assertEqual(outputs, f"busy={'true' if busy else 'false'}\n")
                        self.assertEqual(result.stdout, f"WEBSITE_RELEASE_IN_FLIGHT runs={count}\n")
                    else:
                        dispatch = (
                            "api -X POST repos/o/r/actions/workflows/private-deploy.yml/dispatches -f ref=main"
                            " -f inputs[start_reconcile]=true"
                        )
                        self.assertEqual(calls[1:], [] if busy else [dispatch])
                        started = "" if busy else f"PRIVATE_LANE_STARTED desired={'a' * 40}\n"
                        self.assertEqual(
                            result.stdout, f"PRIVATE_LANE_IN_FLIGHT runs={count} desired={'a' * 40}\n" + started
                        )

    @unittest.skipUnless(shutil.which("jq"), "no jq")
    def test_the_busy_expression_counts_every_run_not_completed(self):
        runs = [
            {"status": status} for status in ("completed", "queued", "in_progress", "waiting", "pending", "requested")
        ]
        counted = subprocess.run(
            ["jq", self.BUSY], input=json.dumps({"workflow_runs": runs}), capture_output=True, text=True, check=True
        )
        self.assertEqual(counted.stdout.strip(), "5")

    def test_the_trigger_paths_cover_what_the_job_runs(self):
        paths = self.data["on"]["push"]["paths"]
        for path in (
            ".github/workflows/deploy.yml",
            ".github/scripts/private_source.py",
            "config/deploy.toml",
            "tools/deploy-state/**",
        ):
            self.assertIn(path, paths)
        source = (REPO / "tools/deploy-state/desired.py").read_text() + (
            REPO / "tools/deploy-state/state.py"
        ).read_text()
        modules = set(re.findall(r"^(?:from (\w+) import|import (\w+)$)", source, re.MULTILINE))
        for module in {name for pair in modules for name in pair if name}:
            for directory in ("tools/cloud-release", "tools/bazel/ci"):
                if (REPO / directory / (module + ".py")).exists():
                    self.assertIn(f"{directory}/{module}.py", paths)
        self.assertIn("tools/bazel/ci/plan.py", paths)  # releases.py imports it


class ReleasesThatWait(unittest.TestCase):
    """A release that fell into a busy time of its unit (tools/cloud-release/busy_times.py) ends unreleased; Deploy has
    itself started again when that time ends, and no run of Deploy waits for it."""

    @classmethod
    def setUpClass(cls):
        cls.deploy = workflow_data(DeployWorkflow.path)
        cls.waiter = workflow_data(REPO / ".github/workflows/deploy-resume.yml")

    def script(self, step: dict, environment: dict[str, str], *, refused: int = 0) -> tuple[int, list[str], str]:
        """Runs a step's script with stand-ins: gh refuses its first `refused` calls, sleep only notes what it is asked,
        and the clock stands at 20:00:00 UTC on 2026-12-24."""
        with tempfile.TemporaryDirectory() as folder:
            calls = Path(folder) / "calls"
            stand_ins = {
                "gh": f'echo "gh $*" >> "{calls}"\n[ "$(grep -c ^gh "{calls}")" -gt {refused} ]\n',
                "sleep": f'echo "sleep $*" >> "{calls}"\n',
                "date": """if [ "$*" = "-u +%s" ]; then echo 1798142400; exit 0; fi
[ "$1" = -u ] && [ "$2" = -d ] && [ "$4" = +%s ] || exit 1
exec python3 - "$3" <<'PY'
import datetime, sys
print(int(datetime.datetime.fromisoformat(sys.argv[1].replace("Z", "+00:00")).timestamp()))
PY
""",
            }
            for name, body in stand_ins.items():
                (Path(folder) / name).write_text("#!/bin/sh\n" + body)
                (Path(folder) / name).chmod(0o755)
            env = {"PATH": folder + ":" + os.environ["PATH"], "GITHUB_REPOSITORY": "o/r", **environment}
            result = subprocess.run(
                ["bash", "-eo", "pipefail", "-c", step["run"]], env=env, capture_output=True, text=True, check=False
            )
            return result.returncode, calls.read_text().splitlines() if calls.exists() else [], result.stdout

    def test_deploy_starts_the_waiter_at_the_first_time_a_release_may_go_on(self):
        job = self.deploy["jobs"]["resume"]
        self.assertEqual(job["permissions"], {"actions": "write"})
        workers = {name for name, other in self.deploy["jobs"].items() if "worker-release.yml" in other.get("uses", "")}
        # Home never waits: the private lane releases it too (desired.load_config refuses it).
        self.assertEqual(set(job["needs"]), workers - {"dashboard-deploy"})
        context = {f"needs.{name}.outputs.busy_until": "" for name in job["needs"]}
        main = {"github.ref": "refs/heads/main"}
        self.assertFalse(job_condition(job, {**context, **main}))
        context["needs.personal-mcp-deploy.outputs.busy_until"] = "2026-12-24T20:10:00Z"
        self.assertTrue(job_condition(job, {**context, **main}))
        self.assertFalse(job_condition(job, {**context, "github.ref": "refs/heads/feature"}))
        [step] = job["steps"]
        self.assertEqual(step["env"]["BUSY_UNTIL"], "${{ join(needs.*.outputs.busy_until, ' ') }}")
        times = {"BUSY_UNTIL": "  2026-12-24T20:43:00Z  2026-12-24T20:10:00Z "}
        dispatch = (
            "gh api -X POST repos/o/r/actions/workflows/deploy-resume.yml/dispatches -f ref=main"
            " -f inputs[at]=2026-12-24T20:10:00Z"
        )
        self.assertEqual(self.script(step, times), (0, [dispatch], ""))
        self.assertEqual(self.script(step, times, refused=1), (0, [dispatch, "sleep 5", dispatch], ""))
        self.assertEqual(self.script(step, times, refused=9)[0], 1)

    def test_home_follows_a_release_that_waits_and_no_other_unit_does(self):
        """Home binds Personal MCP, and a callee's new entrypoint is live first."""
        waiting = "needs.personal-mcp-deploy.outputs.busy_until"
        followers = {name for name, job in self.deploy["jobs"].items() if waiting in job.get("if", "")}
        self.assertEqual(followers, {"dashboard-deploy"})
        home = self.deploy["jobs"]["dashboard-deploy"]
        context = {
            "github.ref": "refs/heads/main",
            "needs.record.result": "success",
            "needs.record.outputs.unreleased": "",
            "needs.record.outputs.dashboard_deploy": "true",
            "needs.record.outputs.dashboard_private_pending": "false",
        }
        for name in set(home["needs"]) - {"record"}:
            key = name.removesuffix("-deploy").replace("-", "_")
            context |= {
                f"needs.{name}.result": "skipped",
                f"needs.{name}.outputs.busy_until": "",
                f"needs.record.outputs.{key}_deploy": "false",
            }
        self.assertTrue(job_condition(home, context))
        context |= {"needs.personal-mcp-deploy.result": "success", "needs.record.outputs.personal_mcp_deploy": "true"}
        self.assertTrue(job_condition(home, context))
        self.assertFalse(job_condition(home, {**context, waiting: "2026-12-24T20:10:00Z"}))

    def test_a_run_that_a_job_token_started_has_its_releases_recorded(self):
        job = self.deploy["jobs"]["observe"]
        self.assertEqual((job["needs"], job["permissions"]), ("dashboard-deploy", {"actions": "write"}))
        token = {"github.ref": "refs/heads/main", "github.event_name": "workflow_dispatch"}
        self.assertTrue(job_condition(job, token))
        for other in ({"github.ref": "refs/heads/feature"}, {"github.event_name": "schedule"}):
            self.assertFalse(job_condition(job, token | other))
        [step] = job["steps"]
        dispatch = "gh api -X POST repos/o/r/actions/workflows/deploy-state.yml/dispatches -f ref=main"
        self.assertEqual(self.script(step, {}), (0, [dispatch], ""))
        self.assertEqual(self.script(step, {}, refused=9)[0], 0)

    def test_the_waiter_holds_no_queue_of_deploy_and_starts_it_once(self):
        self.assertEqual(list(self.waiter["on"]), ["workflow_dispatch"])
        self.assertNotIn("deploy-${{", str(self.waiter["concurrency"]))
        # The newest takes over: it comes from a Deploy run that looked at every waiting release again.
        self.assertEqual(self.waiter["concurrency"], {"group": "deploy-resume", "cancel-in-progress": "true"})
        [job] = self.waiter["jobs"].values()
        self.assertEqual((job["permissions"], self.waiter["permissions"]), ({"actions": "write"}, {}))
        self.assertNotIn("secrets.", str(self.waiter))
        wait, start = job["steps"]
        for at, code, slept in (
            ("2026-12-24T20:10:00Z", 0, ["sleep 600"]),
            ("2026-12-24T23:00:00Z", 0, ["sleep 10800"]),
            ("2026-12-24T19:59:00Z", 0, []),
            ("2026-12-24T23:00:01Z", 1, []),
            ("tomorrow", 1, []),
            ("$(id)", 1, []),
        ):
            with self.subTest(at=at):
                self.assertEqual(self.script(wait, {"AT": at})[:2], (code, slept))
        self.assertLess(3 * 60, int(job["timeout-minutes"]))
        dispatch = "gh api -X POST repos/o/r/actions/workflows/deploy.yml/dispatches -f ref=main"
        self.assertEqual(self.script(start, {}), (0, [dispatch], ""))
        self.assertEqual(self.script(start, {}, refused=2)[1][-1], dispatch)

    def test_only_a_person_or_an_agent_can_have_a_release_go_through(self):
        """The input is off unless a dispatch sets it, and neither the waiter nor another run does."""
        asked = self.deploy["on"]["workflow_dispatch"]["inputs"]["through_busy_times"]
        self.assertEqual((asked["type"], asked["default"]), ("boolean", "false"))
        for name, job in self.deploy["jobs"].items():
            if "worker-release.yml" in job.get("uses", ""):
                with self.subTest(job=name):
                    self.assertEqual(job["with"]["through_busy_times"], "${{ inputs.through_busy_times == true }}")
        named = {path.name for path in (REPO / ".github/workflows").glob("*.yml") if "through_busy" in path.read_text()}
        self.assertEqual(
            named,
            {
                "deploy.yml",
                "worker-release.yml",
                "personal-cloud-reconcile.yml",
                "private-deploy.yml",
                "private-ops.yml",
                "private-release.yml",
            },
        )
        for caller, job, selection in (
            ("private-deploy.yml", "release", "select"),
            ("private-ops.yml", "operate", "context"),
        ):
            workflow = workflow_data(REPO / ".github/workflows" / caller)
            inputs = workflow["on"]["workflow_dispatch"]["inputs"]
            self.assertEqual(inputs["through_busy_times"]["default"], "false")
            self.assertEqual(inputs["bypass_reason"]["default"], "")
            self.assertEqual(
                workflow["jobs"][job]["with"]["through_busy_times"],
                "${{ needs." + selection + ".outputs.through_busy_times == 'true' }}",
            )
        reconcile = workflow_data(REPO / ".github/workflows/personal-cloud-reconcile.yml")["jobs"]["workers"]
        self.assertEqual(reconcile["with"]["through_busy_times"], "${{ github.event_name == 'workflow_dispatch' }}")


if __name__ == "__main__":
    unittest.main()
