#!/usr/bin/env python3
"""Public service metadata. No credentials, network calls or deployment commands.

Python 3.11+. Wrangler owns hosts/resources; app.toml owns identity, presentation and the declared operations.
The generated literal regions remain readable by the independent infrastructure guards.
"""

from __future__ import annotations

import argparse
import functools
import json
import os
import re
import sys
import tomllib
import unicodedata
from dataclasses import dataclass
from dataclasses import field as dataclass_field
from pathlib import Path, PurePosixPath
from typing import NoReturn

import scheduled_jobs
import signals as signal_cards
import vps_release

REPO = (
    Path(os.environ["BUILD_WORKSPACE_DIRECTORY"])
    if "BUILD_WORKSPACE_DIRECTORY" in os.environ
    else Path(__file__).resolve().parents[2]
)
sys.path[:0] = [str(REPO / "tools" / "cloud-config"), str(REPO / "tools" / "cloud-release")]
from cloud_profile import (  # noqa: E402
    SHARED_PACKAGE,
    ProfileError,
    connection_key,
    connection_vars,
    image_package,
    image_repository,
    load_profile,
    worker_secret_specs,
)
from release_unit import UnitError, release_table  # noqa: E402
from service_sections import (  # noqa: E402
    PLUGIN_BINDINGS,
    SECTIONS,
    SectionError,
    check_dependencies,
    service_sections,
)
from stores import LOSSES, STORE_TYPES, configured_stores, store_type  # noqa: E402

ID = re.compile(r"[a-z][a-z0-9-]{0,63}")
# The Workers whose further Access connections infra/access.tf declares: Personal MCP's two operations connections,
# rendered into its own applications (Managed OAuth admitting only Claude's callback; the agent's service token).
CONNECTION_WORKERS = frozenset({"personal-mcp"})
SKIP_DIRS = {".git", ".venv", "node_modules", "dist", "out", "uiassets", ".next", ".wrangler"}


class CatalogError(ValueError):
    """A safe diagnostic names a field or file, never its invalid value."""


def fail(field: str) -> NoReturn:
    raise CatalogError(f"Invalid service catalog field: {field}")


def require(condition: bool, field: str) -> None:
    """`fail` unless `condition`; where the type checker must learn from the check, `if not ...: fail(...)`."""
    if not condition:
        fail(field)


def fields(value: object, allowed: set[str], required: set[str], field: str) -> dict:
    if not isinstance(value, dict):
        fail(field)
    require(set(value) <= allowed and required <= set(value), field)
    return value


def text(value: object, field: str) -> str:
    if not (isinstance(value, str) and 0 < len(value) <= 2048):
        fail(field)
    require(not any(ord(c) < 32 or ord(c) == 127 for c in value), field)
    require("@" not in value, field)
    require("${" not in value and "%{" not in value, field)
    require(re.search(r"(?<![a-z0-9])[0-9a-fA-F]{24,}(?![a-z0-9])|\b(?:\d{1,3}\.){3}\d{1,3}\b", value) is None, field)
    return value


def identifier(value: object, field: str) -> str:
    if not (isinstance(value, str) and ID.fullmatch(value)):
        fail(field)
    return value


def route_path(value: object, field: str, *, wildcard: bool = False) -> str:
    if not (isinstance(value, str) and len(value) <= 2048):
        fail(field)
    require(value == "" or value.startswith("/"), field)
    require(re.fullmatch(r"[A-Za-z0-9/_.~*-]*", value) is not None, field)
    require("//" not in value and all(p not in {".", ".."} for p in value.split("/")), field)
    require("*" not in value or (wildcard and value.endswith("/*") and value.count("*") == 1), field)
    return value


def file_path(root: Path, value: object, app: str, field: str) -> Path:
    value = text(value, field)
    path = PurePosixPath(value)
    require(not path.is_absolute() and path.parts[0] == app, field)
    require(
        all(p and not p.startswith(".") and p not in SKIP_DIRS for p in value.split("/")) and "\\" not in value, field
    )
    candidate = root / path
    require(candidate.is_file() and not candidate.is_symlink(), field)
    require(candidate.resolve().is_relative_to((root / app).resolve()), field)
    require(not any(parent.is_symlink() for parent in candidate.parents if parent != root.parent), field)
    return candidate


def read_toml(path: Path) -> dict:
    try:
        return tomllib.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeError, tomllib.TOMLDecodeError) as error:
        raise CatalogError(f"Cannot read service catalog/config: {path.name}") from error


def production_configs(root: Path) -> set[str]:
    """Only names are inspected; ignored dependency/build directories are never traversed."""
    found = set()
    for directory, dirs, names in os.walk(root, followlinks=False):
        dirs[:] = sorted(
            d
            for d in dirs
            if d not in SKIP_DIRS
            and not d.startswith(".")
            and not (Path(directory) / d).is_symlink()
            and not (Path(directory) == root and d == "private")
        )
        if "wrangler.toml" in names:
            found.add((Path(directory) / "wrangler.toml").relative_to(root).as_posix())
    return found


PROBE_FIELDS = {"path", "expect", "content_type", "outside_access", "error_rate"}

# An application's runtime operations (docs/service-catalog.md "Operations"): what Home may ask its Ops entrypoint to
# do, with the facts the operations automation decides by. Each is the app's own code acting on its own state; the
# catalog declares it, the app implements it and its own test (`operations_test`) compares the two.
OPERATION_FIELDS = {
    "id",
    "title",
    "description",
    "method",
    "tier",
    "undo",
    "until_max_hours",
    "effect_mode",
    "target",
    "per_utc_day",
    "via",
    "cost",
    "expected_signals",
}
OPERATION_REQUIRED = {"id", "title", "description", "method", "tier", "undo"}
OPERATIONS_MAX = 32
# ops.catalog.v1's `Code` (proto/ops/catalog/v1/op_catalog.proto): an operation id, a target kind. ops-v1's signal
# `Code` and `Source` (proto/ops/v1/ops.proto) name an expected signal. Home's registry check reads the same formats
# from the IDL.
CODE = re.compile(r"[a-z][a-z0-9_]{0,47}")
SOURCE = re.compile(r"[a-z][a-z0-9-]{0,31}")
# Who asks Home for a run: RunOpInput.via of ops.catalog.v1.
VIA = ("home", "agent", "owner_mcp", "owner_home")
# How Home reaches the operation: ops.catalog.v1 runOp, ops-v1 setGuard (the guard's `shed`), or Home's own code
# (`home`, only on Home's own entry, whose status is `self`). A VPS app has none: Home has no command path to the VPS.
METHODS = {"run_op", "set_guard", "home"}
# T3 (security settings, permanent deletion, spending beyond a cap, outside messages, credentials) never enters the
# catalog: it stays in the owner's own session.
TIERS = {"T1", "T2"}
UNDO = {"idempotent", "expires", "manual"}
# A timed effect ends while the app still keeps its run, whose `effect_until` Home reads (Mail Hero and Storage keep a
# started run 30 days); the guard's own bound is ops-v1's (OPS_LIMITS.guardMaxAheadSeconds).
UNTIL_MAX_HOURS = 30 * 24
GUARD_MAX_HOURS = 36
PER_UTC_DAY_MAX = 100
# Per-run caps: requests to an outside data source, calls to the app's own object or file store, model spend.
COST_BOUNDS = {"source_requests": 1_000_000, "storage_requests": 1_000_000, "model_microusd": 100_000_000}
SIGNALS_MAX = 8
TITLE_MAX, DESCRIPTION_MAX = 16, 160
HOME_SOURCE = "dashboard"
# Why an entry has no status of its own (`none`), always declared: its Ops entrypoint exists and a later Home release
# binds it (`binding_pending`, the one kind whose operations Home will reach), or Fleet's status shows it (`via_fleet`,
# a VPS application). Home's own registry check accepts the same reasons and one more for its hand-kept entry that
# only names a resource. The note says it in a few words of Chinese.
UNMONITORED_REASONS = {"binding_pending", "via_fleet"}
UNMONITORED_NOTE_MAX = 40


def probe(status: dict, host: str | None, field: str) -> dict:
    """A same-origin probe path becomes its URL on the entry's host (a public_http status, or an ops_v1 status's
    probe)."""
    require(host is not None, f"{field} host")
    require(
        isinstance(status["expect"], list)
        and bool(status["expect"])
        and all(type(code) is int and 200 <= code <= 299 for code in status["expect"]),
        f"{field} codes",
    )
    status["url"] = f"https://{host}{route_path(status.pop('path'), f'{field} path')}"
    for flag in ("enabled", "outside_access", "error_rate"):
        if flag in status:
            require(type(status[flag]) is bool, f"{field} {flag}")
    if "content_type" in status:
        require(
            isinstance(status["content_type"], str)
            and re.fullmatch(r"[a-z0-9.+-]+/[a-z0-9.+-]+", status["content_type"]) is not None,
            f"{field} media",
        )
    return status


def primary_host(config: dict, field: str, zone: str) -> str | None:
    routes = config.get("routes", [])
    require(isinstance(routes, list) and all(isinstance(route, dict) for route in routes), field)
    hosts = [route.get("pattern") for route in routes if route.get("custom_domain") is True]
    for host in hosts:
        require(isinstance(host, str) and re.fullmatch(r"(?:[a-z0-9-]+\.)*" + re.escape(zone), host) is not None, field)
    configured = config.get("vars", {}).get("PUBLIC_HOST")
    if configured is not None:
        require(configured in hosts, field)
    return configured or (hosts[0] if hosts else None)


def chinese(value: object, limit: int, field: str) -> str:
    """Text for people and agents alike: Chinese, one line, bounded (the same rules as every other catalog text)."""
    value = text(value, field)
    require(len(value) <= limit and re.search(r"[\u4e00-\u9fff]", value) is not None, field)
    return value


def bounded(value: object, low: int, high: int, field: str) -> int:
    if not (type(value) is int and low <= value <= high):
        fail(field)
    return value


def operation(raw: object, app: str, entry: dict, field: str) -> dict:
    """One `[[operations]]` row, normalized: every optional fact present (null when not declared)."""
    op = fields(raw, OPERATION_FIELDS, OPERATION_REQUIRED, field)
    require(isinstance(op["id"], str) and CODE.fullmatch(op["id"]) is not None, f"{field} id")
    field = f"{field} {op['id']}"
    title = chinese(op["title"], TITLE_MAX, f"{field} title")
    description = chinese(op["description"], DESCRIPTION_MAX, f"{field} description")
    require(isinstance(op["method"], str) and op["method"] in METHODS, f"{field} method")
    require(isinstance(op["tier"], str) and op["tier"] in TIERS, f"{field} tier")
    require(isinstance(op["undo"], str) and op["undo"] in UNDO, f"{field} undo")
    # T1 runs without the owner's approval, so it must undo itself: harmless to repeat, or ending by itself.
    require(op["tier"] == "T2" or op["undo"] != "manual", f"{field} T1 undo")
    until = op.get("until_max_hours")
    require((until is not None) == (op["undo"] == "expires"), f"{field} until_max_hours")
    if until is not None:
        bounded(until, 1, UNTIL_MAX_HOURS, f"{field} until_max_hours")
    # The mode of the app's ops-v1 status that is true while the change holds: how Home sees that it was put back.
    effect_mode = op.get("effect_mode")
    if effect_mode is not None:
        require(isinstance(effect_mode, str) and CODE.fullmatch(effect_mode) is not None, f"{field} effect_mode")
        require(op["undo"] == "manual" and entry["status"]["type"] == "ops_v1", f"{field} effect_mode")
    target = op.get("target")
    if target is not None:
        require(isinstance(target, str) and CODE.fullmatch(target) is not None and target != "none", f"{field} target")
    per_day = op.get("per_utc_day")
    if per_day is not None:
        bounded(per_day, 1, PER_UTC_DAY_MAX, f"{field} per_utc_day")
    via = op.get("via")
    if via is not None:
        require(
            isinstance(via, list)
            and bool(via)
            and all(isinstance(v, str) and v in VIA for v in via)
            and len(via) < len(VIA)
            and len(set(via)) == len(via),
            f"{field} via",
        )
        # T1 is the agent's to run; a restriction that leaves it out makes the operation T2.
        require(op["tier"] == "T2" or "agent" in via, f"{field} T1 via")
        via = [v for v in VIA if v in via]
    cost = fields(op.get("cost", {}), set(COST_BOUNDS), set(), f"{field} cost")
    cost = {
        name: None if name not in cost else bounded(cost[name], 0, high, f"{field} cost {name}")
        for name, high in COST_BOUNDS.items()
    }
    # T1 spends without an approval: it states its model spend (0 when it calls no model); one without a cap is T2.
    require(op["tier"] == "T2" or cost["model_microusd"] is not None, f"{field} T1 model cap")
    signals = op.get("expected_signals", [])
    require(isinstance(signals, list) and len(signals) <= SIGNALS_MAX, f"{field} expected_signals")
    expected = []
    for signal in signals:
        signal = fields(signal, {"source", "code"}, {"source", "code"}, f"{field} expected signal")
        # Signals the run itself causes: the app's own, or Home's (a shed's guard_shed).
        require(
            isinstance(signal["source"], str)
            and signal["source"] in {entry["id"], HOME_SOURCE}
            and isinstance(signal["code"], str)
            and CODE.fullmatch(signal["code"]) is not None,
            f"{field} expected signal",
        )
        require(signal not in expected, f"{field} expected signal")
        expected.append({"source": signal["source"], "code": signal["code"]})
    status = entry["status"]
    if op["method"] == "set_guard":
        # ops-v1's guard: Home's setGuard of the entry's binding, at most the contract's 36 hours ahead.
        require(
            op["id"] == "shed"
            and op["tier"] == "T1"
            and op["undo"] == "expires"
            and until == GUARD_MAX_HOURS
            and target is None
            and via is None
            and per_day is None,
            f"{field} guard",
        )
        require(status["type"] == "ops_v1" and status["guard"] is True, f"{field} guard status")
    elif op["method"] == "home":
        # Home's own operations: its own code on its own state, reached through no binding.
        require(status["type"] == "self", f"{field} Home entry")
    else:
        # ops.catalog.v1 over the entry's Ops binding: an ops_v1 entry, or one Home does not bind yet.
        require(
            (status["type"] == "ops_v1" or status.get("reason") == "binding_pending")
            and status.get("provider") is None,
            f"{field} Ops entry",
        )
    return {
        "entry": entry["id"],
        "id": op["id"],
        "title": title,
        "description": description,
        "method": op["method"],
        "tier": op["tier"],
        "undo": op["undo"],
        "until_max_hours": until,
        "effect_mode": effect_mode,
        "target": target,
        "per_utc_day": per_day,
        "via": via,
        "cost": cost,
        "expected_signals": expected,
    }


