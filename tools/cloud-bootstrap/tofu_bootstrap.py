"""Fresh creation and adoption use a private copy of the same committed OpenTofu HCL."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
from collections.abc import Callable
from pathlib import Path

import infra_state
from adopt_metadata import prepare
from bootstrap_inventory import exported_resources, import_hcl, known_imports
from bootstrap_state import ensure_bucket, state_exists
from cloud_api import (
    Fetch,
    PageFetch,
    create_state_bucket,
    ensure_workers_subdomain,
    list_page,
    request,
    verify_target,
)
from fresh_collisions import (
    HOSTNAME_APPS,
    SERVICES_HOSTNAME_APPS,
    refuse_conflicts,
    refuse_hostname_conflicts,
)
from generate import bootstrap_infra_files
from private_input import BootstrapError
from state_imports import adopt as import_state


def bootstrap_gate(plan: dict, mode: str, create_addresses: tuple[str, ...] = ()) -> None:
    """Bootstrap may read imports or create missing objects; it never edits an existing object."""
    if infra_state.type_violations(plan):
        raise BootstrapError("BOOTSTRAP_RESOURCE_OUTSIDE_SCOPE")
    for item in plan.get("resource_changes", []):
        change = item.get("change", {})
        actions = change.get("actions", [])
        if actions not in (["no-op"], ["create"]):
            changes = []
            for resource in plan.get("resource_changes", []):
                delta = resource.get("change", {})
                if delta.get("actions") in (["no-op"], ["create"]):
                    continue
                before, after = delta.get("before") or {}, delta.get("after") or {}
                fields = sorted(
                    key
                    for key in before.keys() | after.keys()
                    if key.replace("_", "").isalnum() and before.get(key) != after.get(key)
                )
                changes.append({"address": resource["address"], "actions": delta.get("actions", []), "fields": fields})
            raise BootstrapError("BOOTSTRAP_EXISTING_RESOURCE_CHANGE", {"changes": changes})
        if mode == "adopt" and actions == ["create"]:
            raise BootstrapError("ADOPT_RESOURCE_NOT_FOUND")
        if mode == "extend" and actions == ["create"] and item.get("address") not in create_addresses:
            raise BootstrapError("EXTEND_UNEXPECTED_CREATE")
        if mode == "fresh" and change.get("importing"):
            raise BootstrapError("FRESH_ADOPTION_NOT_ALLOWED")
    if not plan.get("resource_changes"):
        raise BootstrapError("BOOTSTRAP_PLAN_EMPTY")


def service_token(value: dict) -> dict[str, str]:
    """A machine identity's service token from its bootstrap output (infra_state.TOKEN_OUTPUTS): the pair only."""
    token = {field: value.get(field) for field in ("client_id", "client_secret")}
    if not all(isinstance(item, str) and item for item in token.values()):
        raise BootstrapError("SERVICE_TOKEN_OUTPUT_INVALID")
    return {field: str(item) for field, item in token.items()}


def output(session: infra_state.Session, name: str) -> dict:
    result = subprocess.run(
        [session.tofu.binary, "output", "-json", name],
        cwd=session.tofu.directory,
        env=session.tofu.env,
        capture_output=True,
        timeout=60,
        check=False,
    )
    if result.returncode or len(result.stdout) > 16384:
        raise BootstrapError("BOOTSTRAP_OUTPUT_UNAVAILABLE")
    try:
        value = json.loads(result.stdout)
        if not isinstance(value, dict):
            raise TypeError
        return value
    except (TypeError, ValueError):
        raise BootstrapError("BOOTSTRAP_OUTPUT_INVALID") from None


def checked_input(
    private: dict, profile: dict, resources: dict, mode: str, fetch: Fetch
) -> tuple[dict, str, str, list[str]]:
    """The checked infra values, API token, state passphrase and requested creates, after the target and the legacy
    objects are verified."""
    try:
        if private.get("infra_values", {}).get("account_id") != resources["account_id"]:
            raise BootstrapError("INFRA_ACCOUNT_MISMATCH")
        verify_target(
            private["cloudflare_api_token"], resources["account_id"], resources["zone_id"], profile["zone"], fetch
        )
        prepare(private, resources, profile["zone"], mode, fetch)
        values = infra_state.parse_values(json.dumps(private["infra_values"]))
        token = private["cloudflare_api_token"]
        phrase = private["infra_state_passphrase"]
    except (KeyError, TypeError, infra_state.Refused):
        raise BootstrapError("INFRA_PRIVATE_INPUT_INVALID") from None
    if not isinstance(token, str) or not token or not isinstance(phrase, str) or len(phrase) < 16:
        raise BootstrapError("INFRA_PRIVATE_INPUT_INVALID")
    creates = private.get("create_addresses", [])
    if mode == "extend" and (
        not isinstance(creates, list)
        or not 1 <= len(creates) <= 10
        or not all(isinstance(address, str) for address in creates)
    ):
        raise BootstrapError("EXTEND_CREATE_ADDRESSES_REQUIRED")
    if values["account_id"] != resources["account_id"]:
        raise BootstrapError("INFRA_ACCOUNT_MISMATCH")
    return values, token, phrase, creates


def write_config(
    config: Path, private: dict, resources: dict, values: dict, *, mode: str, creates: list[str]
) -> dict[str, str]:
    """The Infra configuration with the bootstrap's own files and the imports this mode adopts; returns the imports."""
    for path in infra_state.INFRA.glob("*.tf"):
        if path.name != "imports.tf":
            shutil.copyfile(path, config / path.name)
    for relative, text in bootstrap_infra_files(infra_state.REPO).items():
        (config / Path(relative).name).write_text(text)
    shutil.copyfile(infra_state.INFRA / ".terraform.lock.hcl", config / ".terraform.lock.hcl")
    imports = known_imports(resources, values, private.get("adopt_ids")) if mode in ("adopt", "extend") else {}
    # Explicitly requested creates must not be imported during extension.
    if mode == "extend":
        for address in creates:
            imports.pop(address, None)
    if imports:
        (config / "imports.tf").write_text(import_hcl(imports))
    return imports


