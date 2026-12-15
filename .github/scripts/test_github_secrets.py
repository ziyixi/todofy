"""rule SECRETS: GitHub's Actions secrets are copies of 1Password items, and only the Secrets sync writes them.

config/github-secrets.toml names every secret a workflow reads, no more, in the scope its readers need; the sync
workflow alone reads the 1Password token, and its adopt step reads each named secret once; no code but
tools/github-secrets writes or deletes a GitHub secret (tools/github-secrets/README.md). Standard library and the
locked PyYAML (workflow_sources.workflow_data) only.
"""

import re
import subprocess
import sys
import tomllib
import unittest
from pathlib import Path, PurePosixPath

from workflow_sources import workflow_data

REPO = Path(__file__).absolute().parents[2]
WORKFLOWS = REPO / ".github" / "workflows"
SYNC = WORKFLOWS / "secrets-sync.yml"
MANIFEST = REPO / "config" / "github-secrets.toml"
TOOL = PurePosixPath("tools/github-secrets")
READ = re.compile(r"(?<![\w./-])secrets\.([A-Z][A-Z0-9_]*)\b")
ROOT = "OP_SERVICE_ACCOUNT_TOKEN"
# What writes or deletes a GitHub secret: the CLI, an argument list that builds the same command, or the REST paths
# (the encryption key is fetched only to write).
WRITERS = (
    re.compile(r"\bgh\s+secret\s+(set|delete|remove)\b"),
    re.compile(r"""["']secret["']\s*,\s*["'](set|delete|remove)["']"""),
    re.compile(r"/actions/secrets\b"),
    re.compile(r"/secrets/public-key\b"),
    re.compile(r"/environments/[^\s\"'/]+/secrets\b"),
    re.compile(r"/dependabot/secrets\b|/codespaces/secrets\b"),
)
CODE = {".py", ".sh", ".bash", ".mjs", ".cjs", ".js", ".ts", ".tsx", ".yml", ".yaml", ".go", ".swift", ".toml", ".json"}


def manifest() -> dict:
    return tomllib.loads(MANIFEST.read_text())


def tracked() -> list[PurePosixPath]:
    out = subprocess.run(
        ["git", "-C", str(REPO), "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
        check=True,
        capture_output=True,
    ).stdout.decode()
    return [PurePosixPath(name) for name in out.split("\0") if name and (REPO / name).is_file()]


def reference(name: str) -> str:
    return "${{ secrets." + name + " }}"


def readers() -> dict[str, set[str]]:
    """Each secret read outside the sync workflow, and the workflows that read it."""
    found: dict[str, set[str]] = {}
    for path in sorted(WORKFLOWS.glob("*.yml")):
        if path != SYNC:
            for name in READ.findall(path.read_text()):
                found.setdefault(name, set()).add(path.name)
    return found


class Manifest(unittest.TestCase):
    def test_it_names_every_secret_a_workflow_reads_and_nothing_else(self):
        read = set(readers()) - {"GITHUB_TOKEN"}
        self.assertNotIn(ROOT, read, f"rule SECRETS: only {SYNC.name} reads {ROOT}")
        self.assertEqual(set(manifest()["secrets"]), read, "rule SECRETS: config/github-secrets.toml vs workflows")

    def test_a_retired_secret_is_read_by_no_workflow_and_names_are_sorted(self):
        data = manifest()
        self.assertEqual(set(data["retired"]["names"]) & set(readers()), set())
        self.assertEqual(list(data["secrets"]), sorted(data["secrets"]))
        self.assertEqual(data["retired"]["names"], sorted(data["retired"]["names"]))
        self.assertEqual(data["optional"]["names"], sorted(data["optional"]["names"]))

    def test_the_tool_accepts_the_file(self):
        sys.path.insert(0, str(REPO / TOOL))
        try:
            import secrets_store
        finally:
            sys.path.remove(str(REPO / TOOL))
        loaded = secrets_store.load_manifest(MANIFEST)
        self.assertEqual(secrets_store.ROOT, ROOT)
        self.assertEqual(loaded.vault, "Software")

    def test_a_secret_a_job_outside_the_environment_reads_is_a_repository_secret(self):
        """An environment's secret is invisible to a job that names no environment. A reusable workflow's caller is
        skipped: the called jobs name their own environment."""
        scopes = manifest()["secrets"]
        outside: set[str] = set()
        for path in sorted(WORKFLOWS.glob("*.yml")):
            for job in workflow_data(path)["jobs"].values():
                if "uses" not in job and not job.get("environment"):
                    text = "\n".join(str(step) for step in job.get("steps", [])) + str(job.get("env", ""))
                    outside |= set(READ.findall(text)) - {"GITHUB_TOKEN"}
        for name in sorted(outside):
            with self.subTest(name=name):
                self.assertEqual(scopes.get(name), "repository", f"rule SECRETS: {name} is read outside production")


class SyncWorkflow(unittest.TestCase):
    def setUp(self):
        self.data = workflow_data(SYNC)
        [self.job] = self.data["jobs"].values()
        self.steps = {step.get("name", step.get("uses", "")): step for step in self.job["steps"]}

    def test_only_main_runs_it_in_production_without_a_deployment(self):
        self.assertEqual(self.data["on"]["push"]["branches"], ["main"])
        self.assertEqual(self.job["if"], "github.ref == 'refs/heads/main'")
        self.assertEqual(self.job["environment"]["name"], "production")
        self.assertEqual(str(self.job["environment"]["deployment"]).lower(), "false")
        self.assertEqual(self.job["permissions"], {"contents": "read", "actions": "read"})

    def test_the_adopt_step_reads_each_named_secret_once_and_no_other_step_reads_one(self):
        names = set(manifest()["secrets"])
        adopt = self.steps["Adopt"]["env"]
        self.assertEqual(adopt.pop(ROOT), reference(ROOT))
        self.assertEqual(adopt, {f"GITHUB_SECRET_{name}": reference(name) for name in names})
        for title, step in self.steps.items():
            if title != "Adopt":
                self.assertEqual(set(READ.findall(str(step))) - {ROOT, "GITHUB_TOKEN"}, set(), title)

    def test_the_ledger_artifact_and_path_are_the_ones_the_tool_reads(self):
        tool = (REPO / TOOL / "sync.py").read_text()
        upload = next(step for step in self.job["steps"] if "upload-artifact" in step.get("uses", ""))
        self.assertIn(f'ARTIFACT = "{upload["with"]["name"]}"', tool)
        self.assertIn(f'WORKFLOW = ".github/workflows/{SYNC.name}"', tool)


class Writers(unittest.TestCase):
    def test_no_code_but_the_sync_tool_writes_a_github_secret(self):
        found = []
        for path in tracked():
            if path.suffix not in CODE or path.is_relative_to(TOOL) or path.parts[:2] == ("docs", "history"):
                continue
            if path == PurePosixPath(".github/scripts/test_github_secrets.py"):
                continue
            text = (REPO / path).read_text(errors="replace")
            found += [f"{path}: {pattern.pattern}" for pattern in WRITERS if pattern.search(text)]
        self.assertEqual(found, [], "rule SECRETS: change the 1Password item (tools/github-secrets/put.py) instead")


if __name__ == "__main__":
    unittest.main()
