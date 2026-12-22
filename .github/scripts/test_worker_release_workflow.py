"""Check the actual caller and reusable workflow independently of effective_ci()."""

import json
import posixpath
import re
import subprocess
import sys
import unittest
from pathlib import Path

from build_text import build_text
from workflow_sources import jobs, release_jobs, workflow_data

ROOT = Path(__file__).absolute().parents[2]
sys.path.insert(0, str(ROOT / "tools" / "service-catalog"))
import ci_jobs  # noqa: E402
from catalog import load_catalog  # noqa: E402

# The Worker release units: the catalog's, without the assets-only website and its own release workflow.
CATALOG = load_catalog(ROOT)
APPS = tuple(sorted({worker["release"] for worker in CATALOG.workers} - {"website"}))
REQUIRED = "steps.preflight.outputs.required == 'true'"


def steps(block):
    parts = re.split(r"^      - ", block.split("    steps:\n", 1)[1], flags=re.MULTILINE)
    return ["      - " + part for part in parts[1:]]


def field(step, name):
    match = re.search(r"^        " + re.escape(name) + r": (.+)$", step, flags=re.MULTILINE)
    return match.group(1) if match else None


class WorkerReleaseWorkflow(unittest.TestCase):
    def test_home_catalogue_uses_the_selected_source_including_repairs_and_is_removed(self):
        recipe = self.release_data["jobs"]["release"]["steps"]
        generate = next(step for step in recipe if step.get("uses") == "./.github/actions/private-catalog")
        preflight = next(step for step in recipe if step.get("id") == "preflight")
        release = next(step for step in recipe if step.get("uses") == "./.github/actions/release-dashboard")
        cleanup = next(step for step in recipe if step.get("name") == "Remove the generated private registration")
        self.assertEqual(generate["if"], "inputs.app == 'dashboard' && " + REQUIRED)
        self.assertEqual(generate["id"], "private_catalog")
        self.assertEqual(
            generate["with"],
            {
                "source-root": ".release-source",
                "generator-root": ".release-source",
                "private-ssh-key": "${{ secrets.TODOFY_PRIVATE_SSH_KEY }}",
                "output-file": "${{ runner.temp }}/private-catalog.json",
                "ops-policy-file": "${{ runner.temp }}/ops-policy.json",
                # A release reads the newest released private source at the source prepare selected (inputs.source_sha
                # is empty for reconcile's repairs); a repair restores its receipt's private commit, else that source's
                # gitlink.
                "source": "${{ inputs.repair && 'gitlink' || 'released' }}",
                "github-token": "${{ github.token }}",
                "source-sha": "${{ steps.source.outputs.source_sha }}",
                "revision": "${{ steps.source.outputs.private_sha }}",
            },
        )
        self.assertLess(recipe.index(preflight), recipe.index(generate))
        self.assertLess(recipe.index(generate), recipe.index(release))
        self.assertEqual(release["with"]["private-catalog-file"], "${{ runner.temp }}/private-catalog.json")
        self.assertEqual(release["with"]["ops-policy-file"], "${{ runner.temp }}/ops-policy.json")
        self.assertEqual(cleanup["if"], "always() && inputs.app == 'dashboard'")
        self.assertEqual(cleanup["run"], 'rm -f "$RUNNER_TEMP/private-catalog.json" "$RUNNER_TEMP/ops-policy.json"')
        self.assertNotIn("secrets.PRIVATE_CATALOG", self.release_text)
        self.assertNotIn("secrets.OPS_POLICY", self.release_text)
        for app in APPS:
            block = self.releases[app + "-deploy"]
            for name in ("Read the selected private revision", "Remove the generated private registration"):
                self.assertEqual(name in block, app == "dashboard")

    def test_home_catalogue_generator_is_the_checkout_home_was_built_from(self):
        """Home validates and serves the catalogue with the parser in the archive built from .release-source, so the
        catalogue's generator is that checkout's too, never the triggering commit's: a newer generator adds fields an
        older Home refuses with PRIVATE_CATALOG_INVALID (a private lane deploying an older source, 2026-12-15)."""
        recipe = self.release_data["jobs"]["release"]["steps"]
        generate = next(step for step in recipe if step.get("id") == "private_catalog")
        self.assertEqual(generate["with"]["generator-root"], ".release-source")
        self.assertEqual(generate["with"]["source-root"], ".release-source")
        source = next(step for step in recipe if step.get("with", {}).get("path") == ".release-source")
        self.assertEqual(source["with"]["ref"], "${{ steps.source.outputs.source_sha }}")
        self.assertLess(recipe.index(source), recipe.index(generate))
        # The action's one generate step runs generator-root's private_catalog.py, never the one beside the action.
        action = workflow_data(ROOT / ".github/actions/private-catalog/action.yml")["runs"]["steps"]
        writers = [step for step in action if re.search(r"private_catalog\.py\"? generate", step.get("run", ""))]
        self.assertEqual(len(writers), 1)
        self.assertEqual(writers[0]["env"]["PRIVATE_CATALOG_GENERATOR"], "${{ inputs.generator-root }}")
        self.assertTrue(
            writers[0]["run"].startswith(
                'python3 "$PRIVATE_CATALOG_GENERATOR/.github/scripts/private_catalog.py" generate '
            )
        )
        # Home's own parser checks the catalogue from that same checkout before the deploy.
        dashboard = workflow_data(ROOT / ".github/actions/release-dashboard/action.yml")
        validate = next(
            step for step in dashboard["runs"]["steps"] if "tools/private-catalog.mjs" in step.get("run", "")
        )
        self.assertEqual(validate["working-directory"], ".release-source/dashboard/worker")

    def test_home_receipt_records_the_private_commit_its_registration_came_from(self):
        recipe = self.release_data["jobs"]["release"]["steps"]
        record = next(step for step in recipe if "control.py record " in step.get("run", ""))
        self.assertEqual(record["env"]["RELEASE_PRIVATE_SOURCE"], "${{ steps.private_catalog.outputs.revision }}")
        generate = next(step for step in recipe if step.get("id") == "private_catalog")
        self.assertLess(recipe.index(generate), recipe.index(record))
        # The receipt-only job reads the commit from the saved receipt, not from a step.
        self.assertNotIn("RELEASE_PRIVATE_SOURCE", str(self.release_data["jobs"]["record"]))

    def test_only_an_explicit_caller_requires_a_green_ci_run_at_the_source(self):
        """The private lane and the Deploy workflow (not CI, which is that run, nor reconcile) ask prepare, under the
        release lock, for the newest completed CI run at the source to have succeeded."""
        option = self.release_data["on"]["workflow_call"]["inputs"]["require_ci_success"]
        self.assertEqual(option, {"type": "boolean", "default": "false"})
        source = next(step for step in self.release_data["jobs"]["release"]["steps"] if step.get("id") == "source")
        self.assertEqual(source["env"]["RELEASE_REQUIRE_CI_SUCCESS"], "${{ inputs.require_ci_success }}")
        self.assertIn(
            'if [ "$RELEASE_REQUIRE_CI_SUCCESS" = true ]; then args+=(--require-ci-success); fi\n', source["run"]
        )
        self.assertNotIn("require", str(self.release_data["jobs"]["record"]))
        for workflow in (ROOT / ".github/workflows").glob("*.yml"):
            if workflow.name in ("worker-release.yml", "private-deploy.yml", "deploy.yml"):
                continue
            with self.subTest(workflow=workflow.name):
                self.assertNotIn("require_ci_success", workflow.read_text())
        # The lane's Home deploy is the one caller, and it always asks.
        lane = workflow_data(ROOT / ".github/workflows/private-deploy.yml")
        callers = {
            name: job["with"] for name, job in lane["jobs"].items() if "require_ci_success" in job.get("with", {})
        }
        self.assertEqual(callers, {"home-deploy": {**callers.get("home-deploy", {}), "require_ci_success": "true"}})
        self.assertEqual((ROOT / ".github/workflows/private-deploy.yml").read_text().count("require_ci_success"), 1)
        # Every Deploy release through the recipe asks too, and moves only forward (the website and the VPS units
        # have no Worker archive; the cluster operations call the private publisher).
        deploy = workflow_data(ROOT / ".github/workflows/deploy.yml")["jobs"]
        releases = {
            name: job["with"]
            for name, job in deploy.items()
            if job.get("uses") == "./.github/workflows/worker-release.yml"
        }
        self.assertEqual(
            set(releases), {unit + "-deploy" for unit in ci_jobs.controlled_units(CATALOG) if unit != ci_jobs.WEBSITE}
        )
        for name, inputs in releases.items():
            with self.subTest(job=name):
                self.assertEqual((inputs["require_ci_success"], inputs["forward_only"]), ("true", "true"))

    def run_prepare(self, arguments, **patches):
        """control.main prepare in this interpreter, with the receipt readers replaced: (exit code, GITHUB_OUTPUT,
        GITHUB_ENV)."""
        program = """
import json
import os
import sys
import tempfile
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0, "tools/cloud-release")
import control

class Github:
    def call(self, path, **options):
        assert options.get("method", "GET") == "GET" and path == "/repos/example/cloud/git/ref/heads/main"
        return {"object": {"sha": "a" * 40}}

patches, arguments = json.loads(sys.argv[1]), json.loads(sys.argv[2])
with tempfile.TemporaryDirectory() as directory:
    output, environment = Path(directory) / "output", Path(directory) / "environment"
    inputs = {"GITHUB_REPOSITORY": "example/cloud", "GITHUB_REF": "refs/heads/main",
              "GITHUB_SHA": "a" * 40, "GITHUB_OUTPUT": str(output), "GITHUB_ENV": str(environment)}
    with patch.dict(os.environ, inputs), patch.object(control, "Api", return_value=Github()), \\
         patch.object(control, "last_good", return_value=patches.get("last_good")), \\
         patch.object(control, "receipt", return_value=patches.get("receipt")), \\
         patch.object(control, "_checked_receipt_source"), \\
         patch.object(sys, "argv", ["control.py", "prepare", *arguments]):
        code = control.main()
    print(json.dumps([code, output.read_text() if output.exists() else "",
                      environment.read_text() if environment.exists() else ""]))
"""
        result = subprocess.run(
            [sys.executable, "-c", program, json.dumps(patches), json.dumps(arguments)],
            cwd=ROOT,
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout.splitlines()[-1])

    def test_a_home_repair_without_a_source_restores_its_receipts_private_commit(self):
        """Reconcile's repairs pass no source_sha: prepare selects the last verified receipt and outputs the private
        commit it recorded, or nothing for a receipt from before that record, so the action reads that source's
        gitlink."""
        saved = {"sha": "b" * 40, "payload": {"format": "personal-cloud-release-v1", "private_sha": "c" * 40}}
        self.assertEqual(
            self.run_prepare(["--app", "dashboard", "--repair"], last_good=saved),
            [0, f"source_sha={'b' * 40}\nprivate_sha={'c' * 40}\n", f"BUILD_SOURCE_SHA={'b' * 40}\n"],
        )
        for payload in (
            {"format": "personal-cloud-release-v1"},
            {"format": "personal-cloud-release-v1", "private_sha": "C" * 40},
        ):
            with self.subTest(payload=payload):
                self.assertEqual(
                    self.run_prepare(
                        ["--app", "dashboard", "--repair"], last_good={"sha": "b" * 40, "payload": payload}
                    ),
                    [0, f"source_sha={'b' * 40}\nprivate_sha=\n", f"BUILD_SOURCE_SHA={'b' * 40}\n"],
                )
        # A normal Home release names no private commit: the action reads the newest released source.
        self.assertEqual(
            self.run_prepare(["--app", "dashboard", "--source-sha", "a" * 40]),
            [0, f"source_sha={'a' * 40}\nprivate_sha=\n", f"BUILD_SOURCE_SHA={'a' * 40}\n"],
        )
        # Other apps keep their single output, even when a receipt happens to carry the field.
        self.assertEqual(
            self.run_prepare(["--app", "watch", "--repair"], last_good=saved),
            [0, f"source_sha={'b' * 40}\n", f"BUILD_SOURCE_SHA={'b' * 40}\n"],
        )

    def test_a_home_receipt_completion_outputs_the_saved_private_commit(self):
        arguments = ["--record-only", "--app", "dashboard", "--deployment-id", "1", "--expected-main-sha", "a" * 40]
        for payload, private in (({"private_sha": "c" * 40}, "c" * 40), ({}, "")):
            saved = {
                "id": 1,
                "sha": "b" * 40,
                "task": "deploy:dashboard",
                "environment": "production",
                "payload": {"format": "personal-cloud-release-v1", **payload},
            }
            with self.subTest(private=private):
                code, output, _ = self.run_prepare(arguments, receipt=saved)
                self.assertEqual((code, output), (0, f"source_sha={'b' * 40}\nprivate_sha={private}\n"))

    def test_record_only_is_a_separate_protected_job_with_no_application_actions(self):
        release = self.release_data["jobs"]["release"]
        record = self.release_data["jobs"]["record"]
        self.assertEqual(release["if"], "github.ref == 'refs/heads/main' && !inputs.record_only")
        self.assertEqual(record["if"], "github.ref == 'refs/heads/main' && inputs.record_only")
        self.assertEqual(record["environment"], "production")
        self.assertEqual(record["permissions"], {"contents": "read", "actions": "read", "deployments": "write"})
        self.assertEqual(record["permissions"], self.release_data["permissions"])
        self.assertEqual(record["concurrency"], release["concurrency"])
        actions = [step["uses"].split("@")[0] for step in record["steps"] if "uses" in step]
        self.assertEqual(actions, ["actions/checkout", "actions/checkout"])
        programs = [step["run"] for step in record["steps"] if "run" in step]
        self.assertEqual(len(programs), 2)
        self.assertIn("control.py prepare --record-only", programs[0])
        self.assertIn("control.py record --record-only", programs[1])
        for program in programs:
            self.assertIn('--deployment-id "$RELEASE_DEPLOYMENT_ID"', program)
            self.assertIn('--expected-main-sha "$RELEASE_EXPECTED_MAIN"', program)
            for forbidden in ("wrangler", "bazel ", "artifact.py", "migrations", "deploy-vars", "curl "):
                self.assertNotIn(forbidden, program)

    @classmethod
    def setUpClass(cls):
        cls.caller_text = (ROOT / ".github/workflows/ci.yml").read_text()
        cls.release_text = (ROOT / ".github/workflows/worker-release.yml").read_text()
        cls.callers = jobs(cls.caller_text)
        cls.releases = release_jobs()
        # CI's release jobs and the Deploy workflow's: each unit has one, in one of them.
        cls.deploy_data = workflow_data(ROOT / ".github/workflows/deploy.yml")["jobs"]
        cls.caller_data = workflow_data(ROOT / ".github/workflows/ci.yml")["jobs"] | cls.deploy_data
        cls.release_data = workflow_data(ROOT / ".github/workflows/worker-release.yml")

    def test_each_app_calls_the_recipe_with_the_checked_sha_and_explicit_gate(self):
        calls = {
            name
            for name, job in self.caller_data.items()
            if job.get("uses") == "./.github/workflows/worker-release.yml"
            and job["with"].get("check_only", "false") == "false"
        }
        self.assertEqual(calls, {app + "-deploy" for app in APPS})
        self.assertEqual(set(self.releases), calls)
        for app in APPS:
            with self.subTest(app=app):
                caller = self.caller_data[app + "-deploy"]
                self.assertIn("github.ref == 'refs/heads/main'", caller["if"])
                self.assertIn("!cancelled()", caller["if"])
                self.assertEqual(caller["with"]["app"], app)
                # Deploy releases the commit and archive its record names, forward only, after a green CI there.
                key = app.replace("-", "_")
                self.assertIn(app + "-deploy", self.deploy_data)
                self.assertIn("needs.record.result == 'success'", caller["if"])
                self.assertIn(f"needs.record.outputs.{key}_deploy == 'true'", caller["if"])
                self.assertEqual(caller["needs"][0], "record")
                self.assertEqual(caller["with"]["source_sha"], f"${{{{ needs.record.outputs.{key}_source }}}}")
                self.assertEqual(caller["with"]["artifact_run_id"], f"${{{{ needs.record.outputs.{key}_run }}}}")
                self.assertIn(caller["with"]["forward_only"], (True, "true"))
                self.assertIn(caller["with"]["require_ci_success"], (True, "true"))
                # Only its unit's secrets, each under its own name (ci_jobs.release_secrets), never `inherit`.
                self.assertEqual(
                    caller["secrets"],
                    {name: f"${{{{ secrets.{name} }}}}" for name in ci_jobs.release_secrets(CATALOG, app)},
                )

    def test_the_shared_recipe_check_runs_only_the_check_only_preflight_of_the_listed_users(self):
        """A changed shared recipe really releases only its canary; releases.py lists every other user that is not
        releasing, and one matrix job runs the same recipe check_only for each after the gate. check_only stops at the
        read-only preflight (test_check_only_forwards_to_preflight_and_guards_every_following_write), so the check
        downloads no archive and deploys or records nothing."""
        checks = {
            name
            for name, job in self.caller_data.items()
            if job.get("uses") == "./.github/workflows/worker-release.yml"
            and job["with"].get("check_only", "false") != "false"
        }
        self.assertEqual(checks, {"worker-recipe-check"})
        check = self.caller_data["worker-recipe-check"]
        self.assertEqual(check["name"], "Recipe check (${{ matrix.app }})")
        self.assertEqual(check["needs"], ["changes", "gate"])
        self.assertEqual(
            check["if"],
            "${{ !cancelled() && needs.changes.result == 'success' && needs.gate.result == 'success'"
            " && github.ref == 'refs/heads/main' && needs.changes.outputs.recipe_check == 'true' }}",
        )
        self.assertEqual(
            check["strategy"],
            {
                "fail-fast": "false",
                "matrix": "${{ fromJSON(needs.changes.outputs.recipe_check_matrix) }}",
            },
        )
        self.assertEqual(
            check["with"],
            {
                "app": "${{ matrix.app }}",
                "check_only": "true",
                "source_sha": "${{ github.sha }}",
                "artifact_run_id": "${{ needs.changes.outputs.artifact_run_id || github.run_id }}",
            },
        )
        self.assertEqual(check["secrets"], "inherit")
        self.assertNotIn("environment", check)
        outputs = self.caller_data["changes"]["outputs"]
        self.assertEqual(outputs["recipe_check"], "${{ steps.releases.outputs.recipe_check }}")
        self.assertEqual(outputs["recipe_check_matrix"], "${{ steps.releases.outputs.recipe_check_matrix }}")
        # A check-only call is not a release: preflight answers required=false, and every step that downloads,
        # stages, deploys or records needs required == 'true'.
        recipe = self.release_data["jobs"]["release"]["steps"]
        preflight = next(step for step in recipe if step.get("id") == "preflight")
        self.assertIn("--check-only", preflight["run"])
        for step in recipe[recipe.index(preflight) + 1 :]:
            if step.get("uses", "").startswith(("./.github/actions/release-", "actions/download-artifact@")) or (
                "control.py record" in step.get("run", "") or "artifact.py" in step.get("run", "")
            ):
                with self.subTest(step=step.get("name") or step.get("uses")):
                    self.assertIn(REQUIRED, step["if"])

    def test_worker_archives_travel_under_their_source_tree_and_others_under_the_sha(self):
        recipe = self.release_data["jobs"]["release"]["steps"]
        checkout = next(step for step in recipe if step.get("with", {}).get("path") == ".release-source")
        tree = next(step for step in recipe if step.get("id") == "tree")
        preflight = next(step for step in recipe if step.get("id") == "preflight")
        # Read for every operation (check-only and repair too), from the checkout the release selected.
        self.assertEqual(recipe.index(tree), recipe.index(checkout) + 1)
        self.assertLess(recipe.index(tree), recipe.index(preflight))
        self.assertNotIn("if", tree)
        self.assertEqual(
            tree["run"].splitlines(),
            [
                "tree=$(git -C .release-source rev-parse 'HEAD^{tree}')",
                'printf \'tree=%s\\n\' "$tree" >> "$GITHUB_OUTPUT"',
                # Tasks' wrapper injects it as BUILD_TREE (tasks/deploy/deploy-vars.mjs).
                'printf \'BUILD_SOURCE_TREE=%s\\n\' "$tree" >> "$GITHUB_ENV"',
            ],
        )
        download = next(step for step in recipe if step.get("uses", "").startswith("actions/download-artifact@"))
        self.assertEqual(download["with"]["name"], "worker-${{ inputs.app }}-${{ steps.tree.outputs.tree }}")
        self.assertEqual(download["with"]["run-id"], "${{ inputs.artifact_run_id || github.run_id }}")
        # A repair rebuilds with the selected source's own artifact.py, which writes that source's manifest;
        # staging then checks the manifest against the same checkout.
        rebuild = next(step for step in recipe if step.get("name") == "Rebuild the recorded source for a repair")
        self.assertEqual(rebuild["working-directory"], ".release-source")
        self.assertIn("python3 tools/cloud-release/artifact.py build", rebuild["run"])
        stage = next(step for step in recipe if step.get("name") == "Verify and stage the exact compiled release")
        self.assertIn("--source-root .release-source", stage["run"])
        uploads = {
            step["with"]["name"]: step.get("if")
            for job in ("artifacts",)
            for step in self.caller_data[job]["steps"]
            if step.get("uses", "").startswith("actions/upload-artifact@")
        }
        self.assertEqual(
            uploads,
            {
                # One job builds every selected Worker's archive; each one it built has its own upload.
                **{
                    f"worker-{app}-${{{{ needs.changes.outputs.tree }}}}": (
                        f"matrix.kind == 'worker' && contains(matrix.apps, '{app}')"
                    )
                    for app in APPS
                },
                # The extension embeds the commit (its version name is the short SHA), so it keeps the SHA name.
                "recall-extensions-${{ github.sha }}": "matrix.kind == 'extension'",
            },
        )
        paths = {
            step["with"]["name"]: step["with"]["path"]
            for step in self.caller_data["artifacts"]["steps"]
            if step.get("if", "").startswith("matrix.kind == 'worker' && contains(")
        }
        self.assertEqual(
            paths,
            {
                f"worker-{app}-${{{{ needs.changes.outputs.tree }}}}": f"${{{{ runner.temp }}}}/worker-artifacts/{app}"
                for app in APPS
            },
        )
        image = (ROOT / ".github/actions/publish-image/action.yml").read_text()
        self.assertIn("-image-${{ github.sha }}", image)

    def test_the_environment_url_names_every_release_that_reports_one(self):
        # A release whose composite reports a url but is missing here records no environment URL (Tasks' did not).
        recipe = self.release_data["jobs"]["release"]
        named = set(re.findall(r"steps\.([a-z_]+)\.outputs\.url", recipe["environment"]["url"]))
        reporting = {
            step["id"]
            for step in recipe["steps"]
            if step.get("uses", "").startswith("./.github/actions/release-")
            and "url" in workflow_data(ROOT / step["uses"] / "action.yml").get("outputs", {})
        }
        self.assertEqual(named, reporting)

    def test_write_permission_is_granted_by_the_real_caller_and_recipe(self):
        permissions = {"contents": "read", "actions": "read", "deployments": "write"}
        self.assertEqual(self.release_data["permissions"], permissions)
        for job in [app + "-deploy" for app in APPS] + ["worker-recipe-check"]:
            with self.subTest(job=job):
                self.assertEqual(self.caller_data[job]["permissions"], permissions)

    def test_router_connections_gate_runs_after_publish_even_when_upload_is_not_required(self):
        recipe = self.release_data["jobs"]["release"]["steps"]
        gate = next(step for step in recipe if "check_connections.py" in step.get("run", ""))
        upload = next(step for step in recipe if step.get("uses") == "./.github/actions/release-model-router")
        record = next(step for step in recipe if "control.py record " in step.get("run", ""))
        # A superseded selection (reconcile's comparison that main moved past) runs no check at all.
        self.assertEqual(gate["if"], "inputs.app == 'model-router' && steps.source.outputs.superseded != 'true'")
        self.assertEqual(gate["working-directory"], ".release-source")
        self.assertEqual(gate["env"], {"CLOUDFLARE_API_TOKEN": "${{ secrets.CF_DEPLOY_TOKEN }}"})
        self.assertLess(recipe.index(upload), recipe.index(gate))
        self.assertLess(recipe.index(gate), recipe.index(record))

    def test_placeholders_stand_in_before_any_upload_of_a_normal_release(self):
        # A fresh account has no bound Worker yet; a repair redeploys a Worker whose bound Workers exist.
        recipe = self.release_data["jobs"]["release"]["steps"]
        step = next(step for step in recipe if "control.py placeholders " in step.get("run", ""))
        self.assertEqual(step["if"], "steps.preflight.outputs.required == 'true' && !inputs.repair")
        self.assertEqual(step["env"]["CLOUDFLARE_API_TOKEN"], "${{ secrets.CF_DEPLOY_TOKEN }}")
        self.assertEqual(set(step["env"]), {"GH_TOKEN", "CLOUDFLARE_API_TOKEN", "RELEASE_APP", "RELEASE_SOURCE"})
        self.assertIn("--source-root .release-source", step["run"])
        stage = next(step for step in recipe if "artifact.py stage " in step.get("run", ""))
        uploads = [
            index for index, item in enumerate(recipe) if item.get("uses", "").startswith("./.github/actions/release-")
        ]
        self.assertLess(recipe.index(stage), recipe.index(step))
        self.assertLess(recipe.index(step), min(uploads))

    def test_releases_hold_only_the_deploy_token_and_the_broad_token_stays_with_infrastructure(self):
        # A secret a job references reaches its runner, so a release job must not name the broad token
        # even as a fallback: only CF_DEPLOY_TOKEN (Workers, D1, R2 read, routes) reaches Worker and website releases.
        workflows = ROOT / ".github/workflows"
        for path in [
            workflows / "worker-release.yml",
            workflows / "website-release.yml",
            *sorted((ROOT / ".github/actions").glob("release-*/action.yml")),
        ]:
            with self.subTest(path=path.relative_to(ROOT).as_posix()):
                text = path.read_text()
                self.assertNotRegex(text, r"secrets\.CF_API_TOKEN\b")
                self.assertNotIn("toJSON(secrets)", text)
        # The deploy token reaches the recipe's own steps as CLOUDFLARE_API_TOKEN and a unit's release action as its
        # cf-api-token input (one per generated release step that declares it), and nowhere else.
        uses = [line.strip() for line in self.release_text.splitlines() if "secrets.CF_DEPLOY_TOKEN }}" in line]
        self.assertEqual(
            set(uses),
            {"CLOUDFLARE_API_TOKEN: ${{ secrets.CF_DEPLOY_TOKEN }}", "cf-api-token: ${{ secrets.CF_DEPLOY_TOKEN }}"},
        )
        # The source preflight, the stand-ins, the Router connections gate, the record and the rollback.
        self.assertEqual(uses.count("CLOUDFLARE_API_TOKEN: ${{ secrets.CF_DEPLOY_TOKEN }}"), 5 + 1)
        reconcile = workflow_data(workflows / "personal-cloud-reconcile.yml")["jobs"]
        holders = sorted(
            name for name, job in reconcile.items() if "secrets.CF_API_TOKEN }}" in str(job.get("steps", ""))
        )
        self.assertEqual(holders, ["infra"])
        inventory = next(step for step in reconcile["inventory"]["steps"] if "inventory.py" in step.get("run", ""))
        self.assertEqual(inventory["env"], {"CLOUDFLARE_API_TOKEN": "${{ secrets.CF_DEPLOY_TOKEN }}"})

    def test_source_selection_is_inside_the_app_lock_and_production_environment(self):
        for app in APPS:
            with self.subTest(app=app):
                block = self.releases[app + "-deploy"]
                self.assertIn("github.ref == 'refs/heads/main'", block)
                self.assertRegex(block, r"(?m)^    environment:\n      name: production\n")
                self.assertIn("      group: " + app + "-production\n", block)
                self.assertIn("      cancel-in-progress: false\n", block)
                source = next(step for step in steps(block) if field(step, "id") == "source")
                self.assertIn("RELEASE_SOURCE: ${{ inputs.source_sha }}", source)
                self.assertIn("RELEASE_REPAIR: ${{ inputs.repair }}", source)
                self.assertIn("RELEASE_EXPECTED_MAIN: ${{ inputs.expected_main_sha }}", source)
                self.assertIn('--expected-main-sha "$RELEASE_EXPECTED_MAIN"', source)
                self.assertIn('control.py prepare --app "$RELEASE_APP" --source-sha "$RELEASE_SOURCE"', source)

    def test_builds_and_probes_use_the_selected_checkout(self):
        for app in APPS:
            with self.subTest(app=app):
                block = self.releases[app + "-deploy"]
                recipe = steps(block)
                checkout = next(step for step in recipe if "path: .release-source" in step)
                self.assertIn("ref: ${{ steps.source.outputs.source_sha }}", checkout)
                self.assertIn("persist-credentials: false", checkout)
                self.assertRegex(block, r"(?m)^        working-directory: \.release-source/[^\n]+$")
                preflight = next(step for step in recipe if field(step, "id") == "preflight")
                self.assertIn("RELEASE_SOURCE: ${{ steps.source.outputs.source_sha }}", preflight)
                self.assertIn("--source-root .release-source", preflight)
                self.assertLess(recipe.index(checkout), recipe.index(preflight))
                if app == "todofy":
                    self.assertIn('"$BUILD_SOURCE_SHA"', block)
                elif app == "website-relay":
                    # The relay's wrapper injects the core's BUILD_SHA row, which reads the repair's BUILD_SOURCE_SHA.
                    self.assertIn("injected: [BUILD_SHA]", (ROOT / "website/relay/deploy/deploy-vars.mjs").read_text())
                    self.assertIn("BUILD_SOURCE_SHA", (ROOT / "tools/cloud-config/worker-deploy.mjs").read_text())
                elif app == "dashboard":
                    self.assertIn('.release-source/tools/deploy-probes/access.sh"', block)
                else:
                    self.assertIn('.release-source/tools/deploy-probes/production.sh"', block)

    def test_static_asset_deploys_repeat_only_an_unopened_upload_session(self):
        """wrangler never retries opening the asset upload session; tools/cloud-release/assets-session-retry.sh
        repeats a deploy that failed there, and only a deploy of a Worker with static assets opens one."""
        helper = 'bash "$GITHUB_WORKSPACE/tools/cloud-release/assets-session-retry.sh" '
        wrapped = 0
        for app in APPS:
            for step in steps(self.releases[app + "-deploy"]):
                directory = field(step, "working-directory")
                for line in step.replace("\\\n", " ").splitlines():
                    deploy = re.search(r"(?<![\w-])wrangler deploy\b.*--config[ =](\S+)", line)
                    if not deploy or "--dry-run" in line:
                        continue
                    config = ROOT / directory.removeprefix(".release-source/") / deploy.group(1)
                    assets = bool(re.search(r"(?m)^\[assets\]", config.read_text()))
                    with self.subTest(app=app, config=deploy.group(1)):
                        self.assertEqual(line.strip().startswith(helper), assets)
                    wrapped += assets
        self.assertGreaterEqual(wrapped, 11)

    def test_every_worker_deploy_is_noted_first_and_rolled_back_after_a_failed_check(self):
        """Each Worker a release deploys is first noted in the release's ledger file with the version it serves, from
        the same directory and config the deploy uses; a note after a D1 migration says whether one was applied (the
        rollback leaves that Worker on its new version), and the job's last provider step rolls the ledger back only
        when an earlier step failed (tools/cloud-release/worker_rollback.py)."""
        note = re.compile(
            r'python3 "\$GITHUB_WORKSPACE/tools/cloud-release/worker_rollback\.py" note '
            r'--ledger "\$RUNNER_TEMP/released-workers\.tsv" --worker (\S+) --directory (\S+) --config (\S+) '
            r"--migrated (\S+)$"
        )
        deployed = 0
        for app in APPS:
            recipe = steps(self.releases[app + "-deploy"])
            noted: set[str] = set()
            applied: set[str] = set()
            for step in recipe:
                directory = (field(step, "working-directory") or ".").removeprefix(".release-source/")
                for line in step.replace("\\\n", " ").splitlines():
                    line = re.sub(r"\s+", " ", line.strip())
                    migration = re.search(r"wrangler d1 migrations apply DB --remote --config (\S+)", line)
                    if migration:
                        applied.add(posixpath.normpath(f"{directory}/{migration.group(1)}"))
                    found = note.search(line)
                    if found:
                        worker, noted_directory, config, migrated = found.groups()
                        path = posixpath.normpath(f"{directory}/{config}")
                        with self.subTest(app=app, worker=worker):
                            self.assertEqual(noted_directory, directory)
                            self.assertRegex((ROOT / path).read_text(), rf'(?m)^name = "{re.escape(worker)}"$')
                            self.assertEqual(migrated, '"$migrated"' if path in applied else "0")
                        noted.add(path)
                    deploy = re.search(r"(?<![\w-])wrangler deploy\b.*--config[ =](\S+)", line)
                    if deploy and "--dry-run" not in line:
                        with self.subTest(app=app, deploy=deploy.group(1)):
                            self.assertIn(posixpath.normpath(f"{directory}/{deploy.group(1)}"), noted)
                        deployed += 1
            rollback = [step for step in recipe if "worker_rollback.py rollback " in step]
            record = next(step for step in recipe if "control.py record " in step)
            with self.subTest(app=app):
                self.assertEqual(len(rollback), 1)
                self.assertEqual(field(rollback[0], "if"), "failure() && " + REQUIRED)
                self.assertIn('--ledger "$RUNNER_TEMP/released-workers.tsv" --root .release-source', rollback[0])
                self.assertLess(recipe.index(record), recipe.index(rollback[0]))
        self.assertGreaterEqual(deployed, len(APPS) + 1)

    def test_the_rollback_reads_every_switch_a_release_injects(self):
        """A rollback never ends a stop the owner has set: it orders each switch's values (worker_rollback.SWITCHES)
        and reads the owner's variable from the job's environment, as the deploy wrappers do."""
        sys.path.insert(0, str(ROOT / "tools/cloud-release"))
        try:
            import worker_rollback
        finally:
            sys.path.remove(str(ROOT / "tools/cloud-release"))
        workers = json.loads((ROOT / "dashboard/worker/src/drift-desired.json").read_text())["workers"]
        injected = {
            (worker["release"].upper().replace("-", "_"), binding["name"])
            for worker in CATALOG.workers
            if worker["release"] != "website"
            for binding in workers[worker["script"]]["bindings"]
            if binding.get("source") == "deploy" and binding["type"] == "plain_text"
            if binding["name"] not in {"BUILD_SHA", "BUILD_TREE"}
        }
        self.assertEqual({name for _, name in injected}, set(worker_rollback.SWITCHES))
        environment = self.release_data["jobs"]["release"]["env"]
        self.assertLessEqual({prefix + "_" + name for prefix, name in injected}, set(environment))

    def test_check_only_forwards_to_preflight_and_guards_every_following_write(self):
        for app in APPS:
            with self.subTest(app=app):
                recipe = steps(self.releases[app + "-deploy"])
                preflight = next(step for step in recipe if field(step, "id") == "preflight")
                self.assertIn("RELEASE_CHECK_ONLY: ${{ inputs.check_only }}", preflight)
                self.assertIn('if [ "$RELEASE_CHECK_ONLY" = true ]; then args+=(--check-only); fi', preflight)
                for step in recipe[recipe.index(preflight) + 1 :]:
                    # Cleanup only removes temporary local secrets; it has no provider write.
                    if re.search(r"(?m)^        run: rm -f ", step):
                        continue
                    # The rollback runs only after a failed write, and only one the release itself made.
                    if "worker_rollback.py rollback " in step:
                        self.assertEqual(field(step, "if"), "failure() && " + REQUIRED)
                        continue
                    # The Router connection gate performs one metadata GET even without an upload.
                    if "run: python3 model-router/tools/check_connections.py" in step:
                        self.assertEqual(app, "model-router")
                        # The app's concrete view drops its own `inputs.app == 'model-router' &&`.
                        self.assertEqual(field(step, "if"), "steps.source.outputs.superseded != 'true'")
                        continue
                    self.assertRegex(
                        field(step, "if") or "",
                        "^" + re.escape(REQUIRED) + r"(?: && !?inputs\.repair)?$",
                        step.splitlines()[0],
                    )

    def test_success_record_requires_successful_probes_and_uses_the_selected_sha(self):
        for app in APPS:
            with self.subTest(app=app):
                recipe = steps(self.releases[app + "-deploy"])
                records = [step for step in recipe if "control.py record " in step]
                self.assertEqual(len(records), 1)
                record = records[0]
                self.assertEqual(field(record, "if"), REQUIRED)
                self.assertIsNone(field(record, "continue-on-error"))
                self.assertIn("RELEASE_SOURCE: ${{ steps.source.outputs.source_sha }}", record)
                self.assertIn("--source-root .release-source", record)
                probes = [step for step in recipe if "curl " in step or "tools/deploy-probes/" in step]
                if app == "website-relay":
                    # This binding-only Worker has no public liveness route. record() checks provider
                    # identity/settings before persisting the successful deployment receipt.
                    self.assertFalse(probes)
                    control = (ROOT / "tools/cloud-release/control.py").read_text()
                    self.assertIn("item = verify(", control)
                    provider = (ROOT / "tools/cloud-release/cloudflare.py").read_text()
                    self.assertIn('live.get("BUILD_SHA", {}).get("text") != sha', provider)
                    self.assertIn("WORKER_CONFIGURATION_NOT_VERIFIED", provider)
                else:
                    self.assertTrue(probes)
                for probe in probes:
                    self.assertLess(recipe.index(probe), recipe.index(record))
                    self.assertIsNone(field(probe, "continue-on-error"))
                    self.assertEqual(field(probe, "if"), REQUIRED)

    def test_real_preflight_check_only_returns_false_without_any_provider_write(self):
        program = """
import json
import sys
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0, "tools/cloud-release")
import control

class ReadOnlyApi:
    def call(self, path, **kwargs):
        assert kwargs.get("method", "GET") == "GET"
        raise AssertionError("unexpected provider request")

config = {"name": "watch", "vars": {}}
desired = {"watch": {"bindings": []}}
inputs = ({"repository": "example/cloud"}, {"account_id": "a" * 32, "zone_id": "b" * 32}, [config], desired)
changes = {"changes": [{"field": "BUILD_SHA", "reason": "BUILD_IDENTITY_CHANGED"}]}
with patch.object(control, "release_inputs", return_value=inputs), \\
     patch.object(control, "verify_resources", return_value={}), \\
     patch.object(control, "observe", return_value=changes), \\
     patch.object(control, "routes_differences", return_value=[]):
    required = control.preflight(Path.cwd(), "watch", "a" * 40, False, ReadOnlyApi(), ReadOnlyApi(), check_only=True)
assert required is False
print(json.dumps({"required": required}))
"""
        result = subprocess.run([sys.executable, "-c", program], cwd=ROOT, capture_output=True, text=True, check=False)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('"required": false', result.stdout)

    def test_real_prepare_exports_the_selected_repair_sha_to_later_build_steps(self):
        program = """
import os
import sys
import tempfile
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0, "tools/cloud-release")
import control

with tempfile.TemporaryDirectory() as directory:
    output, environment = Path(directory) / "output", Path(directory) / "environment"
    inputs = {"GITHUB_REPOSITORY": "example/cloud", "GITHUB_REF": "refs/heads/main",
              "GITHUB_SHA": "a" * 40, "GITHUB_OUTPUT": str(output), "GITHUB_ENV": str(environment)}
    with patch.dict(os.environ, inputs), patch.object(control, "Api"), \\
         patch.object(control, "last_good", return_value={"sha": "b" * 40}), \\
         patch.object(sys, "argv", ["control.py", "prepare", "--app", "watch", "--repair"]):
        assert control.main() == 0
    assert output.read_text() == "source_sha=" + "b" * 40 + "\\n"
    assert environment.read_text() == "BUILD_SOURCE_SHA=" + "b" * 40 + "\\n"
    assert "a" * 40 not in environment.read_text()
"""
        result = subprocess.run([sys.executable, "-c", program], cwd=ROOT, capture_output=True, text=True, check=False)
        self.assertEqual(result.returncode, 0, result.stderr)