def run(
    private: dict,
    profile: dict,
    resources: dict,
    mode: str,
    parent: Path,
    *,
    fetch: Fetch = request,
    page_fetch: PageFetch = list_page,
    session_factory: Callable[..., infra_state.Session] = infra_state.Session,
    check_only: bool = False,
) -> tuple[dict, dict]:
    values, token, phrase, creates = checked_input(private, profile, resources, mode, fetch)
    ensure_workers_subdomain(
        token, values["account_id"], profile["workers_dev_subdomain"], mode == "fresh" and not check_only, fetch
    )
    env = {"CLOUDFLARE_API_TOKEN": token, "INFRA_STATE_PASSPHRASE": phrase, "PATH": os.environ.get("PATH", "")}
    work = infra_state.new_work_dir(parent, env, prefix="cloud-bootstrap-")
    config = work / "config"
    config.mkdir(mode=0o700)
    session_work = work / "session"
    session_work.mkdir(mode=0o700)
    imports = write_config(config, private, resources, values, mode=mode, creates=creates)
    session = None
    try:
        session = session_factory(environment="production", values=values, work=session_work, env=env, directory=config)
        if check_only or mode == "extend":
            status, _ = session.s3("HEAD", "")
            if status != 200:
                raise BootstrapError("ADOPT_STATE_BUCKET_NOT_AVAILABLE")
        else:
            ensure_bucket(session, lambda: _create_bucket(token, values["account_id"], fetch))
        existed = state_exists(session, "production")
        if mode == "extend" and not existed:
            raise BootstrapError("EXTEND_EXISTING_STATE_REQUIRED")
        session.tofu.init("production")
        if mode == "adopt" and not check_only:
            import_state(session, imports, existed, env)
        code, summary, _, plan = session.plan_full("bootstrap")
        bootstrap_gate(plan, mode, tuple(creates))
        if mode in ("fresh", "extend"):
            refuse_conflicts(plan, token, values["account_id"], resources["zone_id"], page_fetch=page_fetch)
            for host_key, dns_address, app_addresses in (
                ("k3s_api_host", 'cloudflare_dns_record.platform["k3s-api"]', HOSTNAME_APPS),
                ("platform_services_host", "cloudflare_dns_record.platform_services", SERVICES_HOSTNAME_APPS),
            ):
                host = profile["vps"].get(host_key)
                if host:
                    refuse_hostname_conflicts(
                        plan,
                        token,
                        values["account_id"],
                        resources["zone_id"],
                        host,
                        page_fetch=page_fetch,
                        dns_address=dns_address,
                        app_addresses=app_addresses,
                    )
        if check_only:
            return {
                "actions": dict(infra_state.counts(summary)),
                "state_exists": existed,
                "creates": sorted(
                    item["address"]
                    for item in plan.get("resource_changes", [])
                    if item.get("change", {}).get("actions") == ["create"]
                ),
            }, {}
        if code != 0:
            if existed:
                infra_state.backup_state(session, "production", env)
            session.tofu.apply(session.work / "bootstrap.tfplan", diagnostic_plan=plan)
        code, summary, _, plan = session.plan_full("verify")
        if code or infra_state.drift_exit(summary):
            raise BootstrapError("BOOTSTRAP_VERIFY_NOT_IN_SYNC")
        bootstrap_gate(plan, mode, tuple(creates))
        status, state = session.s3("GET", infra_state.state_key("production"))
        if status != 200 or not infra_state.encrypted_state(state):
            raise BootstrapError("BOOTSTRAP_STATE_NOT_VERIFIED")
        inventory = exported_resources(resources, plan, fresh=mode == "fresh")
        if mode == "extend":
            return inventory, {}
        credentials = output(session, "platform_bootstrap")
        connector = fetch(
            token, "/accounts/" + values["account_id"] + "/cfd_tunnel/" + credentials["tunnel_id"] + "/token"
        )
        if not isinstance(connector, str) or not connector:
            raise BootstrapError("CONNECTOR_OUTPUT_INVALID")
        credentials["connector_token"] = connector
        services_bootstrap = output(session, "platform_services_bootstrap")
        services_tunnel_id = services_bootstrap.get("tunnel_id")
        if not isinstance(services_tunnel_id, str) or not services_tunnel_id:
            raise BootstrapError("CONNECTOR_OUTPUT_INVALID")
        services_connector = fetch(
            token, "/accounts/" + values["account_id"] + "/cfd_tunnel/" + services_tunnel_id + "/token"
        )
        if not isinstance(services_connector, str) or not services_connector:
            raise BootstrapError("CONNECTOR_OUTPUT_INVALID")
        credentials["services_connector_token"] = services_connector
        # Every other machine identity's token, which the Workers that present or accept it need (bootstrap.py
        # SERVICE_TOKEN_SECRETS); without this they would wait for the encrypted one-time handoff.
        credentials["service_tokens"] = {
            name: service_token(output(session, name)) for name in infra_state.TOKEN_OUTPUTS
        }
        return inventory, credentials
    except infra_state.Refused:
        raise BootstrapError(
            "BOOTSTRAP_TOFU_FAILED", {"headlines": session.tofu.headlines() if session else []}
        ) from None
    finally:
        if session:
            session.cleanup()
        shutil.rmtree(work)


def _create_bucket(token: str, account: str, fetch: Fetch) -> int:
    create_state_bucket(token, account, fetch)
    return 0