def operations(data: dict, app: str, entries: list[dict]) -> list[dict]:
    """The app's `[[operations]]`, on the one entry whose Ops entrypoint Home calls for it."""
    raw = data.get("operations", [])
    require(isinstance(raw, list) and len(raw) <= OPERATIONS_MAX, f"{app}.operations")
    if not raw:
        require("operations_test" not in data, f"{app}.operations_test")
        return []
    owners = [entry for entry in entries if entry["status"]["type"] in {"ops_v1", "none", "self"}]
    require(len(owners) == 1, f"{app}.operations entry")
    rows = [operation(op, app, owners[0], f"{app}.operation") for op in raw]
    require(len({row["id"] for row in rows}) == len(rows), f"{app}.operation ids")
    # Only the app's own test can see its implementation (capabilities are runtime facts of status()): an app that
    # offers an operation run or Home's own operations names the test that compares this declaration with its code.
    runs = any(row["method"] in {"run_op", "home"} for row in rows)
    test = data.get("operations_test")
    require((test is not None) == runs, f"{app}.operations_test")
    if test is not None:
        # A Worker's vitest file, or a pytest module of a Python service.
        name = r"[a-z0-9][a-z0-9/._-]*(?:\.test\.(?:ts|mjs)|/test_[a-z0-9_]+\.py)"
        require(
            isinstance(test, str)
            and re.fullmatch(name, test) is not None
            and PurePosixPath(test).parts[0] == app
            and all(p and not p.startswith(".") and p not in SKIP_DIRS for p in test.split("/")),
            f"{app}.operations_test",
        )
    return rows


# An application's place on the platform (docs/service-catalog.md "Platform capabilities"): what kind of app it is, and
# for each cross-cutting capability either the declaration its wiring is checked against or why it has none. This file
# reads the shape; tools/service-catalog/completeness.py checks that every capability the profile needs is declared and
# that each declaration has its evidence in the repository.
PROFILES = {"owner-app", "service", "site", "vps-service"}
STATES = {"stateful", "stateless"}
CAPABILITIES = ("backup", "second_copy", "restore_drill", "switcher")
# Why a capability is not there. `pending` names the open handoff/<slug>.md that tracks the gap (the check turns red
# once that handoff is archived with the capability still pending); `covered_by` names the app that provides it instead.
OPT_OUTS = {
    "pending": set(CAPABILITIES),
    "covered_by": set(CAPABILITIES),
    "single_copy_by_design": {"second_copy"},
    "third_party_ui": {"switcher"},
}
OPT_OUT_NOTE_MAX = 40
# The switcher lists the apps by domain (DOMAINS); `order` places an app inside its domain, `more` puts it in the
# switcher's second part, 更多, among what is opened now and then.
SWITCHER_ORDER_MAX = 99
DRILLS = {"storage", "self"}
# Who copies a backup that already left the account's apps: Storage, for the VPS backup job's (into its R2 bucket).
COPIERS = {"storage"}
# Where a credential that no Worker secret holds is kept, for a rebuild on another account or machine: a Durable
# Object's state, a k3s Secret or volume, the owner's own device, or an outside service.
HELD_IN = {"do_state", "k8s_secret", "k8s_volume", "owner_device", "external"}
HANDOFF_SLUG = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+){0,5}")
COPY_NAMESPACE = re.compile(r"[a-z][a-z0-9-]{0,40}-copies")
# binding: an R2 binding of the app's Workers; job: a k3s CronJob; archive: a contract under contracts/; process: the
# app's own long-running process writes it (a VPS service that checkpoints itself), and reports `backup_stale`.
BACKUP_FORMS = ("binding", "job", "archive", "process")


def opt_out(raw: dict, capability: str, app: str, field: str) -> dict:
    fields(raw, {"opt_out", "note", "handoff", "app"}, {"opt_out", "note"}, field)
    reason = raw["opt_out"]
    require(isinstance(reason, str) and capability in OPT_OUTS.get(reason, set()), f"{field} opt_out")
    note = chinese(raw["note"], OPT_OUT_NOTE_MAX, f"{field} note")
    require(("handoff" in raw) == (reason == "pending"), f"{field} handoff")
    require(("app" in raw) == (reason == "covered_by"), f"{field} app")
    handoff = raw.get("handoff")
    if handoff is not None:
        require(
            isinstance(handoff, str) and len(handoff) <= 45 and HANDOFF_SLUG.fullmatch(handoff) is not None,
            f"{field} handoff",
        )
    covered = raw.get("app")
    if covered is not None:
        require(identifier(covered, f"{field} app") != app, f"{field} app")
    return {"opt_out": reason, "note": note, "handoff": handoff, "app": covered}


def capability(raw: object, name: str, app: str) -> dict:
    """One `[platform.<capability>]` table, normalized: `opt_out` is null when the capability is declared."""
    field = f"{app}.platform.{name}"
    if not isinstance(raw, dict):
        fail(field)
    if "opt_out" in raw:
        return opt_out(raw, name, app, field)
    if name == "backup":
        fields(raw, {*BACKUP_FORMS, "every_hours"}, set(), field)
        forms = [form for form in BACKUP_FORMS if form in raw]
        require(len(forms) == 1, f"{field} form")
        form = forms[0]
        value = raw[form]
        if form == "binding":
            require(isinstance(value, str) and re.fullmatch(r"[A-Z][A-Z0-9_]*", value) is not None, f"{field} binding")
        else:
            identifier(value, f"{field} {form}")
        every = raw.get("every_hours")
        if every is not None:
            bounded(every, 1, 24 * 7, f"{field} every_hours")
        return {"opt_out": None, "form": form, "name": value, "every_hours": every}
    if name == "second_copy":
        # namespace: the app's Storage BackupObjects binding writes it into Dropbox. by = "storage": Storage copies the
        # VPS backup job's backups from the job's namespace (STORAGE_JOB_COPIES: `vps-copies` or `kv-copies`, Dropbox)
        # into its own R2 bucket (storage/docs/vps-backup.md, storage/worker/src/kv-copy.ts).
        fields(raw, {"namespace", "by"}, set(), field)
        require(("namespace" in raw) != ("by" in raw), f"{field} form")
        if "by" in raw:
            require(raw["by"] in COPIERS, f"{field} by")
            return {"opt_out": None, "namespace": None, "by": raw["by"]}
        require(
            isinstance(raw["namespace"], str) and COPY_NAMESPACE.fullmatch(raw["namespace"]) is not None,
            f"{field} namespace",
        )
        return {"opt_out": None, "namespace": raw["namespace"], "by": None}
    if name == "restore_drill":
        fields(raw, {"by", "job"}, {"by"}, field)
        require(isinstance(raw["by"], str) and raw["by"] in DRILLS, f"{field} by")
        # An app's own drill may run as a k3s CronJob, which the declaration then claims.
        job = raw.get("job")
        require(job is None or raw["by"] == "self", f"{field} job")
        return {"opt_out": None, "by": raw["by"], "job": None if job is None else identifier(job, f"{field} job")}
    fields(raw, {"order", "more"}, {"order"}, field)
    more = raw.get("more", False)
    require(type(more) is bool, f"{field} more")
    return {"opt_out": None, "order": bounded(raw["order"], 1, SWITCHER_ORDER_MAX, f"{field} order"), "more": more}


DATA_NAME_MAX = 24


def data_stores(raw: object, field: str) -> list[dict]:
    """The `[[platform.data]]` entries, in file order: what each store holds, where it is (stores.py), what losing it
    costs and the size it should stay under. completeness.py compares them with the app's configuration."""
    if not isinstance(raw, list):
        fail(field)
    rows: list[dict] = []
    for item in raw:
        item = fields(
            item, {"name", "kind", "where", "loss", "max_gb"}, {"name", "kind", "where", "loss", "max_gb"}, field
        )
        name = chinese(item["name"], DATA_NAME_MAX, f"{field} name")
        where = text(item["where"], f"{field} where")
        store = store_type(where)
        if store is None:
            fail(f"{field} where")
        require(all(row["where"] != where for row in rows), f"{field} where")
        require(all(row["name"] != name for row in rows), f"{field} name")
        require(isinstance(item["kind"], str) and item["kind"] in store.kinds, f"{field} kind")
        require(isinstance(item["loss"], str) and item["loss"] in LOSSES, f"{field} loss")
        size = item["max_gb"]
        require(type(size) in {int, float} and 0 < size <= store.max_gb, f"{field} max_gb")
        rows.append({"name": name, "kind": item["kind"], "where": where, "loss": item["loss"], "max_gb": size})
    return rows


def vps_block(raw: object, stores: list[dict] | None, profile: str, field: str) -> dict | None:
    """The app's side of the VPS: that it has k3s workloads, and the volume claims its data lives in, which are the
    `volume:` rows of its stores."""
    volumes = [row["where"].removeprefix("volume:") for row in stores or [] if row["where"].startswith("volume:")]
    if raw is None:
        if not volumes and (stores is None or profile != "vps-service"):
            return None
        raw = {}
    raw = fields(raw, {"namespace"}, set(), field)
    namespace = raw.get("namespace")
    if namespace is not None:
        identifier(namespace, f"{field} namespace")
    return {"namespace": namespace, "volumes": sorted(volumes)}


def platform_block(data: dict, app: str) -> dict | None:
    """The manifest's `[platform]`, normalized, or None while the app has not declared one (completeness.py refuses
    that)."""
    raw = data.get("platform")
    if raw is None:
        return None
    field = f"{app}.platform"
    raw = fields(
        raw,
        {"profile", "state", "note", *CAPABILITIES, "data", "vps", "held_credentials", "cloudflare_only", "polls"},
        {"profile", "state"},
        field,
    )
    require(isinstance(raw["profile"], str) and raw["profile"] in PROFILES, f"{field} profile")
    # A VPS application is a vps-service, and only a VPS application is.
    require((raw["profile"] == "vps-service") == (data["target"] == "vps"), f"{field} profile target")
    require(isinstance(raw["state"], str) and raw["state"] in STATES, f"{field} state")
    note = raw.get("note")
    if note is not None:
        note = chinese(note, OPT_OUT_NOTE_MAX, f"{field} note")
    capabilities = {name: capability(raw[name], name, app) for name in CAPABILITIES if name in raw}
    stores = data_stores(raw["data"], f"{field}.data") if "data" in raw else None
    # An app whose manifests are made from its [deployment] has a workload, with a volume or without.
    declared = [] if stores is None and "deployment" in data else stores
    vps = vps_block(raw.get("vps"), declared, raw["profile"], f"{field}.vps")
    only = raw.get("cloudflare_only", {})
    require((isinstance(only, dict) and data["target"] == "cloudflare") or not only, f"{field}.cloudflare_only")
    polls = raw.get("polls", {})
    require(isinstance(polls, dict), f"{field}.polls")
    held = raw.get("held_credentials", [])
    require(isinstance(held, list), f"{field}.held_credentials")
    credentials: list[dict] = []
    for item in held:
        item = fields(
            item, {"name", "held_in", "vault", "note"}, {"name", "held_in", "vault"}, f"{field}.held_credentials"
        )
        require(
            isinstance(item["name"], str)
            and CODE.fullmatch(item["name"]) is not None
            and all(old["name"] != item["name"] for old in credentials),
            f"{field}.held_credentials name",
        )
        require(isinstance(item["held_in"], str) and item["held_in"] in HELD_IN, f"{field}.held_credentials held_in")
        require(type(item["vault"]) is bool, f"{field}.held_credentials vault")
        # A credential kept out of the vault says how a rebuild gets it back.
        require(item["vault"] or "note" in item, f"{field}.held_credentials note")
        credentials.append(
            {
                "name": item["name"],
                "held_in": item["held_in"],
                "vault": item["vault"],
                "note": chinese(item["note"], OPT_OUT_NOTE_MAX, f"{field}.held_credentials note")
                if "note" in item
                else None,
            }
        )
    return {
        "profile": raw["profile"],
        "state": raw["state"],
        "note": note,
        "capabilities": capabilities,
        # None while the app declares no store: completeness.py then asks for each one it finds.
        "data": stores,
        "vps": vps,
        # A feature only Cloudflare has, by its table in wrangler.toml, and what the app would use on the VPS.
        "cloudflare_only": {
            name: chinese(reason, OPT_OUT_NOTE_MAX, f"{field}.cloudflare_only {name}") for name, reason in only.items()
        },
        # A trigger that is no job's look, by its cron line or CronJob, and why a missed one owes nothing.
        "polls": {name: chinese(why, OPT_OUT_NOTE_MAX, f"{field}.polls {name}") for name, why in polls.items()},
        "held_credentials": credentials,
    }