class ApplicationFiles(unittest.TestCase):
    """The workflows against the applications' own files, which test_bazel_ci.py's target does not stage."""

    def setUp(self):
        self.jobs = workflow_data(ROOT / ".github/workflows/ci.yml")["jobs"]

    def test_the_private_checks_guarded_path_cases_exist(self):
        workflow = (ROOT / ".github/workflows/private-check.yml").read_text()
        [cases] = re.findall(r"--cases ([^\s)]+)", workflow)
        self.assertTrue((ROOT / cases).is_file(), "the shared cases file is missing")

    def test_service_binding_predecessors_still_release_first(self):
        """Every Worker release unit's job, generated or hand-kept, waits for the units its Workers bind
        (tools/service-catalog/ci_jobs.py): a callee's new entrypoint (Storage's BackupObjects allowlist, say) is live
        before its caller releases, and Home releases after every app it binds."""
        derived = ci_jobs.predecessors(CATALOG)
        controlled = set(ci_jobs.controlled_units(CATALOG))
        deploy = workflow_data(ROOT / ".github/workflows/deploy.yml")["jobs"]
        self.assertEqual(set(derived["ui"]), set())
        self.assertEqual(set(derived["storage"]), {"ui"})
        self.assertIn("storage", derived["todofy"])
        self.assertIn("personal-mcp", derived["dashboard"])
        for unit, predecessors in derived.items():
            # A controlled unit (Deploy's) waits for the controlled units it binds; the ones CI releases finished
            # before the CI run that Deploy follows turned green.
            if unit in controlled:
                job, predecessors = deploy[f"{unit}-deploy"], [other for other in predecessors if other in controlled]
                self.assertNotIn(f"{unit}-deploy", self.jobs)
            else:
                job = self.jobs[f"{unit}-deploy"]
                self.assertFalse(set(predecessors) & controlled, unit)
            with self.subTest(unit=unit):
                self.assertLessEqual({f"{other}-deploy" for other in predecessors}, set(job["needs"]))
                self.assertIn("!cancelled()", job["if"])
                # !cancelled() alone would release after a failed predecessor.
                for other in predecessors:
                    self.assertIn(f"needs.{other}-deploy.result == 'success'", job["if"])

    def test_a_changed_shared_recipe_reaches_no_worker_before_its_preflights_pass(self):
        """releases.py selects a changed shared recipe's canary, named by its BUILD tag, and lists its other users for a
        check_only preflight. CI releases no Worker: the check is post-gate and main-only, and a failed one fails the
        run, which Deploy (desired.py, successful runs only) never folds, so the canary and every other user wait for
        all preflights without any job reading the check."""
        canaries = sorted(
            path.parent.name
            for path in ROOT.glob("*/BUILD.bazel")
            if '"recipe-canary:worker"' in build_text(path.parent.name)
        )
        self.assertEqual(canaries, ["newsletter-console"])
        check = self.jobs["worker-recipe-check"]
        self.assertEqual(check["needs"], ["changes", "gate"])
        for clause in (
            "!cancelled()",
            "needs.changes.result == 'success'",
            "needs.gate.result == 'success'",
            "github.ref == 'refs/heads/main'",
            "needs.changes.outputs.recipe_check == 'true'",
        ):
            self.assertIn(clause, check["if"])
        self.assertIn(check["with"]["check_only"], (True, "true"))
        self.assertNotIn("id-token", check["permissions"])
        releases = [
            name
            for name, job in self.jobs.items()
            if job.get("uses") == "./.github/workflows/worker-release.yml" and name != "worker-recipe-check"
        ]
        self.assertEqual(releases, [])
        deploy = workflow_data(ROOT / ".github/workflows/deploy.yml")["jobs"]
        for name, job in [*self.jobs.items(), *deploy.items()]:
            if name != "worker-recipe-check":
                with self.subTest(job=name):
                    self.assertNotIn("worker-recipe-check", str(job.get("needs", "")) + str(job.get("if", "")))
        self.assertIn("&status=success", (ROOT / "tools/deploy-state/desired.py").read_text())


if __name__ == "__main__":
    unittest.main()
