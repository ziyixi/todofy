"""Strict public deployment profiles; no credentials, network calls or implicit env."""

from __future__ import annotations

import ipaddress
import re
import tomllib
from pathlib import Path
from typing import NoReturn

DAEMON_UNITS = {
    "k3s": "k3s.service",
    "ssh": "ssh.service",
    "cloudflared": "cloudflared.service",
}
MANAGED_ADDRESSES = frozenset(
    {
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
        'cloudflare_zero_trust_access_application.personal_mcp_ops["personal-mcp-ops"]',
        'cloudflare_zero_trust_access_application.personal_mcp_ops["personal-mcp-ops-owner"]',
        "cloudflare_zero_trust_access_service_token.personal_mcp_ops",
        "cloudflare_zero_trust_access_policy.personal_mcp_ops",
        "cloudflare_zero_trust_access_service_token.personal_mcp_automation",
        "cloudflare_zero_trust_access_policy.personal_mcp_automation",
        "cloudflare_zero_trust_access_service_token.tasks_mac",
        "cloudflare_zero_trust_access_policy.tasks_mac",
        "cloudflare_zero_trust_access_service_token.owner_agent",
        'cloudflare_zero_trust_access_policy.owner_agent["claude"]',
        'cloudflare_zero_trust_access_policy.owner_agent["claude-2"]',
        "cloudflare_zero_trust_access_identity_provider.github[0]",
        "cloudflare_zero_trust_access_identity_provider.email[0]",
        "cloudflare_email_routing_rule.mail_hero[0]",
    }
)


class ProfileError(ValueError):
    """Only a field or filename is safe to include in a public diagnostic."""


def fail(field: str) -> NoReturn:
    raise ProfileError(f"Invalid cloud configuration field: {field}")


def require(condition: bool, field: str) -> None:
    """`fail` unless `condition`; where the type checker must learn from the check, `if not ...: fail(...)`."""
    if not condition:
        fail(field)


def read_public(path: Path) -> dict:
    require(path.is_file() and not path.is_symlink(), path.name)
    require(not any(parent.is_symlink() for parent in path.parents), path.name)
    require(path.stat().st_size <= 65536, path.name)
    try:
        return tomllib.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeError, tomllib.TOMLDecodeError) as error:
        raise ProfileError(f"Cannot read public configuration: {path.name}") from error


def fields(value: object, expected: set[str], field: str, optional: set[str] | None = None) -> dict:
    if not isinstance(value, dict):
        fail(field)
    require(expected <= set(value) <= expected | (optional or set()), field)
    return value


def hostname(value: object, field: str) -> str:
    if not (isinstance(value, str) and len(value) <= 253):
        fail(field)
    require(
        re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+", value)
        is not None,
        field,
    )
    try:
        ipaddress.ip_address(value)
    except ValueError:
        pass
    else:
        require(False, field)
    require(value.rsplit(".", 1)[-1].isalpha(), field)
    return value


