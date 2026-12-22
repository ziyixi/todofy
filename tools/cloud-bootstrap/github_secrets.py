"""A fresh account's GitHub secrets, kept in 1Password (tools/github-secrets); values reach `op` on stdin only."""

from __future__ import annotations

import json
import re
import subprocess
from collections.abc import Callable

from private_input import BootstrapError
from secrets_store import SecretsError, store


def worker_secret_values(
    private: dict, scalar: dict, specs: dict, *, complete: bool = True, owner_machine: dict | None = None
) -> tuple[dict[str, str], list[str]]:
    """The GitHub <APP>_WORKER_SECRETS maps. `owner_machine` (cloud_profile.owner_machine_secrets) names the secrets
    the owner puts only from their own machine, such as mailsort's Gmail grant: given as a worker binding or as a
    <PREFIX>_<NAME> GitHub secret, they are refused, so bootstrap can never upload them to GitHub."""
    configured = private.get("worker_secrets", {})
    if not isinstance(configured, dict) or set(configured) - set(specs):
        raise BootstrapError("WORKER_SECRETS_INVALID")
    protected = {worker: set(names) for worker, names in (owner_machine or {}).items()}
    # These caller connections retired to Router; new private input must not upload them again.
    for worker, retired in {
        "todofy-core": ("GEMINI_API_KEY",),
        "mailsort": (
            "ANTHROPIC_API_KEY",
            "CODEX_ENDPOINT_TOKEN",
            "CODEX_ACCESS_CLIENT_ID",
            "CODEX_ACCESS_CLIENT_SECRET",
        ),
    }.items():
        protected.setdefault(worker, set()).update(retired)
    for worker, names in protected.items():
        bindings = configured.get(worker, {})
        prefix = specs[worker]["github_secret"].removesuffix("_WORKER_SECRETS") if worker in specs else ""
        if any(
            (isinstance(bindings, dict) and name in bindings) or (prefix and prefix + "_" + name in scalar)
            for name in names
        ):
            raise BootstrapError("WORKER_SECRET_OWNER_MACHINE_ONLY")
    # A Worker that borrows the owner's identity from another Worker's map (cloud_profile identity_from) has no map of
    # its own: writing one here would replace its source's map with the identity alone.
    if any("identity_from" in specs[worker] for worker in configured):
        raise BootstrapError("WORKER_SECRETS_INVALID")
    result: dict[str, str] = {}
    missing: list[str] = []
    for worker, spec in specs.items():
        if "identity_from" in spec:
            continue
        if not complete and worker not in configured:
            continue
        if not isinstance(configured.get(worker, {}), dict):
            raise BootstrapError("WORKER_SECRETS_INVALID")
        bindings = dict(configured.get(worker, {}))
        if worker in {"home", "links", "watch", "mailsort", "recall", "tasks", "todofy", "model-router"}:
            bindings.pop("CSRF_SIGNING_KEY", None)
        prefix = spec["github_secret"].removesuffix("_WORKER_SECRETS")
        identity_prefix = "DASHBOARD" if worker in {"links", "watch", "mailsort", "recall", "model-router"} else prefix
        for name in set(spec["required"]) | set(spec["optional"]):
            if name.startswith("ACCESS_OWNER"):
                # The owner is one person: a Worker without an identity of its own (an app added after bootstrap first
                # ran, such as Personal MCP and Tasks) takes Home's, which `prepare` derives from the owner emails.
                sources = [identity_prefix + "_" + name, "DASHBOARD_" + name]
                source = next((item for item in sources if item in scalar), sources[0])
            else:
                source = prefix + "_" + name
            if source in scalar:
                if name in bindings and bindings[name] != scalar[source]:
                    raise BootstrapError("WORKER_SECRET_CONSUMER_MISMATCH")
                bindings[name] = scalar[source]
        if set(bindings) - set(spec["required"]) - set(spec["optional"]):
            raise BootstrapError("WORKER_SECRET_NAME_INVALID")
        if any(
            not isinstance(value, str) or not value or len(value) > 16384 or "\x00" in value
            for value in bindings.values()
        ):
            raise BootstrapError("WORKER_SECRET_VALUE_INVALID")
        missing.extend(worker + "." + name for name in spec["required"] if not bindings.get(name))
        result[spec["github_secret"]] = json.dumps(bindings, sort_keys=True, separators=(",", ":"))
    return result, sorted(missing)


def store_production(
    repository: str,
    secrets: dict[str, str],
    run: Callable[..., subprocess.CompletedProcess] = subprocess.run,
    *,
    keep: frozenset[str] = frozenset(),
) -> list[str]:
    """Each secret config/github-secrets.toml names into its 1Password item, then a Secrets sync copies them to GitHub
    (tools/github-secrets; no code here writes a GitHub secret [规则 SECRETS]). Values reach `op` only on stdin.
    An item already there for a name in `keep` stays as it is. Answers the names the manifest does not list: they stay
    in the private file only."""
    if re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", repository) is None:
        raise BootstrapError("GITHUB_REPOSITORY_INVALID")
    for name, value in sorted(secrets.items()):
        if re.fullmatch(r"[A-Z][A-Z0-9_]+", name) is None or not isinstance(value, str) or "\x00" in value:
            raise BootstrapError("GITHUB_SECRET_INVALID")
    try:
        return store(secrets, repository, run, keep=keep)
    except SecretsError as error:
        raise BootstrapError(f"GITHUB_SECRET_STORE_FAILED_{error}") from None
