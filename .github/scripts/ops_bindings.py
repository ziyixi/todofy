"""Which Worker configs may bind Home's ops entrypoints, its Durable Object and the apps' Ops entrypoints, and what a
private Worker may bind at all.

Home's OpsAgentApi takes its role, and OpsReportApi the reporting app's name, only from a binding's props; HomeState's
RPC takes the role and the clock as arguments from the Worker that calls it, and an app's Ops entrypoint runs a catalog
operation for whoever binds it. So who may bind them is the boundary (dashboard/docs/design.md section 16), and it holds
only as far as CI reads the configs: test_wrangler_configs.py checks the ones of this repository with these functions,
and private-check.yml runs this file over the pinned private checkout, where only an app's OpsReportApi binding is
allowed. That run prints no finding, only that one exists: the workflow's log is public.

The other public entrypoints also take their caller from the props, so the private configs' whole binding surface is
checked too (surface_findings): a private Worker binds its own Durable Objects, buckets no public app owns, other
private Workers, and of the public Workers only the entrypoints and props public_entrypoints lists; any other binding
kind is a finding. The public side (Worker names, buckets, Storage's backup callers) comes from this repository's
configs. contracts/worker-bindings-v1 states these rules in Lean, proves what they guarantee and exports the worlds
worker_bindings_contract_test.py runs these functions on.

    python3 .github/scripts/ops_bindings.py --private private

Standard library only (Python 3.11+, tomllib).
"""

import argparse
import json
import re
import sys
import tomllib
from dataclasses import dataclass, field
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
HOME_WORKER = "home"
HOME_STATE = "HomeState"
# Model Router's private callers (model-router/worker/src/catalog.ts PRIVATE_CALLERS), each with its own model policy.
PRIVATE_INFERENCE_APPS = ("private-app", "private-jobs")
# The one source a private Worker may name. Tasks' inbox takes any well-formed app name (tasks/worker/src/inbox.ts
# SOURCE), so only this check holds it there; Personal MCP's private action bridge accepts no other
# (personal-mcp/worker/src/private-actions.ts PRIVATE_ACTION_SOURCES).
PRIVATE_SOURCE = "private-app"
# A private config's top-level keys that bind nothing (Wrangler settings, its own assets, vars and migrations), and the
# binding kinds surface_findings checks. Any other key (d1_databases, kv_namespaces, queues, ai, unsafe, env, ...) is a
# finding: a new kind is added here with its rule.
PLAIN_KEYS = frozenset(
    {
        "name",
        "account_id",
        "main",
        "compatibility_date",
        "compatibility_flags",
        "keep_names",
        "minify",
        "workers_dev",
        "preview_urls",
        "routes",
        "assets",
        "observability",
        "triggers",
        "vars",
        "migrations",
        "limits",
        "placement",
        "upload_source_maps",
        "rules",
        "find_additional_modules",
        "base_dir",
        "no_bundle",
        "build",
    }
)
BINDING_KEYS = frozenset({"services", "r2_buckets", "durable_objects"})


def ops_entrypoint_findings(configs: dict[str, dict], personal_mcp: str) -> list[str]:
    """What breaks the rule of Home's ops entrypoints in `configs` (path -> parsed wrangler config): an OpsAgentApi
    binding outside Personal MCP's config, of another service, with props other than exactly `role` agent or owner, a
    role bound twice; any OpsReportApi binding."""
    findings = []
    roles = []
    for path, config in configs.items():
        for service in config.get("services", []):
            where = f"{path} {service['binding']}"
            entrypoint = service.get("entrypoint")
            if entrypoint == "OpsReportApi":
                findings.append(f"{where}: OpsReportApi is bound only privately")
            if entrypoint != "OpsAgentApi":
                continue
            if path != personal_mcp:
                findings.append(f"{where}: not Personal MCP")
            elif service.get("service") != HOME_WORKER:
                findings.append(f"{where}: not Home's")
            elif (
                not isinstance(service.get("props"), dict)
                or set(service["props"]) != {"role"}
                or service["props"]["role"] not in {"agent", "owner"}
            ):
                findings.append(f"{where}: props must be exactly role agent or owner")
            else:
                if service["props"]["role"] in roles:
                    findings.append(f"{path}: role {service['props']['role']} bound twice")
                roles.append(service["props"]["role"])
    return findings


