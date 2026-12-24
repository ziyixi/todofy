"""Exact account inventory derived from public deployment inputs; no automatic adoption."""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
from collections.abc import Collection
from pathlib import Path
from typing import TYPE_CHECKING, Any

from catalog import REPO, Catalog, fail, load_catalog, read_toml, require
from cloud_profile import load_resources

sys.path.insert(0, str(REPO / "tools/cloud-release"))
# Durable Object class -> its config/resources.toml key: the one list the release comparison also uses.
from cloudflare import DO_KEYS, binding_differences, routes_differences

if TYPE_CHECKING:
    from api import Api

# Workers awaiting namespace capture. Their Worker and buckets stay registered but may be absent;
# namespaces are ignored until their first deployment assigns IDs. Record those IDs in config/resources.toml
# and clear the corresponding names here. CHECK_ONLY controls release readiness independently.
# A new account needs no entry here: until bootstrap's `finalize` records its first namespaces, config/resources.toml
# holds none, and every Worker that binds a Durable Object is pending (first_deploy_pending).
FIRST_DEPLOY_PENDING: set[str] = set()
OUTPUT = "dashboard/worker/src/account-inventory.json"
BUCKET_NAME = re.compile(r"[a-z0-9][a-z0-9-]{1,61}[a-z0-9]")
SCRIPT_NAME = re.compile(r"[a-z0-9][a-z0-9_-]{0,62}")
PAGE_LIMIT = 100
PRIVATE_CATALOG_ERROR = "PRIVATE_CATALOG_INVALID"


def private_catalog_input(path: str | None) -> str | None:
    if path is None:
        return os.environ.get("PRIVATE_CATALOG")
    try:
        value = Path(path).read_text()
        if not value:
            raise ValueError(PRIVATE_CATALOG_ERROR)
        return value
    except (OSError, UnicodeError):
        raise ValueError(PRIVATE_CATALOG_ERROR) from None


def first_deploy_pending(catalog: Catalog, identities: dict[str, Any]) -> set[str]:
    """The Workers whose Durable Object namespaces have no recorded id yet: FIRST_DEPLOY_PENDING's, until every namespace
    they bind is recorded (the release's follow-up, or on a new account bootstrap's `finalize`), and on a new account,
    whose config/resources.toml records no namespace at all (docs/rebuild.md: bootstrap's `cloud` leaves the table
    empty until `finalize` reads the first deployment's ids), every Worker that binds one. An account with any recorded
    namespace stays strict: a missing id there is a coverage error, not a pending deploy."""
    recorded = identities.get("durable_objects") or {}
    bound = {
        script: {DO_KEYS.get(binding["class_name"]) for binding in config["durable_objects"]["bindings"]}
        for script, config in catalog.configs.items()
        if config.get("durable_objects", {}).get("bindings")
    }
    if not recorded:
        return set(FIRST_DEPLOY_PENDING) | set(bound)
    return {script for script in FIRST_DEPLOY_PENDING if not bound.get(script, {None}) <= set(recorded)}


def expected(root: Path = REPO) -> dict[str, list[str]]:
    catalog = load_catalog(root)
    identities = load_resources(root)
    waiting = first_deploy_pending(catalog, identities)
    result: dict[str, list[str]] = {"workers": sorted(catalog.configs), "d1": [], "do": [], "r2": []}
    for script, config in catalog.configs.items():
        result["d1"].extend(b["database_id"] for b in config.get("d1_databases", []))
        result["r2"].extend(b["bucket_name"] for b in config.get("r2_buckets", []))
        for binding in config.get("durable_objects", {}).get("bindings", []):
            require(binding["class_name"] in DO_KEYS, "Durable Object inventory coverage")
            key = DO_KEYS[binding["class_name"]]
            if script in waiting:
                continue
            result["do"].append(identities["durable_objects"][key])
    extras = read_toml(root / "config/account-resources.toml")
    require(
        set(extras) - {"d1"} == {"version", "r2"}
        and type(extras["version"]) is int
        and extras["version"] == 1
        and isinstance(extras["r2"], list)
        and len(extras["r2"]) < PAGE_LIMIT,
        "account resource inventory",
    )
    entries = {entry["id"] for entry in catalog.entries}
    registered_buckets = set(result["r2"])
    for item in extras["r2"]:
        require(
            isinstance(item, dict)
            and set(item) == {"name", "entry", "management"}
            and isinstance(item["management"], str)
            and item["management"] in {"bootstrap", "external"}
            # Home's existing hidden entry owns legacy backups outside this repository.
            and isinstance(item["entry"], str)
            and (item["entry"] in entries or (item["entry"] == "self-hosted" and item["management"] == "external"))
            and isinstance(item["name"], str)
            and BUCKET_NAME.fullmatch(item["name"]) is not None,
            "account resource ownership",
        )
        require(item["name"] not in registered_buckets, "duplicate account resource ownership")
        registered_buckets.add(item["name"])
        result["r2"].append(item["name"])
    unrecorded = extras.get("d1", [])
    require(
        isinstance(unrecorded, list)
        and all(
            isinstance(item, dict)
            and set(item) == {"name", "entry", "management"}
            and item["entry"] in entries
            and item["management"] == "infra"
            for item in unrecorded
        ),
        "account database awaiting its id",
    )
    return {kind: sorted(set(names)) for kind, names in result.items()}


