#!/usr/bin/env python3
"""The five domains the owner manages the apps by, and which way they may depend on one another. No credentials, network
calls or deployment commands. This is the domain part of rule ISOLATION of tools/rules/rules.toml.

Python 3.11+. Each app.toml names its `domain` (catalog.py DOMAINS: work, mail, info, money, platform). This module
reads what an app reaches at run time from the files that wire it up, as one Edge per caller, callee and kind:

- binding: a Worker service binding to another app's entrypoint (`services` of its wrangler.toml);
- resource: a D1 database, KV namespace, R2 bucket, queue or Durable Object that two apps' Workers bind;
- volume: a k3s workload that mounts another app's volume claim (its app.toml `[platform.vps] volumes`);
- http: a call its `[[dependencies]]` declare, with the proto service it names, or an in-cluster address of another
  app's Service, in a manifest or a shipped source;
- proto: a generated contract of another app that a shipped source imports.

Between two domains (docs/service-catalog.md "Domains"):

1. no app reads another domain's storage: a resource or a volume is refused either way;
2. the platform domain does not depend on a business domain. It may call one through a contract the platform owns or
   shares (Home reads every app through ops.v1), and FRONT_DOORS names the apps whose job is calling them all;
3. an app calls another domain only through an entrypoint whose contract is a proto service.

Every entrypoint one app offers others speaks a proto service of INTERFACES, whoever calls it. domain_baseline.json
freezes what broke these rules when they were written; it only shrinks (`--write-baseline` drops what is fixed).
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from pathlib import Path, PurePosixPath

sys.path.insert(0, str(Path(__file__).resolve().parent))
from catalog import DOMAINS, REPO, Catalog, CatalogError, domain_of, load_catalog, read_toml
from completeness import (
    CLUSTER_URL,
    PART_OF_LABEL,
    WORKLOAD_KINDS,
    k3s_objects,
    manifest_objects,
    private_apps,
    private_configs,
    private_files,
)
from service_sections import EXTERNAL, service_sections

BASELINE = "tools/service-catalog/domain_baseline.json"
PLATFORM = "platform"
# The proto service each entrypoint class speaks, by the class's name (unique across the apps). An entrypoint missing
# here has no contract but its TypeScript signature.
INTERFACES = {
    "AssistantApi": "tasks.ui.v1.TasksUiService",
    "AssistantRecords": "assistant.records.v1.AssistantRecordsService",
    "BooksApi": "books.ui.v1.BooksUiService",
    "FlowsApi": "flows.ui.v1.FlowsUiService",
    "FleetApi": "fleet.ui.v1.FleetUiService",
    "GraphQueryApi": "graph.query.v1.GraphQueryService",
    "GraphReviewApi": "graph.review.v1.GraphReviewService",
    "HomeApi": "dashboard.mcp.v1.HomeService",
    "HomeUiApi": "dashboard.ui.v1.DashboardUiService",
    "Inference": "modelrouter.inference.v1.ModelService",
    "LedgerFeed": "money.feed.v1.LedgerFeedService",
    "LinksApi": "links.ui.v1.LinksUiService",
    "Mail": "todofy.mail.v1.MailService",
    "MailHeroUiApi": "mailhero.ui.v2.MailHeroUiService",
    "MailIntake": "mailhero.intake.v1.MailIntakeService",
    "MailTiers": "mailsort.tiers.v1.MailTiersService",
    "MailsortUiApi": "mailsort.ui.v2.MailsortUiService",
    "MemoryUiApi": "memory.ui.v1.MemoryUiService",
    "ModelsApi": "modelrouter.inference.v1.ModelService",
    "MoneyUiApi": "money.ui.v1.MoneyUiService",
    "NotesApi": "notes.v1.NotesService",
    "Ops": "ops.v1.OpsService",
    "OpsAgentApi": "dashboard.ops.v1.OpsAgentService",
    "OpsReportApi": "dashboard.ops.v1.OpsReportService",
    "PianoApi": "piano.ui.v1.PianoUiService",
    "RecallApi": "recall.ui.v1.RecallUiService",
    "RecallUiApi": "recall.ui.v1.RecallUiService",
    "StorageApi": "storage.ui.v1.StorageUiService",
    "TaskInbox": "tasks.inbox.v1.TaskInboxService",
    "TasksApi": "tasks.ui.v1.TasksUiService",
    "TodofyUiApi": "todofy.ui.v1.TodofyUiService",
    "TracesApi": "traces.query.v2.TracesQueryService",
    "VpsOps": "ops.v1.OpsService",
    "WatchApi": "watch.ui.v1.WatchUiService",
    "WebsiteSync": "website.sync.v1.WebsiteSyncService",
}
# Platform apps whose job is calling the business domains, so calling them through a proto service is no finding; their
# storage stays out of reach like anyone's.
FRONT_DOORS = {
    "api": "programs with a key call every app through it",
    "personal-mcp": "the owner's assistant works with every app through it",
}
# Proto packages by first segment: those every app may speak, and an app's names other than its id without hyphens.
SHARED_PROTO = frozenset({"common", "ops", "google", "prototest"})
PROTO_NAMES = {"personal-mcp": ("assistant",)}

SOURCE_SUFFIXES = frozenset({".ts", ".tsx", ".mts", ".js", ".mjs", ".py", ".go"})
NOT_SHIPPED = frozenset({"test", "tests", "__tests__", "testdata", "fixtures", "scripts", "deploy", "node_modules"})
TEST_NAME = re.compile(r"^test_|_test\.|\.(?:test|spec)\.")
PROTO_IMPORT = re.compile(r"(?:@ziyixi/proto/|\bziyixi_proto\.|/todofy/proto/)((?:[a-z0-9_]+[./])+v\d+)\b")
ENTRYPOINT = re.compile(r"^export class (\w+)[^{]*?\bextends\s+WorkerEntrypoint\b", re.MULTILINE)
# Each resource kind of a Worker config: the table, and the field that identifies the resource in the account.
RESOURCES = (("r2_buckets", "bucket_name"), ("d1_databases", "database_id"), ("kv_namespaces", "id"))


@dataclass(frozen=True, order=True)
class Edge:
    """One app reaching another: `name` is the entrypoint, claim, resource kind, Service or proto package, and
    `contract` the proto service or package it speaks (None: none)."""

    caller: str
    callee: str
    kind: str
    name: str
    contract: str | None = None

    def key(self) -> str:
        return f"{self.caller} -> {self.callee} ({self.kind} {self.name})"


@dataclass(frozen=True)
class App:
    """What domains.py reads of one app: its domain, Worker configs, volume claims and shipped sources (path → text)."""

    domain: str
    configs: tuple[dict, ...]
    volumes: tuple[str, ...]
    sources: Mapping[str, str]
    # Its `[[dependencies]]` on other apps over HTTP (http_calls).
    calls: tuple[dict, ...] = ()


@dataclass(frozen=True, order=True)
class Finding:
    code: str
    key: str
    hint: str

    def render(self) -> str:
        return f"{self.code} {self.key}\n  {self.hint}"


def shipped(path: PurePosixPath) -> bool:
    """Whether an app's file (its path inside the app) can reach a bundle or an image: no test, script or deploy
    helper, and not the app's own top-level tools/."""
    return (
        path.suffix in SOURCE_SUFFIXES
        and not NOT_SHIPPED & set(path.parts[:-1])
        and path.parts[0] != "tools"
        and TEST_NAME.search(path.name) is None
    )


