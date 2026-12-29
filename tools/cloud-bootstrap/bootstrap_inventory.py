"""Public inventory and temporary imports for the repository's existing HCL."""

from __future__ import annotations

import json
import re
from collections.abc import Iterator
from pathlib import Path

from private_input import BootstrapError

UUID = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")
TABLES = {
    "access_app_ids": "cloudflare_zero_trust_access_application.owner",
    "access_policy_ids": "cloudflare_zero_trust_access_policy",
    "d1_databases": "cloudflare_d1_database.app",
}
POLICY_KEYS = {
    "model-router-inference": "model_router_inference",
    "github-owner": "github_owner",
    "fleet-receipt": "fleet_receipt",
    "recall-machine": "recall_machine",
    "storage-machine": "storage_machine",
    "books-convert": "books_convert",
    "api-programs": "api_programs",
}
STANDALONE = {
    "model-router-inference": "cloudflare_zero_trust_access_application.model_router_inference",
    "fleet-receipt": "cloudflare_zero_trust_access_application.fleet_receipt",
    "mail-hero-backup": "cloudflare_zero_trust_access_application.mail_hero_backup",
    "recall-machine": "cloudflare_zero_trust_access_application.recall_machine",
    "storage-machine": "cloudflare_zero_trust_access_application.storage_machine",
    "books-convert": "cloudflare_zero_trust_access_application.books_convert",
    "api-programs": "cloudflare_zero_trust_access_application.api_programs",
}
PLATFORM_ADDRESSES = {
    "cloudflare_zero_trust_access_service_token.codex_gateway",
    "cloudflare_zero_trust_access_policy.codex_gateway",
    "cloudflare_zero_trust_access_application.codex_gateway",
    "cloudflare_zero_trust_access_service_token.k3s_api",
    "cloudflare_zero_trust_access_policy.k3s_api",
    "cloudflare_zero_trust_access_application.k3s_api",
    "cloudflare_zero_trust_access_service_token.platform_deploy",
    "cloudflare_zero_trust_access_policy.platform_deploy",
    'cloudflare_zero_trust_access_application.platform_machine["runtime"]',
    'cloudflare_dns_record.platform["runtime"]',
    'cloudflare_dns_record.platform["k3s-api"]',
    "cloudflare_zero_trust_tunnel_cloudflared.platform_services",
    "cloudflare_zero_trust_tunnel_cloudflared_config.platform_services",
    "cloudflare_dns_record.platform_services",
}
# Personal MCP's operations connections (infra/access.tf): created by IaC, like the Codex inference identity.
OPERATIONS_ADDRESSES = {
    'cloudflare_zero_trust_access_application.personal_mcp_ops["personal-mcp-ops"]',
    'cloudflare_zero_trust_access_application.personal_mcp_ops["personal-mcp-ops-owner"]',
    "cloudflare_zero_trust_access_service_token.personal_mcp_ops",
    "cloudflare_zero_trust_access_policy.personal_mcp_ops",
    "cloudflare_zero_trust_access_service_token.personal_mcp_automation",
    "cloudflare_zero_trust_access_policy.personal_mcp_automation",
    # The Tasks Mac app's machine identity on the Tasks owner application.
    "cloudflare_zero_trust_access_service_token.tasks_mac",
    "cloudflare_zero_trust_access_policy.tasks_mac",
    # The owner's agent on the owner applications.
    "cloudflare_zero_trust_access_service_token.owner_agent",
    'cloudflare_zero_trust_access_policy.owner_agent["claude"]',
    'cloudflare_zero_trust_access_policy.owner_agent["claude-2"]',
}
MANAGED_ADDRESSES = (
    PLATFORM_ADDRESSES
    | OPERATIONS_ADDRESSES
    | {
        "cloudflare_zero_trust_access_identity_provider.github[0]",
        "cloudflare_zero_trust_access_identity_provider.email[0]",
        "cloudflare_email_routing_rule.mail_hero[0]",
    }
)


def resource_values(plan: dict) -> dict[str, dict]:
    def collect(module: dict) -> Iterator[tuple[str, dict]]:
        for item in module.get("resources", []):
            if item.get("mode") == "managed":
                yield item["address"], item.get("values", {})
        for child in module.get("child_modules", []):
            yield from collect(child)

    return dict(collect(plan.get("planned_values", {}).get("root_module", {})))


def application_buckets(storage: str) -> list[str]:
    """Read the flat name-to-description map used by the bucket resource in storage.tf."""
    block = re.search(r"(?ms)^[ \t]*r2_buckets\s*=\s*\{\n(.*?)^[ \t]*\}", storage)
    if block is None:
        raise BootstrapError("BUCKET_INVENTORY_INVALID")
    names = []
    for line in block.group(1).splitlines():
        if not line.strip() or line.lstrip().startswith(("#", "//")):
            continue
        entry = re.fullmatch(r'\s*"([a-z0-9-]+)"\s*=\s*"[^"]*"\s*,?\s*(?:(?:#|//).*)?', line)
        if not entry:
            raise BootstrapError("BUCKET_INVENTORY_INVALID")
        names.append(entry.group(1))
    if not names or len(names) != len(set(names)):
        raise BootstrapError("BUCKET_INVENTORY_INVALID")
    return names