def load_profile(root: Path) -> dict:
    value = fields(
        read_public(root / "config/cloud.toml"),
        {"version", "zone", "repository", "access_issuer", "workers_dev_subdomain", "platform_hostname", "vps"},
        "cloud",
    )
    require(type(value["version"]) is int and value["version"] == 1, "cloud.version")
    zone = hostname(value["zone"], "cloud.zone")
    platform = hostname(value["platform_hostname"], "cloud.platform_hostname")
    require(platform.endswith("." + zone), "cloud.platform_hostname")
    require(
        isinstance(value["repository"], str)
        and re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?/[a-z0-9][a-z0-9_.-]{0,99}", value["repository"])
        is not None,
        "cloud.repository",
    )
    require(
        isinstance(value["access_issuer"], str)
        and re.fullmatch(r"https://[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cloudflareaccess\.com", value["access_issuer"])
        is not None,
        "cloud.access_issuer",
    )
    require(
        isinstance(value["workers_dev_subdomain"], str)
        and re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", value["workers_dev_subdomain"]) is not None,
        "cloud.workers_dev_subdomain",
    )
    vps = fields(
        value["vps"],
        {"platform_runtime_host", "k3s_api_host", "namespace", "state_root", "observer_node_key", "expected_daemons"},
        "cloud.vps",
        optional={"platform_services_host"},
    )
    runtime_host = hostname(vps["platform_runtime_host"], "cloud.vps.platform_runtime_host")
    require(runtime_host.endswith("." + zone) and runtime_host != platform, "cloud.vps.platform_runtime_host")
    api_host = hostname(vps["k3s_api_host"], "cloud.vps.k3s_api_host")
    require(api_host.endswith("." + zone) and api_host not in {runtime_host, platform}, "cloud.vps.k3s_api_host")
    if "platform_services_host" in vps:
        services_host = hostname(vps["platform_services_host"], "cloud.vps.platform_services_host")
        require(
            services_host.endswith("." + zone) and services_host not in {runtime_host, api_host, platform},
            "cloud.vps.platform_services_host",
        )
    for key in ("namespace", "observer_node_key"):
        require(
            isinstance(vps[key], str) and re.fullmatch(r"[a-z][a-z0-9-]{0,62}", vps[key]) is not None,
            "cloud.vps." + key,
        )
    require(
        isinstance(vps["state_root"], str)
        and re.fullmatch(r"/(?:srv|var/lib)/[a-z][a-z0-9-]{0,62}", vps["state_root"]) is not None,
        "cloud.vps.state_root",
    )
    daemons = vps["expected_daemons"]
    require(
        isinstance(daemons, list)
        and 2 <= len(daemons) <= 3
        and all(isinstance(name, str) and name in DAEMON_UNITS for name in daemons)
        and len(set(daemons)) == len(daemons)
        and {"k3s", "ssh"} <= set(daemons),
        "cloud.vps.expected_daemons",
    )
    return value


def identifiers(value: object, field: str, pattern: str) -> dict[str, str]:
    if not isinstance(value, dict):
        fail(field)
    for name, identifier in value.items():
        require(re.fullmatch(r"[a-z][a-z0-9-]{0,63}", name) is not None, field)
        require(isinstance(identifier, str) and re.fullmatch(pattern, identifier) is not None, f"{field}.{name}")
        require(set(identifier.replace("-", "")) != {"0"}, f"{field}.{name}")
    require(len(value.values()) == len(set(value.values())), field)
    return value


def vps_services(root: Path) -> list[str]:
    """The apps that run on the VPS from an image of their own."""
    manifests = sorted(root.glob("*/app.toml"))
    return [path.parent.name for path in manifests if tomllib.loads(path.read_text()).get("target") == "vps"]


def image_repository(profile: dict, app: str) -> str:
    return f"ghcr.io/{profile['repository']}-{app}"


# A new package of the registry starts private, k3s pulls without a login, and only the owner in a browser can open a
# package. So a service may keep its images in the platform's, which is open: `image` in its app.toml then names that
# one, and the tags of its images begin with its own name.
SHARED_PACKAGE = "platform"


def image_package(root: Path, app: str) -> str:
    """The app in whose package this app's images are: itself, or the platform."""
    image = tomllib.loads((root / app / "app.toml").read_text()).get("image", "")
    return SHARED_PACKAGE if image.endswith("-" + SHARED_PACKAGE) else app


def image_tag(package: str, app: str) -> str:
    """The tag of the app's newest image in that package; `<tag>-<commit>` is the one of a commit."""
    return "service" if package == app else app


def deployment_urls(profile: dict) -> dict[str, str]:
    return {
        "website_url": "https://www." + profile["zone"],
        "relay_url": "https://ziyixi-notion-publish." + profile["workers_dev_subdomain"] + ".workers.dev",
    }


# A Worker's further Access connections: app.toml [[access]] rules of kind "connection", keyed "<worker>-<name>", each a
# whole-host application beside the Worker's own with an audience of its own. The Worker's [vars] name each by its
# name: <NAME>_HOST (the connection's host) and <NAME>_ACCESS_AUDIENCE (its exact audience; empty until the Infra apply
# that creates the application records it). catalog.py, generate.py and infra_state.py share these two functions.
CONNECTION_NAME = re.compile(r"[a-z][a-z0-9]*(?:-[a-z0-9]+)*")
CONNECTION_AUDIENCE = re.compile(r"([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*)_ACCESS_AUDIENCE")