@dataclass
class Catalog:
    root: Path
    apps: dict[str, dict]
    configs: dict[str, dict]
    workers: list[dict]
    entries: list[dict]
    access: list[dict]
    operations: list[dict]
    # Each app's normalized `[platform]` (platform_block), None where it has none yet.
    platform: dict[str, dict | None] = dataclass_field(default_factory=dict)
    # Each ops_v1 entry's binding in Home (entry id → binding, service, entrypoint), in entry order.
    ops_bindings: dict[str, dict] = dataclass_field(default_factory=dict)

    def worker_configs(self) -> dict[str, str]:
        return {worker["script"]: worker["config"] for worker in self.workers}

    @functools.cached_property
    def signals(self) -> signal_cards.Signals:
        """Every public signal card. Read when first asked for: it also reads the plugins' plugin.toml files, which most
        users of the catalog neither need nor have."""
        try:
            return signal_cards.load(self.root, self.apps)
        except signal_cards.SignalError as error:
            raise CatalogError(f"Invalid service catalog field: {error}") from error


# The five domains the owner manages the apps by, each for one thing it does for them, in the order every list shows
# them (docs/service-catalog.md "Domains"). domains.py holds the rules of who may depend on whom.
DOMAINS = {"work": "做事", "mail": "邮件", "info": "信息", "money": "钱", "platform": "平台"}


def domain_of(data: dict, app: str) -> str:
    """The manifest's `domain`, which every app names (public or private)."""
    value = data.get("domain")
    if not isinstance(value, str) or value not in DOMAINS:
        fail(f"{app}.domain (one of {', '.join(DOMAINS)})")
    return value


MANIFEST_FIELDS = {
    "version",
    "id",
    "domain",
    "target",
    "image",
    "workers",
    "entries",
    "access",
    "operations",
    "operations_test",
    "jobs",
    "deployment",
    "platform",
    # What can go wrong, one card each, or why nothing can (signals.py).
    "signals",
    "signals_none",
    *SECTIONS,
}
WORKER_FIELDS = {
    "config",
    "hosts",
    "entry",
    "role",
    "position",
    "personal_secrets",
    "manual_secrets",
    "optional_secrets",
    "owner_machine_secrets",
    "release_secrets",
    "derived_secrets",
    "identity_from",
    "release",
}
ENTRY_FIELDS = {
    "id",
    "name",
    "description",
    "group",
    "icon",
    "accent",
    "worker",
    "url_path",
    "access",
    "status",
    "tile_metric",
    "order",
    "position",
}
ENTRY_REQUIRED = ENTRY_FIELDS - {"worker", "url_path", "tile_metric"}
STATUS_FIELDS = {"type", "provider", "binding", "guard", "probe", "enabled", "max_idle_hours", "reason", "note"}
# Each status type's (allowed, required) fields.
STATUS_SHAPES = {
    "ops_v1": ({"type", "provider", "binding", "guard", "probe"}, {"type", "binding", "guard"}),
    "public_http": ({"type", "enabled", *PROBE_FIELDS}, {"type", "path", "expect", "enabled"}),
    "analytics": ({"type", "max_idle_hours"}, {"type", "max_idle_hours"}),
    "self": ({"type"}, {"type"}),
    "none": ({"type", "reason", "note"}, {"type", "reason", "note"}),
}


@dataclass
class _Loading:
    """What load_catalog has read so far, in manifest order: each check sees only the manifests before it."""

    root: Path
    profile: dict
    bootstrap: bool
    apps: dict[str, dict] = dataclass_field(default_factory=dict)
    configs: dict[str, dict] = dataclass_field(default_factory=dict)
    workers: list[dict] = dataclass_field(default_factory=list)
    entries: list[dict] = dataclass_field(default_factory=list)
    access: list[dict] = dataclass_field(default_factory=list)
    ops: list[dict] = dataclass_field(default_factory=list)
    platform: dict[str, dict | None] = dataclass_field(default_factory=dict)
    paths: set[str] = dataclass_field(default_factory=set)
    positions: set[int] = dataclass_field(default_factory=set)
    entry_positions: set[int] = dataclass_field(default_factory=set)
    ops_bindings: dict[str, dict] = dataclass_field(default_factory=dict)

    @property
    def zone(self) -> str:
        return self.profile["zone"]


def load_catalog(root: Path = REPO, *, bootstrap: bool = False) -> Catalog:
    root = Path(root).resolve()
    try:
        profile = load_profile(root)
    except ProfileError as error:
        raise CatalogError(str(error)) from error
    manifests = sorted(root.glob("*/app.toml"))
    require(bool(manifests), "manifests")
    state = _Loading(root, profile, bootstrap)
    for manifest in manifests:
        app, data = _manifest(manifest, profile, bootstrap=bootstrap)
        state.apps[app] = data
        state.platform[app] = platform_block(data, app)
        for raw in data.get("workers", []):
            _load_worker(state, app, data, raw)
        own = [_load_entry(state, app, data, raw) for raw in data["entries"]]
        state.ops.extend(operations(data, app, own))
        for raw in data.get("access", []):
            state.access.append(_access_rule(state, app, raw))
    require(state.paths == production_configs(root), "production config coverage")
    _check_coverage(state)
    try:
        worker_secret_specs(root)
        check_dependencies(
            {app: service_sections(data, app) for app, data in state.apps.items()},
            {
                app: [state.configs[worker["script"]] for worker in state.workers if worker["app"] == app]
                for app in state.apps
            },
        )
    except (ProfileError, SectionError) as error:
        raise CatalogError(str(error)) from error
    position = {entry["id"]: entry["position"] for entry in state.entries}
    ops_bindings = state.ops_bindings
    require(len({b["binding"] for b in ops_bindings.values()}) == len(ops_bindings), "ops binding")
    return Catalog(
        root,
        state.apps,
        state.configs,
        sorted(state.workers, key=lambda w: w["position"]),
        sorted(state.entries, key=lambda e: e["position"]),
        state.access,
        sorted(state.ops, key=lambda op: position[op["entry"]]),
        state.platform,
        {entry: ops_bindings[entry] for entry in sorted(ops_bindings, key=lambda e: position[e])},
    )


def _manifest(manifest: Path, profile: dict, *, bootstrap: bool) -> tuple[str, dict]:
    """One app.toml's own fields: its id is its directory, and its target decides its image or Workers."""
    require(not manifest.is_symlink() and not manifest.parent.is_symlink(), "manifest path")
    app = manifest.parent.name
    identifier(app, "manifest directory")
    data = fields(read_toml(manifest), MANIFEST_FIELDS, {"version", "id", "target", "entries"}, f"{app}.manifest")
    require(type(data["version"]) is int and data["version"] == 1, f"{app}.version")
    require(identifier(data["id"], f"{app}.id") == app, f"{app}.id")
    domain_of(data, app)
    require(isinstance(data["target"], str) and data["target"] in {"cloudflare", "vps"}, f"{app}.target")
    for collection in ("workers", "access"):
        require(isinstance(data.get(collection, []), list), f"{app}.{collection}")
    if data["target"] == "vps":
        require(not data.get("workers") and not data.get("access"), f"{app}.vps resources")
        if bootstrap:
            data = {**data, "image": image_repository(profile, image_package(manifest.parent.parent, app))}
        else:
            packages = {image_repository(profile, app), image_repository(profile, SHARED_PACKAGE)}
            require(data.get("image") in packages, f"{app}.image")
    else:
        require("image" not in data and bool(data.get("workers")), f"{app}.workers")
    require(isinstance(data["entries"], list) and bool(data["entries"]), f"{app}.entries")
    try:
        rows = scheduled_jobs.declared(data, app)
        vps_release.deployment(data, app)
    except ValueError as error:
        raise CatalogError(f"Invalid service catalog field: {error}") from error
    for job in rows:
        chinese(job["title"], 40, f"{app}.job title")
    return app, data