def known_imports(resources: dict, values: dict, extra: dict | None = None) -> dict[str, str]:
    account, zone = resources["account_id"], resources["zone_id"]
    scope = "accounts/" + account
    imports = {}
    for table, prefix in TABLES.items():
        for name, identifier in resources.get(table, {}).items():
            suffix = "." + POLICY_KEYS.get(name, name) if table == "access_policy_ids" else "[" + json.dumps(name) + "]"
            imports[prefix + suffix] = (scope if table == "access_app_ids" else account) + "/" + identifier
    for name, address in STANDALONE.items():
        if name in resources.get("standalone_access_app_ids", {}):
            if name == "mail-hero-backup":
                address += "[0]"
            imports[address] = scope + "/" + resources["standalone_access_app_ids"][name]
    storage = Path(__file__).absolute().parents[2] / "infra/storage.tf"
    for name in application_buckets(storage.read_text()):
        imports["cloudflare_r2_bucket.app[" + json.dumps(name) + "]"] = account + "/" + name + "/default"
    for address, identifier in {**resources.get("managed_ids", {}), **(extra or {})}.items():
        if (
            address not in MANAGED_ADDRESSES
            or not isinstance(identifier, str)
            or (re.fullmatch(r"[0-9a-f]{32}", identifier) is None and UUID.fullmatch(identifier) is None)
        ):
            raise BootstrapError("ADOPT_ID_INVALID")
        if address.startswith(
            (
                "cloudflare_zero_trust_access_identity_provider.",
                "cloudflare_zero_trust_access_application.",
                "cloudflare_zero_trust_access_service_token.",
            )
        ):
            prefix = scope
        else:
            prefix = (
                zone if address.startswith(("cloudflare_dns_record.", "cloudflare_email_routing_rule.")) else account
            )
        imports[address] = prefix + "/" + identifier
    return imports


def import_hcl(imports: dict[str, str]) -> str:
    return "".join(
        "import {\n  to = " + address + "\n  id = " + json.dumps(identifier) + "\n}\n"
        for address, identifier in sorted(imports.items())
    )


def exported_resources(previous: dict, plan: dict, *, fresh: bool) -> dict:
    output = plan.get("planned_values", {}).get("outputs", {})
    try:
        audiences = output["access_aud"]["value"]
        databases = output["d1_database_ids"]["value"]
        if not isinstance(audiences, dict) or not isinstance(databases, dict):
            raise TypeError
        result = {
            "version": 1,
            "account_id": previous["account_id"],
            "zone_id": previous["zone_id"],
            "access_audiences": {name: audience for name, audience in audiences.items() if name != "mail-hero-backup"},
            "d1_databases": databases,
            "durable_objects": (
                {} if fresh and databases != previous["d1_databases"] else dict(previous["durable_objects"])
            ),
        }
        actual = resource_values(plan)
        for table, prefix in TABLES.items():
            if table == "d1_databases":
                continue
            entries = {}
            for address, value in actual.items():
                if table == "access_policy_ids":
                    if not address.startswith(prefix + ".") or address in MANAGED_ADDRESSES:
                        continue
                    name = address[len(prefix) + 1 :]
                    name = next((key for key, translated in POLICY_KEYS.items() if translated == name), name)
                else:
                    match = re.fullmatch(re.escape(prefix) + r'\["([a-z0-9-]+)"\]', address)
                    if not match:
                        continue
                    name = match[1]
                entries[name] = value["id"]
            result[table] = entries
        result["standalone_access_app_ids"] = {
            name: actual[address + ("[0]" if name == "mail-hero-backup" else "")]["id"]
            for name, address in STANDALONE.items()
            if address + ("[0]" if name == "mail-hero-backup" else "") in actual
        }
        result["managed_ids"] = {
            address: actual[address]["id"] for address in sorted(MANAGED_ADDRESSES) if address in actual
        }
        # References remain external until their rules are adopted by HCL. They cannot cross accounts.
        result["referenced_policy_ids"] = {} if fresh else dict(previous.get("referenced_policy_ids", {}))
        # Public client digests (infra/platform.tf) baked into independent VPS service images.
        digests = {} if fresh else dict(previous.get("access_client_digests", {}))
        for service, output_name in (("codex-gateway", "codex_gateway_client_digest"),):
            entry = output.get(output_name)
            digest = entry.get("value") if isinstance(entry, dict) else None
            if isinstance(digest, str) and re.fullmatch(r"[0-9a-f]{64}", digest):
                digests[service] = digest
        if digests:
            result["access_client_digests"] = digests
        # The owner agent's client ID, a public name, which the Workers list (tools/cloud-config/generate.py).
        agent = output.get("owner_agent_bootstrap")
        credentials = agent.get("value") if isinstance(agent, dict) else None
        client_id = credentials.get("client_id") if isinstance(credentials, dict) else None
        if not isinstance(client_id, str) and not fresh:
            client_id = previous.get("owner_agent_client_id")
        if isinstance(client_id, str) and re.fullmatch(r"[0-9a-f]{32}\.access", client_id):
            result["owner_agent_client_id"] = client_id
        return result
    except (KeyError, TypeError, ValueError):
        raise BootstrapError("INVENTORY_OUTPUT_INVALID") from None


def write_resources(path: Path, value: dict) -> None:
    lines = ["# Public account/resource identities; generated by cloud-bootstrap."]
    for name in ("version", "account_id", "zone_id", "owner_agent_client_id"):
        if name in value:
            lines.append(name + " = " + json.dumps(value[name]))
    for table, entries in value.items():
        if not isinstance(entries, dict):
            continue
        lines.extend(["", "[" + table + "]"])
        lines.extend(json.dumps(key) + " = " + json.dumps(item) for key, item in sorted(entries.items()))
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")