def unrecorded_databases(root: Path = REPO) -> frozenset[str]:
    """The databases infra/ declares whose id is not recorded yet: the account may hold them or not."""
    return frozenset(item["name"] for item in read_toml(root / "config/account-resources.toml").get("d1", []))


def pending(root: Path = REPO) -> dict[str, list[str]]:
    """The registered identities that may still be absent: each first-deploy pending Worker and the buckets it binds."""
    catalog = load_catalog(root)
    configs = catalog.configs
    require(set(configs) >= FIRST_DEPLOY_PENDING, "first-deploy pending Worker")
    waiting = first_deploy_pending(catalog, load_resources(root))
    return {
        "workers": sorted(waiting),
        "r2": sorted(b["bucket_name"] for script in waiting for b in configs[script].get("r2_buckets", [])),
    }


def private_attachment(raw: str | None) -> dict | None:
    """The optional PRIVATE_CATALOG registration, read for this comparison only.

    Home's TypeScript parsePrivateCatalog is its one validator: the Home release runs it before every deploy, and the
    Worker refuses what it refuses. This read-only comparison takes the registered identities and desired Worker
    settings as they are, checks only what it puts in a provider request path, and names no supplied value.
    """
    if raw is None or raw == "":
        return None
    try:
        value = json.loads(raw)
        registry, desired = value["registry"], value["desired"]["workers"]
        require(
            isinstance(registry["workers"], list)
            and isinstance(registry["resources"], list)
            and isinstance(desired, dict),
            PRIVATE_CATALOG_ERROR,
        )
        scripts = [worker["script"] for worker in registry["workers"]]
        require(
            all(isinstance(script, str) and SCRIPT_NAME.fullmatch(script) for script in [*scripts, *desired]),
            PRIVATE_CATALOG_ERROR,
        )
        require(
            all(
                resource["kind"] in {"r2", "d1", "do"} and isinstance(resource["match"], str)
                for resource in registry["resources"]
            ),
            PRIVATE_CATALOG_ERROR,
        )
        return value
    except (ValueError, TypeError, KeyError):
        raise ValueError(PRIVATE_CATALOG_ERROR) from None


def supplemental_expected(wanted: dict[str, list[str]], attachment: dict | None) -> dict[str, list[str]]:
    if attachment is None:
        return wanted
    registration = attachment["registry"]
    return {
        kind: sorted([*names, *(worker["script"] for worker in registration["workers"])])
        if kind == "workers"
        else sorted(
            [*names, *(resource["match"] for resource in registration["resources"] if resource["kind"] == kind)]
        )
        for kind, names in wanted.items()
    }


def configuration_changes(api: Api, account: str, zone_id: str, attachment: dict | None) -> int:
    """Read only: the private desired supplement uses Home's name/type/flag comparison semantics."""
    if attachment is None or not attachment["desired"]["workers"]:
        return 0
    changes = 0
    try:
        for script, desired in attachment["desired"]["workers"].items():
            base = "/accounts/" + account + "/workers/scripts/" + script
            settings = api.call(base + "/settings")
            if not isinstance(settings, dict):
                fail("PRIVATE_CATALOG_OBSERVATION_INVALID")
            bindings = settings.get("bindings")
            if not (
                isinstance(bindings, list)
                and len(bindings) <= 100
                and all(isinstance(binding, dict) for binding in bindings)
            ):
                fail("PRIVATE_CATALOG_OBSERVATION_INVALID")
            # Source identity belongs to the private release job; this comparison observes binding names/types only.
            expected_bindings = [
                {**binding, "type": "secret_text" if binding["name"] in desired["personal"] else binding["type"]}
                for binding in desired["bindings"]
            ]
            build = next((binding.get("text") for binding in bindings if binding.get("name") == "BUILD_SHA"), None)
            names = binding_differences({}, {**desired, "bindings": expected_bindings}, {}, bindings, build)
            schedules, flags = api.call(base + "/schedules"), api.call(base + "/subdomain")
            rows = schedules.get("schedules") if isinstance(schedules, dict) else schedules
            if not (
                isinstance(rows, list)
                and len(rows) <= 10
                and all(isinstance(row, dict) and isinstance(row.get("cron"), str) for row in rows)
                and isinstance(flags, dict)
                and all(type(flags.get(key)) is bool for key in ("enabled", "previews_enabled"))
            ):
                fail("PRIVATE_CATALOG_OBSERVATION_INVALID")
            changes += len(names) + (sorted(row["cron"] for row in rows) != sorted(desired["crons"]))
            changes += (flags["enabled"] != desired["workers_dev"]) + (
                flags["previews_enabled"] != desired["preview_urls"]
            )
            changes += len(routes_differences(api, account, zone_id, script, desired))
    except (TypeError, KeyError, AttributeError):
        # A registration shape Home's parser would refuse; its values stay out of the diagnostic.
        raise ValueError(PRIVATE_CATALOG_ERROR) from None
    return changes


