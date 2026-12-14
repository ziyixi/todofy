"""Refuse unknown cloud objects before applying a fresh resource creation plan."""

from __future__ import annotations

from cloud_api import PageFetch, list_page
from private_input import BootstrapError

# The managed Access applications that may gate the Kubernetes hostname (infra/platform.tf).
HOSTNAME_APPS = (
    'cloudflare_zero_trust_access_application.platform_machine["runtime"]',
    "cloudflare_zero_trust_access_application.k3s_api",
)
# The managed Access applications that may gate paths on the data-plane services hostname (infra/platform.tf).
SERVICES_HOSTNAME_APPS = (
    "cloudflare_zero_trust_access_application.codex_gateway",
    "cloudflare_zero_trust_access_application.kv_store",
    'cloudflare_zero_trust_access_application.owner["newsletter-console"]',
)
PAGE_SIZE = 50
MAX_PAGES = 20
ENDPOINTS = {
    "cloudflare_d1_database": ("accounts", "d1/database"),
    "cloudflare_r2_bucket": ("accounts", "r2/buckets"),
    "cloudflare_zero_trust_access_application": ("accounts", "access/apps"),
    "cloudflare_zero_trust_access_policy": ("accounts", "access/policies"),
    "cloudflare_zero_trust_access_identity_provider": (
        "accounts",
        "access/identity_providers",
    ),
    "cloudflare_zero_trust_access_service_token": ("accounts", "access/service_tokens"),
    "cloudflare_zero_trust_tunnel_cloudflared": ("accounts", "cfd_tunnel"),
    "cloudflare_dns_record": ("zones", "dns_records"),
    "cloudflare_email_routing_rule": ("zones", "email/routing/rules"),
}


def _inventory(token: str, path: str, kind: str, page_fetch: PageFetch) -> list[dict]:
    """Bound both supported pagination forms; incomplete inventories cannot authorize create."""
    items: list[dict] = []
    total: int | None = None
    cursor: str | None = None
    seen_cursors: set[str] = set()
    for page in range(1, MAX_PAGES + 1):
        parameters: dict[str, str | int] = {"per_page": PAGE_SIZE}
        if kind == "cloudflare_r2_bucket":
            if cursor is not None:
                parameters["cursor"] = cursor
        else:
            parameters["page"] = page
        if kind == "cloudflare_zero_trust_tunnel_cloudflared":
            parameters["is_deleted"] = "false"
        document = page_fetch(token, path, parameters)
        if not isinstance(document, dict) or document.get("success") is not True:
            raise BootstrapError("FRESH_RESOURCE_INVENTORY_INVALID")
        rows, info = document.get("result"), document.get("result_info")
        if kind == "cloudflare_r2_bucket":
            if not isinstance(rows, dict):
                raise BootstrapError("FRESH_RESOURCE_INVENTORY_INVALID")
            if document.get("cursor") or rows.get("cursor"):
                # A cursor outside the documented result_info cannot be safely followed.
                raise BootstrapError("FRESH_RESOURCE_INVENTORY_INCOMPLETE")
            rows = rows.get("buckets")
        if not isinstance(rows, list) or len(rows) > PAGE_SIZE or any(not isinstance(row, dict) for row in rows):
            raise BootstrapError("FRESH_RESOURCE_INVENTORY_INVALID")
        if kind == "cloudflare_r2_bucket" and info is None:
            # R2 omits result_info when it has no continuation cursor.
            # Its documented maximum is the requested per_page, not a default page length.
            info = {}
        if not isinstance(info, dict):
            raise BootstrapError("FRESH_RESOURCE_INVENTORY_INCOMPLETE")
        items.extend(rows)
        if kind == "cloudflare_r2_bucket":
            cursor = info.get("cursor")
            if cursor is None or cursor == "":
                return items
            if not isinstance(cursor, str) or len(cursor) > 4096 or cursor in seen_cursors or not rows:
                raise BootstrapError("FRESH_RESOURCE_INVENTORY_INCOMPLETE")
            seen_cursors.add(cursor)
            continue
        reported = info.get("total_count")
        if (
            type(reported) is not int
            or reported < 0
            or info.get("page") != page
            or type(info.get("per_page")) is not int
            or not len(rows) <= info["per_page"] <= PAGE_SIZE
            or (total is not None and total != reported)
            or len(items) > reported
        ):
            raise BootstrapError("FRESH_RESOURCE_INVENTORY_INCOMPLETE")
        total = reported
        if len(items) == total:
            return items
        if not rows:
            raise BootstrapError("FRESH_RESOURCE_INVENTORY_INCOMPLETE")
    raise BootstrapError("FRESH_RESOURCE_INVENTORY_INCOMPLETE")


