"""The two paths that have root converge the VPS host (contracts/host-converge-v1): Deploy's host converge job after a
platform release (deploy.yml `host-converge`) and the converge-only dispatch (vps-host-converge.yml). Both hold
vps-production with the VPS release's credentials and nothing else, wait for the private release lock first, never
sign and never fail their run; only Deploy's job stores a new intent, and only the intent CI signed for the commit
Deploy released."""

import ast
import re
import unittest
from pathlib import Path

import private_lane
from test_vps_host_workflow import CHECKOUT, commented_permissions
from workflow_sources import job_condition, workflow_data

REPO = Path(__file__).absolute().parents[2]
DEPLOY = REPO / ".github/workflows/deploy.yml"
DISPATCH = REPO / ".github/workflows/vps-host-converge.yml"
CONVERGE = REPO / "tools/vps-release/host_converge.py"
SECRETS = {"PLATFORM_ACCESS_CLIENT_ID", "PLATFORM_ACCESS_CLIENT_SECRET", "PLATFORM_DEPLOY_TOKEN"}
LOCK = 'python3 .github/scripts/private_lane.py host-lock --github-output "$GITHUB_OUTPUT"'
CLOCK = 'echo "deadline=$(($(date +%s) + 3300))" >> "$GITHUB_OUTPUT"'
DEADLINE_SECONDS = 3300


def constant(path: Path, name: str) -> object:
    """A module-level constant of a script, read without importing it."""
    for node in ast.parse(path.read_text()).body:
        if isinstance(node, ast.Assign) and [target.id for target in node.targets if isinstance(target, ast.Name)] == [
            name
        ]:
            return ast.literal_eval(node.value)
    raise AssertionError(name)


def secrets(job: dict) -> set[str]:
    return set(re.findall(r"secrets\.([A-Z0-9_]+)", str(job)))


