"""The VPS host workflow (vps-host.yml): only CI's call on main signs a host converge intent, the signing job holds no
more than its OIDC token and the checkout, and the read-back holds no token at all (contracts/host-converge-v1)."""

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
POLICY = "contracts/host-converge-v1/trust-policy-production.json"
CHECKOUT = "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1"
DOWNLOAD = "actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333"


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
        # The trust policy's workflow_ref is ci.yml and its job_workflow_ref this file: a dispatch or push trigger
        # here would only mint tokens the agent refuses.
        self.assertEqual(self.workflow["on"], {"workflow_call": ""})
        self.assertEqual(self.workflow["permissions"], {"contents": "read"})
        policy = json.loads((REPO / POLICY).read_text())
        self.assertEqual(
            policy["job_workflow_ref"], policy["repository"] + "/.github/workflows/vps-host.yml@refs/heads/main"
        )
        self.assertEqual(policy["workflow_ref"], policy["repository"] + "/.github/workflows/ci.yml@refs/heads/main")
        self.assertEqual(policy["environment"], "production")
        callers = {
            path.name: name
            for path in sorted((REPO / ".github/workflows").glob("*.yml"))
            for name, job in workflow_data(path)["jobs"].items()
            if job.get("uses") == "./.github/workflows/vps-host.yml"
        }
        self.assertEqual(callers, {"ci.yml": "vps-host"})
        caller = self.ci["jobs"]["vps-host"]
        self.assertIn("github.ref == 'refs/heads/main'", caller["if"])
        self.assertEqual(
            commented_permissions((REPO / ".github/workflows/ci.yml").read_text(), "vps-host"), caller["permissions"]
        )
        self.assertEqual(caller["permissions"], {"contents": "read", "id-token": "write"})
        self.assertNotIn("secrets", caller)
        self.assertNotIn("with", caller)

    def test_the_intent_job_checks_out_main_s_history_and_signs_with_its_own_token_only(self):
        job = self.jobs["intent"]
        self.assertEqual(job["if"], "github.ref == 'refs/heads/main'")
        self.assertEqual(job["environment"], "production")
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
            f'--policy {POLICY} --github-output "$GITHUB_OUTPUT"',
        )
        self.assertNotIn("env", steps[2])

    def test_the_converge_job_reads_only_and_never_fails_the_run(self):
        job = self.jobs["converge"]
        self.assertEqual(job["needs"], ["intent"])
        self.assertEqual(job["permissions"], {"contents": "read"})
        self.assertEqual(commented_permissions(self.text, "converge"), job["permissions"])
        self.assertEqual(job["environment"], {"name": "production", "deployment": "false"})
        self.assertEqual(job["continue-on-error"], "true")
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
            {"argparse", "base64", "binascii", "json", "os", "re", "subprocess", "sys", "pathlib", "bundle_tar"},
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
