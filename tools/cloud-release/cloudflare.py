"""Compare declared public Worker configuration with its actual provider identity."""

import hashlib
import json
import re
import time
from datetime import UTC, datetime
from typing import TypedDict

from api import Api, ReleaseError, http_status

DO_KEYS = {
    "RouterEngine": "model-router-engine",
    "FleetState": "fleet-state",
    "HomeState": "home-state",
    "MailCoordinator": "mail-coordinator",
    "TodofyCore": "todofy-core-do",
    "WatchState": "watch-state",
    "MailsortState": "mailsort-state",
    "RecallState": "recall-state",
    "StorageState": "storage-state",
    "SubscriptionStore": "personal-mcp-subscriptions",
    "TaskJobs": "tasks-jobs",
    "LinksBackup": "links-backup",
    "BooksState": "books-state",
    "PianoState": "piano-state",
    "ApiState": "api-state",
    "FlowsState": "flows-state",
    "MemoryState": "memory-state",
    "MoneyState": "money-state",
    "TracesState": "traces-state",
}
# Seconds between the reads of a deployment that does not match yet. For a few seconds after a deploy, Cloudflare can
# still answer with the version it served before (12-10: six releases failed 2 s after a good deploy and passed on the
# next run), or answer a read of the Worker or its resources with 404 (12-10: Home's receipt, 2 s after a good deploy),
# so a mismatch or a 404 is read again before it fails the release. The waits are those of worker_release.py (12-11: two
# releases read the old and the new version in turn for more than 30 s).
READBACK_WAITS = (5, 10, 15, 30, 30)
INSTANT = re.compile(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z")


class Observation(TypedDict):
    """One deployed Worker as observe() reads it: its live version, what differs from the release, the Durable Object
    namespaces its bindings name, and every binding's name."""

    script: str
    version_id: str
    changes: list[dict[str, str]]
    namespaces: dict[str, object]
    names: set[str]


def read_back(api: Api, path: str) -> object:
    """A read after a deploy: a 404 is read again after READBACK_WAITS before it fails the release."""
    for wait in READBACK_WAITS:
        try:
            return api.call(path)
        except ReleaseError as error:
            if http_status(error) != 404:
                raise
        time.sleep(wait)
    return api.call(path)


def digest(value: object) -> str:
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def deployment_version(result: object) -> str:
    deployments = result.get("deployments") if isinstance(result, dict) else None
    if not isinstance(deployments, list) or not deployments:
        raise ReleaseError("WORKER_DEPLOYMENT_MISSING")
    versions = deployments[0].get("versions")
    if not isinstance(versions, list) or len(versions) != 1 or versions[0].get("percentage") != 100:
        raise ReleaseError("WORKER_TRAFFIC_SPLIT")
    version = versions[0].get("version_id")
    if not isinstance(version, str) or not re.fullmatch(r"[0-9a-f-]{36}", version):
        raise ReleaseError("WORKER_VERSION_INVALID")
    return version


def target(binding: dict) -> object:
    kind = binding.get("type")
    if kind == "d1":
        return binding.get("id", binding.get("database_id"))
    if kind == "r2_bucket":
        return binding.get("bucket_name")
    if kind == "durable_object_namespace":
        return binding.get("namespace_id")
    if kind == "service":
        return service_target(binding)
    return None


def service_target(binding: dict) -> list[object]:
    # Default environments are equivalent; props are compared only when the API exposes them.
    return [
        binding.get("service"),
        binding.get("entrypoint"),
        binding.get("environment") or "production",
        binding.get("props") if binding.get("props") is not None else {},
    ]


def expected_targets(config: dict, resources: dict) -> dict[str, tuple[str, object]]:
    result = {}
    for binding in config.get("d1_databases", []):
        result[binding["binding"]] = ("d1", binding["database_id"])
    for binding in config.get("r2_buckets", []):
        result[binding["binding"]] = ("r2_bucket", binding["bucket_name"])
    for binding in config.get("services", []):
        result[binding["binding"]] = ("service", service_target(binding))
    for binding in config.get("durable_objects", {}).get("bindings", []):
        identifier = resources.get("durable_objects", {}).get(DO_KEYS.get(binding["class_name"]))
        if identifier is not None:
            result[binding["name"]] = ("durable_object_namespace", identifier)
    return result


def live_bindings(bindings: object) -> dict[str, dict]:
    """A version's bindings by name; anything but a bounded list of uniquely named bindings is refused."""
    if not isinstance(bindings, list) or len(bindings) > 100:
        raise ReleaseError("WORKER_BINDINGS_INVALID")
    live = {item["name"]: item for item in bindings if isinstance(item, dict) and isinstance(item.get("name"), str)}
    if len(live) != len(bindings):
        raise ReleaseError("WORKER_BINDINGS_INVALID")
    return live


def binding_differences(
    config: dict, desired: dict, resources: dict, bindings: object, sha: str | None, *, tree: str | None = None
) -> list[dict[str, str]]:
    """What differs between the desired bindings and a version's live ones. A `sha` of None, as the account inventory
    passes for a Worker without a live BUILD_SHA, matches only a missing build identity."""
    live = live_bindings(bindings)
    changes = []
    expected = {item["name"]: item for item in desired["bindings"]}
    for name, binding in expected.items():
        actual = live.get(name)
        if actual is None:
            if not binding.get("optional"):
                # A secret the deploy step writes from its own inputs (`source: deploy`, outside the secret
                # manifest, such as a derived key) is added by the release like a binding; the manifest's
                # secrets, which lose `source` in release_inputs, still need manual recovery.
                if binding["type"] != "secret_text":
                    reason = "BINDING_MISSING"
                elif binding.get("source") == "deploy":
                    reason = "DEPLOY_SECRET_MISSING"
                else:
                    reason = "SECRET_MISSING"
                changes.append({"field": name, "reason": reason})
        elif actual.get("type") != binding["type"]:
            changes.append({"field": name, "reason": "BINDING_TYPE_CHANGED"})
    for name in sorted(set(live) - set(expected)):
        changes.append({"field": name, "reason": "BINDING_UNDECLARED"})
    for name, value in config.get("vars", {}).items():
        actual = live.get(name, {})
        actual_value = actual.get("text") if isinstance(value, str) else actual.get("json")
        if not isinstance(value, str) and isinstance(actual_value, str):
            try:
                actual_value = json.loads(actual_value)
            except ValueError:
                actual_value = None
        if actual_value != value:
            changes.append({"field": name, "reason": "PUBLIC_VAR_CHANGED"})
    if "BUILD_SHA" in expected and live.get("BUILD_SHA", {}).get("text") != sha:
        changes.append({"field": "BUILD_SHA", "reason": "BUILD_IDENTITY_CHANGED"})
    # A Worker that answers its code tree (Tasks) runs the selected source's tree; no tree given never matches.
    if "BUILD_TREE" in expected and (tree is None or live.get("BUILD_TREE", {}).get("text") != tree):
        changes.append({"field": "BUILD_TREE", "reason": "BUILD_IDENTITY_CHANGED"})
    for name, (kind, wanted) in expected_targets(config, resources).items():
        if name in expected and name not in live:
            # A new binding: BINDING_MISSING above reports it, and the release adds
            # it. Only a live binding can point at another target.
            continue
        actual = live.get(name, {})
        actual_target = target(actual)
        if kind == "service" and "props" not in actual and isinstance(wanted, list):
            # Both version and settings APIs can omit deployed service props.
            # Absence supplies no evidence about their value.
            actual_target = service_target(actual)[:3]
            wanted = wanted[:3]
        if actual.get("type") != kind or actual_target != wanted:
            changes.append(
                {
                    "field": name,
                    "reason": "STATEFUL_BINDING_CHANGED"
                    if kind in {"d1", "r2_bucket", "durable_object_namespace"}
                    else "BINDING_TARGET_CHANGED",
                }
            )
    return changes


def past_instant(value: str) -> bool:
    """Whether an owner's variable holds an RFC 3339 instant already past, a window that closed by itself (Home's
    passkey registration window; config/github-variables.toml `past_instant`)."""
    try:
        return INSTANT.fullmatch(value) is not None and datetime.fromisoformat(value) <= datetime.now(UTC)
    except ValueError:
        return False


def same_switch(live: object, value: str) -> bool:
    """Whether the live switch is what the deploy wrapper sends for the owner's variable: the value itself, or `closed`
    for a window whose instant has passed (an earlier release sent the instant while it was ahead)."""
    return live == value or (live == "closed" and past_instant(value))


def observe(
    api: Api,
    config: dict,
    desired: dict,
    resources: dict,
    sha: str,
    *,
    baseline: dict | None = None,
    operational: dict[str, str] | None = None,
    tree: str | None = None,
) -> Observation:
    base = "/accounts/" + config["account_id"] + "/workers/scripts/" + config["name"]
    version = deployment_version(api.call(base + "/deployments"))
    details = api.call(base + "/versions/" + version)
    bindings = details.get("resources", {}).get("bindings") if isinstance(details, dict) else None
    changes = binding_differences(config, desired, resources, bindings, sha, tree=tree)
    live = live_bindings(bindings)
    for name, value in (operational or {}).items():
        if not same_switch(live.get(name, {}).get("text"), value):
            changes.append({"field": name, "reason": "OPERATIONAL_SWITCH_CHANGED"})
    schedules = api.call(base + "/schedules")
    rows = schedules.get("schedules") if isinstance(schedules, dict) else schedules
    if not isinstance(rows, list) or any(not isinstance(item.get("cron"), str) for item in rows):
        raise ReleaseError("WORKER_SCHEDULES_INVALID")
    if sorted(item["cron"] for item in rows) != desired["crons"]:
        changes.append({"field": "crons", "reason": "SCHEDULE_CHANGED"})
    flags = api.call(base + "/subdomain")
    if not isinstance(flags, dict):
        raise ReleaseError("WORKER_SUBDOMAIN_INVALID")
    for key, field in (
        ("enabled", "workers_dev"),
        ("previews_enabled", "preview_urls"),
    ):
        if flags.get(key) != desired[field]:
            changes.append({"field": field, "reason": "EXPOSURE_CHANGED"})
    namespaces = {
        DO_KEYS[binding["class_name"]]: live[binding["name"]].get("namespace_id")
        for binding in config.get("durable_objects", {}).get("bindings", [])
        if binding["class_name"] in DO_KEYS and binding["name"] in live
    }
    if baseline:
        if namespaces != baseline.get("namespaces", {}):
            changes.append({"field": "namespaces", "reason": "STATEFUL_BINDING_CHANGED"})
        if version != baseline.get("version_id"):
            changes.append({"field": "version", "reason": "WORKER_VERSION_CHANGED"})
    if any(not isinstance(value, str) or not re.fullmatch(r"[0-9a-f]{32}", value) for value in namespaces.values()):
        raise ReleaseError("WORKER_NAMESPACE_INVALID")
    return {
        "script": config["name"],
        "version_id": version,
        "changes": changes,
        "namespaces": namespaces,
        "names": set(live),
    }


def verify(
    api: Api,
    config: dict,
    desired: dict,
    resources: dict,
    sha: str,
    *,
    operational: dict[str, str] | None = None,
    tree: str | None = None,
) -> dict[str, object]:
    result = settled_observation(api, config, desired, resources, sha, operational=operational, tree=tree)
    return {
        "script": result["script"],
        "version_id": result["version_id"],
        "config_hash": digest(config),
        "namespaces": result["namespaces"],
    }


def settled_observation(
    api: Api,
    config: dict,
    desired: dict,
    resources: dict,
    sha: str,
    *,
    operational: dict[str, str] | None,
    tree: str | None,
) -> Observation:
    """The just-deployed Worker once it matches the release: a mismatch or a 404 (its new version not readable yet)
    is a lag, read again after READBACK_WAITS; the last read's error or mismatch fails the release."""
    for wait in READBACK_WAITS:
        try:
            result = observe(api, config, desired, resources, sha, operational=operational, tree=tree)
        except ReleaseError as error:
            if http_status(error) != 404:
                raise
        else:
            if not result["changes"]:
                return result
        time.sleep(wait)
    result = observe(api, config, desired, resources, sha, operational=operational, tree=tree)
    if result["changes"]:
        raise ReleaseError("WORKER_CONFIGURATION_NOT_VERIFIED")
    return result


def verify_resources(api: Api, resources: dict, configs: list[dict]) -> dict[str, object]:
    """Missing persistent resources need recovery; never recreate them during a release."""
    account = resources["account_id"]
    databases = {item["database_id"] for config in configs for item in config.get("d1_databases", [])}
    buckets = {item["bucket_name"] for config in configs for item in config.get("r2_buckets", [])}
    verified_databases: list[str] = []
    verified_buckets: dict[str, str] = {}
    for identifier in sorted(databases):
        value = read_back(api, "/accounts/" + account + "/d1/database/" + identifier)
        if not isinstance(value, dict) or value.get("uuid") != identifier:
            raise ReleaseError("D1_IDENTITY_CHANGED")
        verified_databases.append(identifier)
    for name in sorted(buckets):
        value = read_back(api, "/accounts/" + account + "/r2/buckets/" + name)
        if not isinstance(value, dict) or value.get("name") != name:
            raise ReleaseError("R2_IDENTITY_CHANGED")
        created = value.get("creation_date")
        if not isinstance(created, str) or len(created) > 64:
            raise ReleaseError("R2_IDENTITY_UNAVAILABLE")
        verified_buckets[name] = created
    return {"account_id": account, "databases": verified_databases, "buckets": verified_buckets}


def routes_differences(
    api: Api,
    account: str,
    zone_id: str,
    worker: str,
    desired: dict,
    *,
    remove: tuple[str, ...] = (),
    take: tuple[str, ...] = (),
) -> list[dict[str, str]]:
    domains = read_back(api, "/accounts/" + account + "/workers/domains")
    if not isinstance(domains, list):
        raise ReleaseError("WORKER_DOMAINS_INVALID")
    routes = read_back(api, "/zones/" + zone_id + "/workers/routes")
    if not isinstance(routes, list):
        raise ReleaseError("WORKER_ROUTES_INVALID")
    changes = []
    for rows, key, owner, category, kind, field, prefix, reason in (
        (domains, "hostname", "service", "custom_domains", "worker", "domains", "DOMAIN", "CUSTOM_DOMAIN_CHANGED"),
        (routes, "pattern", "script", "routes", "route", "routes", "ROUTE", "ZONE_ROUTE_CHANGED"),
    ):
        wanted = desired[category]
        actual = sorted(item[key] for item in rows if item.get(owner) == worker)
        if actual == wanted:
            continue
        extra = set(actual) - set(wanted)
        # Wrangler leaves an empty category untouched. The last name needs a manual change.
        if extra and (not wanted or extra.difference(remove)):
            reason = prefix + "_REMOVAL_REQUIRED"
        if any(
            item.get(key) in wanted and item.get(owner) != worker and kind + ":" + item[key] not in take
            for item in rows
        ):
            reason = prefix + "_OWNERSHIP_CONFLICT"
        changes.append({"field": field, "reason": reason})
    return changes