def connection_vars(worker: str, key: str) -> tuple[str, str]:
    """The [vars] names of the connection `key` of `worker`: (its host, its audience)."""
    require(
        isinstance(worker, str)
        and isinstance(key, str)
        and key.startswith(worker + "-")
        and CONNECTION_NAME.fullmatch(key[len(worker) + 1 :]) is not None,
        "Access connection key",
    )
    name = key[len(worker) + 1 :].upper().replace("-", "_")
    return name + "_HOST", name + "_ACCESS_AUDIENCE"


def connection_key(worker: str, variable: str) -> str | None:
    """The access_aud key of the connection whose audience the Worker var `variable` holds, or None for any other
    var."""
    match = CONNECTION_AUDIENCE.fullmatch(variable)
    return None if match is None else worker + "-" + match.group(1).lower().replace("_", "-")


SECRET_FIELDS = ("personal_secrets", "manual_secrets", "optional_secrets", "owner_machine_secrets")
# The owner's Access identity: the only bindings a Worker may borrow from another Worker's map (identity_from).
IDENTITY_SECRETS = frozenset({"ACCESS_OWNER", "ACCESS_OWNER_ALIASES"})


def worker_secret_specs(root: Path) -> dict[str, dict]:
    """Public deploy binding declarations from app manifests (the GitHub <APP>_WORKER_SECRETS maps); never reads
    secret values. Owner-machine secrets are left out on purpose: see owner_machine_secrets.

    A Worker that declares `identity_from = "<worker>"` has no GitHub map of its own: its spec names the source
    Worker's map and `identity_from`, and it may declare only the owner's identity (ACCESS_OWNER, optional
    ACCESS_OWNER_ALIASES). The deploy takes exactly those keys from the source map (worker-secrets.mjs), so no other
    binding of the source can reach it, and bootstrap never writes a map for it (github_secrets.py)."""
    return {name: declared["spec"] for name, declared in _worker_secret_declarations(root).items()}


def owner_machine_secrets(root: Path) -> dict[str, list[str]]:
    """Per Worker, the secrets only the owner puts, from their own machine (`wrangler secret put`), such as
    mailsort's Gmail grant. They are never part of a GitHub secret or a deploy; the drift check still expects them
    (optional, since they may not be put yet), and bootstrap refuses them in its private input."""
    return {
        name: declared["owner_machine"]
        for name, declared in _worker_secret_declarations(root).items()
        if declared["owner_machine"]
    }