class HostConvergeJob(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.text = DEPLOY.read_text()
        cls.jobs = workflow_data(DEPLOY)["jobs"]
        cls.job = cls.jobs["host-converge"]

    def runs(self, **values):
        context = {
            "github.ref": "refs/heads/main",
            "needs.record.result": "success",
            "needs.record.outputs.platform_deploy": "true",
            "needs.platform-deploy.result": "success",
            "needs.codex-gateway-deploy.result": "skipped",
            "needs.kv-store-deploy.result": "skipped",
        }
        return job_condition(self.job, context | values)

    def test_it_runs_after_every_vps_release_of_a_run_that_released_the_platform_unit(self):
        self.assertEqual(self.job["name"], private_lane.HOST_JOB)
        self.assertEqual(self.job["needs"], ["record", "platform-deploy", "codex-gateway-deploy", "kv-store-deploy"])
        self.assertTrue(self.runs())
        # The other VPS releases' results do not matter: it waits for them only to keep the group's order.
        self.assertTrue(self.runs(**{"needs.kv-store-deploy.result": "failure"}))
        self.assertTrue(self.runs(**{"needs.codex-gateway-deploy.result": "success"}))
        for changes in (
            {"needs.platform-deploy.result": "skipped"},
            {"needs.platform-deploy.result": "failure"},
            {"needs.record.outputs.platform_deploy": "false"},
            {"github.ref": "refs/heads/feature"},
        ):
            with self.subTest(changes=changes):
                self.assertFalse(self.runs(**changes))
        # Home and the metrics count a job named "<unit> deploy" as a release; this one is not.
        self.assertFalse(self.job["name"].endswith(" deploy"))

    def test_it_holds_vps_production_with_the_release_credentials_and_never_fails_deploy(self):
        self.assertEqual(self.job["concurrency"], {"group": "vps-production", "cancel-in-progress": "false"})
        self.assertEqual(self.job["environment"], {"name": "production", "deployment": "false"})
        self.assertEqual(self.job["continue-on-error"], "true")
        self.assertEqual(self.job["timeout-minutes"], "60")
        self.assertEqual(
            commented_permissions(self.text, "host-converge"),
            {"contents": "read", "actions": "read", "attestations": "read"},
        )
        self.assertEqual(self.job["permissions"], {"contents": "read", "actions": "read", "attestations": "read"})
        self.assertEqual(secrets(self.job), SECRETS)
        self.assertEqual(secrets(self.jobs["platform-deploy"]), SECRETS)
        self.assertNotIn("id-token", str(self.job))
        self.assertNotIn("artifact", " ".join(str(step.get("uses", "")) for step in self.job["steps"]))

    def test_it_finds_the_intent_stores_it_waits_for_the_lock_and_then_converges(self):
        steps = self.job["steps"]
        self.assertEqual(steps[0], {"uses": CHECKOUT, "with": {"persist-credentials": "false"}})
        clock, find, bazel, store, lock, start = steps[1:]
        self.assertEqual((clock["id"], clock["run"]), ("clock", CLOCK))
        self.assertEqual(find["id"], "input")
        self.assertEqual(
            find["run"],
            'python3 tools/deploy-state/host_input.py --source "$PLATFORM_SOURCE" --out "$RUNNER_TEMP/vps-host-intent"'
            ' --github-output "$GITHUB_OUTPUT"',
        )
        self.assertEqual(find["env"]["PLATFORM_SOURCE"], "${{ needs.record.outputs.platform_source }}")
        self.assertEqual(
            find["env"]["PYTHONPATH"], "tools/cloud-release:tools/bazel/ci:tools/vps-bootstrap/host-bundle"
        )
        self.assertNotIn("secrets.", str(find))
        self.assertEqual(
            (bazel["if"], bazel["uses"]), ("steps.input.outputs.found == 'true'", "./.github/actions/setup-bazel")
        )
        self.assertEqual((store["id"], store["if"]), ("store", "steps.input.outputs.found == 'true'"))
        self.assertTrue(store["run"].startswith("bazel run //tools/vps-release:host_converge_cli -- store "))
        # The images this run's VPS release asked the daemon for, as the record pinned them.
        self.assertEqual(store["env"]["NEWSLETTER_IMAGE"], "${{ needs.record.outputs.newsletter_image }}")
        self.assertEqual(store["env"]["PLATFORM_IMAGE"], "${{ needs.record.outputs.platform_image }}")
        self.assertEqual((lock["id"], lock["if"], lock["run"]), ("lock", "steps.store.outputs.stored == 'true'", LOCK))
        self.assertNotIn("secrets.", str(lock))
        self.assertEqual(start["if"], "steps.lock.outputs.free == 'true'")
        self.assertEqual(
            start["run"],
            'bazel run //tools/vps-release:host_converge_cli -- start --etag "$HOST_ETAG" --deadline "$HOST_DEADLINE"',
        )
        self.assertEqual(start["env"]["HOST_ETAG"], "${{ steps.store.outputs.etag }}")
        for step in (store, lock, start):
            self.assertEqual(step["env"]["HOST_DEADLINE"], "${{ steps.clock.outputs.deadline }}")
        for step in steps:
            self.assertNotIn("${{", step.get("run", ""))

    def test_the_private_lane_starts_after_it(self):
        # Deploy starts the lane only after its own host converge, so the lane's admit does not defer behind it.
        self.assertIn("host-converge", self.jobs["private-deploy"]["needs"])
        self.assertIn("!cancelled()", self.jobs["private-deploy"]["if"])


class ConvergeOnlyDispatch(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.text = DISPATCH.read_text()
        cls.workflow = workflow_data(DISPATCH)
        [(cls.name, cls.job)] = cls.workflow["jobs"].items()

    def test_only_a_dispatch_on_main_runs_it_while_vps_releases_are_on(self):
        self.assertEqual(self.workflow["on"], {"workflow_dispatch": ""})
        self.assertEqual(self.workflow["permissions"], {})
        self.assertEqual(self.job["if"], "github.ref == 'refs/heads/main' && vars.VPS_DEPLOY_ENABLED == 'true'")
        self.assertEqual(DISPATCH.name, private_lane.HOST_WORKFLOW)
        self.assertEqual(self.job["name"], private_lane.HOST_JOB)

    def test_it_holds_vps_production_with_the_release_credentials_and_signs_nothing(self):
        self.assertEqual(self.job["concurrency"], {"group": "vps-production", "cancel-in-progress": "false"})
        self.assertEqual(self.job["environment"], {"name": "production", "deployment": "false"})
        self.assertEqual(self.job["timeout-minutes"], "60")
        self.assertEqual(commented_permissions(self.text, self.name), {"contents": "read", "actions": "read"})
        self.assertEqual(self.job["permissions"], {"contents": "read", "actions": "read"})
        self.assertEqual(secrets(self.job), SECRETS)
        for word in ("id-token", "artifact", "host_input", " store ", "--etag", "host_intent"):
            self.assertNotIn(word, str(self.job))

    def test_it_waits_for_the_lock_and_restarts_the_stored_intent(self):
        steps = self.job["steps"]
        self.assertEqual(steps[0], {"uses": CHECKOUT, "with": {"persist-credentials": "false"}})
        clock, lock, bazel, start = steps[1:]
        self.assertEqual((clock["id"], clock["run"]), ("clock", CLOCK))
        self.assertEqual((lock["id"], lock["run"]), ("lock", LOCK))
        self.assertEqual(lock["env"]["HOST_DEADLINE"], "${{ steps.clock.outputs.deadline }}")
        self.assertEqual(
            (bazel["if"], bazel["uses"]), ("steps.lock.outputs.free == 'true'", "./.github/actions/setup-bazel")
        )
        self.assertEqual(start["if"], "steps.lock.outputs.free == 'true'")
        self.assertEqual(
            start["run"], 'bazel run //tools/vps-release:host_converge_cli -- start --deadline "$HOST_DEADLINE"'
        )
        for step in steps:
            self.assertNotIn("${{", step.get("run", ""))


class Budget(unittest.TestCase):
    def test_the_steps_share_one_deadline_inside_the_job_s_timeout(self):
        # 55 minutes of steps in a 60-minute job: checkout and Bazel's setup fit in the rest.
        self.assertLessEqual(DEADLINE_SECONDS + 300, 60 * 60)
        # The lock wait leaves an attempt the time host_converge.py needs to start one.
        reserve = constant(CONVERGE, "START_RESERVE_SECONDS")
        self.assertEqual(private_lane.HOST_START_RESERVE_SECONDS, reserve)
        self.assertLessEqual(private_lane.HOST_LOCK_SECONDS + reserve, DEADLINE_SECONDS)
        self.assertEqual(constant(CONVERGE, "BACKOFF"), (30, 60, 120, 240))
        self.assertEqual(private_lane.HOST_LOCK_PAUSES, (30, 60, 120, 240))
        self.assertEqual(constant(CONVERGE, "POLL_SECONDS"), 10)

    def test_ci_stays_the_only_caller_of_the_signing_workflow(self):
        callers = [
            path.name
            for path in sorted((REPO / ".github/workflows").glob("*.yml"))
            if "uses: ./.github/workflows/vps-host.yml" in path.read_text()
        ]
        self.assertEqual(callers, ["ci.yml"])


if __name__ == "__main__":
    unittest.main()
