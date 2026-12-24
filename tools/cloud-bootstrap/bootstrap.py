#!/usr/bin/env python3
"""Initialize this cloud from an owner-only local JSON file. Values are never printed."""

from __future__ import annotations

import argparse
import json
import secrets
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "infra/scripts"))
sys.path.insert(1, str(Path(__file__).resolve().parents[2] / "tools/cloud-config"))
sys.path.insert(2, str(Path(__file__).resolve().parents[2] / "tools/github-secrets"))

import infra_state
from bootstrap_inventory import write_resources
from cloud_profile import (
    ProfileError,
    load_profile,
    load_resources,
    owner_machine_secrets,
    worker_secret_specs,
)
from finalize import namespaces
from github_config import initialize as initialize_github
from github_secrets import store_production, worker_secret_values
from inventory_pr import create as inventory_pr
from private_input import (
    BootstrapError,
    derived_variables,
    generated_secrets,
    placeholders,
    read_document,
    read_private,
    update_private,
    vps_credentials,
    write_private,
)
from tofu_bootstrap import run as cloud_bootstrap
from trace_destination import register as register_trace_destination

REPO = Path(__file__).resolve().parents[2]

# The GitHub secret each captured service token fills: Personal MCP accepts its operations tokens by client id
# (<PREFIX>_<NAME>, which github_secrets.worker_secret_values copies into the Worker's map); the jobs that reach the
# Kubernetes API present its transport token (K3S_ACCESS_*, workflow secrets). The Codex gateway's token is one of
# Model Router's owner-machine secrets, so it stays in the private file only.
SERVICE_TOKEN_SECRETS = {
    "PERSONAL_MCP_OPS_ACCESS_SERVICE_TOKENS": ("personal_mcp_ops_bootstrap", "client_id"),
    "PERSONAL_MCP_AUTOMATION_ACCESS_SERVICE_TOKENS": ("personal_mcp_automation_bootstrap", "client_id"),
    "K3S_ACCESS_CLIENT_ID": ("k3s_api_bootstrap", "client_id"),
    "K3S_ACCESS_CLIENT_SECRET": ("k3s_api_bootstrap", "client_secret"),
}
GENERATORS = (
    ["tools/cloud-config/generate.py"],
    ["tools/service-catalog/catalog.py"],
    ["tools/service-catalog/inventory.py", "--generate"],
)


def event(status: str, **fields: object) -> None:
    print(json.dumps({"event": "cloud_bootstrap", "status": status, **fields}, sort_keys=True))


def materialize(private: dict, specs: dict, *, fresh: bool) -> tuple[dict, list[str]]:
    if not isinstance(private.get("infra_values"), dict):
        raise BootstrapError("INFRA_PRIVATE_INPUT_INVALID")
    unfilled = placeholders(private)
    if unfilled:
        raise BootstrapError("PRIVATE_INPUT_UNFILLED", {"fields": unfilled})
    infra_state.parse_values(json.dumps(private["infra_values"]))
    scalar = generated_secrets(private, generate=fresh)
    maps, missing = worker_secret_values(
        private, scalar, specs, complete=fresh, owner_machine=owner_machine_secrets(REPO)
    )
    return {**scalar, **maps}, missing


def export_inventory(path: Path, value: dict) -> None:
    write_resources(path, value)
    if path.resolve() == (REPO / "config/resources.toml").resolve():
        # The generators the inventory PR runs (inventory_pr.py), each writing its whole output set: configurations,
        # catalogue, and Home's account inventory, which names every D1 and Durable Object id.
        for command in GENERATORS:
            try:
                subprocess.run([sys.executable, *command], cwd=REPO, check=True, timeout=300)
            except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as error:
                # The generator said on stderr what is wrong. The inventory is written, so the command can be repeated.
                raise BootstrapError("INVENTORY_GENERATION_FAILED", {"generator": command[0]}) from error


def captured_secrets(credentials: dict, configured: dict, *, fresh: bool) -> dict[str, str]:
    """The GitHub secrets `cloud` takes from the apply: the platform's deploy token and every SERVICE_TOKEN_SECRETS
    entry. A new account's are new objects and replace any earlier value; on an adopted account a configured value is
    kept (the owner may list more than one token)."""
    captured = {}
    wanted = {
        "PLATFORM_ACCESS_CLIENT_ID": credentials.get("client_id"),
        "PLATFORM_ACCESS_CLIENT_SECRET": credentials.get("client_secret"),
    }
    tokens = credentials.get("service_tokens", {})
    for binding, (name, field) in SERVICE_TOKEN_SECRETS.items():
        wanted[binding] = tokens.get(name, {}).get(field) if isinstance(tokens.get(name), dict) else None
    for binding, value in wanted.items():
        if not isinstance(value, str) or not value:
            if fresh:
                raise BootstrapError("PLATFORM_CREDENTIAL_OUTPUT_MISSING")
            continue
        if fresh or binding.startswith("PLATFORM_ACCESS_") or binding not in configured:
            captured[binding] = value
    return captured