def _domains(item: dict) -> set[str]:
    """Access exposes primary, legacy and public destination domains."""
    domains = []
    if item.get("domain"):
        domains.append(item["domain"])
    legacy, destinations = (
        item.get("self_hosted_domains") or [],
        item.get("destinations") or [],
    )
    if not isinstance(legacy, list) or not isinstance(destinations, list):
        raise BootstrapError("FRESH_RESOURCE_INVENTORY_INVALID")
    domains.extend(legacy)
    for destination in destinations:
        if not isinstance(destination, dict):
            raise BootstrapError("FRESH_RESOURCE_INVENTORY_INVALID")
        if destination.get("type", "public") == "public" and destination.get("uri"):
            domains.append(destination["uri"])
    if any(not isinstance(value, str) for value in domains):
        raise BootstrapError("FRESH_RESOURCE_INVENTORY_INVALID")
    return {
        host.rstrip(".").lower() + slash + path for value in domains for host, slash, path in [value.partition("/")]
    }


def _recipients(item: dict) -> set[str]:
    matchers = item.get("matchers")
    if not isinstance(matchers, list) or any(not isinstance(value, dict) for value in matchers):
        raise BootstrapError("FRESH_RESOURCE_INVENTORY_INVALID")
    recipients = [
        value.get("value") for value in matchers if value.get("type") == "literal" and value.get("field") == "to"
    ]
    if any(not isinstance(value, str) or not value for value in recipients):
        raise BootstrapError("FRESH_RESOURCE_INVENTORY_INVALID")
    return set(recipients)


def _collision(kind: str, wanted: dict, actual: dict) -> bool:
    if kind == "cloudflare_email_routing_rule":
        return bool(_recipients(wanted) & _recipients(actual))
    if not isinstance(actual.get("name"), str):
        raise BootstrapError("FRESH_RESOURCE_INVENTORY_INVALID")
    if kind == "cloudflare_dns_record":
        # Any record type at this name can conflict with the new Tunnel CNAME.
        return wanted["name"].rstrip(".").lower() == actual["name"].rstrip(".").lower()
    if wanted["name"] == actual["name"]:
        return True
    return kind == "cloudflare_zero_trust_access_application" and bool(_domains(wanted) & _domains(actual))


def refuse_conflicts(plan: dict, token: str, account: str, zone: str, *, page_fetch: PageFetch = list_page) -> None:
    """Call after the existing scope/action gate and before applying a fresh saved plan."""
    inventories = {}
    for resource in plan.get("resource_changes", []):
        kind, change = resource.get("type"), resource.get("change", {})
        if kind not in ENDPOINTS or change.get("actions") != ["create"]:
            continue
        address, wanted = resource["address"], change.get("after")
        if not isinstance(wanted, dict) or (
            kind != "cloudflare_email_routing_rule" and (not isinstance(wanted.get("name"), str) or not wanted["name"])
        ):
            raise BootstrapError("FRESH_RESOURCE_IDENTITY_UNAVAILABLE", {"address": address})
        if kind == "cloudflare_email_routing_rule" and not _recipients(wanted):
            raise BootstrapError("FRESH_RESOURCE_IDENTITY_UNAVAILABLE", {"address": address})
        try:
            if kind not in inventories:
                scope, endpoint = ENDPOINTS[kind]
                identifier = account if scope == "accounts" else zone
                inventories[kind] = _inventory(token, f"/{scope}/{identifier}/{endpoint}", kind, page_fetch)
            if any(_collision(kind, wanted, actual) for actual in inventories[kind]):
                raise BootstrapError("FRESH_RESOURCE_NAME_CONFLICT")
        except BootstrapError as error:
            raise BootstrapError(str(error), {"address": address}) from None