def compare(
    wanted: dict[str, list[str]], observed: dict[str, list[str]], may_be_absent: dict[str, list[str]] | None = None
) -> list[dict[str, str]]:
    allowed = may_be_absent or {}
    return [
        {"kind": kind, "identity": name, "change": change}
        for kind in wanted
        for change, values in (
            ("missing", set(wanted[kind]) - set(observed[kind]) - set(allowed.get(kind, ()))),
            ("unregistered", set(observed[kind]) - set(wanted[kind])),
        )
        for name in sorted(values)
    ]


def observe(
    api: Api, account: str, pending_scripts: Collection[str] = frozenset(), unrecorded: Collection[str] = frozenset()
) -> dict[str, list[str]]:
    base = "/accounts/" + account
    paths = {
        "workers": ("/workers/scripts", "id"),
        "d1": ("/d1/database?per_page=100", "uuid"),
        "do": ("/workers/durable_objects/namespaces?per_page=100", "id"),
        "r2": ("/r2/buckets?per_page=100", "name"),
    }
    result: dict[str, list[str]] = {}
    for kind, (path, key) in paths.items():
        response = api.call(base + path, include_metadata=True)
        if not isinstance(response, dict):
            fail("account inventory response: " + kind)
        value = response.get("result")
        rows = value.get("buckets") if kind == "r2" and isinstance(value, dict) else value
        if not (isinstance(rows, list) and len(rows) < PAGE_LIMIT):
            fail("bounded account inventory: " + kind)
        info = response.get("result_info")
        if kind != "workers":
            if kind == "r2":
                # R2 omits result_info when there is no continuation cursor.
                info = response.get("result_info", {})
                if not isinstance(info, dict):
                    fail("account inventory pagination: " + kind)
                require(info.get("cursor") in (None, ""), "incomplete account inventory: " + kind)
            else:
                if not isinstance(info, dict):
                    fail("account inventory pagination: " + kind)
                require(
                    type(info.get("total_count")) is int
                    and info["total_count"] == len(rows)
                    and type(info.get("page", 1)) is int
                    and info.get("page", 1) == 1
                    and type(info.get("total_pages", 1)) is int
                    and info.get("total_pages", 1) in (0, 1),
                    "incomplete account inventory: " + kind,
                )
        require(
            all(isinstance(row, dict) and isinstance(row.get(key), str) and 0 < len(row[key]) <= 256 for row in rows),
            "account inventory response: " + kind,
        )
        require(len({row[key] for row in rows}) == len(rows), "duplicate account inventory: " + kind)
        # A FIRST_DEPLOY_PENDING Worker's namespace and an unrecorded database have no registered id yet.
        result[kind] = sorted(
            row[key]
            for row in rows
            if not (kind == "do" and isinstance(row.get("script"), str) and row["script"] in pending_scripts)
            and not (kind == "d1" and isinstance(row.get("name"), str) and row["name"] in unrecorded)
        )
    return result


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    action = parser.add_mutually_exclusive_group()
    action.add_argument("--generate", action="store_true")
    action.add_argument("--check", action="store_true")
    parser.add_argument("--private-catalog-file")
    args = parser.parse_args()
    wanted = expected()
    text = json.dumps(wanted, indent=2, ensure_ascii=False) + "\n"
    output = REPO / OUTPUT
    if args.generate:
        output.write_text(text)
    elif args.check:
        require(output.read_text() == text, "generated account inventory is stale")
    else:
        from api import Api

        try:
            attachment = private_attachment(private_catalog_input(args.private_catalog_file))
            wanted = supplemental_expected(wanted, attachment)
            resources = load_resources(REPO)
            api = Api("cloudflare", os.environ.get("CLOUDFLARE_API_TOKEN", ""))
            allowed = pending()
            observed = observe(api, resources["account_id"], frozenset(allowed["workers"]), unrecorded_databases())
            changes = compare(wanted, observed, allowed)
            configuration = configuration_changes(api, resources["account_id"], resources["zone_id"], attachment)
            # Public logs contain counts only. Exact identities are already shown in the owner's Dashboard.
            print(
                json.dumps(
                    {
                        "event": "account_inventory",
                        "changes": len(changes),
                        "by_kind": {kind: sum(c["kind"] == kind for c in changes) for kind in wanted},
                        "private_configuration_changes": configuration,
                    }
                )
            )
            return 1 if changes or configuration else 0
        except ValueError as error:
            print(str(error), file=sys.stderr)
            return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