def _load_worker(state: _Loading, app: str, manifest: dict, raw: object) -> None:
    """One `[[workers]]` row: its config, position and hosts, recorded in `state`."""
    worker = fields(raw, WORKER_FIELDS, {"config", "hosts", "entry", "role", "position"}, f"{app}.worker")
    _worker_secret_lists(worker, app)
    config_path = file_path(state.root, worker["config"], app, f"{app}.config")
    require(config_path.name == "wrangler.toml" and worker["config"] not in state.paths, f"{app}.config")
    config = read_toml(config_path)
    script = identifier(config.get("name"), f"{app}.worker name")
    require(script not in state.configs, f"{app}.worker name")
    position = worker["position"]
    require(type(position) is int and position > 0 and position not in state.positions, f"{app}.worker position")
    labels = worker["hosts"]
    require(
        isinstance(labels, list)
        and all(
            isinstance(label, str) and (label == "" or re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", label))
            for label in labels
        )
        and len(labels) == len(set(labels)),
        f"{app}.host labels",
    )
    zone = state.zone
    hosts = [label + "." + zone if label else zone for label in labels]
    if state.bootstrap:
        config = _bootstrap_config(config, hosts, state.profile, app)
    primary_host(config, f"{app}.host", zone)
    routes = config.get("routes", [])
    require(
        all(route.get("custom_domain") is True for route in routes)
        and [route.get("pattern") for route in routes] == hosts,
        f"{app}.generated routes",
    )
    try:
        release_table(app, worker, manifest, config)
    except UnitError as error:
        fail(str(error))
    state.paths.add(worker["config"])
    state.positions.add(position)
    state.configs[script] = config
    state.workers.append(
        {
            "script": script,
            "config": worker["config"],
            "entry": identifier(worker["entry"], f"{app}.worker entry"),
            "role": text(worker["role"], f"{app}.worker role"),
            "position": position,
            "app": app,
            "hosts": hosts,
        }
    )


def _worker_secret_lists(worker: dict, app: str) -> None:
    # Secrets every release writes again from its own inputs (Home's private registration and ops policy): still
    # manual to the secrets map, but a rebuild makes them again, so the vault checklist leaves them out.
    written = worker.get("release_secrets", [])
    require(
        isinstance(written, list)
        and len(written) == len(set(written))
        and set(written) <= set(worker.get("manual_secrets", [])),
        f"{app}.worker release_secrets",
    )
    # Secrets the owner's machine derives from the offline copy itself (Home's copy of the copy's fingerprints):
    # a rebuild writes them again from it, so the vault checklist leaves them out too.
    derived = worker.get("derived_secrets", [])
    require(
        isinstance(derived, list)
        and len(derived) == len(set(derived))
        and set(derived) <= set(worker.get("owner_machine_secrets", [])),
        f"{app}.worker derived_secrets",
    )


def _bootstrap_config(config: dict, hosts: list[str], profile: dict, app: str) -> dict:
    """The in-memory config the bootstrap catalog renders HCL from; it cannot deploy a Worker."""
    variables = {**config.get("vars", {})}
    if "PUBLIC_HOST" in variables:
        require(bool(hosts), f"{app}.public host")
        variables["PUBLIC_HOST"] = hosts[0]
    if "ACCESS_AUDIENCE" in variables:
        variables["ACCESS_AUDIENCE"] = "0" * 64
    if "ACCESS_ISSUER" in variables:
        variables["ACCESS_ISSUER"] = profile["access_issuer"]
    if "ACCOUNT_ID" in variables:
        variables["ACCOUNT_ID"] = "0" * 32
    return {
        **config,
        "account_id": "0" * 32,
        "vars": variables,
        "routes": [{"pattern": host, "custom_domain": True} for host in hosts],
        "d1_databases": [
            {**database, "database_id": "00000000-0000-0000-0000-000000000000"}
            for database in config.get("d1_databases", [])
        ],
    }


def _load_entry(state: _Loading, app: str, data: dict, raw: object) -> dict:
    """One `[[entries]]` row, normalized with its URL, status and tile metric, and recorded in `state`."""
    entry = dict(fields(raw, ENTRY_FIELDS, ENTRY_REQUIRED, f"{app}.entry"))
    zone = state.zone
    if isinstance(entry.get("description"), str):
        entry["description"] = entry["description"].replace("{zone}", zone)
    entry_id = identifier(entry["id"], f"{app}.entry id")
    require(not any(old["id"] == entry_id for old in state.entries), f"{app}.entry id")
    for field in ("name", "description", "icon", "accent"):
        text(entry[field], f"{app}.{field}")
    require(
        isinstance(entry["group"], str) and entry["group"] in {"apps", "sites", "services", "hidden"}, f"{app}.group"
    )
    require(type(entry["access"]) is bool, f"{app}.access")
    require(type(entry["order"]) is int and entry["order"] > 0, f"{app}.order")
    require(
        type(entry["position"]) is int and entry["position"] > 0 and entry["position"] not in state.entry_positions,
        f"{app}.entry position",
    )
    state.entry_positions.add(entry["position"])
    worker = entry.get("worker")
    if worker is not None:
        identifier(worker, f"{app}.entry worker")
        require(any(w["script"] == worker and w["app"] == app for w in state.workers), f"{app}.entry worker")
    host = primary_host(state.configs[worker], f"{app}.entry host", zone) if worker is not None else None
    require("url_path" not in entry or host is not None, f"{app}.entry link")
    entry["url"] = f"https://{host}{route_path(entry['url_path'], f'{app}.url_path')}" if "url_path" in entry else None
    status = _entry_status(state, app, data, entry["status"], entry_id=entry_id, worker=worker, host=host)
    if data["target"] == "vps":
        require(
            status["type"] in {"none", "ops_v1"} and worker is None and entry["url"] is None and not entry["access"],
            f"{app}.vps status",
        )
    entry["tile_metric"] = _tile_metric(entry.get("tile_metric"), app)
    entry["status"] = status
    state.entries.append(entry)
    return entry


def _entry_status(
    state: _Loading, app: str, data: dict, raw: object, *, entry_id: str, worker: str | None, host: str | None
) -> dict:
    """An entry's status, normalized; an ops_v1 status also registers Home's binding to its Ops entrypoint."""
    status = dict(fields(raw, {*STATUS_FIELDS, *PROBE_FIELDS}, {"type"}, f"{app}.status"))
    kind = status["type"]
    require(isinstance(kind, str) and kind in STATUS_SHAPES, f"{app}.status type")
    fields(status, *STATUS_SHAPES[kind], f"{app}.status fields")
    if kind == "none":
        _unmonitored(status, app, data)
    if kind == "public_http":
        probe(status, host, f"{app}.probe")
    if kind == "ops_v1" and "probe" in status:
        # A public probe beside the Ops answer: what only an anonymous request sees (the host and route).
        nested = probe(
            dict(fields(status["probe"], PROBE_FIELDS, {"path", "expect"}, f"{app}.probe")),
            host,
            f"{app}.probe",
        )
        status["probe"] = {"url": nested.pop("url"), **nested}
    if kind == "ops_v1":
        # Home's binding to it is generated (dashboard/wrangler.toml region `ops-bindings`).
        state.ops_bindings[entry_id] = _ops_binding(status, app, data, worker, entry_id=entry_id)
    if kind == "analytics":
        require(type(status["max_idle_hours"]) is int and 1 <= status["max_idle_hours"] <= 168, f"{app}.idle")
    return status


def _unmonitored(status: dict, app: str, data: dict) -> None:
    # Not monitored is declared, never a silent default (docs/service-catalog.md).
    require(isinstance(status["reason"], str) and status["reason"] in UNMONITORED_REASONS, f"{app}.status reason")
    require(status["reason"] != "via_fleet" or data["target"] == "vps", f"{app}.status reason")
    note = chinese(status["note"], UNMONITORED_NOTE_MAX, f"{app}.status note")
    # As Home's registry check (registry-check.ts): UTF-16 units, no control or format characters.
    require(
        len(note.encode("utf-16-le")) // 2 <= UNMONITORED_NOTE_MAX
        and not any(unicodedata.category(c) in {"Cc", "Cf"} for c in note),
        f"{app}.status note",
    )


def _ops_binding(status: dict, app: str, data: dict, worker: str | None, *, entry_id: str) -> dict:
    """Home's binding to an ops_v1 entry's Ops entrypoint: the entry's own Worker, or Fleet for a VPS app."""
    require(
        isinstance(status["binding"], str) and re.fullmatch(r"[A-Z][A-Z0-9_]*", status["binding"]) is not None,
        f"{app}.ops binding",
    )
    require(type(status["guard"]) is bool, f"{app}.guard")
    provider = status.get("provider")
    if data["target"] == "vps":
        # Fleet answers for any VPS app from its host reports: one VpsOps entrypoint, told the app by the binding's
        # props (the entry is the app's own, so its workloads' part-of label names it too).
        require(provider == "fleet" and entry_id == app and status["guard"] is False, f"{app}.VPS Ops provider")
        return {"binding": status["binding"], "service": "fleet", "entrypoint": "VpsOps", "props": {"app": app}}
    require(provider is None, f"{app}.Ops provider")
    return {"binding": status["binding"], "service": worker, "entrypoint": "Ops"}


def _tile_metric(metric: object, app: str) -> dict | None:
    if metric is None:
        return None
    metric = fields(metric, {"kind", "name"}, {"kind"}, f"{app}.metric")
    require(
        isinstance(metric["kind"], str) and metric["kind"] in {"counter", "latency", "last_active"},
        f"{app}.metric kind",
    )
    require((metric["kind"] == "counter") == ("name" in metric), f"{app}.metric fields")
    if "name" in metric:
        require(
            isinstance(metric["name"], str) and re.fullmatch(r"[a-z][a-z0-9_]*", metric["name"]) is not None,
            f"{app}.metric name",
        )
    return metric


def _access_rule(state: _Loading, app: str, raw: object) -> dict:
    """One `[[access]]` rule, normalized with its destinations: an owner application's paths, or a connection."""
    rule = dict(
        fields(
            raw,
            {"key", "kind", "worker", "name", "paths", "session", "runtime_paths", "host"},
            {"key", "kind", "worker", "name", "session"},
            f"{app}.access rule",
        )
    )
    identifier(rule["key"], f"{app}.access key")
    require(not any(old["key"] == rule["key"] for old in state.access), f"{app}.access key")
    require(isinstance(rule["kind"], str) and rule["kind"] in {"owner", "connection"}, f"{app}.access kind")
    identifier(rule["worker"], f"{app}.access worker")
    require(any(w["script"] == rule["worker"] and w["app"] == app for w in state.workers), f"{app}.access worker")
    text(rule["name"], f"{app}.access name")
    require(isinstance(rule["session"], str) and rule["session"] in {"6h", "24h", "168h"}, f"{app}.access session")
    if rule["kind"] == "connection":
        return connection(
            rule,
            next(w for w in state.workers if w["script"] == rule["worker"]),
            state.configs[rule["worker"]],
            state.zone,
            bootstrap=state.bootstrap,
            app=app,
        )
    require("paths" in rule and "host" not in rule, f"{app}.access fields")
    require(
        isinstance(rule["paths"], list)
        and bool(rule["paths"])
        and all(isinstance(p, str) for p in rule["paths"])
        and len(set(rule["paths"])) == len(rule["paths"]),
        f"{app}.access paths",
    )
    host = primary_host(state.configs[rule["worker"]], f"{app}.access host", state.zone)
    if host is None:
        fail(f"{app}.access host")
    rule["destinations"] = [host + route_path(p, f"{app}.access path", wildcard=True) for p in rule["paths"]]
    # Paths on the platform runtime host (config/cloud.toml) that the same owner application also gates: an
    # app's read path into its VPS service, which the platform tunnel routes (infra/platform.tf). Only under
    # /api/, never the whole host, which the platform's machine application owns.
    runtime = rule.pop("runtime_paths", [])
    require(
        isinstance(runtime, list) and all(isinstance(p, str) for p in runtime) and len(set(runtime)) == len(runtime),
        f"{app}.access runtime paths",
    )
    for path in runtime:
        require(
            route_path(path, f"{app}.access runtime path", wildcard=True).startswith("/api/"),
            f"{app}.access runtime path",
        )
        services_host = state.profile["vps"].get("platform_services_host")
        target_host = services_host or state.profile["vps"]["platform_runtime_host"]
        rule["destinations"].append(target_host + path)
    return rule


def _check_coverage(state: _Loading) -> None:
    """The checks across every manifest: switcher places, entries, Access applications, guards and release units."""
    places = [
        (state.apps[app]["domain"], item["order"])
        for app, block in state.platform.items()
        if block is not None
        for item in [block["capabilities"].get("switcher")]
        if item is not None and item["opt_out"] is None
    ]
    require(len(places) == len(set(places)), "switcher order")
    entry_ids = {entry["id"] for entry in state.entries}
    require(all(worker["entry"] in entry_ids for worker in state.workers), "worker entry coverage")
    for worker in state.workers:
        _check_worker_coverage(state, worker)
    access, entries = state.access, state.entries
    for rule in access:
        require(rule["kind"] != "owner" or rule["key"] == rule["worker"], "owner Access identity")
    connection_hosts = [rule["destinations"][0] for rule in access if rule["kind"] == "connection"]
    require(len(connection_hosts) == len(set(connection_hosts)), "Access connection host")
    # The guard is an operation too: every entry Home guards declares `shed`, and only those (operation() checks the
    # other direction).
    shed = {op["entry"] for op in state.ops if op["method"] == "set_guard"}
    require(
        shed == {e["id"] for e in entries if e["status"]["type"] == "ops_v1" and e["status"]["guard"] is True},
        "guard operation coverage",
    )


def _check_worker_coverage(state: _Loading, worker: dict) -> None:
    """A Worker's entry, its Access applications and connections, and the visible entry its host needs."""
    access = state.access
    require(any(e["id"] == worker["entry"] for e in state.apps[worker["app"]]["entries"]), "worker app entry coverage")
    config = state.configs[worker["script"]]
    if config.get("vars", {}).get("ACCESS_AUDIENCE"):
        require(
            any(rule["worker"] == worker["script"] and rule["key"] == worker["script"] for rule in access),
            "Access application coverage",
        )
    # Every further audience the Worker checks is one of its declared connections (connection() checks the other
    # direction), and a Worker with connections has its own owner application too.
    for variable in config.get("vars", {}):
        key = connection_key(worker["script"], variable)
        if key is not None:
            require(
                any(rule["kind"] == "connection" and rule["key"] == key for rule in access),
                "Access connection coverage",
            )
    if any(rule["kind"] == "connection" and rule["worker"] == worker["script"] for rule in access):
        require(
            any(rule["kind"] == "owner" and rule["worker"] == worker["script"] for rule in access),
            "Access connection owner",
        )
    host = primary_host(config, "worker host", state.zone)
    if host is not None:
        entry = next(e for e in state.entries if e["id"] == worker["entry"])
        linked = entry["group"] in {"apps", "sites", "hidden"} and entry["url"] is not None
        monitored_service = (
            entry["group"] == "services" and entry["url"] is None and entry["status"]["type"] == "ops_v1"
        )
        require(worker["script"] == "home" or linked or monitored_service, "visible entry coverage")


def connection(rule: dict, worker: dict, config: dict, zone: str, *, bootstrap: bool, app: str) -> dict:
    """A further whole-host Access application of an owner Worker with an audience of its own: one of the Worker's other
    hosts, which the Worker's [vars] name (cloud_profile.connection_vars). No paths: a connection gates its whole
    host."""
    require("host" in rule and "paths" not in rule and "runtime_paths" not in rule, f"{app}.access connection fields")
    require(rule["worker"] in CONNECTION_WORKERS, f"{app}.access connection worker")
    label = rule.pop("host")
    require(isinstance(label, str), f"{app}.access connection host")
    host = label + "." + zone if label else zone
    require(host in worker["hosts"][1:], f"{app}.access connection host")
    try:
        host_var, audience_var = connection_vars(rule["worker"], rule["key"])
    except ProfileError as error:
        raise CatalogError(f"Invalid service catalog field: {app}.access connection key") from error
    variables = config.get("vars", {})
    # The bootstrap catalog renders HCL for a fresh profile; generation writes the host into the config afterwards.
    require(
        isinstance(variables.get(host_var), str) and (bootstrap or variables[host_var] == host),
        f"{app}.access connection host var",
    )
    require(isinstance(variables.get(audience_var), str), f"{app}.access connection audience var")
    rule["destinations"] = [host]
    return rule


def ts(value: object) -> str:
    if isinstance(value, str):
        return "'" + value.replace("\\", "\\\\").replace("'", "\\'") + "'"
    if isinstance(value, list):
        return "[" + ", ".join(ts(v) for v in value) + "]"
    if isinstance(value, dict):
        return "{ " + ", ".join(f"{key}: {ts(val)}" for key, val in value.items()) + " }"
    return json.dumps(value, ensure_ascii=False)


def entries_region(catalog: Catalog) -> str:
    keys = (
        "id",
        "name",
        "description",
        "group",
        "icon",
        "accent",
        "url",
        "access",
        "status",
        "tile_metric",
        "order",
    )
    domains = {entry["id"]: app["domain"] for app in catalog.apps.values() for entry in app["entries"]}
    rows = []
    for entry in catalog.entries:
        lines = []
        for key in keys:
            if key == "group":
                lines.append(f"    domain: {ts(domains[entry['id']])},\n")
            value = ts(entry[key])
            if isinstance(entry[key], dict) and len(value) > 100:
                value = "{\n" + "".join(f"      {name}: {ts(item)},\n" for name, item in entry[key].items()) + "    }"
            lines.append(f"    {key}: {value},\n")
        rows.append("  {\n" + "".join(lines) + "  },")
    return "\n".join(rows)


def declared_jobs_region(catalog: Catalog) -> str:
    """Every app's `[[jobs]]` for Home's page of them, under the app's own registry entry."""
    rows = [
        scheduled_jobs.job_row(job, data["entries"][0]["id"])
        for data in catalog.apps.values()
        for job in data.get("jobs", [])
    ]
    names = [row["id"] for row in rows]
    require(len(set(names)) == len(names), "jobs ids are unique among all apps")
    return "\n".join(f"  {ts(row)}," for row in rows)


def operations_region(catalog: Catalog) -> str:
    keys = (
        "entry",
        "id",
        "title",
        "description",
        "method",
        "tier",
        "undo",
        "until_max_hours",
        "effect_mode",
        "target",
        "per_utc_day",
        "via",
        "cost",
        "expected_signals",
    )
    return "\n".join(
        "  {\n" + "".join(f"    {key}: {ts(op[key])},\n" for key in keys) + "  }," for op in catalog.operations
    )


def workers_region(catalog: Catalog) -> str:
    return "\n".join(
        "  { " + ", ".join(f"{key}: {ts(worker[key])}" for key in ("script", "entry", "role")) + " },"
        for worker in catalog.workers
    )


def owner_region(catalog: Catalog) -> str:
    rows = []
    width = max((len(json.dumps(rule["key"])) for rule in catalog.access if rule["kind"] == "owner"), default=0)
    for rule in catalog.access:
        if rule["kind"] != "owner":
            continue
        destinations = rule["destinations"]
        key = json.dumps(rule["key"]).ljust(width)
        rows.append(
            f"    {key} = {{ name = {json.dumps(rule['name'])}, domain = {json.dumps(destinations[0])}, "
            f"more = {json.dumps(destinations[1:])}, session = {json.dumps(rule['session'])} }}"
        )
    return "\n".join(rows)


def connections_region(catalog: Catalog) -> str:
    """The further connections' applications (infra/access.tf `personal_mcp_ops_apps`), keyed like the access_aud
    output."""
    rules = [rule for rule in catalog.access if rule["kind"] == "connection"]
    width = max((len(json.dumps(rule["key"])) for rule in rules), default=0)
    return "\n".join(
        f"    {json.dumps(rule['key']).ljust(width)} = {{ name = {json.dumps(rule['name'])}, "
        f"domain = {json.dumps(rule['destinations'][0])}, session = {json.dumps(rule['session'])} }}"
        for rule in rules
    )


# An app's ops.catalog.v1 operations (`run_op`) are also its run ledger's OPERATION_TABLE (packages/ops-kit
# OperationFacts): the rows between these markers, in the one TypeScript source of the app that holds them, are
# generated here, so the code that refuses a run reads the facts app.toml declares. An app whose ledger is not
# TypeScript or that holds no region (Todofy's core/op-catalog.ts) keeps its own table and the test that compares it.
OPERATION_TABLE_REGION = "operation-table"


def operation_table_rows(ops: list[dict]) -> str:
    return "\n".join(
        f"  {op['id']}: "
        + ts(
            {
                "tier": op["tier"],
                "undo": op["undo"],
                "target": op["target"],
                "untilMaxHours": op["until_max_hours"],
                "perUtcDay": op["per_utc_day"],
                "via": op["via"],
            }
        )
        + ","
        for op in ops
    )


def region_holders(catalog: Catalog, app: str, marker: str) -> list[Path]:
    """The app's own TypeScript files, tests aside, that hold the region `marker` begins."""
    holders = []
    for directory, dirs, names in os.walk(catalog.root / app, followlinks=False):
        dirs[:] = sorted(d for d in dirs if d not in SKIP_DIRS and d != "test" and not d.startswith("."))
        holders += [
            Path(directory) / name
            for name in sorted(names)
            if name.endswith(".ts") and not name.endswith(".test.ts") and marker in (Path(directory) / name).read_text()
        ]
    return holders


def operation_table_files(catalog: Catalog) -> dict[str, str]:
    """Each app's TypeScript file holding its OPERATION_TABLE region, regenerated from its `run_op` operations."""
    marker = f"  // BEGIN service-catalog {OPERATION_TABLE_REGION}\n"
    files = {}
    for app, data in catalog.apps.items():
        holders = region_holders(catalog, app, marker)
        if not holders:
            continue
        entries = {entry["id"] for entry in data["entries"]}
        runs = [op for op in catalog.operations if op["entry"] in entries and op["method"] == "run_op"]
        require(len(holders) == 1 and bool(runs), f"{app} operation table")
        path = holders[0].relative_to(catalog.root).as_posix()
        files[path] = replace_region(holders[0].read_text(), OPERATION_TABLE_REGION, operation_table_rows(runs), "  //")
    return files


# A Worker app's `[[jobs]]`, in the one source file that says when its jobs run (packages/worker-jobs).
JOBS_REGION = "jobs"


def job_files(catalog: Catalog) -> dict[str, str]:
    files = {}
    for app, data in catalog.apps.items():
        rows = data.get("jobs", []) if data["target"] != "vps" else []
        holders = region_holders(catalog, app, f"  // BEGIN service-catalog {JOBS_REGION}\n")
        require(len(holders) == bool(rows), f"{app}.jobs (one region in its source)")
        for path in holders:
            body = "\n".join(f"  {ts(row['id'])}: {ts(scheduled_jobs.ts_job(row))}," for row in rows)
            text = replace_region(path.read_text(), JOBS_REGION, body, "  //")
            files[path.relative_to(catalog.root).as_posix()] = text
    return files


def vault_checklist(catalog: Catalog) -> list[dict]:
    """What a rebuild must find outside the account: every Worker secret set by hand or from the owner's machine (but
    the ones every release writes again, `release_secrets`, and the ones the owner's machine derives from the vault
    itself, `derived_secrets`), and every held credential marked for the vault. Values never pass through here; only
    names."""
    rows = []
    for app in sorted(catalog.apps):
        for worker in catalog.apps[app].get("workers", []):
            written = set(worker.get("release_secrets", [])) | set(worker.get("derived_secrets", []))
            for kind in ("manual_secrets", "owner_machine_secrets"):
                for name in worker.get(kind, []):
                    if name not in written:
                        rows.append({"app": app, "name": name, "held_in": "worker_secret", "source": kind})
        for credential in (catalog.platform.get(app) or {}).get("held_credentials", []):
            if credential["vault"]:
                rows.append(
                    {
                        "app": app,
                        "name": credential["name"],
                        "held_in": credential["held_in"],
                        "source": "held_credentials",
                    }
                )
    return sorted({(r["app"], r["name"]): r for r in rows}.values(), key=lambda r: (r["app"], r["name"]))


# The credentials an app's app.toml marks for the offline copy that the app itself holds (vault_checklist's
# Worker secrets and do_state credentials) are the ones its Ops status fingerprints (OpsStatus.credentials,
# packages/ops-kit src/credentials.ts), for Home to compare with the copy's own fingerprints: VAULT_CREDENTIALS between
# these markers, in the one TypeScript source of the app that reports them, is generated here. Every public app with
# such credentials holds exactly one, so a credential added to app.toml is reported (its Env must declare it) or the
# check fails.
VAULT_CREDENTIALS_REGION = "vault-credentials"
VAULT_REPORTED = ("worker_secret", "do_state")
MAX_VAULT_CREDENTIALS = 16
# Apps that hold vaulted credentials but report none, each with its reason; they hold no region.
VAULT_REPORT_EXEMPT = {
    "website-relay": "the offline copy still files its token under the website, where Home would call it stale",
}


# Generated TypeScript keeps the generator's layout: each top-level statement of a region says so to Prettier, and the
# declaration around a region inside a literal carries the same comment in the hand-written file.
PRETTIER_IGNORE = "// prettier-ignore"


def vault_credentials_region(app: str, names: list[str]) -> str:
    rows = "".join(f"    '{name}',\n" for name in names)
    return (
        f"{PRETTIER_IGNORE}\nexport const VAULT_CREDENTIALS = {{\n  app: '{app}',\n  names: [\n{rows}  ],\n}} as const;"
    )


def vault_credentials_files(catalog: Catalog) -> dict[str, str]:
    """Each app's TypeScript file holding its VAULT_CREDENTIALS region, regenerated from its vaulted credentials."""
    wanted: dict[str, list[str]] = {}
    for row in vault_checklist(catalog):
        if row["held_in"] in VAULT_REPORTED:
            wanted.setdefault(row["app"], []).append(row["name"])
    marker = f"// BEGIN service-catalog {VAULT_CREDENTIALS_REGION}\n"
    files = {}
    for app in catalog.apps:
        holders = []
        for directory, dirs, names in os.walk(catalog.root / app, followlinks=False):
            dirs[:] = sorted(d for d in dirs if d not in SKIP_DIRS and d != "test" and not d.startswith("."))
            holders += [
                Path(directory) / name
                for name in sorted(names)
                if name.endswith(".ts")
                and not name.endswith(".test.ts")
                and marker in (Path(directory) / name).read_text()
            ]
        require(app not in VAULT_REPORT_EXEMPT or app in wanted, f"{app} vault credentials (exempt, but none held)")
        required = app in wanted and app not in VAULT_REPORT_EXEMPT
        require(
            len(holders) == (1 if required else 0), f"{app} vault credentials (one {VAULT_CREDENTIALS_REGION} region)"
        )
        if not holders:
            continue
        require(len(wanted[app]) <= MAX_VAULT_CREDENTIALS, f"{app} vault credentials")
        path = holders[0].relative_to(catalog.root).as_posix()
        files[path] = replace_region(
            holders[0].read_text(), VAULT_CREDENTIALS_REGION, vault_credentials_region(app, wanted[app]), "//"
        )
    return files


def replace_markdown_region(original: str, name: str, body: str) -> str:
    """replace_region for Markdown: the markers are whole HTML comments, so they render as nothing."""
    start, end = f"<!-- BEGIN service-catalog {name} -->", f"<!-- END service-catalog {name} -->"
    require(original.count(start + "\n") == original.count(end + "\n") == 1, f"generated region {name}")
    before, remaining = original.split(start + "\n", 1)
    _, after = remaining.split(end + "\n", 1)
    return before + start + "\n" + body + "\n" + end + "\n" + after


OPT_OUT_LABELS = {
    "pending": "pending",
    "covered_by": "covered by",
    "single_copy_by_design": "one copy by design",
    "third_party_ui": "own UI",
}


def capability_cell(item: dict | None, kind: str) -> str:
    """One capability as the coverage table shows it: what is declared, or the opt-out and what it names."""
    if item is None:
        return "—"
    reason = item.get("opt_out")
    if reason is not None:
        label = OPT_OUT_LABELS.get(reason, reason)
        detail = item.get("handoff") or item.get("app")
        return f"{label} (`{detail}`)" if detail else label
    if kind == "backup":
        every = f", every {item['every_hours']} h" if item.get("every_hours") else ""
        return f"{item['form']} `{item['name']}`{every}"
    if kind == "second_copy":
        return f"by {item['by']}" if item.get("by") else f"`{item['namespace']}`"
    if kind == "restore_drill":
        return f"by {item['by']}" + (f" (`{item['job']}`)" if item.get("job") else "")
    return f"{item['order']} (更多)" if item["more"] else str(item["order"])


def platform_table_region(catalog: Catalog) -> str:
    """docs/service-catalog.md's coverage table: every public app's declared capabilities, from its `[platform]`."""
    rows = [
        "| App | Profile | State | Backup | Second copy | Restore drill | Switcher place | VPS volume claims |",
        "| --- | --- | --- | --- | --- | --- | --- | --- |",
    ]
    for app, block in sorted(catalog.platform.items()):
        if block is None:
            continue
        capabilities = block["capabilities"]
        volumes = ", ".join(f"`{volume}`" for volume in (block["vps"] or {}).get("volumes", [])) or "—"
        cells = [
            f"`{app}`",
            block["profile"],
            block["state"],
            *(capability_cell(capabilities.get(kind), kind) for kind in CAPABILITIES),
            volumes,
        ]
        rows.append("| " + " | ".join(cells) + " |")
    return "\n".join(rows)


def data_table_region(catalog: Catalog) -> str:
    """docs/service-catalog.md's list of what every public app stores and where, and the declared sizes by type."""
    rows = ["| App | Data | Store | If lost | At most |", "| --- | --- | --- | --- | --- |"]
    totals: dict[str, list[float]] = {name: [] for name in STORE_TYPES}
    for app, block in sorted(catalog.platform.items()):
        if block is None or not block["data"]:
            continue
        resources = configured_stores(app_worker_configs(catalog, app), (block["vps"] or {}).get("volumes", []))
        for row in block["data"]:
            prefix = row["where"].split(":", 1)[0]
            resource = resources.get(row["where"], row["where"]).split(":", 1)[1].rsplit("/", 1)[-1]
            totals[prefix].append(row["max_gb"])
            store = f"{STORE_TYPES[prefix].label} `{resource}`"
            rows.append(f"| `{app}` | {cell(row['name'])} | {store} | {row['loss']} | {row['max_gb']:g} GB |")
    sums = "; ".join(
        f"{STORE_TYPES[name].label} {sum(sizes):g} GB in {len(sizes)}" for name, sizes in totals.items() if sizes
    )
    return "\n".join([*rows, "", f"Declared sizes by type of store: {sums}."])


def store_limits_region(catalog: Catalog) -> str:
    """The size each public app's D1 database and R2 bucket may reach (dashboard/worker/src/store-limits.ts), in GB, by
    the name Home's registry knows it by: a database's row there is `<database name>-db`, a bucket's is its name."""
    limits = {}
    for app, block in catalog.platform.items():
        resources = configured_stores(app_worker_configs(catalog, app), [])
        for row in (block or {}).get("data") or []:
            kind, _, name = resources.get(row["where"], "").partition(":")
            if kind in {"d1", "r2"}:
                limits[f"{kind}:{name}-db" if kind == "d1" else f"{kind}:{name}"] = row["max_gb"]
    return "\n".join(f"  {ts(key)}: {limit:g}," for key, limit in sorted(limits.items()))


def app_worker_configs(catalog: Catalog, app: str) -> list[dict]:
    return [catalog.configs[worker["script"]] for worker in catalog.workers if worker["app"] == app]


def cell(value: str) -> str:
    """Text for a Markdown table cell."""
    return value.replace("|", "\\|")


def apps_by_domain(catalog: Catalog) -> list[str]:
    """Every public app, in the domains' order and by id within one."""
    order = list(DOMAINS)
    return sorted(catalog.apps, key=lambda app: (order.index(catalog.apps[app]["domain"]), app))


def domain_table_region(catalog: Catalog) -> str:
    """docs/service-catalog.md's table of the domains and the public apps in each."""
    members: dict[str, list[str]] = {domain: [] for domain in DOMAINS}
    for app in apps_by_domain(catalog):
        members[catalog.apps[app]["domain"]].append(f"`{app}`")
    rows = ["| `domain` | Group | Public apps |", "| --- | --- | --- |"]
    rows += [f"| `{domain}` | {DOMAINS[domain]} | {', '.join(apps) or '—'} |" for domain, apps in members.items()]
    return "\n".join(rows)


def app_table_region(catalog: Catalog) -> str:
    """README.md's table of every public app, by domain: its first Home entry's name and description, and where it
    runs."""
    entries = {entry["id"]: entry for entry in catalog.entries}
    rows = ["| 组 | 应用 | 名称 | 说明 | 运行在 |", "| --- | --- | --- | --- | --- |"]
    for app in apps_by_domain(catalog):
        manifest = catalog.apps[app]
        first = entries[manifest["entries"][0]["id"]] if manifest.get("entries") else None
        profile = (catalog.platform.get(app) or {}).get("profile")
        where = "VPS（k3s）" if profile == "vps-service" else "Cloudflare"
        name, description = (cell(first["name"]), cell(first["description"])) if first else ("—", "—")
        rows.append(f"| {DOMAINS[manifest['domain']]} | [{app}]({app}/README.md) | {name} | {description} | {where} |")
    return "\n".join(rows)


def agent_index_region(catalog: Catalog, document: str) -> str:
    """AGENTS.md's row for every public app: what to read first and what it is. A row that is there stays as it is
    written; a new app gets one from its app.toml, and a removed app loses its own."""
    row = re.compile(r"^\| ([a-z0-9-]+)(?:（[^|]*）)? \| \[.*\|$", re.MULTILINE)
    written = {match[1]: match[0] for match in row.finditer(document)}
    entries = {entry["id"]: entry for entry in catalog.entries}
    rows = ["| 应用 | 先读 | 是什么 |", "| --- | --- | --- |"]
    for app, manifest in sorted(catalog.apps.items()):
        first = entries[manifest["entries"][0]["id"]]["description"] if manifest.get("entries") else "—"
        rows.append(written.get(app, f"| {app} | [README]({app}/README.md) | {cell(first)} |"))
    return "\n".join(rows)


def second_copy_table_region(catalog: Catalog) -> str:
    """docs/backup-second-copies.md's table: each stateful public app's backup, second copy and restore drill."""
    rows = ["| App | Backup | Second copy | Restore drill |", "| --- | --- | --- | --- |"]
    for app, block in sorted(catalog.platform.items()):
        if block is None or block["state"] != "stateful":
            continue
        capabilities = block["capabilities"]
        cells = [
            f"`{app}`",
            *(capability_cell(capabilities.get(kind), kind) for kind in ("backup", "second_copy", "restore_drill")),
        ]
        rows.append("| " + " | ".join(cells) + " |")
    return "\n".join(rows)


def replace_region(original: str, name: str, body: str, prefix: str) -> str:
    start, end = f"{prefix} BEGIN service-catalog {name}", f"{prefix} END service-catalog {name}"
    require(original.count(start + "\n") == original.count(end + "\n") == 1, f"generated region {name}")
    before, remaining = original.split(start + "\n", 1)
    _, after = remaining.split(end + "\n", 1)
    return before + start + "\n" + body + "\n" + end + "\n" + after


def copy_callers(catalog: Catalog) -> dict[str, str]:
    """Each declared second copy's BackupObjects binding props, caller -> namespace (the caller is the name Storage
    keeps the copy and its drill under)."""
    pairs = {}
    for app, block in sorted(catalog.platform.items()):
        copy = (block or {}).get("capabilities", {}).get("second_copy")
        if copy is None or copy["opt_out"] is not None or copy["namespace"] is None:
            continue
        for worker in catalog.workers:
            if worker["app"] != app:
                continue
            for service in catalog.configs[worker["script"]].get("services", []):
                props = service.get("props", {})
                if service.get("entrypoint") == "BackupObjects" and props.get("namespace") == copy["namespace"]:
                    require(
                        isinstance(props.get("app"), str) and props["app"] not in pairs, f"{app}.second_copy caller"
                    )
                    pairs[props["app"]] = copy["namespace"]
    return pairs


def second_copy_callers_region(catalog: Catalog) -> str:
    """Storage's BackupObjects allowlist: each declared second copy's binding props (app -> namespace), and the private
    applications' pairs as the file already holds them (their declarations live in the private repository)."""
    pairs = copy_callers(catalog)
    current = json.loads(catalog.configs["storage"].get("vars", {}).get("BACKUP_OBJECT_CALLERS", "{}"))
    require(isinstance(current, dict), "storage BACKUP_OBJECT_CALLERS")
    pairs.update({name: value for name, value in current.items() if name.startswith("private-")})
    value = json.dumps(dict(sorted(pairs.items())), separators=(",", ":"))
    require("'" not in value, "storage BACKUP_OBJECT_CALLERS")
    return f"BACKUP_OBJECT_CALLERS = '{value}'"


def switcher_region(catalog: Catalog) -> str:
    """The app switcher's rows (packages/ui-shell/src/apps.ts APPS): each app that declares `[platform.switcher]`, by
    domain and order, with its page entry's name, icon and accent, its host label and path in the owner zone, and
    whether it stands under 更多 (`more`) and is a public site (`site`: its entry's group is `sites`)."""
    zone = load_profile(catalog.root)["zone"]
    rows = []
    for app, block in catalog.platform.items():
        item = (block or {}).get("capabilities", {}).get("switcher")
        if item is None or item["opt_out"] is not None:
            continue
        own = {entry["id"] for entry in catalog.apps[app]["entries"]}
        pages = [
            e
            for e in catalog.entries
            if e["id"] in own and e.get("worker") is not None and e["group"] in {"apps", "hidden", "sites"}
        ]
        require(len(pages) == 1, f"{app}.switcher entry")
        entry = pages[0]
        url = entry["url"] or f"https://{primary_host(catalog.configs[entry['worker']], f'{app}.switcher host', zone)}/"
        host, path = url.removeprefix("https://").split("/", 1)
        require(host.endswith("." + zone), f"{app}.switcher host")
        values = [
            entry["id"],
            entry["name"],
            catalog.apps[app]["domain"],
            entry["icon"],
            entry["accent"],
            host.removesuffix("." + zone),
            "/" + path,
        ]
        require(all("'" not in v and "\\" not in v for v in values), f"{app}.switcher text")
        line = "  {{ id: '{}', name: '{}', group: '{}', icon: '{}', hue: '{}', host: '{}', path: '{}', order: {}{} }},"
        place = (list(DOMAINS).index(catalog.apps[app]["domain"]), item["order"])
        marks = (", more: true" if item["more"] else "") + (", site: true" if entry["group"] == "sites" else "")
        rows.append((place, line.format(*values, item["order"], marks)))
    return "\n".join(row for _, row in sorted(rows))


# The counters that show a declared capability runs, which Home reads from the statuses it keeps
# (dashboard/worker/src/capability-report.ts `capability_unreported`). An app's own: `last_backup_at` (a binding or a
# process backup), its second copy's `second_copy_at_ms`, its own drill's `restore_drill_age_hours`. Storage's: a VPS
# backup job's `<name>_backup_age_hours` and its copy's `<name>_copy_age_hours` (STORAGE_JOB_COPIES), and
# `drill_<caller>_age_hours` of each drill it runs (storage/worker/src/drill.ts drillOps; the job's name for a VPS
# backup's). An archive reports nothing Home reads.
CAPABILITY_REPORT_REGION = "capability-reports"
STORAGE_APP = "storage"
SELF_DRILL_COUNTERS = {STORAGE_APP: "drill_storage_age_hours"}
# The VPS backup jobs Storage keeps a fixed machine client for, by the job's k3s name: the Dropbox namespace the job
# writes, and the name Storage reports it under (`<name>_backup_age_hours`, `<name>_copy_age_hours`, the warning
# `<name>_copy_stale` and the drill's `drill_<name>_age_hours`). storage/worker/src/vps-backup.ts (VPS_APP,
# VPS_NAMESPACE) and kv-backup.ts (KV_APP, KV_NAMESPACE) hold the same pairs. A `[platform.second_copy] by = "storage"`
# of any other backup is refused (completeness.py).
STORAGE_JOB_COPIES = {
    "kv-store-backup": {"namespace": "kv-copies", "name": "kv"},
    "platform-backup": {"namespace": "vps-copies", "name": "vps"},
}


def storage_job_copy(block: dict) -> dict | None:
    """The fixed client Storage keeps for an app's VPS backup job (STORAGE_JOB_COPIES), or None when the app's backup
    is no such job."""
    backup = block["capabilities"].get("backup")
    if backup is None or backup["opt_out"] is not None or backup["form"] != "job":
        return None
    return STORAGE_JOB_COPIES.get(backup["name"])


def drill_counter(caller: str) -> str:
    return f"drill_{caller.replace('-', '_')}_age_hours"


def capability_reports(catalog: Catalog) -> list[dict]:
    """What Home expects each declared capability's status to report: the item's source (the app's status entry, Home's
    own `dashboard`), the entry whose status holds the evidence, and the counter (None: `last_backup_at`). Home's own
    backup, second copy and drill are its own conditions (digest.ts), not a report; a drill Storage runs for it is."""
    storage = [
        e["id"]
        for e in catalog.entries
        if e["id"] in {x["id"] for x in catalog.apps.get(STORAGE_APP, {}).get("entries", [])}
        and e["status"]["type"] == "ops_v1"
    ]
    callers = {namespace: caller for caller, namespace in copy_callers(catalog).items()}
    rows = []
    for app, block in sorted(catalog.platform.items()):
        if block is not None:
            rows += app_capability_reports(catalog, app, block, storage[0] if storage else None, callers)
    return rows


def app_capability_reports(
    catalog: Catalog, app: str, block: dict, storage: str | None, callers: dict[str, str]
) -> list[dict]:
    """capability_reports' rows of one app with a `[platform]`; `storage` is Storage's status entry, if any."""
    own = {entry["id"] for entry in catalog.apps[app]["entries"]}
    statuses = [e for e in catalog.entries if e["id"] in own and e["status"]["type"] in {"ops_v1", "self"}]
    require(len(statuses) <= 1, f"{app}.platform status entry")
    home = bool(statuses) and statuses[0]["status"]["type"] == "self"
    reporter = None if not statuses or home else statuses[0]["id"]
    source = HOME_SOURCE if home else reporter or next(e["id"] for e in catalog.entries if e["id"] in own)
    rows = []

    def expect(capability: str, origin: str | None, counter: str | None) -> None:
        require(origin is not None, f"{app}.platform {capability} report")
        rows.append({"source": source, "capability": capability, "from": origin, "counter": counter})

    capabilities = {name: item for name, item in block["capabilities"].items() if item["opt_out"] is None}
    backup, copy, drill = (capabilities.get(name) for name in ("backup", "second_copy", "restore_drill"))
    job = storage_job_copy(block)
    if backup is not None and not home:
        if backup["form"] == "job":
            if job is None:
                fail(f"{app}.backup job copy")
            expect("backup", storage, f"{job['name']}_backup_age_hours")
        elif backup["form"] in {"binding", "process"}:
            expect("backup", reporter, None)
    if copy is not None and not home:
        if copy["by"] == STORAGE_APP:
            if job is None:
                fail(f"{app}.second_copy job copy")
            expect("second_copy", storage, f"{job['name']}_copy_age_hours")
        else:
            expect("second_copy", reporter, "second_copy_at_ms")
    if drill is not None:
        if drill["by"] == STORAGE_APP:
            caller = (
                (job or {}).get("name")
                if copy is not None and copy["by"] == STORAGE_APP
                else callers.get(copy["namespace"])
                if copy
                else None
            )
            if caller is None:
                fail(f"{app}.restore_drill caller")
            expect("restore_drill", storage, drill_counter(caller))
        elif not home:
            expect("restore_drill", reporter, SELF_DRILL_COUNTERS.get(app, "restore_drill_age_hours"))
    return rows


# A private app's status counters (dashboard private-catalog.ts `capabilities`): the same evidence as a public app's
# own.
PRIVATE_COPY_COUNTER = "second_copy_at_ms"
PRIVATE_DRILL_COUNTER = "restore_drill_age_hours"


def private_capability_reports(block: dict | None, entries: list[dict]) -> list[dict]:
    """A private app's declared capabilities as the private Home catalogue carries them: read from the one entry of its
    registration whose probe answers an ops-v1 status (`body = "ops_v1"`), which is also the item's source. Its backup
    (any form: Storage runs none for a private app) shows as `last_backup_at`, its second copy (its own namespace) as
    `second_copy_at_ms`, its own drill as `restore_drill_age_hours`. An app without such an entry reports nothing Home
    reads, so it has no rows."""
    reporters = [
        entry["id"]
        for entry in entries
        if entry["status"]["type"] == "public_http" and entry["status"].get("body") == "ops_v1"
    ]
    require(len(reporters) <= 1, "private platform status entry")
    if block is None or not reporters:
        return []
    source = reporters[0]
    capabilities = {name: item for name, item in block["capabilities"].items() if item["opt_out"] is None}
    rows = []
    backup, copy, drill = (capabilities.get(name) for name in ("backup", "second_copy", "restore_drill"))
    if backup is not None and backup["form"] != "archive":
        rows.append({"source": source, "capability": "backup", "from": source, "counter": None})
    if copy is not None and copy["by"] is None:
        rows.append({"source": source, "capability": "second_copy", "from": source, "counter": PRIVATE_COPY_COUNTER})
    if drill is not None and drill["by"] == "self":
        rows.append({"source": source, "capability": "restore_drill", "from": source, "counter": PRIVATE_DRILL_COUNTER})
    return rows


def domains_region() -> str:
    """The domains with their names, in order: the switcher's groups (packages/ui-shell/src/apps.ts GROUPS) and the
    groups Home's pages show (dashboard/worker/src/registry.ts DOMAINS)."""
    return "\n".join(f"  {{ id: '{domain}', name: '{name}' }}," for domain, name in DOMAINS.items())


def private_switcher_places(block: dict | None, entries: list[dict]) -> list[dict]:
    """A private app's place in the shared app switcher as the private Home catalogue carries it (`switcher`): its
    `[platform.switcher]` order, naming the one page entry of its registration (its `apps` or `hidden` entry
    with a URL, or a service's one entry with a URL, which Home shows among the services), whose name, icon, accent and
    URL Home makes the row from (dashboard/worker/src/shell-rows.ts), as switcher_region makes a public app's row from
    its app.toml entry. An app without a switcher, or one that opted out, has none. A private row always stands among
    the first ones: Home's rows have no field for `more`. The message names no app: the catalogue's errors reach a
    public log."""
    item = (block or {}).get("capabilities", {}).get("switcher")
    if item is None or item["opt_out"] is not None:
        return []
    require(not item["more"], "private switcher more")
    linked = [entry for entry in entries if entry.get("url")]
    pages = [entry for entry in linked if entry["group"] in {"apps", "hidden"}] or linked
    require(len(pages) == 1, "private switcher entry")
    return [{"entry": pages[0]["id"], "order": item["order"]}]


def capability_reports_region(catalog: Catalog) -> str:
    return "\n".join(
        "  { " + ", ".join(f"{key}: {ts(row[key])}" for key in ("source", "capability", "from", "counter")) + " },"
        for row in capability_reports(catalog)
    )


def access_file(catalog: Catalog) -> str:
    """Render the same Access HCL for normal generation and private initial bootstrap."""
    code = replace_region((catalog.root / "infra/access.tf").read_text(), "owner", owner_region(catalog), "    #")
    return replace_region(code, "connections", connections_region(catalog), "    #")


def ops_bindings_region(catalog: Catalog) -> str:
    """Home's binding to each ops_v1 entry's Ops entrypoint (dashboard/wrangler.toml), in entry order; a VPS app's to
    Fleet's VpsOps with props naming the app."""

    def props(b: dict) -> str:
        return f'props = {{ app = "{b["props"]["app"]}" }}\n' if "props" in b else ""

    return "\n".join(
        f'[[services]]\nbinding = "{b["binding"]}"\nservice = "{b["service"]}"\nentrypoint = "{b["entrypoint"]}"\n'
        + props(b)
        for b in catalog.ops_bindings.values()
    ).rstrip("\n")


def ops_dependencies_region(catalog: Catalog) -> str:
    """The `[[dependencies]]` of the same bindings (dashboard/app.toml), each call within Home's limit of one status
    (dashboard/worker/src/ops-client.ts OPS_TIMEOUT_MS)."""
    owners = {worker["script"]: worker["app"] for worker in catalog.workers}
    return "\n\n".join(
        f'[[dependencies]]\nid = "{entry.replace("-", "_")}"\napp = "{owners[b["service"]]}"\n'
        f'service = "ops.v1.OpsService"\nvia = "binding"\nname = "{b["binding"]}"\n'
        "attempt_ms = 10000\ndeadline_ms = 10000\nattempts = 1"
        for entry, b in catalog.ops_bindings.items()
    )


def plugin_bindings_region(catalog: Catalog, name: str, optional: frozenset[str] = frozenset()) -> str:
    """A front door's binding to each app whose app.toml has the plugin `name`, with the access the app gives: Personal
    MCP's for the owner's assistant (`assistant`, tools/assistant), apart from its bindings to the same apps for the
    tools written by hand; the program entry's (`programs`, tools/programs)."""
    blocks = []
    for app, data in catalog.apps.items():
        if name not in data.get("plugins", {}):
            continue
        where = f"{app}.plugins.{name}"
        needed = {"entrypoint", "access"}
        plugin = fields(data["plugins"][name], needed | optional, needed, where)
        scripts = [worker["script"] for worker in catalog.workers if worker["app"] == app]
        # The app's only Worker (Home's is `home`), or the one of its name beside others.
        require(app in scripts or len(scripts) == 1, f"{where}: a Worker named {app}")
        require(
            re.fullmatch(r"[A-Z][A-Za-z0-9]*", text(plugin["entrypoint"], where)) is not None, f"{where}.entrypoint"
        )
        require(plugin["access"] in ("read", "read-write"), f"{where}.access")
        blocks.append(
            f'[[services]]\nbinding = "{PLUGIN_BINDINGS[name]}{app.upper().replace("-", "_")}"\n'
            f'service = "{app if app in scripts else scripts[0]}"\n'
            f'entrypoint = "{plugin["entrypoint"]}"\nprops = {{ access = "{plugin["access"]}" }}'
        )
    return "\n\n".join(blocks)


def fleet_status_apps_region(catalog: Catalog) -> str:
    """The VPS apps whose status Fleet provides (fleet/worker/src/status-apps.ts STATUS_APPS), by id."""
    return "\n".join(
        f"  '{b['props']['app']}',"
        for b in sorted(catalog.ops_bindings.values(), key=lambda b: b.get("props", {}).get("app", ""))
        if "props" in b
    )


def fleet_day_jobs_region(catalog: Catalog) -> str:
    """The VPS jobs of the day (`once_per`), whose service keeps its own record: Fleet tells of them from the runs of
    their CronJobs (fleet/worker/src/job-records.ts)."""
    return "\n".join(
        f"  {ts(scheduled_jobs.ts_job(job))},"
        for data in catalog.apps.values()
        if data["target"] == "vps"
        for job in data.get("jobs", [])
        if "once_per" in job
    )


def ops_apps_region(catalog: Catalog) -> str:
    """Home's OpsApp and OpsBinding types (dashboard/worker/src/api-types.ts): every ops_v1 entry and its binding, in
    entry order."""
    bindings = list(dict.fromkeys(binding["binding"] for binding in catalog.ops_bindings.values()))
    return (
        f"{PRETTIER_IGNORE}\nexport type OpsApp = "
        + " | ".join(f"'{entry}'" for entry in catalog.ops_bindings)
        + f";\n{PRETTIER_IGNORE}\nexport type OpsBinding = "
        + " | ".join(f"'{binding}'" for binding in bindings)
        + ";"
    )


def vps_apps_region(catalog: Catalog) -> str:
    """Fleet's app names (fleet/web/src/apps.ts VPS_APPS): each app with `[platform.vps]`, the name of its first entry,
    by app id. Fleet groups the workloads it finds by their `app.kubernetes.io/part-of` label (completeness.py holds
    that label to these ids)."""
    rows = []
    for app, block in sorted(catalog.platform.items()):
        if block is None or block.get("vps") is None:
            continue
        name = catalog.apps[app]["entries"][0]["name"]
        require(all("'" not in value and "\\" not in value for value in (app, name)), f"{app}.vps name")
        rows.append(f"  '{app}': '{name}',")
    return "\n".join(rows)


def _origin(catalog: Catalog, app: str, dependency: dict) -> str:
    """The address of a service another one on the VPS calls: its public host, or its name inside the cluster."""
    called = dependency["app"]
    hosts = [host for worker in catalog.workers if worker["app"] == called for host in worker["hosts"]]
    if named := dependency.get("host"):
        hosts = [host for host in hosts if host.split(".")[0] == named]
        require(bool(hosts), f"{app}.dependencies.{dependency['id']}.host")
    if hosts:
        return f"https://{hosts[0]}"
    deployment = catalog.apps.get(called, {}).get("deployment")
    if deployment is None:
        fail(f"{app}.dependencies.{dependency['id']} address")
    return f"http://{called}:{next(iter(deployment['ports'].values()))}"


def vps_release_files(catalog: Catalog) -> dict[str, str]:
    """The manifests and the Flux release of every app with a `[deployment]` (vps_release.py)."""
    files: dict[str, str] = {}
    for app, data in sorted(catalog.apps.items()):
        declared = vps_release.deployment(data, app)
        if declared is None:
            continue
        volumes = ((catalog.platform[app] or {}).get("vps") or {"volumes": []})["volumes"]
        require(vps_release.mounted(declared, volumes), f"{app}.deployment.data (every volume, by name)")
        # An address outside these apps is the app's own to write in `[deployment.env]`.
        called = [item for item in data.get("dependencies", []) if item["via"] == "http" and item["app"] != "external"]
        release = vps_release.Release(
            app=app,
            image=data["image"],
            declared=declared,
            jobs=scheduled_jobs.declared(data, app),
            volumes=volumes,
            origins={item["name"]: _origin(catalog, app, item) for item in called},
            repository=load_profile(catalog.root)["repository"],
        )
        files |= {f"platform/k3s/{app}/{name}": text for name, text in vps_release.manifests(release).items()}
        files[f"platform/flux/releases/{app}.yaml"] = vps_release.flux_release(release)
    return files


def generated_files(catalog: Catalog) -> dict[str, str]:
    registry_path = "dashboard/worker/src/registry.ts"
    registry = (catalog.root / registry_path).read_text()
    registry = replace_region(registry, "entries", entries_region(catalog), "  //")
    registry = replace_region(registry, "workers", workers_region(catalog), "  //")
    registry = replace_region(registry, "domains", domains_region(), "  //")
    operations_path = "dashboard/worker/src/registry-operations.ts"
    operations = replace_region(
        (catalog.root / operations_path).read_text(), "operations", operations_region(catalog), "  //"
    )
    declared_path = "dashboard/worker/src/registry-jobs.ts"
    declared_jobs = replace_region(
        (catalog.root / declared_path).read_text(), "declared-jobs", declared_jobs_region(catalog), "  //"
    )
    storage_path, switcher_path = "storage/wrangler.toml", "packages/ui-shell/src/apps.ts"
    storage = replace_region(
        (catalog.root / storage_path).read_text(), "second-copy-callers", second_copy_callers_region(catalog), "#"
    )
    switcher = replace_region((catalog.root / switcher_path).read_text(), "switcher", switcher_region(catalog), "  //")
    switcher = replace_region(switcher, "domains", domains_region(), "  //")
    home_path, types_path = "dashboard/wrangler.toml", "dashboard/worker/src/api-types.ts"
    home = replace_region((catalog.root / home_path).read_text(), "ops-bindings", ops_bindings_region(catalog), "#")
    manifest_path = "dashboard/app.toml"
    manifest = replace_region(
        (catalog.root / manifest_path).read_text(), "ops-dependencies", ops_dependencies_region(catalog), "#"
    )
    types = replace_region((catalog.root / types_path).read_text(), "ops-apps", ops_apps_region(catalog), "//")
    assistant_path = "personal-mcp/wrangler.toml"
    assistant = replace_region(
        (catalog.root / assistant_path).read_text(),
        "assistant-bindings",
        plugin_bindings_region(catalog, "assistant"),
        "#",
    )
    programs_path = "api/wrangler.toml"
    programs = replace_region(
        (catalog.root / programs_path).read_text(),
        "programs-bindings",
        plugin_bindings_region(catalog, "programs", frozenset({"personal"})),
        "#",
    )
    fleet_path = "fleet/web/src/apps.ts"
    fleet = replace_region((catalog.root / fleet_path).read_text(), "vps-apps", vps_apps_region(catalog), "  //")
    status_apps_path = "fleet/worker/src/status-apps.ts"
    status_apps = replace_region(
        (catalog.root / status_apps_path).read_text(), "fleet-status-apps", fleet_status_apps_region(catalog), "  //"
    )
    day_jobs_path = "fleet/worker/src/job-records.ts"
    day_jobs = replace_region(
        (catalog.root / day_jobs_path).read_text(), "fleet-day-jobs", fleet_day_jobs_region(catalog), "  //"
    )
    reports_path = "dashboard/worker/src/capability-report.ts"
    reports = replace_region(
        (catalog.root / reports_path).read_text(), CAPABILITY_REPORT_REGION, capability_reports_region(catalog), "  //"
    )
    limits_path = "dashboard/worker/src/store-limits.ts"
    limits = replace_region(
        (catalog.root / limits_path).read_text(), "store-limits", store_limits_region(catalog), "  //"
    )
    import ci_jobs  # here, not at the top: both import this module
    import vps_jobs

    ci_path = ".github/workflows/ci.yml"
    ci = replace_region(
        (catalog.root / ci_path).read_text(),
        "worker-artifact-uploads",
        ci_jobs.artifact_uploads_region(catalog),
        "      #",
    )
    ci = replace_region(ci, "dispatch-options", vps_jobs.dispatch_options_region(catalog), "          #")
    ci = replace_region(ci, "vps-image-outputs", vps_jobs.image_outputs_region(catalog), "      #")
    ci = replace_region(ci, "vps-images", vps_jobs.images_region(catalog), "  #")
    deploy_path = ".github/workflows/deploy.yml"
    deploy = replace_region(
        (catalog.root / deploy_path).read_text(),
        "controlled-outputs",
        ci_jobs.controlled_outputs_region(catalog),
        "      #",
    )
    deploy = replace_region(deploy, "controlled-deploys", ci_jobs.controlled_jobs_region(catalog), "  #")
    deploy = replace_region(deploy, "home-deploy", ci_jobs.home_region(catalog), "  #")
    deploy = replace_region(deploy, "vps-outputs", vps_jobs.outputs_region(catalog), "      #")
    deploy = replace_region(deploy, "vps-deploys", vps_jobs.deploys_region(catalog), "  #")
    lane_path = ".github/workflows/private-deploy.yml"
    lane = replace_region(
        (catalog.root / lane_path).read_text(),
        "home-deploy-secrets",
        ci_jobs.secrets_block(catalog, ci_jobs.HOME),
        "    #",
    )
    reconcile_path = ".github/workflows/personal-cloud-reconcile.yml"
    reconcile = (catalog.root / reconcile_path).read_text()
    for region in ("reconcile-record-options", "reconcile-matrix"):
        reconcile = replace_region(reconcile, region, ci_jobs.reconcile_region(catalog), "          #")
    recipe_path = ".github/workflows/worker-release.yml"
    recipe = replace_region(
        (catalog.root / recipe_path).read_text(), "release-secrets", ci_jobs.recipe_secrets_region(catalog), "    #"
    )
    recipe = replace_region(recipe, "release-secret-env", ci_jobs.recipe_secret_env_region(catalog), "          #")
    return {
        registry_path: registry,
        operations_path: operations,
        declared_path: declared_jobs,
        "infra/access.tf": access_file(catalog),
        storage_path: storage,
        switcher_path: switcher,
        home_path: home,
        manifest_path: manifest,
        assistant_path: assistant,
        programs_path: programs,
        types_path: types,
        reports_path: reports,
        limits_path: limits,
        fleet_path: fleet,
        status_apps_path: status_apps,
        day_jobs_path: day_jobs,
        ci_path: ci,
        deploy_path: deploy,
        lane_path: lane,
        reconcile_path: reconcile,
        recipe_path: recipe,
        signal_cards.HOME_FILE: signal_cards.home_file(catalog.signals),
        **operation_table_files(catalog),
        **job_files(catalog),
        **vault_credentials_files(catalog),
        **vps_release_files(catalog),
    }


# The documents generated_docs writes regions of.
GENERATED_DOCS = (
    "AGENTS.md",
    "README.md",
    "docs/backup-second-copies.md",
    "docs/ci-cd.md",
    "docs/service-catalog.md",
)


def generated_docs(catalog: Catalog) -> dict[str, str]:
    """The Markdown regions, apart from generated_files: the Markdown-free audit staging regenerates only those (its
    check is //tools/service-catalog/tests:test_completeness, which has the documents)."""
    import ci_jobs  # here, not at the top: it imports this module

    regions = {
        "AGENTS.md": {"agent-index": agent_index_region(catalog, (catalog.root / "AGENTS.md").read_text())},
        "README.md": {"app-table": app_table_region(catalog)},
        "docs/backup-second-copies.md": {"second-copy-table": second_copy_table_region(catalog)},
        "docs/ci-cd.md": {"release-table": ci_jobs.release_table_region(catalog)},
        "docs/service-catalog.md": {
            "domain-table": domain_table_region(catalog),
            "platform-table": platform_table_region(catalog),
            "data-table": data_table_region(catalog),
        },
    }
    documents = {}
    for path in GENERATED_DOCS:
        documents[path] = (catalog.root / path).read_text()
        for name, body in regions[path].items():
            documents[path] = replace_markdown_region(documents[path], name, body)
    return documents


# The lists outside the apps' directories that name every app (docs/service-catalog.md "Generated outputs"): the pnpm
# workspace's app packages, the audit roots, the catalog tests' data, the services Flux releases, the generated files
# among those releases and the workloads the status API reports, each kept by hand for the members that are not apps.
# They are checked where the files are (a checkout, the audit staging of //.github/scripts:generated_config_test), not
# in the catalog tests' runfiles, which hold no BUILD file and not every package.json; test_dependency_workspaces and
# test_audit_sources still compare the whole lists with the tracked files.
REGISTRATION_FILES = (
    "pnpm-workspace.yaml",
    "BUILD.bazel",
    "tools/BUILD.bazel",
    "tools/flux-release/BUILD.bazel",
    "platform/flux/releases/kustomization.yaml",
    "platform/k3s/platform/runtime.json",
)
# An app's target in the catalog tests' data is its `config`, unless named here (the platform's holds no app.toml).
TEST_DATA_TARGETS = {"platform": "static_deployment_inputs"}
# Directories no package.json of an app's workspace is under.
UNPACKAGED = re.compile(r"node_modules|bazel-.*|\..*|__pycache__")


def app_packages(catalog: Catalog) -> list[str]:
    """Every directory under an app's own directory that holds a package.json, as the workspace names it."""
    found = []
    for app in sorted(catalog.apps):
        for directory, children, files in os.walk(catalog.root / app):
            children[:] = sorted(child for child in children if not UNPACKAGED.fullmatch(child))
            if "package.json" in files:
                found.append(Path(directory).relative_to(catalog.root).as_posix())
    return sorted(found)


def on_vps(catalog: Catalog, app: str) -> bool:
    return catalog.apps[app]["target"] == "vps"


def observed_workloads(catalog: Catalog, runtime: dict) -> str:
    """What the platform's status API reports: Deploy waits there until the released service runs. A service with a
    `[deployment]` says on its own /healthz which release it is, unless its row names an adapter of its own (the
    Newsletter's also reads the drain); the other rows are kept by hand."""
    kept = {row["workload_key"]: row for row in runtime["workloads"] if row["adapter"] != "service"}
    declared = {
        app: {
            "workload_key": app,
            "deployment": app,
            "container": app,
            "release_configmap": f"{app}-release",
            "adapter": kept.get(app, {}).get("adapter", "service"),
        }
        for app in catalog.apps
        if "deployment" in catalog.apps[app]
    }
    rows = [row for _, row in sorted({**kept, **declared}.items())]
    return json.dumps({**runtime, "workloads": rows}, ensure_ascii=False, indent=2) + "\n"


def registration_files(catalog: Catalog) -> dict[str, str]:
    workspace, build, tools, flux, releases, runtime = REGISTRATION_FILES
    apps = sorted(catalog.apps)
    # An app's second Worker (`todofy/gateway`) has its configuration, and its deploy wrapper, in its own directory.
    seconds: dict[str, list[str]] = {app: [] for app in apps}
    for worker in catalog.workers:
        directory = worker["config"].removesuffix("/wrangler.toml")
        if directory != worker["app"]:
            seconds[worker["app"]].append(f"//{directory}:config")
    targets = [
        target for app in apps for target in (f"//{app}:{TEST_DATA_TARGETS.get(app, 'config')}", *sorted(seconds[app]))
    ]
    return {
        workspace: replace_region(
            (catalog.root / workspace).read_text(),
            "app-packages",
            "\n".join(f'  - "{path}"' for path in app_packages(catalog)),
            "  #",
        ),
        build: replace_region(
            (catalog.root / build).read_text(),
            "app-roots",
            "APP_ROOTS = [\n" + "".join(f'    "//{app}",\n' for app in apps) + "]",
            "#",
        ),
        tools: replace_region(
            (catalog.root / tools).read_text(),
            "app-test-data",
            "APP_TEST_DATA = [\n"
            + "".join(f'    "{target}",\n' for target in targets)
            + "]\n\nVPS_APPS = [\n"
            + "".join(f'    "//{app}",\n' for app in apps if on_vps(catalog, app))
            + "]\n\nPLUGIN_CARDS = [\n"
            + "".join(
                f'    "//{path.parent.relative_to(catalog.root).as_posix()}:{path.name}",\n'
                for path in signal_cards.plugin_files(catalog.root)
            )
            + "]",
            "#",
        ),
        flux: replace_region(
            (catalog.root / flux).read_text(),
            "released-services",
            "_RELEASED = [\n" + "".join(f'    "{app}",\n' for app in apps if on_vps(catalog, app)) + "]",
            "#",
        ),
        releases: replace_region(
            (catalog.root / releases).read_text(),
            "flux-releases",
            "\n".join(f"  - {app}.yaml" for app in apps if "deployment" in catalog.apps[app]),
            "  #",
        ),
        runtime: observed_workloads(catalog, json.loads((catalog.root / runtime).read_text())),
    }


def check_generated(catalog: Catalog, docs: bool = False, registrations: bool = False) -> list[str]:
    outputs = {
        **generated_files(catalog),
        **(generated_docs(catalog) if docs else {}),
        **(registration_files(catalog) if registrations else {}),
    }
    return [
        path
        for path, content in outputs.items()
        if not (catalog.root / path).is_file() or (catalog.root / path).read_text() != content
    ]


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="Refuse stale generated regions without writing")
    args = parser.parse_args(argv)
    try:
        # A written output can be another's input (Home's wrangler.toml binds each app's Ops, and CI orders Home's
        # release after every Worker it binds), so writing loads the catalog again until nothing is stale.
        for attempt in range(4):
            catalog = load_catalog()
            # The Markdown-free audit staging (.github/scripts/check_generated.py) holds no documents; their regions
            # are checked by //tools/service-catalog/tests:test_completeness, which has them.
            docs = all((catalog.root / path).is_file() for path in GENERATED_DOCS)
            registrations = all((catalog.root / path).is_file() for path in REGISTRATION_FILES)
            outputs = {
                **generated_files(catalog),
                **(generated_docs(catalog) if docs else {}),
                **(registration_files(catalog) if registrations else {}),
            }
            stale = check_generated(catalog, docs=docs, registrations=registrations)
            if args.check and stale:
                raise CatalogError("Service catalog output is stale: " + ", ".join(stale))
            if not stale:
                break
            if attempt == 3:
                raise CatalogError("Service catalog output does not settle: " + ", ".join(stale))
            for path in stale:
                (catalog.root / path).parent.mkdir(parents=True, exist_ok=True)
                (catalog.root / path).write_text(outputs[path])
        print(
            f"Service catalog: {len(catalog.apps)} apps, {len(catalog.workers)} Workers, "
            f"{len(catalog.operations)} operations; generated regions current."
        )
        return 0
    except CatalogError as error:
        print(str(error), file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