def refuse_hostname_conflicts(
    plan: dict,
    token: str,
    account: str,
    zone: str,
    hostname: str,
    *,
    page_fetch: PageFetch = list_page,
    dns_address: str = 'cloudflare_dns_record.platform["k3s-api"]',
    app_addresses: tuple[str, ...] = HOSTNAME_APPS,
) -> None:
    """Check a platform hostname only when its DNS or an Access destination for it is introduced. The managed
    applications that may hold the hostname (app_addresses) are not conflicts, so one can hand it to another."""
    changes = {item.get("address"): item.get("change", {}) for item in plan.get("resource_changes", [])}
    dns = changes.get(dns_address, {})
    apps = [changes.get(address, {}) for address in app_addresses]
    added = any(
        app.get("actions") in (["create"], ["update"])
        and hostname in {uri.partition("/")[0] for uri in _domains(app.get("after") or {})}
        and hostname not in {uri.partition("/")[0] for uri in _domains(app.get("before") or {})}
        for app in apps
    )
    if dns.get("actions") != ["create"] and not added:
        return
    dns_id = None if dns.get("actions") == ["create"] else (dns.get("after") or {}).get("id")
    app_ids = {(app.get(side) or {}).get("id") for app in apps for side in ("before", "after")} - {None, ""}
    records = _inventory(token, f"/zones/{zone}/dns_records", "cloudflare_dns_record", page_fetch)
    for record in records:
        name = record.get("name")
        if not isinstance(name, str):
            raise BootstrapError("FRESH_RESOURCE_INVENTORY_INVALID")
        if name.rstrip(".").lower() == hostname and (not dns_id or record.get("id") != dns_id):
            raise BootstrapError("PLATFORM_HOSTNAME_CONFLICT")
    # Worker Domains is a SinglePage endpoint; hostname is documented, page/per_page are not.
    document = page_fetch(token, f"/accounts/{account}/workers/domains", {"hostname": hostname})
    domains = document.get("result") if isinstance(document, dict) else None
    if (
        not isinstance(document, dict)
        or document.get("success") is not True
        or not isinstance(domains, list)
        or len(domains) > PAGE_SIZE
        or any(not isinstance(domain, dict) for domain in domains)
    ):
        raise BootstrapError("FRESH_RESOURCE_INVENTORY_INVALID")
    info = document.get("result_info") or {}
    if not isinstance(info, dict) or info.get("cursor") or info.get("total_pages") not in (None, 0, 1):
        raise BootstrapError("FRESH_RESOURCE_INVENTORY_INCOMPLETE")
    for domain in domains:
        name = domain.get("hostname")
        if not isinstance(name, str):
            raise BootstrapError("FRESH_RESOURCE_INVENTORY_INVALID")
        if name.rstrip(".").lower() == hostname:
            raise BootstrapError("PLATFORM_HOSTNAME_CONFLICT")
    applications = _inventory(
        token, f"/accounts/{account}/access/apps", "cloudflare_zero_trust_access_application", page_fetch
    )
    for application in applications:
        if application.get("id") in app_ids:
            continue
        hosts = {uri.partition("/")[0] for uri in _domains(application)}
        if any(host == hostname or (host.startswith("*.") and hostname.endswith(host[1:])) for host in hosts):
            raise BootstrapError("PLATFORM_HOSTNAME_CONFLICT")
