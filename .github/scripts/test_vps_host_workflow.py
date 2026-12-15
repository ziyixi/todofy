"""The VPS host workflow (vps-host.yml): only CI's call on main signs a host converge intent, only for the tar the
bundle job packed, the signing job holds no more than its OIDC token and the checkout, the read-back holds no token at
all, and until the host converge job consumes the intent (series PR 7) neither job fails the run
(contracts/host-converge-v1)."""

import ast
import json
import re
import unittest
from pathlib import Path

from workflow_sources import workflow_data

REPO = Path(__file__).absolute().parents[2]
WORKFLOW = REPO / ".github/workflows/vps-host.yml"
SIGNER = REPO / "tools/vps-bootstrap/host-bundle/host_intent.py"
VERIFIER = REPO / "tools/vps-bootstrap/host-bundle/host_verify.py"
PUBLISHER = REPO / "tools/vps-bootstrap/host-bundle/bundle_image.py"
# Room in each job's timeout for what runs besides its script: checkout, download, login, attestation.
ROOM_SECONDS = 120
POLICY = "contracts/host-converge-v1/trust-policy-production.json"
CHECKOUT = "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1"
DOWNLOAD = "actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333"
# Any job that calls this file, in whatever form `uses` names it (local or `<owner>/<repo>/...@ref`).
CALLS_VPS_HOST = re.compile(r"(^|/)\.github/workflows/vps-host\.yml(@|$)")


def commented_permissions(text: str, job: str) -> dict[str, str]:
    """A job's permissions as written, each with the comment that says what it is for."""
    block = text.split(f"\n  {job}:\n", 1)[1].split("\n    permissions:\n", 1)[1]
    found = {}
    for line in block.splitlines():
        match = re.fullmatch(r"      ([a-z-]+): ([a-z]+) # \S.*", line)
        if not match:
            break
        found[match.group(1)] = match.group(2)
    return found