def proto_owner(package: str, apps: Iterable[str]) -> str | None:
    """The app that owns a proto package or service; None for a shared one, and where no app of this checkout does (a
    private application's public contract)."""
    first = package.split(".", 1)[0]
    if first in SHARED_PROTO:
        return None
    return next((app for app in apps if first in {app.replace("-", ""), *PROTO_NAMES.get(app, ())}), None)


def platform_contract(contract: str, apps: Mapping[str, App]) -> bool:
    """Whether the platform owns the contract or every app shares it, so that calling it is no dependency on whoever
    answers it."""
    owner = proto_owner(contract, apps)
    return contract.split(".", 1)[0] in SHARED_PROTO or (owner is not None and apps[owner].domain == PLATFORM)


def binding_edges(apps: Mapping[str, App]) -> list[Edge]:
    scripts = {config["name"]: app for app, item in apps.items() for config in item.configs if "name" in config}
    edges = []
    for caller, item in apps.items():
        for config in item.configs:
            for service in config.get("services", []):
                callee = scripts.get(service["service"])
                if callee is not None and callee != caller:
                    entrypoint = service.get("entrypoint", "default")
                    edges.append(Edge(caller, callee, "binding", entrypoint, INTERFACES.get(entrypoint)))
            for bound in config.get("durable_objects", {}).get("bindings", []):
                callee = scripts.get(bound.get("script_name", config.get("name")))
                if callee is not None and callee != caller:
                    edges.append(Edge(caller, callee, "resource", "durable_objects"))
    return edges