def home_only_findings(configs: dict[str, dict], home: str | None) -> list[str]:
    """What only Home's own config (`home`; none for the private ones) may bind: a Durable Object of HomeState or of
    any class of Home's script (its RPC trusts the role and the clock it is given), and an app's `Ops` entrypoint (it
    runs a catalog operation for its caller: Home runs one only as its guardrails accept it)."""
    findings = []
    for path, config in configs.items():
        if path == home:
            continue
        for binding in config.get("durable_objects", {}).get("bindings", []):
            if binding.get("class_name") == HOME_STATE or binding.get("script_name") == HOME_WORKER:
                findings.append(f"{path} {binding.get('name')}: binds Home's Durable Object")
        for service in config.get("services", []):
            if service.get("entrypoint") == "Ops":
                findings.append(
                    f"{path} {service.get('binding')}: binds an app's Ops entrypoint, which only Home calls"
                )
    return findings


def inbox_source_findings(configs: dict[str, dict]) -> list[str]:
    """What breaks the rule of Tasks' TaskInbox in this repository's configs: a binding of another service, or one whose
    props are not exactly `source` its own Worker's name (Tasks takes any app and keeps no list of them, so the source
    is as true as the binding)."""
    findings = []
    for path, config in configs.items():
        for service in config.get("services", []):
            if service.get("entrypoint") != "TaskInbox":
                continue
            if service.get("service") != "tasks":
                findings.append(f"{path} {service.get('binding')}: not Tasks'")
            elif service.get("props") != {"source": config.get("name")}:
                findings.append(f"{path} {service.get('binding')}: props must be exactly source, its own Worker's name")
    return findings


def private_findings(configs: dict[str, dict]) -> list[str]:
    """What breaks the rule in private Worker configs: any OpsAgentApi binding (Personal MCP's alone); an OpsReportApi
    binding that is not Home's, with props other than exactly `app` its own Worker's name, or a second one; and what
    only Home binds (home_only_findings)."""
    findings = home_only_findings(configs, None)
    for path, config in configs.items():
        reports = 0
        for service in config.get("services", []):
            where = f"{path} {service.get('binding')}"
            entrypoint = service.get("entrypoint")
            if entrypoint == "OpsAgentApi":
                findings.append(f"{where}: OpsAgentApi is Personal MCP's alone")
            if entrypoint != "OpsReportApi":
                continue
            reports += 1
            if service.get("service") != HOME_WORKER:
                findings.append(f"{where}: not Home's")
            elif service.get("props") != {"app": config.get("name")}:
                findings.append(f"{where}: props must be exactly app, its own Worker's name")
        if reports > 1:
            findings.append(f"{path}: OpsReportApi bound more than once")
    return findings


@dataclass(frozen=True)
class PublicSurface:
    """What the public repository owns: its Worker names and R2 buckets, and the BackupObjects pairs (app, namespace)
    of Storage's allowlist that no public config binds (a private Worker may take only those)."""

    workers: frozenset[str]
    buckets: frozenset[str]
    backup_pairs: frozenset[tuple[str, str]] = field(default_factory=frozenset)


def public_entrypoints(surface: PublicSurface, own: object) -> dict[tuple[object, object], list[dict | None]]:
    """The public entrypoints a private Worker named `own` may bind, each with the exact props it may give (None: no
    props). Each entrypoint takes its caller from these props."""
    return {
        ("model-router", "Inference"): [{"app": app} for app in PRIVATE_INFERENCE_APPS],
        ("storage", "BackupObjects"): [{"app": app, "namespace": space} for app, space in sorted(surface.backup_pairs)],
        ("tasks", "TaskInbox"): [{"source": PRIVATE_SOURCE}],
        ("personal-mcp", "PrivateActionBridge"): [{"source": PRIVATE_SOURCE}],
        (HOME_WORKER, "HomeApi"): [None],
        (HOME_WORKER, "OpsReportApi"): [{"app": own}],
    }


def _label(entry: object, key: str) -> str:
    return str(entry.get(key)) if isinstance(entry, dict) else "?"


def _service_problem(service: object, surface: PublicSurface, private: set[str], own: object) -> str | None:
    if not isinstance(service, dict):
        return "unreadable"
    target = service.get("service")
    if target in private and target not in surface.workers:
        return None
    allowed = public_entrypoints(surface, own).get((target, service.get("entrypoint")))
    if allowed is None:
        return "not a private Worker or an allowed public entrypoint"
    if service.get("props") not in allowed:
        return "props are not the ones allowed for this entrypoint"
    return None


def _bucket_names(bucket: object) -> set[object]:
    if not isinstance(bucket, dict):
        return set()
    return {bucket.get("bucket_name"), bucket.get("preview_bucket_name")} - {None}