class VpsHostWorkflow(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.text = WORKFLOW.read_text()
        cls.workflow = workflow_data(WORKFLOW)
        cls.jobs = cls.workflow["jobs"]
        cls.ci = workflow_data(REPO / ".github/workflows/ci.yml")

    def test_only_ci_s_main_call_runs_it(self):
        # The trust policy's workflow_ref is ci.yml and its job_workflow_ref this file, so only CI's call signs an
        # intent a host accepts. Having no trigger of its own is this PR's scope, not a rule: the design's standalone
        # dispatch (re-send the daemon's stored intent, start the first converge after an arm) needs the daemon RPCs.
        # When it is added, the intent job must not run on a dispatch of this file; CI must stay its only caller.
        self.assertEqual(set(self.workflow["on"]), {"workflow_call"})
        self.assertEqual(
            self.workflow["on"]["workflow_call"]["inputs"],
            {
                name: {"description": description, "type": "string", "required": "true"}
                for name, description in (
                    ("bundle_sha256", "The bundle tar's SHA-256 (lowercase hex) as the bundle job packed it"),
                    ("bundle_bytes", "The bundle tar's size in bytes as the bundle job packed it"),
                )
            },
        )
        self.assertEqual(self.workflow["permissions"], {"contents": "read"})
        policy = json.loads((REPO / POLICY).read_text())
        self.assertEqual(
            policy["job_workflow_ref"], policy["repository"] + "/.github/workflows/vps-host.yml@refs/heads/main"
        )
        self.assertEqual(policy["workflow_ref"], policy["repository"] + "/.github/workflows/ci.yml@refs/heads/main")
        self.assertEqual(policy["environment"], "production")
        # Every job of every workflow, reusable ones included: a remote-form call from a workflow CI calls would carry
        # the same job_workflow_ref and workflow_ref, so it would be a second signer outside this caller's gate.
        callers = [
            (path.name, name)
            for path in sorted((REPO / ".github/workflows").glob("*.y*ml"))
            for name, job in workflow_data(path)["jobs"].items()
            if CALLS_VPS_HOST.search(str(job.get("uses", "")))
        ]
        self.assertEqual(callers, [("ci.yml", "vps-host")])
        for path in sorted((REPO / ".github").rglob("*.y*ml")):
            with self.subTest(path=path.name):
                uses = re.findall(r"^\s*(?:-\s+)?uses:\s*(\S+)", path.read_text(), re.MULTILINE)
                found = [use for use in uses if "vps-host" in use]
                self.assertEqual(found, ["./.github/workflows/vps-host.yml"] if path.name == "ci.yml" else [])
        caller = self.ci["jobs"]["vps-host"]
        self.assertIn("github.ref == 'refs/heads/main'", caller["if"])
        # Only once the bundle image was published and attested: the publish job continues on error, so its result
        # alone says nothing.
        self.assertIn("needs.vps-bundle-publish.outputs.image != ''", caller["if"])
        self.assertEqual(caller["needs"], ["gate", "vps-bootstrap-bundle", "vps-bundle-publish"])
        self.assertEqual(
            commented_permissions((REPO / ".github/workflows/ci.yml").read_text(), "vps-host"), caller["permissions"]
        )
        self.assertEqual(caller["permissions"], {"contents": "read", "id-token": "write"})
        self.assertNotIn("secrets", caller)
        # The digest and size come from the bundle job's outputs, which only that job can set.
        self.assertEqual(
            caller["with"],
            {
                "bundle_sha256": "${{ needs.vps-bootstrap-bundle.outputs.bundle_sha256 }}",
                "bundle_bytes": "${{ needs.vps-bootstrap-bundle.outputs.bundle_bytes }}",
            },
        )

    def test_the_intent_job_checks_out_main_s_history_and_signs_with_its_own_token_only(self):
        job = self.jobs["intent"]
        self.assertEqual(job["if"], "github.ref == 'refs/heads/main'")
        self.assertEqual(job["environment"], "production")
        # Nothing consumes the intent until PR 7: a failure is a warning, never a failed run (PR 7 turns it back).
        self.assertEqual(job["continue-on-error"], "true")
        # Room for the signer's bounded git and curl calls (host_intent.py: GIT_SECONDS, FETCH_SECONDS, CURL_SECONDS),
        # and no more: CI's run, which Deploy waits for, ends only after this job (docs/ci-cd.md).
        self.assertEqual(job["timeout-minutes"], "12")
        self.assertEqual(job["permissions"], {"contents": "read", "id-token": "write"})
        self.assertEqual(commented_permissions(self.text, "intent"), job["permissions"])
        self.assertEqual(
            job["outputs"],
            {"intent": "${{ steps.sign.outputs.intent }}", "token": "${{ steps.sign.outputs.token }}"},
        )
        steps = job["steps"]
        self.assertEqual(len(steps), 3)
        self.assertEqual(steps[0], {"uses": CHECKOUT, "with": {"fetch-depth": "0", "persist-credentials": "false"}})
        self.assertEqual(
            steps[1],
            {
                "uses": DOWNLOAD,
                "with": {"name": "vps-bundle-${{ github.sha }}", "path": "${{ runner.temp }}/vps-bundle"},
            },
        )
        self.assertEqual(steps[2]["id"], "sign")
        self.assertEqual(
            steps[2]["run"],
            'python3 tools/vps-bootstrap/host-bundle/host_intent.py --bundle "$RUNNER_TEMP/vps-bundle/bundle.tar" '
            '--bundle-sha256 "$BUNDLE_SHA256" --bundle-bytes "$BUNDLE_BYTES" '
            f'--policy {POLICY} --github-output "$GITHUB_OUTPUT"',
        )
        self.assertEqual(
            steps[2]["env"],
            {"BUNDLE_SHA256": "${{ inputs.bundle_sha256 }}", "BUNDLE_BYTES": "${{ inputs.bundle_bytes }}"},
        )
        # The signer's own pauses and timeouts fit the job's.
        signer = SIGNER.read_text()
        seconds = {name: int(value) for name, value in re.findall(r"^([A-Z]+_SECONDS) = (\d+)", signer, re.MULTILINE)}
        (pauses,) = re.findall(r"^FETCH_PAUSES = \(([\d, ]+)\)", signer, re.MULTILINE)
        worst = 4 * seconds["GIT_SECONDS"] + 3 * seconds["FETCH_SECONDS"] + seconds["CURL_SECONDS"]
        worst += sum(int(pause) for pause in pauses.split(","))
        self.assertLess(worst, int(job["timeout-minutes"]) * 60 - ROOM_SECONDS)

    def test_the_converge_job_reads_only_and_never_fails_the_run(self):
        job = self.jobs["converge"]
        self.assertEqual(job["needs"], ["intent"])
        # Also after a failed intent job: it reports the missing intent and token as a warning.
        self.assertEqual(job["if"], "${{ !cancelled() && github.ref == 'refs/heads/main' }}")
        self.assertEqual(job["permissions"], {"contents": "read"})
        self.assertEqual(commented_permissions(self.text, "converge"), job["permissions"])
        self.assertEqual(job["environment"], {"name": "production", "deployment": "false"})
        self.assertEqual(job["continue-on-error"], "true")
        # The pull and the agent end by the verifier's own deadline, inside the job's timeout.
        self.assertEqual(job["timeout-minutes"], "7")
        self.assertLessEqual(
            self.seconds(VERIFIER, "VERIFY_DEADLINE_SECONDS"), int(job["timeout-minutes"]) * 60 - ROOM_SECONDS
        )
        steps = job["steps"]
        self.assertEqual(steps[0], {"uses": CHECKOUT, "with": {"persist-credentials": "false"}})
        self.assertEqual(
            steps[1]["env"],
            {"HOST_INTENT": "${{ needs.intent.outputs.intent }}", "HOST_TOKEN": "${{ needs.intent.outputs.token }}"},
        )
        self.assertEqual(steps[1]["run"], f"python3 tools/vps-bootstrap/host-bundle/host_verify.py --policy {POLICY}")
        verifier = VERIFIER.read_text()
        self.assertIn("    return 0\n", verifier)
        self.assertNotIn("return 1", verifier)
        for daemon in ("rpc", "socket", "ssh", "kubectl", "/var/lib/personal-cloud"):
            self.assertNotIn(daemon, verifier.lower())

    @staticmethod
    def seconds(script: Path, name: str) -> int:
        (value,) = re.findall(rf"^{name} = (\d+)$", script.read_text(), re.MULTILINE)
        return int(value)

    def test_the_advisory_chain_holds_ci_back_only_as_long_as_its_scripts_own_deadlines(self):
        # Until PR 7 nothing consumes these jobs, but CI's run ends only after them, and Deploy folds only finished
        # runs: each timeout is its script's bound plus room, never a cancellation that continue-on-error may not cover.
        publish = self.ci["jobs"]["vps-bundle-publish"]
        self.assertEqual(publish["timeout-minutes"], "10")
        self.assertLessEqual(
            self.seconds(PUBLISHER, "PUSH_DEADLINE_SECONDS"), int(publish["timeout-minutes"]) * 60 - ROOM_SECONDS
        )
        minutes = [int(job["timeout-minutes"]) for job in (publish, self.jobs["intent"], self.jobs["converge"])]
        # docs/ci-cd.md states this sum ("at most 29 minutes"); the docs audit, not this test, reads the docs.
        self.assertEqual(sum(minutes), 29)

    def test_no_value_reaches_a_shell_and_nothing_is_masked_or_secret(self):
        for name, job in self.jobs.items():
            for step in job["steps"]:
                with self.subTest(job=name, step=step.get("name") or step.get("uses")):
                    self.assertNotIn("${{", step.get("run", ""))
                    if "uses" in step:
                        self.assertRegex(step["uses"], r"^actions/[a-z-]+@[0-9a-f]{40}$")
        for forbidden in ("secrets.", "vars.", "add-mask", "ACTIONS_ID_TOKEN"):
            self.assertNotIn(forbidden, self.text)
        # The token proves only its intent; the job output carries it, so neither script masks it.
        self.assertNotIn("add-mask", SIGNER.read_text())
        self.assertNotIn("add-mask", VERIFIER.read_text())

    def test_the_signer_runs_only_git_and_curl_and_keeps_the_request_token_off_the_command_line(self):
        tree = ast.parse(SIGNER.read_text())
        imports = set()
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                imports |= {alias.name for alias in node.names}
            elif isinstance(node, ast.ImportFrom):
                imports.add(node.module or "")
        self.assertEqual(
            imports,
            {
                "argparse",
                "base64",
                "binascii",
                "json",
                "os",
                "re",
                "subprocess",
                "sys",
                "time",
                "pathlib",
                "bundle_tar",
            },
        )
        # Every command list it builds starts with git or curl.
        programs = {
            node.elts[0].value
            for node in ast.walk(tree)
            if isinstance(node, ast.List)
            and node.elts
            and isinstance(node.elts[0], ast.Constant)
            and isinstance(node.elts[0].value, str)
            and node.elts[0].value.isalpha()
        }
        self.assertEqual(programs, {"curl", "git"})
        calls = [
            node for node in ast.walk(tree) if isinstance(node, ast.Call) and ast.unparse(node.func) == "subprocess.run"
        ]
        self.assertEqual(len(calls), 2)
        text = SIGNER.read_text()
        # The request token goes to curl as a header on standard input (-H @-), never in its arguments.
        self.assertIn('"-H", "@-"', text)
        self.assertIn('input=f"Authorization: bearer {bearer}\\n"', text)
        command = text.split("command = [", 1)[1].split("try:", 1)[0]
        self.assertNotIn("bearer", command)


if __name__ == "__main__":
    unittest.main()