def resource_edges(apps: Mapping[str, App]) -> list[Edge]:
    """Each resource two apps' Workers bind, from every later app to the first (by id): the configs do not say whose
    it is."""
    holders: dict[tuple[str, str], list[str]] = {}
    for app, item in sorted(apps.items()):
        for config in item.configs:
            queues = config.get("queues", {})
            bound = [(kind, row.get(field)) for kind, field in RESOURCES for row in config.get(kind, [])]
            bound += [
                ("queues", row.get("queue")) for side in ("producers", "consumers") for row in queues.get(side, [])
            ]
            for kind, resource in bound:
                known = holders.setdefault((kind, resource), []) if resource else []
                if resource and app not in known:
                    known.append(app)
    return [Edge(app, known[0], "resource", kind) for (kind, _), known in holders.items() for app in known[1:]]


def cluster_edges(apps: Mapping[str, App], objects: list[dict]) -> list[Edge]:
    """The k3s side: each workload's volume claims and in-cluster addresses, and the addresses in shipped sources. A
    Service is the app's whose workload has its name."""
    owners = {o["name"]: o["labels"].get(PART_OF_LABEL) for o in objects if o["kind"] in WORKLOAD_KINDS}
    services = {o["name"]: owners.get(o["name"]) for o in objects if o["kind"] == "Service"}
    claims = {volume: app for app, item in apps.items() for volume in item.volumes}
    reached = [
        (o["labels"].get(PART_OF_LABEL), claims.get(claim), "volume", claim)
        for o in objects
        if o["kind"] in WORKLOAD_KINDS
        for claim in o["claims"]
    ]
    reached += [
        (o["labels"].get(PART_OF_LABEL), services.get(host), "http", host)
        for o in objects
        if o["kind"] in WORKLOAD_KINDS
        for host in o["hosts"]
    ]
    reached += [
        (app, services.get(host), "http", host)
        for app, item in apps.items()
        for source in item.sources.values()
        for host in CLUSTER_URL.findall(source)
    ]
    return [
        Edge(caller, callee, kind, name)
        for caller, callee, kind, name in reached
        if caller is not None and callee is not None and caller != callee and {caller, callee} <= set(apps)
    ]


def proto_edges(apps: Mapping[str, App]) -> list[Edge]:
    edges = []
    for caller, item in apps.items():
        for source in item.sources.values():
            for match in PROTO_IMPORT.findall(source):
                package = match.replace("/", ".")
                callee = proto_owner(package, apps)
                if callee is not None and callee != caller:
                    edges.append(Edge(caller, callee, "proto", package, package))
    return edges


def declared_edges(apps: Mapping[str, App]) -> list[Edge]:
    """Each `[[dependencies]]` entry reached over HTTP, with the proto service it names (None: `no_proto`)."""
    return [
        Edge(caller, call["app"], "http", call["app"], call["service"])
        for caller, item in apps.items()
        for call in item.calls
        if call["app"] in apps and call["app"] != caller
    ]


def edges_of(apps: Mapping[str, App], objects: list[dict]) -> list[Edge]:
    """Every app's reach into another app, once per caller, callee, kind and name. An address in the cluster says no
    contract; the declaration of the same call does."""
    declared = declared_edges(apps)
    known = {(edge.caller, edge.callee) for edge in declared}
    cluster = [e for e in cluster_edges(apps, objects) if e.kind != "http" or (e.caller, e.callee) not in known]
    return sorted(
        {*binding_edges(apps), *resource_edges(apps), *cluster, *declared, *proto_edges(apps)},
        key=lambda edge: (edge.key(), edge.contract or ""),
    )


