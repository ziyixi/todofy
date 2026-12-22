"""0->1 rebuild parity: workflow secrets/vars and app secrets match cloud-bootstrap or a shrink-only ledger.

This is rule REBUILD-PARITY of tools/rules/rules.toml (what it means and how to fix a failure).

Checks:
1. Every `${{ secrets.<NAME> }}` and `${{ vars.<NAME> }}` referenced in `.github/workflows/*.yml` is either generated
   or configured by `tools/cloud-bootstrap --mode fresh` or explicitly documented in
   `tools/cloud-bootstrap/bootstrap_manual_gaps.toml`.
2. Every `personal_secrets` and `manual_secrets` binding in `*/app.toml` (outside `release_secrets` and `ACCESS_OWNER*`)
   is either produced by `tools/cloud-bootstrap --mode fresh` (or supplied in `example.private.json`) or documented in
   `bootstrap_manual_gaps.toml`.
3. Every entry in `bootstrap_manual_gaps.toml` is still needed (shrink-only ratchet: delete stale gaps immediately).
4. No tracked `*.sh` script hardcodes a 40-hex SHA-1 certificate fingerprint (pass via env var instead).

Standard library only.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import unittest
from pathlib import Path
from unittest import mock

try:
    import tomllib
except ModuleNotFoundError:
    if os.environ.get("GITHUB_ACTIONS") == "true":
        raise
    raise unittest.SkipTest("test_rebuild_parity needs Python 3.11+ (tomllib)") from None

REPO = Path(__file__).absolute().parents[2]
GAPS_PATH = REPO / "tools/cloud-bootstrap/bootstrap_manual_gaps.toml"
CERT_SHA1_PATTERNS = (
    re.compile(r'certificate\s+leaf\s*=\s*H["\']?[0-9a-fA-F]{40}(?![0-9a-fA-F])'),
    re.compile(r'(?:CERT|SIGNING|IDENTITY|FINGERPRINT|SHA1)[A-Z0-9_]*\s*=\s*["\']?[0-9a-fA-F]{40}(?![0-9a-fA-F])'),
)


def _bootstrap_coverage(root: Path) -> tuple[set[str], set[str], dict[str, object]]:
    """Compute the secrets and variables that `tools/cloud-bootstrap --mode fresh` produces automatically."""
    paths = [
        str(root / "tools/cloud-bootstrap"),
        str(root / "tools/cloud-config"),
        str(root / "infra/scripts"),
        str(root / "tools/github-secrets"),
    ]
    for index, entry in enumerate(paths):
        if entry not in sys.path:
            sys.path.insert(index, entry)
    import bootstrap
    import cloud_profile
    import github_config
    import github_secrets
    import private_input
    import secrets_store

    example = json.loads((root / "tools/cloud-bootstrap/example.private.json").read_text(encoding="utf-8"))
    example["infra_values"]["access_owner_emails"] = ["owner@example.invalid", "alias@example.invalid"]
    example["infra_values"]["mail_receive_address"] = "in@example.invalid"
    example["cloudflare_api_token"] = "synthetic-token"
    example.pop("cloudflare_api_token_file", None)
    example["infra_state_passphrase"] = "synthetic-passphrase"
    scalar = private_input.generated_secrets(example, generate=True)
    specs = cloud_profile.worker_secret_specs(root)
    maps, _ = github_secrets.worker_secret_values(
        example,
        scalar,
        specs,
        complete=False,
        owner_machine=cloud_profile.owner_machine_secrets(root),
    )
    covered_secrets = (
        set(scalar)
        | set(maps)
        | set(bootstrap.SERVICE_TOKEN_SECRETS)
        | {"PLATFORM_ACCESS_CLIENT_ID", "PLATFORM_ACCESS_CLIENT_SECRET", "CF_DEPLOY_TOKEN"}
        | {spec["github_secret"] for spec in specs.values()}
        # The Secrets sync's own 1Password token: secrets_store.store creates its service account when GitHub has none.
        | {secrets_store.ROOT}
    )
    covered_vars = (
        set(github_config.DEFAULT_VARIABLES)
        | set(github_config.ENVIRONMENT_VARIABLES)
        | set(private_input.derived_variables(scalar))
    )
    return covered_secrets, covered_vars, example


def _workflow_refs(root: Path) -> tuple[set[str], set[str]]:
    secrets_used: set[str] = set()
    vars_used: set[str] = set()
    for workflow in sorted((root / ".github/workflows").glob("*.yml")):
        text = workflow.read_text(encoding="utf-8")
        secrets_used.update(re.findall(r"\bsecrets\.([A-Z][A-Z0-9_]+)\b", text))
        vars_used.update(re.findall(r"\bvars\.([A-Z][A-Z0-9_]+)\b", text))
    secrets_used.discard("GITHUB_TOKEN")
    return secrets_used, vars_used


def _uncovered_app_secrets(root: Path, covered_secrets: set[str], example: dict[str, object]) -> set[str]:
    worker_examples = example.get("worker_secrets", {})
    assert isinstance(worker_examples, dict)
    uncovered: set[str] = set()
    for manifest in sorted(root.glob("*/app.toml")):
        data = tomllib.loads(manifest.read_text(encoding="utf-8"))
        for worker in data.get("workers", []):
            config = tomllib.loads((root / worker["config"]).read_text(encoding="utf-8"))
            name = config["name"]
            prefix = {
                "home": "DASHBOARD",
                "ziyixi-website": "WEBSITE",
                "ziyixi-notion-publish": "WEBSITE_RELAY",
            }.get(name, name.upper().replace("-", "_"))
            release_written = set(worker.get("release_secrets", []))
            example_keys = worker_examples.get(name, {})
            for field in ("personal_secrets", "manual_secrets"):
                for secret in worker.get(field, []):
                    if secret in release_written or secret.startswith("ACCESS_OWNER"):
                        continue
                    if f"{prefix}_{secret}" not in covered_secrets and not (
                        isinstance(example_keys, dict) and secret in example_keys
                    ):
                        uncovered.add(f"{name}:{secret}")
    return uncovered


def _shell_scripts(root: Path) -> list[Path]:
    try:
        out = subprocess.run(
            ["git", "ls-files", "-z", "*.sh"],
            cwd=root,
            capture_output=True,
            check=True,
            text=True,
        ).stdout
        return [root / p for p in out.split("\0") if p and not p.startswith("private/")]
    except (OSError, subprocess.CalledProcessError):
        return [p for p in root.rglob("*.sh") if "private" not in p.parts and "node_modules" not in p.parts]


def hardcoded_cert_sha1_findings(root: Path) -> set[str]:
    findings: set[str] = set()
    for path in _shell_scripts(root):
        if not path.is_file():
            continue
        relative = path.relative_to(root).as_posix()
        for line in path.read_text(encoding="utf-8", errors="replace").splitlines():
            stripped = line.strip()
            if stripped.startswith("#"):
                continue
            if any(pattern.search(stripped) for pattern in CERT_SHA1_PATTERNS):
                findings.add(relative)
                break
    return findings


def _load_gaps(path: Path) -> dict[str, dict[str, str]]:
    data = tomllib.loads(path.read_text(encoding="utf-8"))
    sections = ("workflow_secrets", "workflow_vars", "app_secrets", "shell_cert_sha1")
    unknown = set(data) - set(sections)
    if unknown:
        raise AssertionError(f"rule REBUILD-PARITY: unknown sections in {path.name}: {sorted(unknown)}")
    parsed: dict[str, dict[str, str]] = {}
    for section in sections:
        table = data.get(section, {})
        if not isinstance(table, dict) or any(
            not isinstance(k, str) or not isinstance(v, str) or not v.strip() for k, v in table.items()
        ):
            raise AssertionError(
                f"rule REBUILD-PARITY: section [{section}] in {path.name} must map names to non-empty reasons"
            )
        parsed[section] = dict(table)
    return parsed


class RebuildParityTest(unittest.TestCase):
    """rule REBUILD-PARITY: every workflow secret/var, app secret, and signing cert stays rebuild-clean."""

    def test_a_variable_the_first_release_requires_is_never_a_gap(self) -> None:
        """A release stops with OPERATIONAL_INPUT_MISSING without one of its Workers' switches, so a fresh account needs
        each of them created, however the Worker itself reads an unset one."""
        _, covered_vars, _ = _bootstrap_coverage(REPO)
        import control

        workers = json.loads((REPO / "dashboard/worker/src/drift-desired.json").read_text(encoding="utf-8"))["workers"]
        with mock.patch.dict(os.environ, dict.fromkeys(covered_vars, "synthetic")):
            for name in set(_load_gaps(GAPS_PATH)["workflow_vars"]):
                os.environ.pop(name, None)
            for app, paths in control.WORKERS.items():
                for path in paths:
                    with self.subTest(app=app, config=path):
                        control.operational_values(app, workers[control.read_toml(REPO / path)["name"]])

    def test_bootstrap_covers_every_workflow_secret_and_variable_or_documented_gap(self) -> None:
        covered_secrets, covered_vars, example = _bootstrap_coverage(REPO)
        wf_secrets, wf_vars = _workflow_refs(REPO)
        gaps = _load_gaps(GAPS_PATH)

        missing_secrets = sorted((wf_secrets - covered_secrets) - set(gaps["workflow_secrets"]))
        stale_secrets = sorted(set(gaps["workflow_secrets"]) - (wf_secrets - covered_secrets))
        self.assertEqual(
            missing_secrets,
            [],
            f"rule REBUILD-PARITY: workflow secrets not generated by tools/cloud-bootstrap --mode fresh: "
            f"{missing_secrets}. Wire them into tools/cloud-bootstrap instead of adding manual gaps.",
        )
        self.assertEqual(
            stale_secrets,
            [],
            f"rule REBUILD-PARITY: stale [workflow_secrets] entries in bootstrap_manual_gaps.toml: {stale_secrets}. "
            "Delete them so the ledger shrinks.",
        )

        missing_vars = sorted((wf_vars - covered_vars) - set(gaps["workflow_vars"]))
        stale_vars = sorted(set(gaps["workflow_vars"]) - (wf_vars - covered_vars))
        self.assertEqual(
            missing_vars,
            [],
            f"rule REBUILD-PARITY: workflow variables not configured by tools/cloud-bootstrap --mode fresh: "
            f"{missing_vars}. Wire them into tools/cloud-bootstrap (github_config.py or "
            "private_input.derived_variables).",
        )
        self.assertEqual(
            stale_vars,
            [],
            f"rule REBUILD-PARITY: stale [workflow_vars] entries in bootstrap_manual_gaps.toml: {stale_vars}. "
            "Delete them so the ledger shrinks.",
        )

        uncovered_apps = _uncovered_app_secrets(REPO, covered_secrets, example)
        missing_apps = sorted(uncovered_apps - set(gaps["app_secrets"]))
        stale_apps = sorted(set(gaps["app_secrets"]) - uncovered_apps)
        self.assertEqual(
            missing_apps,
            [],
            f"rule REBUILD-PARITY: app.toml personal/manual secrets not produced by cloud-bootstrap: {missing_apps}. "
            "Wire them into tools/cloud-bootstrap (private_input.py / example.private.json).",
        )
        self.assertEqual(
            stale_apps,
            [],
            f"rule REBUILD-PARITY: stale [app_secrets] entries in bootstrap_manual_gaps.toml: {stale_apps}. "
            "Delete them so the ledger shrinks.",
        )

    def test_shell_scripts_do_not_hardcode_personal_cert_sha1_fingerprints(self) -> None:
        gaps = _load_gaps(GAPS_PATH)
        found = hardcoded_cert_sha1_findings(REPO)
        unexempted = sorted(found - set(gaps["shell_cert_sha1"]))
        stale = sorted(set(gaps["shell_cert_sha1"]) - found)
        self.assertEqual(
            unexempted,
            [],
            f"rule REBUILD-PARITY: shell scripts hardcoding a 40-hex certificate SHA-1 fingerprint: {unexempted}. "
            "Read the fingerprint from an optional environment variable instead (docs/rebuild.md).",
        )
        self.assertEqual(
            stale,
            [],
            f"rule REBUILD-PARITY: stale [shell_cert_sha1] entries in bootstrap_manual_gaps.toml: {stale}.",
        )


if __name__ == "__main__":
    unittest.main()
