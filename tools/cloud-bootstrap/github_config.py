"""Create missing GitHub setup; existing operation flags and environment protections stay intact."""

from __future__ import annotations

import json
import subprocess
from collections.abc import Callable

from private_input import BootstrapError

DEFAULT_VARIABLES = {
    "DASHBOARD_CANARY_ENABLED": "false",
    "MAILSORT_MODE": "off",
    "MAIL_HERO_FORCE_SEND_PAUSED": "true",
    "MAIL_HERO_MAINTENANCE_MODE": "false",
    "MAIL_HERO_NATIVE_BACKUP_ENABLED": "true",
    "MODEL_ROUTER_MAINTENANCE_MODE": "false",
    "TODOFY_MAINTENANCE_MODE": "false",
    "TODOFY_PROCESSING_PAUSED": "true",
    "KV_STORE_DEPLOY_ENABLED": "false",
    "VPS_DEPLOY_ENABLED": "false",
    "PERSONAL_CLOUD_AUTO_REPAIR": "false",
}
# Variables only the production environment's jobs read: created on the environment, never on the repository.
ENVIRONMENT_VARIABLES = {
    "DASHBOARD_PASSKEY_REGISTRATION_UNTIL": "closed",
}


def api(path: str, method: str = "GET", body: dict | None = None, *, missing: bool = False) -> object:
    arguments = ["gh", "api", path, "--method", method]
    if body is not None:
        arguments.extend(["--input", "-"])
    try:
        result = subprocess.run(
            arguments,
            input=json.dumps(body).encode() if body is not None else None,
            capture_output=True,
            timeout=60,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        raise BootstrapError("GITHUB_CONFIGURATION_UNAVAILABLE") from None
    if result.returncode:
        if missing and b"HTTP 404" in result.stderr:
            return None
        raise BootstrapError("GITHUB_CONFIGURATION_FAILED")
    if not result.stdout.strip():
        return {}
    try:
        return json.loads(result.stdout)
    except ValueError:
        raise BootstrapError("GITHUB_CONFIGURATION_INVALID") from None


def variable_names(path: str, call: Callable[..., object] = api) -> set[str]:
    names: set[str] = set()
    for page in range(1, 11):
        result = call(path + "?per_page=100&page=" + str(page))
        if not isinstance(result, dict) or not isinstance(result.get("variables"), list):
            raise BootstrapError("GITHUB_VARIABLES_INVALID")
        entries = result["variables"]
        if any(not isinstance(item, dict) or not isinstance(item.get("name"), str) for item in entries):
            raise BootstrapError("GITHUB_VARIABLES_INVALID")
        names.update(item["name"] for item in entries)
        if len(entries) < 100:
            return names
    raise BootstrapError("GITHUB_VARIABLES_LIMIT_EXCEEDED")


def initialize(
    repository: str,
    *,
    mode: str = "fresh",
    extra_variables: dict[str, str] | None = None,
    call: Callable[..., object] = api,
) -> dict:
    repo = call("repos/" + repository)
    if not isinstance(repo, dict) or repo.get("default_branch") != "main":
        raise BootstrapError("GITHUB_MAIN_BRANCH_REQUIRED")
    created = []
    path = "repos/" + repository + "/environments/production"
    if call(path, missing=True) is None:
        call(path, "PUT", {"deployment_branch_policy": {"protected_branches": False, "custom_branch_policies": True}})
        call(path + "/deployment-branch-policies", "POST", {"name": "main", "type": "branch"})
        created.append("production")
    root = "repos/" + repository
    repo_existing = variable_names(root + "/actions/variables", call)
    existing = repo_existing | variable_names(root + "/environments/production/variables", call)
    variables = []
    for name, value in DEFAULT_VARIABLES.items():
        if name not in existing:
            call(root + "/actions/variables", "POST", {"name": name, "value": value})
            variables.append(name)
    for name, value in ENVIRONMENT_VARIABLES.items():
        if name not in existing:
            call(root + "/environments/production/variables", "POST", {"name": name, "value": value})
            variables.append(name)
    for name, value in sorted((extra_variables or {}).items()):
        if name in repo_existing:
            call(root + "/actions/variables/" + name, "PATCH", {"name": name, "value": value})
        else:
            call(root + "/actions/variables", "POST", {"name": name, "value": value})
            variables.append(name)
    return {"environments_created": created, "variables_created": variables}