def release_token(configured: dict[str, str]) -> frozenset[str]:
    """Gives CF_DEPLOY_TOKEN the environment's first token unless the private file names another one. The names whose
    1Password item must stay when there is one: the owner narrows the release token there (README "Cloudflare token
    权限"), so a copy of the first token never replaces it. The private file does not keep the copy either: after the
    first token changes it would look like a narrowed one."""
    first = configured.get("CF_API_TOKEN", "")
    if configured.setdefault("CF_DEPLOY_TOKEN", first) == first:
        return frozenset({"CF_DEPLOY_TOKEN"})
    return frozenset()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("prepare", "check", "plan", "cloud", "secrets", "finalize"))
    parser.add_argument("--private-file", type=Path, required=True)
    parser.add_argument("--mode", choices=("fresh", "adopt", "extend"), default="fresh")
    parser.add_argument("--output", type=Path, help="prepare: new owner-only JSON; secrets: new VPS private JSON")
    parser.add_argument("--resources-output", type=Path, default=REPO / "config/resources.toml")
    parser.add_argument("--work-dir", type=Path, default=Path.home() / ".cache/todofy-infra")
    parser.add_argument(
        "--create-pr", action="store_true", help="finalize: create an inventory-only PR and dispatch full branch CI"
    )
    args = parser.parse_args(argv)
    try:
        private = read_private(args.private_file, REPO)
        profile, resources, specs = load_profile(REPO), load_resources(REPO), worker_secret_specs(REPO)
        if args.command == "plan":
            report, _ = cloud_bootstrap(private, profile, resources, args.mode, args.work_dir, check_only=True)
            event("plan_ready", **report)
            return 0
        if args.command == "prepare":
            if not args.output:
                raise BootstrapError("PRIVATE_OUTPUT_REQUIRED")
            if args.mode == "fresh":
                private.setdefault("infra_state_passphrase", secrets.token_urlsafe(32))
            private["github_secrets"], missing = materialize(private, specs, fresh=args.mode == "fresh")
            write_private(args.output, private, REPO)
            event("prepared", missing=missing)
            return 2 if missing else 0
        if args.command == "finalize":
            identifiers = namespaces(private, profile, resources)
            private["infra_values"]["mail_route_ready"] = True
            update_private(args.private_file, private, REPO)
            inventory, _ = cloud_bootstrap(private, profile, resources, args.mode, args.work_dir)
            inventory["durable_objects"] = identifiers
            export_inventory(args.resources_output, inventory)
            update_private(args.private_file, private, REPO)
            # Only this private tfvars secret changes: no application key is generated or rotated.
            store_production(
                profile["repository"], {"INFRA_TFVARS": json.dumps(private["infra_values"], separators=(",", ":"))}
            )
            url = inventory_pr(REPO, profile["repository"]) if args.create_pr else ""
            event("finalized", inventory_updated=True, pull_request=url)
            return 0
        if args.command == "cloud":
            inventory, credentials = cloud_bootstrap(private, profile, resources, args.mode, args.work_dir)
            export_inventory(args.resources_output, inventory)
            if args.mode == "extend":
                event("cloud_in_sync", inventory_updated=True)
                return 0
            configured = private.get("github_secrets", {})
            if not isinstance(configured, dict):
                raise BootstrapError("GITHUB_SECRETS_INVALID")
            private["github_secrets"] = {
                **configured,
                **captured_secrets(credentials, configured, fresh=args.mode == "fresh"),
            }
            private["services_connector_token"] = credentials["services_connector_token"]
            private["service_tokens"] = credentials.get("service_tokens", {})
            update_private(args.private_file, private, REPO)
            event("cloud_in_sync", inventory_updated=True)
            return 0
        configured, missing = materialize(private, specs, fresh=args.mode == "fresh")
        if missing:
            event("input_missing", missing=missing)
            return 2
        if args.command == "check":
            event("input_ready", secret_names=sorted(configured))
            return 0
        if not args.output:
            raise BootstrapError("VPS_PRIVATE_OUTPUT_REQUIRED")
        connector = private.get("services_connector_token", private.get("vps", {}).get("services_connector_token", ""))
        if not isinstance(connector, str) or not connector:
            raise BootstrapError("CONNECTOR_TOKEN_MISSING_RUN_CLOUD")
        kept_items = release_token(configured)
        private["github_secrets"] = {name: value for name, value in configured.items() if name not in kept_items}
        update_private(args.private_file, private, REPO)
        vps = vps_credentials(private, configured, connector)
        if args.output.exists():
            if read_document(args.output, REPO) != vps:
                raise BootstrapError("VPS_PRIVATE_OUTPUT_MISMATCH")
        else:
            write_private(args.output, vps, REPO)
        if args.mode == "fresh":
            register_trace_destination(
                private["cloudflare_api_token"],
                resources["account_id"],
                profile["zone"],
                configured["FLEET_REPORT_HMAC_KEY"],
            )
        setup = initialize_github(profile["repository"], mode=args.mode, extra_variables=derived_variables(configured))
        kept_private = store_production(profile["repository"], configured, keep=kept_items)
        event(
            "production_secrets_stored",
            secret_names=sorted(set(configured) - set(kept_private)),
            private_only=kept_private,
            vps_private_written=True,
            vps_settings_dropped=sorted(
                name
                for field in ("newsletter_env", "trigger_env")
                for name in set(private.get("vps", {}).get(field, {})) - set(vps.get(field, {}))
            ),
            **setup,
        )
        return 0
    except (BootstrapError, ProfileError, infra_state.Refused, OSError) as error:
        event(
            "failed",
            error_code=str(error) if isinstance(error, BootstrapError) else "BOOTSTRAP_CONFIGURATION_OR_TOOL_FAILED",
            **(error.details if isinstance(error, BootstrapError) else {}),
        )
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