def _worker_secret_declarations(root: Path) -> dict[str, dict]:
    result: dict[str, dict] = {}
    for manifest in sorted(root.glob("*/app.toml")):
        for worker in read_public(manifest).get("workers", []):
            relative = worker.get("config")
            require(
                isinstance(relative, str)
                and relative.startswith(manifest.parent.name + "/")
                and relative.endswith("/wrangler.toml")
                and "\\" not in relative
                and all(part and not part.startswith(".") for part in relative.split("/")),
                "worker secret config",
            )
            config = read_public(root / relative)
            name = config.get("name")
            if not (isinstance(name, str) and name not in result):
                fail("worker secret name")
            declarations = {}
            for field in SECRET_FIELDS:
                bindings = worker.get(field, [])
                require(
                    isinstance(bindings, list)
                    and all(
                        isinstance(binding, str) and re.fullmatch(r"[A-Z][A-Z0-9_]{0,63}", binding)
                        for binding in bindings
                    )
                    and len(bindings) == len(set(bindings)),
                    "worker." + field,
                )
                declarations[field] = set(bindings)
            personal, manual, optional, owner_machine = (declarations[field] for field in SECRET_FIELDS)
            require(
                not personal & manual and optional <= personal | manual and not owner_machine & (personal | manual),
                "worker secret declarations",
            )
            prefix = {"home": "DASHBOARD", "ziyixi-website": "WEBSITE", "ziyixi-notion-publish": "WEBSITE_RELAY"}.get(
                name, name.upper().replace("-", "_")
            )
            source = worker.get("identity_from")
            if source is not None:
                require(
                    isinstance(source, str)
                    and re.fullmatch(r"[a-z][a-z0-9-]{0,63}", source) is not None
                    and source != name
                    and "ACCESS_OWNER" in personal
                    and personal <= IDENTITY_SECRETS
                    and optional <= {"ACCESS_OWNER_ALIASES"}
                    and not manual
                    and not owner_machine,
                    "worker.identity_from",
                )
            result[name] = {
                "spec": {
                    "github_secret": prefix + "_WORKER_SECRETS",
                    "required": sorted((personal | manual) - optional),
                    "optional": sorted(optional),
                },
                "owner_machine": sorted(owner_machine),
                "identity_from": source,
            }
    # A borrowed identity names its source's map; the source must hold its own map with that identity.
    borrowed = {name: declared.pop("identity_from") for name, declared in result.items()}
    for name, source in borrowed.items():
        if source is None:
            continue
        origin = result.get(source)
        if not (
            origin is not None
            and borrowed[source] is None
            and "ACCESS_OWNER" in origin["spec"]["required"]
            and set(result[name]["spec"]["optional"]) <= set(origin["spec"]["optional"])
        ):
            fail("worker.identity_from")
        result[name]["spec"] = {
            **result[name]["spec"],
            "github_secret": origin["spec"]["github_secret"],
            "identity_from": source,
        }
    return result


def load_resources(root: Path) -> dict:
    value = fields(
        read_public(root / "config/resources.toml"),
        {"version", "account_id", "zone_id", "access_audiences", "d1_databases", "durable_objects"},
        "resources",
        {
            "access_app_ids",
            "access_policy_ids",
            "standalone_access_app_ids",
            "referenced_policy_ids",
            "managed_ids",
            "access_client_digests",
            "owner_agent_client_id",
        },
    )
    require(type(value["version"]) is int and value["version"] == 1, "resources.version")
    for key in ("account_id", "zone_id"):
        require(
            isinstance(value[key], str) and re.fullmatch(r"[0-9a-f]{32}", value[key]) is not None, "resources." + key
        )
        require(set(value[key]) != {"0"}, "resources." + key)
    identifiers(value["access_audiences"], "resources.access_audiences", r"[0-9a-f]{64}")
    identifiers(value["d1_databases"], "resources.d1_databases", r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")
    identifiers(value["durable_objects"], "resources.durable_objects", r"[0-9a-f]{32}")
    for key in ("access_app_ids", "access_policy_ids", "standalone_access_app_ids", "referenced_policy_ids"):
        if key in value:
            identifiers(value[key], "resources." + key, r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")
    # A machine application's one service token, as the SHA-256 of its client ID (infra outputs, e.g. codex-gateway).
    digests = identifiers(value.get("access_client_digests", {}), "resources.access_client_digests", r"[0-9a-f]{64}")
    require(set(digests) <= set(value["access_audiences"]), "resources.access_client_digests")
    # The owner agent's Access service token by its client ID (infra/access.tf), a public name and no secret. Without
    # it, as before the Infra apply that creates it, no Worker lets the agent in.
    agent = value.get("owner_agent_client_id")
    require(
        agent is None or (isinstance(agent, str) and re.fullmatch(r"[0-9a-f]{32}\.access", agent) is not None),
        "resources.owner_agent_client_id",
    )
    managed = value.get("managed_ids", {})
    require(isinstance(managed, dict) and set(managed) <= MANAGED_ADDRESSES, "resources.managed_ids")
    for address, identifier in managed.items():
        require(
            isinstance(identifier, str)
            and re.fullmatch(r"(?:[0-9a-f]{32}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})", identifier) is not None
            and set(identifier.replace("-", "")) != {"0"},
            "resources.managed_ids." + address,
        )
    return value