def edge_problem(edge: Edge, apps: Mapping[str, App]) -> tuple[str, str] | None:
    """The rule an edge between two domains breaks, as a code and a hint; None where it breaks none."""
    caller, callee = apps[edge.caller].domain, apps[edge.callee].domain
    if caller == callee:
        return None
    if edge.kind in {"resource", "volume"}:
        return (
            "DOMAIN_READS_DATA",
            f"{DOMAINS[caller]}组不直接读{DOMAINS[callee]}组的数据：改为调用 {edge.callee} 的接口",
        )
    if caller == PLATFORM:
        if edge.contract is not None and (edge.caller in FRONT_DOORS or platform_contract(edge.contract, apps)):
            return None
        hint = f"由平台定义接口、让 {edge.callee} 实现（像 ops.v1），或由 {edge.callee} 来调用"
        return "DOMAIN_PLATFORM_DEPENDS", f"平台组不依赖{DOMAINS[callee]}组：{hint}"
    if edge.name == "default":
        return "DOMAIN_NO_CONTRACT", f"跨组调用要指定 {edge.callee} 的一个 entrypoint，它的合同是 proto 服务"
    if edge.kind == "http" and edge.contract is None:
        return "DOMAIN_NO_CONTRACT", f"跨组调用 {edge.callee} 要走 proto 服务，写在 [[dependencies]] 的 service"
    return None


def interfaces_of(apps: Mapping[str, App]) -> set[tuple[str, str]]:
    """Every entrypoint class an app exports or another app binds: (app, class)."""
    exported = {
        (app, name)
        for app, item in apps.items()
        for source in item.sources.values()
        for name in ENTRYPOINT.findall(source)
    }
    bound = {
        (edge.callee, edge.name) for edge in binding_edges(apps) if edge.kind == "binding" and edge.name != "default"
    }
    return exported | bound


def findings_of(apps: Mapping[str, App], objects: list[dict]) -> list[Finding]:
    found = [
        Finding(problem[0], edge.key(), problem[1])
        for edge in edges_of(apps, objects)
        if (problem := edge_problem(edge, apps)) is not None
    ]
    found += [
        Finding(
            "DOMAIN_NO_CONTRACT",
            f"{app} {name}",
            f"{app} 的 {name} 没有 proto 服务：在 proto/ 定义它的接口，再登记到 "
            "tools/service-catalog/domains.py 的 INTERFACES",
        )
        for app, name in interfaces_of(apps)
        if name not in INTERFACES
    ]
    return sorted(found)


def read_baseline(root: Path) -> set[str]:
    data = json.loads((root / BASELINE).read_text(encoding="utf-8"))
    if (
        not isinstance(data, dict)
        or set(data) != {"known"}
        or data["known"] != sorted(set(data["known"]))
        or not all(isinstance(key, str) for key in data["known"])
    ):
        raise CatalogError(f"Invalid service catalog field: {BASELINE}")
    return set(data["known"])


def lowered(baseline: set[str], found: Iterable[Finding]) -> str:
    """The baseline without what is no longer found; nothing new ever enters it."""
    known = sorted(baseline & {finding.key for finding in found})
    return json.dumps({"known": known}, ensure_ascii=False, indent=2) + "\n"