def _config_surface_findings(path: str, config: dict, surface: PublicSurface, private: set[str]) -> list[str]:
    findings = [
        f"{path} {key}: a binding kind private Workers do not use"
        for key in sorted(set(config) - PLAIN_KEYS - BINDING_KEYS)
    ]
    own = config.get("name")
    if not isinstance(own, str) or not own or own in surface.workers:
        findings.append(f"{path}: name missing or a public Worker's")
    for service in config.get("services", []):
        problem = _service_problem(service, surface, private, own)
        if problem:
            findings.append(f"{path} {_label(service, 'binding')}: {problem}")
    for bucket in config.get("r2_buckets", []):
        names = _bucket_names(bucket)
        if not names or names & surface.buckets:
            findings.append(f"{path} {_label(bucket, 'binding')}: a public app's bucket")
    durable = config.get("durable_objects", {})
    for binding in durable.get("bindings", []) if isinstance(durable, dict) else [None]:
        if not isinstance(binding, dict) or binding.get("script_name", own) != own:
            findings.append(f"{path} {_label(binding, 'name')}: another Worker's Durable Object")
    return findings


def surface_findings(configs: dict[str, dict], surface: PublicSurface) -> list[str]:
    """What breaks the private configs' binding surface: an unknown binding kind; a name missing or a public Worker's; a
    service binding to a public Worker that is not one of public_entrypoints with its exact props; a bucket a public app
    owns; another Worker's Durable Object (a script_name other than its own)."""
    private = {name for config in configs.values() if isinstance(name := config.get("name"), str)}
    findings = []
    for path, config in configs.items():
        findings.extend(_config_surface_findings(path, config, surface, private))
    return findings


def public_surface(repo: Path = REPO) -> PublicSurface:
    """The public side of surface_findings, from this repository's production Worker configs (the service catalog), the
    buckets infra/ declares and config/account-resources.toml registers, and Storage's BACKUP_OBJECT_CALLERS."""
    sys.path.insert(0, str(repo / "tools" / "service-catalog"))
    from catalog import load_catalog

    configs = [tomllib.loads((repo / path).read_text()) for path in load_catalog(repo).worker_configs().values()]
    buckets = {
        name
        for config in configs
        for bucket in config.get("r2_buckets", [])
        for name in (bucket.get("bucket_name"), bucket.get("preview_bucket_name"))
        if name
    }
    storage = (repo / "infra" / "storage.tf").read_text()
    declared = re.search(r"(?ms)^  r2_buckets = \{\n(.*?)^  \}", storage)
    buckets |= set(re.findall(r'(?m)^\s*"([a-z0-9-]+)"\s*=', declared.group(1) if declared else ""))
    account = tomllib.loads((repo / "config" / "account-resources.toml").read_text())
    buckets |= {entry["name"] for entry in account.get("r2", [])}
    callers = next(
        json.loads(config["vars"]["BACKUP_OBJECT_CALLERS"]) for config in configs if config.get("name") == "storage"
    )
    bound = {
        (service.get("props", {}).get("app"), service.get("props", {}).get("namespace"))
        for config in configs
        for service in config.get("services", [])
        if service.get("entrypoint") == "BackupObjects"
    }
    return PublicSurface(
        workers=frozenset(config["name"] for config in configs),
        buckets=frozenset(buckets),
        backup_pairs=frozenset(set(callers.items()) - bound),
    )


def private_configs(root: Path) -> dict[str, dict]:
    """Every wrangler config under `root` (but dependencies), by its path relative to it; one that does not parse is
    an empty config under a marked path, so that the caller refuses it."""
    configs = {}
    for path in sorted(root.rglob("wrangler*.toml")):
        relative = path.relative_to(root)
        if "node_modules" in relative.parts:
            continue
        try:
            configs[str(relative)] = tomllib.loads(path.read_text())
        except (OSError, UnicodeDecodeError, tomllib.TOMLDecodeError):
            configs[f"{relative} (unreadable)"] = {"services": [{"binding": "?", "entrypoint": "OpsAgentApi"}]}
    return configs


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    parser.add_argument("--private", required=True, type=Path, help="the pinned private checkout")
    root = parser.parse_args(argv).private
    if not root.is_dir():
        print("::error::PRIVATE_OPS_BINDINGS_UNREADABLE")
        return 1
    configs = private_configs(root)
    if private_findings(configs) or surface_findings(configs, public_surface()):
        print("::error::PRIVATE_OPS_BINDINGS_INVALID")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
