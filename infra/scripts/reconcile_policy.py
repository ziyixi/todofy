"""The small subset of infrastructure drift that can be repaired unattended."""

from __future__ import annotations

import json
import re
from pathlib import Path

WORKFLOW = "Personal cloud reconcile"
SOURCE_WORKFLOWS = ("CI and deploy", "Private lane")
DNS = 'cloudflare_dns_record.platform["runtime"]'
K3S_DNS = 'cloudflare_dns_record.platform["k3s-api"]'


def manual_reasons(plan: dict, k3s_api_host: str = "") -> list[dict[str, str]]:
    """Return addresses and fixed reasons only; provider values never leave here."""
    reasons = []
    resources = plan.get("planned_values", {}).get("root_module", {}).get("resources", [])
    known = {item.get("address"): item.get("values", {}) for item in resources}
    tunnel = known.get("cloudflare_zero_trust_tunnel_cloudflared.platform_services", {}).get("id")
    for item in plan.get("resource_changes", []):
        change = item.get("change", {})
        if change.get("actions") in ([], ["no-op"]):
            continue
        address = item.get("address", "")
        reason = _manual_reason(item, change, tunnel, k3s_api_host)
        if reason:
            reasons.append({"address": address, "reason": reason})
    return reasons


def _manual_reason(item: dict, change: dict, tunnel: str | None, k3s_api_host: str) -> str | None:
    if item.get("mode") != "managed" or change.get("actions") != ["update"]:
        return "IDENTITY_OR_RESOURCE_CHANGE"
    if change.get("importing") or _unknown_required(change.get("after_unknown", {})):
        return "UNKNOWN_OR_ADOPTION"
    before, after = change.get("before"), change.get("after")
    if not isinstance(before, dict) or not isinstance(after, dict):
        return "UNKNOWN_PROVIDER_SHAPE"
    address = item.get("address")
    if address in {DNS, K3S_DNS}:
        allowed = {"content", "proxied", "ttl", "modified_on"}
        if not all(before.get(key) == after.get(key) and after.get(key) for key in ("id", "zone_id", "name", "type")):
            return "DNS_IDENTITY_CHANGE"
        if address == K3S_DNS and (not k3s_api_host or after.get("name") != k3s_api_host):
            return "DNS_IDENTITY_CHANGE"
        if (
            after.get("type") != "CNAME"
            or after.get("proxied") is not True
            or not _tunnel_target(after.get("content"))
            or after.get("content") != str(tunnel) + ".cfargotunnel.com"
        ):
            return "DNS_TARGET_UNSAFE"
    else:
        return "SENSITIVE_OR_UNSUPPORTED_RESOURCE"
    changed = {key for key in before.keys() | after.keys() if before.get(key) != after.get(key)}
    return None if changed <= allowed else "UNSUPPORTED_ATTRIBUTE_CHANGE"


def _tunnel_target(value: object) -> bool:
    return (
        isinstance(value, str)
        and re.fullmatch(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.cfargotunnel\.com", value) is not None
    )


def _unknown_required(unknown: object) -> bool:
    # Provider-generated timestamps/version may be unknown; the repair's target and authentication may not.
    if not isinstance(unknown, dict):
        return bool(unknown)

    def has_unknown(value: object) -> bool:
        if isinstance(value, dict):
            return any(has_unknown(item) for item in value.values())
        if isinstance(value, list):
            return any(has_unknown(item) for item in value)
        return bool(value)

    return any(
        has_unknown(value) for key, value in unknown.items() if key not in {"modified_on", "created_at", "version"}
    )


def context_problem(env: dict[str, str]) -> str | None:
    if (
        env.get("GITHUB_ACTIONS") != "true"
        or env.get("GITHUB_WORKFLOW") != WORKFLOW
        or env.get("GITHUB_REF") != "refs/heads/main"
    ):
        return "RECONCILE_CONTEXT_INVALID"
    event = env.get("GITHUB_EVENT_NAME")
    if event in {"schedule", "workflow_dispatch"}:
        return None
    if event != "workflow_run":
        return "RECONCILE_EVENT_INVALID"
    try:
        payload = json.loads(Path(env["GITHUB_EVENT_PATH"]).read_text())
        run = payload["workflow_run"]
        expected_sha = env.get("INFRA_RECONCILE_SOURCE_SHA", env.get("GITHUB_SHA"))
        # A successful CI run, or (new private lane mode) a successful Private lane run whose release the reconcile's
        # context job verified as settled or deferred; the workflow decides which of them it follows.
        valid = (
            run["name"] in SOURCE_WORKFLOWS
            and run["conclusion"] == "success"
            and run["head_branch"] == "main"
            and run["head_sha"] == expected_sha
            and run["head_repository"]["full_name"] == env["GITHUB_REPOSITORY"]
        )
    except (OSError, ValueError, TypeError, KeyError):
        valid = False
    return None if valid else "RECONCILE_SOURCE_UNVERIFIED"