def tracked(root: Path) -> list[PurePosixPath]:
    out = subprocess.run(
        ["git", "-C", str(root), "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
        check=True,
        capture_output=True,
    ).stdout.decode()
    return [PurePosixPath(name) for name in out.split("\0") if name and (root / name).is_file()]


def http_calls(manifest: dict, app: str) -> tuple[dict, ...]:
    """The other apps' services an app.toml declares over HTTP."""
    items = service_sections(manifest, app)["dependencies"]
    return tuple(item for item in items if item["via"] == "http" and item["app"] != EXTERNAL)


def public_apps(catalog: Catalog) -> dict[str, App]:
    sources: dict[str, dict[str, str]] = {app: {} for app in catalog.apps}
    for path in tracked(catalog.root):
        if len(path.parts) > 1 and path.parts[0] in sources and shipped(path.relative_to(path.parts[0])):
            text = (catalog.root / path).read_text(encoding="utf-8", errors="replace")
            sources[path.parts[0]][str(path)] = text
    return {
        app: App(
            data["domain"],
            tuple(catalog.configs[worker["script"]] for worker in catalog.workers if worker["app"] == app),
            tuple(((catalog.platform.get(app) or {}).get("vps") or {"volumes": []})["volumes"]),
            sources[app],
            http_calls(data, app),
        )
        for app, data in catalog.apps.items()
    }


def private_side(root: Path, public: dict[str, dict | None]) -> tuple[dict[str, App], list[dict]]:
    """The private checkout's applications, read as public_apps reads the public ones, and its k3s objects."""
    homes, platforms = private_apps(root, public)
    configs, _ = private_configs(root, homes, platforms)
    sources: dict[str, dict[str, str]] = {app: {} for app in platforms}
    for home, app in homes.items():
        for path in (found for suffix in sorted(SOURCE_SUFFIXES) for found in private_files(home, f"*{suffix}")):
            if shipped(PurePosixPath(path.relative_to(home))):
                sources[app][str(path)] = path.read_text(encoding="utf-8", errors="replace")
    apps = {
        app: App(
            domain_of(read_toml(home / "app.toml"), app),
            tuple(configs[app]),
            tuple(((platforms[app] or {}).get("vps") or {"volumes": []})["volumes"]),
            sources[app],
            http_calls(read_toml(home / "app.toml"), app),
        )
        for home, app in homes.items()
    }
    return apps, manifest_objects(private_files(root, "*.yaml"))


def check(catalog: Catalog, private: Path | None = None) -> list[Finding]:
    """Every finding of this checkout, or of the public and private applications together."""
    apps = public_apps(catalog)
    objects = k3s_objects(catalog.root)
    if private is not None:
        more, own = private_side(private, catalog.platform)
        apps, objects = {**apps, **more}, [*objects, *own]
    return findings_of(apps, objects)


def print_edges(catalog: Catalog) -> None:
    apps = public_apps(catalog)
    for edge in edges_of(apps, k3s_objects(catalog.root)):
        caller, callee = apps[edge.caller].domain, apps[edge.callee].domain
        if caller != callee:
            print(f"{caller} -> {callee}: {edge.key()}")


def private_main(catalog: Catalog, private: Path, names: bool) -> int:
    """The private applications together with the public ones. A finding and a traceback name private paths: without
    `names` (a local run only) this prints fixed codes, because CI logs are public."""
    try:
        found = check(catalog, private.resolve())
    except Exception as error:
        if names:
            raise
        code = "PRIVATE_DOMAINS_INVALID" if isinstance(error, CatalogError) else "PRIVATE_DOMAINS_UNREADABLE"
        print(f"::error::{code}")
        return 1
    new = [finding for finding in found if finding.key not in read_baseline(catalog.root)]
    for finding in new:
        print(finding.render() if names else finding.code)
    print("::error::PRIVATE_DOMAINS_INVALID" if new else "PRIVATE_DOMAINS_VALID")
    return 1 if new else 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=(__doc__ or "").split("\n\n")[0])
    parser.add_argument("--root", type=Path, default=REPO)
    parser.add_argument(
        "--private", type=Path, help="check this private checkout's applications too; prints codes only"
    )
    parser.add_argument("--names", action="store_true", help="with --private: print each finding (a local run only)")
    parser.add_argument("--edges", action="store_true", help="print every call between two domains and stop")
    parser.add_argument("--write-baseline", action="store_true", help=f"drop what is fixed from {BASELINE}")
    args = parser.parse_args(argv)
    try:
        catalog = load_catalog(args.root)
        baseline = read_baseline(catalog.root)
        if args.private is not None:
            return private_main(catalog, args.private, args.names)
        if args.edges:
            print_edges(catalog)
            return 0
        found = check(catalog)
    except CatalogError as error:
        print(error, file=sys.stderr)
        return 2
    if args.write_baseline:
        (catalog.root / BASELINE).write_text(lowered(baseline, found), encoding="utf-8")
    new = [finding for finding in found if finding.key not in baseline]
    for finding in new:
        print(finding.render())
    print(f"rule ISOLATION: {len(found)} findings between the domains, {len(new)} not in {BASELINE}")
    return 1 if new else 0


if __name__ == "__main__":
    raise SystemExit(main())
