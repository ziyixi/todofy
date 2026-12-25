#!/usr/bin/env python3
"""Every app's cross-cutting platform capabilities: declared, or not there for a stated reason; and each declaration
backed by the repository. No credentials, network calls or deployment commands. This is rule PLATFORM of
tools/rules/rules.toml.

Python 3.11+. catalog.py reads each app.toml's `[platform]` (the one loader); this module checks it against the matrix
in docs/service-catalog.md "Platform capabilities" and against the files that wire each capability up: the app's
wrangler.toml bindings, Storage's second-copy allowlist, the switcher's app list, the VPS manifests and the open
handoffs. The reverse holds too: a backup bucket, a second-copy caller, a switcher row, a backup CronJob, a backed-up
VPS database or a VPS volume that no app.toml declares is a finding. Every app and plugin has a card for each error it
can report, or says why it reports none (signals.py), every dependency's failure is on a card, and a new card names the
fault test that proves it. `--vault-checklist` prints what a rebuild must find
outside the account: every manually set Worker secret and every held credential marked for the vault.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from collections.abc import Iterable
from dataclasses import dataclass
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import scheduled_jobs
import signals
from catalog import (
    CAPABILITIES,
    STORAGE_JOB_COPIES,
    Catalog,
    CatalogError,
    domain_of,
    load_catalog,
    platform_block,
    private_capability_reports,
    private_switcher_places,
    read_toml,
    require,
    vault_checklist,
)
from stores import configured_stores

# The capabilities each kind of app needs (docs/service-catalog.md "Platform capabilities"). A stateless app needs none
# of the three data capabilities; an owner app has a page the switcher lists; a service or a public site may have one.
DATA_CAPABILITIES = ("backup", "second_copy", "restore_drill")
SWITCHER_PROFILES = {"owner-app": "required", "service": "optional", "site": "optional"}
# Storage's monthly drill restores every second-copy caller's newest backup except the private apps' shared namespace
# and the other callers its DRILL_EXCLUDED names (storage/worker/src/drill.ts), and the copies the VPS backup jobs write
# (vps-backup.ts, kv-backup.ts).
PRIVATE_CALLER_PREFIX = "private-"
DRILL_SOURCE = "storage/worker/src/drill.ts"
DRILL_EXCLUDED_LINE = re.compile(r"DRILL_EXCLUDED: ReadonlySet<string> = new Set\(\[([^\]]*)\]\)")
DRILL_SIGNALS = ("restore_drill_failed", "restore_drill_stale")
# The rebuild drill (tools/rebuild-drill): each app's file names the Dropbox namespace it comes back from, and the BUILD
# file lists the Workers and VPS programs of the account that is lost.
REBUILD_DRILL = "tools/rebuild-drill"
REBUILT_FIELD = re.compile(r"^  (name|namespace): '?([\w-]+)'?,$", re.MULTILINE)
REBUILT_APPS = re.compile(r'"//%s/faults:service" % app for app in \[(.*?)\]\]', re.DOTALL)
SWITCHER_LINE = re.compile(r"\{ id: '([a-z0-9-]+)', name: '[^']*', group: '([a-z]+)',")
K3S_ROOT = "platform/k3s"
# A volume claim a workload mounts, and an in-cluster address (`http://<service>[.<namespace>...]`), whose first label
# is the Service's name (domains.py keeps the ones it knows).
CLAIM_NAME = re.compile(r"\bclaimName:\s*['\"]?([a-z0-9-]+)")
CLUSTER_URL = re.compile(r"\bhttp://([a-z][a-z0-9-]*)(?=[:/.\"'`\s]|$)", re.MULTILINE)
# Fleet finds a VPS workload by its alias label, on the workload and on its Pods (the observer's discovery,
# platform/go/observer/inventory.go), and shows it under the app its part-of label names: an app.toml id
# that declares [platform.vps]. The alias has the observer's shape (workloadKey in platform/go/observer/usage.go).
WORKLOAD_LABEL = "fleet.ziyixi.science/workload"
PART_OF_LABEL = "app.kubernetes.io/part-of"
WORKLOAD_KINDS = ("Deployment", "StatefulSet", "DaemonSet", "CronJob")
WORKLOAD_ALIAS = re.compile(r"[a-z][a-z0-9_-]{0,31}")
POD_LABELS = {"CronJob": ("spec", "jobTemplate", "spec", "template", "metadata", "labels")}


@dataclass(frozen=True, order=True)
class Finding:
    code: str
    app: str
    capability: str
    hint: str

    def render(self) -> str:
        subject = f"app={self.app}" if self.app else ""
        what = f" capability={self.capability}" if self.capability else ""
        return f"{self.code} {subject}{what}".replace("  ", " ") + f"\n  {self.hint}"


def required(platform: dict) -> dict[str, str]:
    """Capability name → required | optional, for this app's profile and state."""
    needs = {}
    if platform["state"] == "stateful":
        needs.update({name: "required" for name in DATA_CAPABILITIES})
    if platform["profile"] in SWITCHER_PROFILES:
        needs["switcher"] = SWITCHER_PROFILES[platform["profile"]]
    return needs


def app_configs(catalog: Catalog, app: str) -> list[dict]:
    return [catalog.configs[worker["script"]] for worker in catalog.workers if worker["app"] == app]


def r2_bindings(configs: list[dict]) -> set[str]:
    return {bucket.get("binding") for config in configs for bucket in config.get("r2_buckets", [])}


def stores(configs: list[dict]) -> bool:
    """Whether any of the app's Workers binds an R2 bucket, a D1 database or a Durable Object."""
    return any(
        config.get("r2_buckets") or config.get("d1_databases") or config.get("durable_objects", {}).get("bindings")
        for config in configs
    )


def copy_bindings(configs: list[dict]) -> list[dict]:
    """The props of each Storage BackupObjects binding: {app, namespace}."""
    return [
        service.get("props", {})
        for config in configs
        for service in config.get("services", [])
        if service.get("service") == "storage" and service.get("entrypoint") == "BackupObjects"
    ]


def storage_callers(root: Path) -> dict[str, str]:
    raw = read_toml(root / "storage/wrangler.toml").get("vars", {}).get("BACKUP_OBJECT_CALLERS", "{}")
    callers = json.loads(raw)
    if not isinstance(callers, dict):
        raise CatalogError("Invalid service catalog field: storage BACKUP_OBJECT_CALLERS")
    return callers


def drill_excluded(root: Path) -> frozenset[str]:
    """The second-copy callers Storage's monthly drill leaves out (drill.ts DRILL_EXCLUDED); none without the source."""
    path = root / DRILL_SOURCE
    if not path.is_file():
        return frozenset()
    match = DRILL_EXCLUDED_LINE.search(path.read_text(encoding="utf-8"))
    if match is None:
        raise CatalogError(f"Invalid service catalog field: {DRILL_SOURCE} DRILL_EXCLUDED")
    return frozenset(re.findall(r"'([a-z0-9-]+)'", match.group(1)))


def rebuilt(root: Path) -> tuple[set[str], set[str]]:
    """What the rebuild drill gets back: the namespaces its app files name, each also as `<name>/<namespace>`, and the
    apps whose code it runs."""
    drill = root / REBUILD_DRILL
    files = sorted((drill / "apps").glob("*.ts"))
    parts = [dict(REBUILT_FIELD.findall(file.read_text(encoding="utf-8"))) for file in files]
    named = [(part.get("name"), part["namespace"]) for part in parts if "namespace" in part]
    namespaces = {place for name, namespace in named for place in (namespace, f"{name}/{namespace}")}
    build = drill / "BUILD.bazel"
    lists = REBUILT_APPS.findall(build.read_text(encoding="utf-8")) if build.is_file() else []
    return namespaces, {name.split("/")[0] for apps in lists for name in re.findall(r'"([a-z0-9/-]+)"', apps)}


def switcher_rows(root: Path) -> dict[str, str]:
    """The switcher's apps (packages/ui-shell/src/apps.ts, one per line): entry id → group (its domain)."""
    source = (root / "packages/ui-shell/src/apps.ts").read_text(encoding="utf-8")
    return {match.group(1): match.group(2) for match in SWITCHER_LINE.finditer(source)}


def k3s_objects(root: Path) -> list[dict]:
    """Each object in the VPS manifests (platform/k3s)."""
    return manifest_objects(sorted((root / K3S_ROOT).rglob("*.yaml")))


def manifest_objects(paths: list[Path]) -> list[dict]:
    """Each object in these k3s manifests, as kind, name, a CronJob's schedule, deadline in seconds and suspension, the
    BACKUP_DATABASES it names, the volume claims it mounts, the in-cluster hosts it calls, its labels (with those its
    directory's kustomization.yaml adds) and, for a workload, its Pods' labels (a plain line reader: the manifests keep
    `kind:` and the metadata name at fixed indents). The private repository reads its own with it."""
    objects = []
    for path in paths:
        added = kustomize_labels(path)
        for document in re.split(r"(?m)^---\s*$", path.read_text(encoding="utf-8")):
            kind = re.search(r"(?m)^kind:\s*(\S+)", document)
            name = re.search(r"(?m)^metadata:\s*\n(?:[ ]{2}\S.*\n)*?[ ]{2}name:\s*(\S+)", document)
            if kind is None or name is None:
                continue
            schedule = re.search(r"(?m)^  schedule:\s*(.+?)\s*$", document)
            deadline = re.search(r"(?m)^\s+activeDeadlineSeconds:\s*(\d+)", document)
            databases = re.search(r"- name: BACKUP_DATABASES\s*\n\s+value:\s*(\S+)", document)
            pods = POD_LABELS.get(kind.group(1), ("spec", "template", "metadata", "labels"))
            objects.append(
                {
                    "kind": kind.group(1),
                    "name": name.group(1).strip("'\""),
                    "schedule": schedule.group(1).strip("'\"") if schedule else "",
                    "deadline": int(deadline.group(1)) if deadline else 0,
                    "suspended": re.search(r"(?m)^  suspend:\s*true\b", document) is not None,
                    "databases": [item.split("=", 1)[0] for item in databases.group(1).split(",")] if databases else [],
                    "claims": sorted(set(CLAIM_NAME.findall(document))),
                    "hosts": sorted(set(CLUSTER_URL.findall(document))),
                    "labels": {**added, **block_mapping(document, ("metadata", "labels"))},
                    "pod_labels": block_mapping(document, pods) if kind.group(1) in WORKLOAD_KINDS else {},
                }
            )
    return objects


def flow_mapping(text: str) -> dict[str, str]:
    """`{a: b, c: d}` as a dict of unquoted scalars."""
    pairs = (item.split(":", 1) for item in text.strip().strip("{}").split(",") if ":" in item)
    return {key.strip().strip("'\""): value.strip().strip("'\"") for key, value in pairs}


def block_mapping(document: str, path: tuple[str, ...]) -> dict[str, str]:
    """The scalar entries of the mapping at `path` in one YAML document, block or flow form, unquoted; {} where there is
    none. A plain line reader for the manifests' shape: no list lies on any path it is asked for."""
    stack: list[tuple[int, str]] = []
    found: dict[str, str] = {}
    for raw in document.splitlines():
        line = re.sub(r"\s+#.*$", "", raw).rstrip()
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        indent = len(line) - len(line.lstrip(" "))
        while stack and stack[-1][0] >= indent:
            stack.pop()
        if stripped.startswith("-"):
            stack.append((indent, "-"))
            continue
        match = re.fullmatch(r"([^:\s][^:]*?):(?:\s+(.*))?", stripped)
        if match is None:
            continue
        key, value = match.group(1).strip("'\""), (match.group(2) or "").strip()
        keys = tuple(item for _, item in stack)
        if keys == path and value:
            found[key] = value.strip("'\"")
        elif (*keys, key) == path and value.startswith("{"):
            found.update(flow_mapping(value))
        if not value:
            stack.append((indent, key))
    return found


def kustomize_labels(path: Path) -> dict[str, str]:
    """The labels the kustomization.yaml beside `path` adds to every object of that file (`labels: - pairs:` and
    `commonLabels`), when it lists the file among its resources."""
    kustomization = path.parent / "kustomization.yaml"
    if not kustomization.is_file():
        return {}
    text = kustomization.read_text(encoding="utf-8")
    if not re.search(rf"(?m)^\s*-\s+{re.escape(path.name)}\s*$", text):
        return {}
    labels = block_mapping(text, ("commonLabels",))
    lines = text.splitlines()
    for index, line in enumerate(lines):
        match = re.fullmatch(r"(\s*(?:-\s+)?)pairs:\s*(\{.*\})?\s*", line)
        if match is None:
            continue
        if match.group(2):
            labels.update(flow_mapping(match.group(2)))
            continue
        for child in lines[index + 1 :]:
            if not child.strip() or len(child) - len(child.lstrip(" ")) <= len(match.group(1)):
                break
            key, _, value = child.strip().partition(":")
            labels[key.strip().strip("'\"")] = value.strip().strip("'\"")
    return labels


def workload_aliases(objects: list[dict]) -> frozenset[str]:
    return frozenset(
        o["labels"][WORKLOAD_LABEL] for o in objects if o["kind"] in WORKLOAD_KINDS and WORKLOAD_LABEL in o["labels"]
    )


def workload_findings(
    objects: list[dict],
    platforms: dict[str, dict | None],
    where: str,
    home: str | None = None,
    taken: frozenset[str] = frozenset(),
) -> list[Finding]:
    """Fleet's side of `where`'s k3s workloads: each carries an alias on itself and on its Pods, unique also against
    `taken` (the other repository's), and its part-of label names an app of `platforms` that declares [platform.vps];
    `home`, when set, is the app whose directory holds them, which they must name."""
    findings = []
    seen: dict[str, str] = {}
    for item in objects:
        if item["kind"] not in WORKLOAD_KINDS:
            continue
        what = f"{where} 的 {item['kind']} {item['name']}"
        alias, owner = item["labels"].get(WORKLOAD_LABEL), item["labels"].get(PART_OF_LABEL)
        app = owner if owner in platforms else ""
        if alias is None or WORKLOAD_ALIAS.fullmatch(alias) is None:
            findings.append(
                Finding(
                    "PLATFORM_WORKLOAD_UNLABELLED",
                    app,
                    "vps",
                    f"{what} 要在 metadata.labels 和 Pod 模板的 labels 都写 {WORKLOAD_LABEL}: <别名>"
                    "（小写字母开头，至多 32 个字符），Fleet 才看得到它",
                )
            )
        elif item["pod_labels"].get(WORKLOAD_LABEL) != alias:
            findings.append(
                Finding(
                    "PLATFORM_WORKLOAD_UNLABELLED",
                    app,
                    "vps",
                    f"{what} 的 Pod 模板 labels 也要写 {WORKLOAD_LABEL}: {alias}，Fleet 才算得到它的 Pod",
                )
            )
        elif alias in seen or alias in taken:
            findings.append(
                Finding(
                    "PLATFORM_WORKLOAD_DUPLICATE",
                    app,
                    "vps",
                    f"{what} 的别名 {alias} 已被 {seen.get(alias, '另一个仓库的工作负载')} 用了：换一个",
                )
            )
        else:
            seen[alias] = f"{item['kind']} {item['name']}"
        if owner is None:
            findings.append(
                Finding(
                    "PLATFORM_WORKLOAD_UNOWNED",
                    "",
                    "vps",
                    f"{what} 要写 {PART_OF_LABEL}: <应用 id>（它的 app.toml），Fleet 按它把工作负载归到应用下",
                )
            )
        elif home is not None and owner != home:
            findings.append(
                Finding(
                    "PLATFORM_WORKLOAD_UNOWNED", home, "vps", f"{what} 在 {home} 的目录里，{PART_OF_LABEL} 却是 {owner}"
                )
            )
        elif (platforms.get(owner) or {}).get("vps") is None:
            findings.append(
                Finding(
                    "PLATFORM_WORKLOAD_UNOWNED",
                    app,
                    "vps",
                    f"{what} 属于 {owner}，但没有这个应用，或它的 app.toml 没写 [platform.vps]",
                )
            )
    return findings


def reported(catalog: Catalog, app: str) -> set[str]:
    """The codes of the app's own signal cards, its plugins' included."""
    return {card.code for card in catalog.signals.of(app)}


def declared(platform: dict | None, name: str) -> dict | None:
    """The capability's declaration, None where it is absent or opted out."""
    if platform is None:
        return None
    item = platform["capabilities"].get(name)
    return item if item is not None and item["opt_out"] is None else None


def declaration_findings(
    app: str, platform: dict | None, manifest: str, handoffs: Path, platforms: dict[str, dict | None]
) -> list[Finding]:
    """What the declaration itself leaves out, whatever the repository holds: a capability the profile needs and does
    not declare or opt out of, one it does not use, a pending gap whose handoff is gone, a cover by an app that has no
    such capability, a VPS service without its volumes. `platforms` holds every app's declaration, for `covered_by`;
    `handoffs` is the repository's handoff/ directory. The private repository runs the same rules on its own apps."""
    if platform is None:
        return [
            Finding(
                "PLATFORM_DECLARATION_MISSING",
                app,
                "",
                f"在 {manifest} 写 [platform]：profile、state，以及该 profile 需要的每项能力（或 opt_out 和理由）",
            )
        ]
    findings = []
    needs = required(platform)
    for name in CAPABILITIES:
        item = platform["capabilities"].get(name)
        if item is None:
            if needs.get(name) == "required":
                findings.append(
                    Finding(
                        "PLATFORM_CAPABILITY_MISSING",
                        app,
                        name,
                        f'在 {manifest} 写 [platform.{name}]，或写 opt_out = "pending" 和 handoff = "<slug>"',
                    )
                )
        elif name not in needs:
            findings.append(
                Finding(
                    "PLATFORM_CAPABILITY_NOT_APPLICABLE",
                    app,
                    name,
                    f"{platform['profile']}（{platform['state']}）不用 {name}：从 {manifest} 删掉 [platform.{name}]",
                )
            )
        elif item["opt_out"] == "pending" and not (handoffs / f"{item['handoff']}.md").is_file():
            findings.append(
                Finding(
                    "PLATFORM_PENDING_WITHOUT_HANDOFF",
                    app,
                    name,
                    f"handoff/{item['handoff']}.md 不在（已归档或没建）："
                    f"补上 {name}，或把它记在一个未归档的 handoff 里",
                )
            )
        elif item["opt_out"] == "covered_by" and declared(platforms.get(item["app"]), name) is None:
            findings.append(
                Finding("PLATFORM_COVER_INVALID", app, name, f"{item['app']} 自己没有声明 {name}，不能代管")
            )
    if platform["profile"] == "vps-service" and platform["vps"] is None:
        findings.append(
            Finding(
                "PLATFORM_CAPABILITY_MISSING",
                app,
                "vps",
                f'在 {manifest} 给每个卷写 [[platform.data]] where = "volume:<卷名>"，没有卷就写 [platform.vps]',
            )
        )
    return findings


def active(platform: dict | None, name: str) -> dict | None:
    """The capability's declaration where its profile uses it and it is not opted out (what needs evidence)."""
    if platform is None:
        return None
    item = declared(platform, name)
    return item if item is not None and name in required(platform) else None


def job_findings(app: str, platform: dict, cronjobs: dict[str, dict], volumes: set[str], where: str) -> list[Finding]:
    """The k3s side of a declaration: its backup job, its drill job and its volume claims exist in `where`'s
    manifests."""
    findings = []
    backup, drill = active(platform, "backup"), active(platform, "restore_drill")
    if backup is not None and backup["form"] == "job":
        job = cronjobs.get(backup["name"])
        if job is None:
            findings.append(
                Finding("PLATFORM_EVIDENCE_MISSING", app, "backup", f"{where} 里没有 CronJob {backup['name']}")
            )
        elif job["databases"] and app not in job["databases"]:
            findings.append(
                Finding(
                    "PLATFORM_EVIDENCE_MISSING",
                    app,
                    "backup",
                    f"CronJob {backup['name']} 的 BACKUP_DATABASES 没有 {app}",
                )
            )
    if drill is not None and drill["job"] is not None and drill["job"] not in cronjobs:
        findings.append(
            Finding("PLATFORM_EVIDENCE_MISSING", app, "restore_drill", f"{where} 里没有 CronJob {drill['job']}")
        )
    for volume in (platform["vps"] or {"volumes": []})["volumes"]:
        if volume not in volumes:
            findings.append(
                Finding("PLATFORM_EVIDENCE_MISSING", app, "vps", f"{where} 里没有 PersistentVolumeClaim {volume}")
            )
    return findings


def look_findings(app: str, manifest: dict, cronjobs: dict[str, dict], where: str) -> list[Finding]:
    """Each `[[jobs]]` of an app on the VPS has the CronJob that looks at it (docs/jobs.md)."""
    if manifest["target"] != "vps":
        return []
    problems = (scheduled_jobs.look_problem(job, cronjobs.get(job["id"])) for job in manifest.get("jobs", []))
    return [Finding("PLATFORM_EVIDENCE_MISSING", app, "jobs", f"{where}：{problem}") for problem in problems if problem]


def clock_findings(app: str, manifest: dict, platform: dict, configs: list[dict], objects: list[dict]) -> list[Finding]:
    """Each clock that wakes an app, a Worker's cron or a CronJob, is the look of one of its `[[jobs]]` or a poll it
    names with its reason, so that nothing scheduled runs without a record (docs/jobs.md)."""
    jobs = manifest.get("jobs", [])
    crons = {cron for config in configs for cron in config.get("triggers", {}).get("crons", [])}
    # A suspended CronJob is woken by no clock: a release or a person starts it.
    cronjobs = [o for o in objects if o["kind"] == "CronJob" and not o["suspended"]]
    units = {o["name"] for o in cronjobs if o["labels"].get(PART_OF_LABEL) == app}
    looks = {scheduled_jobs.looks(job) for job in jobs} | {job["id"] for job in jobs}
    named = set(platform["polls"])
    return [
        Finding(
            "PLATFORM_CLOCK",
            app,
            "jobs",
            f"定时触发 {clock} 没有登记：到点必须做的事写成 [[jobs]]（触发器每小时看一次），"
            f'漏一次由下一次补上的写进 [platform.polls]："{clock}" = "<为什么漏了不要紧>"',
        )
        for clock in sorted((crons | units) - looks - named)
    ] + [
        Finding("PLATFORM_CLOCK", app, "jobs", f"[platform.polls] 的 {clock} 不是这个应用的定时触发：删掉这一行")
        for clock in sorted(named - (crons | units))
    ]


def ownership_findings(
    cronjobs: dict[str, dict], volumes: set[str], platforms: dict[str, dict | None], where: str
) -> list[Finding]:
    """No unowned k3s unit in `where`: every CronJob named for a backup, drill or snapshot is an app's declared backup
    or drill job, every database a backup job names declares that job, and every volume claim belongs to exactly one
    app."""
    findings = []
    backups = {app: active(platforms[app], "backup") for app in platforms}
    jobs = {app: item["name"] for app, item in backups.items() if item is not None and item["form"] == "job"}
    drills = {
        item["job"]
        for app in platforms
        if (item := active(platforms[app], "restore_drill")) is not None and item["job"]
    }
    for name, job in sorted(cronjobs.items()):
        if re.search(r"backup|drill|snapshot", name) and name not in jobs.values() and name not in drills:
            findings.append(
                Finding(
                    "PLATFORM_UNOWNED",
                    "",
                    "backup",
                    f"{where} 的 CronJob {name} 没有应用在 "
                    "[platform.backup] job 或 [platform.restore_drill] job 里认领",
                )
            )
        for database in job["databases"]:
            if jobs.get(database) != name:
                findings.append(
                    Finding(
                        "PLATFORM_UNOWNED",
                        "",
                        "backup",
                        f'CronJob {name} 备份 {database}，但这个应用没有声明 job = "{name}"',
                    )
                )
    claimed: dict[str, list[str]] = {}
    for app in sorted(platforms):
        for volume in ((platforms[app] or {}).get("vps") or {"volumes": []})["volumes"]:
            claimed.setdefault(volume, []).append(app)
    for volume in sorted(volumes):
        if len(claimed.get(volume, [])) != 1:
            findings.append(
                Finding(
                    "PLATFORM_UNOWNED",
                    "",
                    "vps",
                    f'{where} 的卷 {volume} 要正好由一个应用在 [[platform.data]] 里登记（where = "volume:{volume}"）'
                    f"（现在：{len(claimed.get(volume, []))} 个）",
                )
            )
    return findings


def backup_evidence(catalog: Catalog, app: str, backup: dict, configs: list[dict]) -> list[Finding]:
    """A public app's backup evidence: its Worker's bucket binding, its archive format or its own staleness signal."""
    findings = []
    if backup["form"] == "binding" and backup["name"] not in r2_bindings(configs):
        findings.append(
            Finding("PLATFORM_EVIDENCE_MISSING", app, "backup", f"{app} 的 wrangler.toml 没有 R2 绑定 {backup['name']}")
        )
    if (
        backup["form"] == "archive"
        and not (catalog.root / "contracts" / backup["name"] / f"{backup['name']}.schema.json").is_file()
    ):
        findings.append(Finding("PLATFORM_EVIDENCE_MISSING", app, "backup", f"contracts/{backup['name']} 没有存档格式"))
    if backup["form"] == "process" and "backup_stale" not in reported(catalog, app):
        findings.append(
            Finding(
                "PLATFORM_EVIDENCE_MISSING",
                app,
                "backup",
                "进程自己写的备份要有 backup_stale 的报错卡（app.toml 的 [[signals]]）",
            )
        )
    return findings


def copy_evidence(
    catalog: Catalog, app: str, *, backup: dict | None, copy: dict, configs: list[dict], callers: dict[str, str]
) -> list[Finding]:
    """A public app's second-copy evidence: Storage's copy of its VPS backups, or its own registered binding."""
    if copy["by"] == "storage":
        job = STORAGE_JOB_COPIES.get(backup["name"]) if backup is not None and backup["form"] == "job" else None
        if job is None:
            jobs = "、".join(f"{name} → {item['namespace']}" for name, item in sorted(STORAGE_JOB_COPIES.items()))
            return [
                Finding(
                    "PLATFORM_EVIDENCE_MISSING",
                    app,
                    "second_copy",
                    f'by = "storage" 只复制 Storage 有固定客户端的 VPS 备份作业的备份（{jobs}）：'
                    "[platform.backup] 要写其中一个 job",
                )
            ]
        signal = f"{job['name']}_copy_stale"
        if "storage" not in catalog.apps or signal not in reported(catalog, "storage"):
            return [
                Finding(
                    "PLATFORM_EVIDENCE_MISSING",
                    app,
                    "second_copy",
                    f"Storage 要有 {signal} 的报错卡（它把 {job['namespace']} 复制进自己的 R2 桶）",
                )
            ]
        return []
    matching = [props for props in copy_bindings(configs) if props.get("namespace") == copy["namespace"]]
    if app == "storage" and not matching and copy["namespace"] == "storage-copies":
        own = [config.get("vars", {}).get("STORAGE_COPY_NAMESPACE") for config in configs]
        if own == [copy["namespace"]] and app not in callers and copy["namespace"] not in callers.values():
            return []
    caller = matching[0].get("app") if len(matching) == 1 else None
    if isinstance(caller, str) and callers.get(caller) == copy["namespace"]:
        return []
    return [
        Finding(
            "PLATFORM_EVIDENCE_MISSING",
            app,
            "second_copy",
            f'要有一个 Storage BackupObjects 绑定（props.namespace = "{copy["namespace"]}"），'
            f"并在 storage/wrangler.toml 的 BACKUP_OBJECT_CALLERS 里登记同一对",
        )
    ]


def drill_evidence(
    catalog: Catalog,
    app: str,
    *,
    backup: dict | None,
    copy: dict | None,
    drill: dict,
    configs: list[dict],
    excluded: frozenset[str],
) -> list[Finding]:
    """A public app's restore-drill evidence: a copy Storage's monthly drill restores, its own drill signals or a
    drill job."""
    if drill["by"] == "storage":
        drilled = copy is not None and any(
            props.get("namespace") == copy["namespace"]
            and not str(props.get("app", "")).startswith(PRIVATE_CALLER_PREFIX)
            and props.get("app") not in excluded
            for props in copy_bindings(configs)
        )
        vps_copy = backup is not None and backup["form"] == "job"
        if drilled or vps_copy:
            return []
        return [
            Finding(
                "PLATFORM_EVIDENCE_MISSING",
                app,
                "restore_drill",
                "Storage 的月度演练只恢复它保管且没有排除（drill.ts DRILL_EXCLUDED）的第二份副本或 VPS 备份："
                '先声明 second_copy，或改成 by = "self"',
            )
        ]
    if drill["job"] is None and not set(DRILL_SIGNALS) <= reported(catalog, app):
        return [
            Finding(
                "PLATFORM_EVIDENCE_MISSING",
                app,
                "restore_drill",
                f'by = "self" 要求有 {", ".join(DRILL_SIGNALS)} 的报错卡，或写 job = "<CronJob>"',
            )
        ]
    return []


def rebuild_evidence(app: str, backup: dict | None, copy: dict, drills: tuple[set[str], set[str]]) -> list[Finding]:
    """A public second copy comes back in the rebuild drill: a file there names its namespace, and the app runs. Apps
    may share a VPS backup job and its namespace, so there the file has to name the app too."""
    namespace, wanted = copy["namespace"], copy["namespace"]
    if copy["by"] == "storage":
        job = STORAGE_JOB_COPIES.get(backup["name"]) if backup is not None and backup["form"] == "job" else None
        if job is None:
            return []  # copy_evidence asks for the job.
        namespace, wanted = job["namespace"], f"{app}/{job['namespace']}"
    namespaces, apps = drills
    missing = []
    if wanted not in namespaces:
        missing.append(f"{REBUILD_DRILL}/apps/ 里一份 name: '{app}'、namespace: '{namespace}' 的文件")
    if app not in apps:
        missing.append(f'{REBUILD_DRILL}/BUILD.bazel 的 SERVICES 或 PROGRAMS 里的 "{app}"')
    if not missing:
        return []
    return [
        Finding(
            "PLATFORM_EVIDENCE_MISSING",
            app,
            "second_copy",
            f"有第二份副本的应用都要在重建演练里从副本回来一次，还缺{'和'.join(missing)}",
        )
    ]


def undeclared_copies(app: str, copy: dict | None, configs: list[dict]) -> list[Finding]:
    """Each Storage BackupObjects binding the app's second copy does not declare."""
    return [
        Finding(
            "PLATFORM_UNDECLARED",
            app,
            "second_copy",
            f"有 Storage BackupObjects 绑定（{props.get('namespace')}）：在 [platform.second_copy] 写 namespace",
        )
        for props in copy_bindings(configs)
        if copy is None or props.get("namespace") != copy["namespace"]
    ]


# What a Worker's wrangler.toml may hold and still run elsewhere: what `workerd serve`, Cloudflare's own open runtime,
# does by itself (its help), and what only says how Cloudflare publishes the Worker. A binding to another Worker is a
# `[[dependencies]]` entry, which is a call over HTTP elsewhere.
RUNS_ANYWHERE = frozenset(
    {
        "assets",
        "compatibility_date",
        "compatibility_flags",
        "d1_databases",
        "durable_objects",
        "kv_namespaces",
        "main",
        "migrations",
        "name",
        "no_bundle",
        "queues",
        "r2_buckets",
        "ratelimits",
        "secrets_store_secrets",
        "triggers",
        "vars",
        "workflows",
    }
)
PUBLISHING = frozenset(
    {
        "account_id",
        "build",
        "find_additional_modules",
        "limits",
        "observability",
        "placement",
        "preview_urls",
        "route",
        "routes",
        "rules",
        "secrets",
        "upload_source_maps",
        "version_metadata",
        "workers_dev",
    }
)


def cloudflare_only_findings(app: str, platform: dict, configs: list[dict]) -> list[Finding]:
    """An app names each feature only Cloudflare has with what it would use on the VPS, and nothing it does not use."""
    used = {table for config in configs for table in config} - RUNS_ANYWHERE - PUBLISHING - {"services"}
    named = set(platform["cloudflare_only"])
    return [
        Finding(
            "PLATFORM_CLOUDFLARE_ONLY",
            app,
            "cloudflare_only",
            f"{table} 只有 Cloudflare 有：改用框架的接口或插件，"
            f'或在 [platform.cloudflare_only] 写 {table} = "<搬到 VPS 时改用什么>"',
        )
        for table in sorted(used - named)
    ] + [
        Finding("PLATFORM_CLOUDFLARE_ONLY", app, "cloudflare_only", f"应用没有用 {table}：删掉这一行")
        for table in sorted(named - used)
    ]


def binds_storage(platform: dict, configs: list[dict]) -> bool:
    return bool(stores(configs) or (platform["vps"] or {}).get("volumes"))


def undeclared_findings(app: str, platform: dict, configs: list[dict]) -> list[Finding]:
    """What a public app's Worker configs hold that its declaration cannot leave out: a backup bucket and a Storage
    copy binding are declared capabilities, and a stateless app that binds storage says why."""
    backup, copy = active(platform, "backup"), active(platform, "second_copy")
    # An app with a VPS half may have its backup job there write to the bucket through the app's own Worker.
    by_job = backup is not None and backup["form"] == "job" and platform["vps"] is not None
    findings = [
        Finding(
            "PLATFORM_UNDECLARED",
            app,
            "backup",
            f'R2 绑定 {binding} 是备份桶：在 [platform.backup] 写 binding = "{binding}"',
        )
        for binding in sorted(b for b in r2_bindings(configs) if b and "BACKUP" in b)
        if not by_job and (backup is None or backup["form"] != "binding" or backup["name"] != binding)
    ]
    findings.extend(undeclared_copies(app, copy, configs))
    if platform["state"] == "stateless" and platform["note"] is None and binds_storage(platform, configs):
        findings.append(
            Finding(
                "PLATFORM_STATE_NOTE_MISSING",
                app,
                "",
                f"{app} 绑定了存储却声明 stateless：在 [platform] 写 note，说明丢了也能自己重建的理由",
            )
        )
    return findings


def data_findings(app: str, platform: dict, manifest: str, configs: list[dict], volumes: set[str]) -> list[Finding]:
    """Each D1 database, R2 bucket, Durable Object class and volume claim of the app is declared exactly once in
    `[[platform.data]]`, each declaration names one of them, and what nothing else holds has a backup."""
    stores = platform["data"] or []
    configured = configured_stores(configs, volumes)
    named = [row["where"] for row in stores]
    findings = [
        Finding("PLATFORM_DATA_UNKNOWN", app, "data", f"{manifest} 登记了 {where}，但应用的配置里没有它：删掉或改对")
        for where in named
        if where not in configured
    ]
    places: dict[str, list[str]] = {}
    for where, resource in configured.items():
        places.setdefault(resource, []).append(where)
    for resource, wheres in sorted(places.items()):
        times = sum(where in named for where in wheres)
        if times == 0:
            findings.append(
                Finding(
                    "PLATFORM_DATA_MISSING",
                    app,
                    "data",
                    f'在 {manifest} 写 [[platform.data]]：where = "{min(wheres)}"，以及 name、kind、loss、max_gb',
                )
            )
        elif times > 1:
            findings.append(Finding("PLATFORM_DATA_DUPLICATE", app, "data", f"{resource} 登记了 {times} 次：只留一条"))
    if active(platform, "backup") is None:
        findings.extend(
            Finding(
                "PLATFORM_DATA_UNPROTECTED",
                app,
                "data",
                f"{row['where']} 写着 irreplaceable，应用却没有备份：声明 stateful 和 [platform.backup]，或改 loss",
            )
            for row in stores
            if row["loss"] == "irreplaceable"
        )
    return findings


def shared_store_findings(resources: dict[str, set[str]]) -> list[Finding]:
    """No bucket or database belongs to two apps (`resources`: app → the resources its configuration names)."""
    owners: dict[str, list[str]] = {}
    for app, names in sorted(resources.items()):
        for name in names:
            owners.setdefault(name, []).append(app)
    return [
        Finding("PLATFORM_DATA_DUPLICATE", "", "data", f"{name} 同时属于 {'、'.join(apps)}：一份数据只归一个应用")
        for name, apps in sorted(owners.items())
        if len(apps) > 1
    ]


def credential_findings(catalog: Catalog, app: str, platform: dict) -> list[Finding]:
    """Each held credential the app also keeps as a Worker secret, which needs no second entry."""
    credentials = {
        secret.lower()
        for worker in catalog.apps[app].get("workers", [])
        for kind in ("manual_secrets", "owner_machine_secrets")
        for secret in worker.get(kind, [])
    }
    return [
        Finding(
            "PLATFORM_CREDENTIAL_DUPLICATE",
            app,
            "held_credentials",
            f"{credential['name']} 已是 Worker secret，不用再登记为 held_credentials",
        )
        for credential in platform["held_credentials"]
        if credential["name"] in credentials
    ]


def unowned_findings(catalog: Catalog, callers: dict[str, str], rows: dict[str, str]) -> list[Finding]:
    """No unowned deployment unit: each Storage copy caller and each switcher row belongs to an app.toml
    declaration."""
    findings = []
    copiers = {
        props.get("app"): app
        for app in catalog.apps
        for props in copy_bindings(app_configs(catalog, app))
        if declared(catalog.platform.get(app), "second_copy") is not None
    }
    for caller in sorted(callers):
        if not caller.startswith(PRIVATE_CALLER_PREFIX) and caller not in copiers:
            findings.append(
                Finding(
                    "PLATFORM_UNOWNED",
                    "",
                    "second_copy",
                    f"storage/wrangler.toml 的 BACKUP_OBJECT_CALLERS 有 {caller}，但没有应用声明这份副本",
                )
            )
    for entry, group in sorted(rows.items()):
        owner = next((app for app in catalog.apps if any(e["id"] == entry for e in catalog.apps[app]["entries"])), None)
        if owner is None or declared(catalog.platform.get(owner), "switcher") is None:
            findings.append(
                Finding(
                    "PLATFORM_UNOWNED",
                    owner or "",
                    "switcher",
                    f"切换器列出 {entry}（{group}），但它的 app.toml 没有 [platform.switcher]",
                )
            )
    return findings


def signal_findings(catalog: Catalog) -> list[Finding]:
    """What the signal cards leave out: a dependency whose failure no card reports, a shared card whose operation no app
    has, a new card without a fault test, and a baseline entry that is no longer true. The cards' own shape is refused
    as they load (signals.load), and a test that is not there, or does not name the code, where the whole repository is
    staged (.github/scripts/check_generated.py)."""
    known, unproven = signals.read_baseline(catalog.root), signals.unproven(catalog.signals)
    findings = []
    for name in signals.uncovered_dependencies(catalog.signals, catalog.apps, signals.read_by_home(catalog.apps)):
        app, _, dependency = name.partition("/")
        hint = f'{app} 的 [[dependencies]] {dependency} 坏了没有报错卡：在会报它的那张卡写 dependencies = ["{name}"]'
        findings.append(Finding("PLATFORM_SIGNAL_DEPENDENCY", app, "signals", hint))
    for plugin, code in signals.idle_operations(catalog.root, catalog.apps):
        hint = f"插件 {plugin} 的 {code} 写的 op，用它的应用没有一个有这个 T1 操作：改对名字，或加上操作"
        findings.append(Finding("PLATFORM_SIGNAL_OPERATION", "", "signals", hint))
    for key in sorted(unproven - known):
        hint = f"{key} 的报错卡没有 test：写一个会触发它的故障测试（docs/service-catalog.md#signals）"
        findings.append(Finding("PLATFORM_SIGNAL_UNPROVEN", key.partition("/")[0], "signals", hint))
    for key in sorted(known - unproven):
        hint = f"{key} 已经有测试或没有了：运行 python3 tools/service-catalog/completeness.py --write-baseline"
        findings.append(Finding("PLATFORM_SIGNAL_BASELINE", key.partition("/")[0], "signals", hint))
    return findings


def private_signal_findings(catalog: Catalog, root: Path) -> list[Finding]:
    """The same of the private apps' cards (signals.load_private), whose baseline is in the private checkout `root`;
    nothing before the first of them has cards."""
    private = signals.manifests(root)
    found = signals.load_private(catalog.root, catalog.apps, private)
    if not found.all():
        return []
    every = signals.Signals({**catalog.signals.emitted, **found.emitted}, catalog.signals.home)
    uncovered = signals.uncovered_dependencies(every, private, signals.read_by_home(catalog.apps))
    known, unproven = signals.read_baseline(root, signals.PRIVATE_BASELINE), signals.unproven(found)
    # A plugin's card names the plugin's own test, which is public.
    missing = set(signals.missing_tests(found, root)) & set(signals.missing_tests(found, catalog.root))
    return [
        Finding(code, key.partition("/")[0], "signals", f"{key}：docs/service-catalog.md#signals")
        for code, keys in (
            ("PLATFORM_SIGNAL_DEPENDENCY", uncovered),
            ("PLATFORM_SIGNAL_UNPROVEN", unproven - known),
            ("PLATFORM_SIGNAL_BASELINE", known - unproven),
            ("PLATFORM_SIGNAL_TEST", missing),
        )
        for key in sorted(keys)
    ]


def check(catalog: Catalog) -> list[Finding]:
    root = catalog.root
    findings: list[Finding] = []
    callers = storage_callers(root)
    excluded = drill_excluded(root)
    drills = rebuilt(root)
    rows = switcher_rows(root)
    objects = k3s_objects(root)
    cronjobs = {o["name"]: o for o in objects if o["kind"] == "CronJob"}
    volumes = {o["name"] for o in objects if o["kind"] == "PersistentVolumeClaim"}
    resources: dict[str, set[str]] = {}

    for app in sorted(catalog.apps):
        platform = catalog.platform.get(app)
        findings.extend(declaration_findings(app, platform, f"{app}/app.toml", root / "handoff", catalog.platform))
        if platform is None:
            continue
        configs = app_configs(catalog, app)
        # The claims it names; job_findings and ownership_findings hold them to the k3s files.
        claims = set((platform["vps"] or {"volumes": []})["volumes"])
        findings.extend(data_findings(app, platform, f"{app}/app.toml", configs, claims))
        resources[app] = set(configured_stores(configs, claims).values())
        entry_ids = {entry["id"] for entry in catalog.apps[app]["entries"]}
        findings.extend(job_findings(app, platform, cronjobs, volumes, K3S_ROOT))
        findings.extend(look_findings(app, catalog.apps[app], cronjobs, K3S_ROOT))
        findings.extend(clock_findings(app, catalog.apps[app], platform, configs, objects))
        backup, copy = active(platform, "backup"), active(platform, "second_copy")
        drill, switcher = active(platform, "restore_drill"), active(platform, "switcher")
        if backup is not None:
            findings.extend(backup_evidence(catalog, app, backup, configs))
        if copy is not None:
            findings.extend(copy_evidence(catalog, app, backup=backup, copy=copy, configs=configs, callers=callers))
            findings.extend(rebuild_evidence(app, backup, copy, drills))
        if drill is not None:
            findings.extend(
                drill_evidence(catalog, app, backup=backup, copy=copy, drill=drill, configs=configs, excluded=excluded)
            )
        if switcher is not None and not any(rows.get(entry) == catalog.apps[app]["domain"] for entry in entry_ids):
            findings.append(
                Finding(
                    "PLATFORM_EVIDENCE_MISSING",
                    app,
                    "switcher",
                    f"packages/ui-shell/src/apps.ts 要有 {app} 的条目，group 为 '{catalog.apps[app]['domain']}'",
                )
            )
        findings.extend(undeclared_findings(app, platform, configs))
        findings.extend(cloudflare_only_findings(app, platform, configs))
        findings.extend(credential_findings(catalog, app, platform))

    findings.extend(shared_store_findings(resources))
    findings.extend(unowned_findings(catalog, callers, rows))
    findings.extend(ownership_findings(cronjobs, volumes, catalog.platform, K3S_ROOT))
    findings.extend(workload_findings(objects, catalog.platform, K3S_ROOT))
    findings.extend(signal_findings(catalog))
    return sorted(set(findings))


# The private checkout's own files (the parent's private-check job runs `--private private`): an application is a
# directory with an app.toml (a top-level `target` and the same `[platform]` block); its Worker configs, k3s manifests
# and sources are the files under it. Test data and dependencies are not deployable.
PRIVATE_SKIPPED = {"node_modules", ".git", "tests", "test", "testdata", "fixtures", "docs"}
PRIVATE_SOURCES = (".py", ".ts", ".tsx", ".mjs", ".js")
# A volume claim a Python installer creates: resource("PersistentVolumeClaim", "<name>", ...) and the like.
GENERATED_CLAIM = re.compile(r"[\"']PersistentVolumeClaim[\"'],\s*[\"']([a-z0-9-]+)[\"'](?!\s*:)")
SWITCHER_EXTRA = re.compile(r"mountAppSwitcher\(.*extra:", re.DOTALL)


TEST_FILE = re.compile(r"(?:^test_.*|.*_test\.py|.*\.test\.[jt]sx?)$")


def private_files(root: Path, pattern: str) -> list[Path]:
    return [
        path
        for path in sorted(root.rglob(pattern))
        if not PRIVATE_SKIPPED & set(path.relative_to(root).parts[:-1]) and not TEST_FILE.match(path.name)
    ]


def private_apps(root: Path, public: dict[str, dict | None]) -> tuple[dict[Path, str], dict[str, dict | None]]:
    """Each private application's directory and declaration. An app.toml needs a known `target`, and its directory's
    name must be no other app's, public or private."""
    homes: dict[Path, str] = {}
    platforms: dict[str, dict | None] = {}
    for path in private_files(root, "app.toml"):
        app = path.parent.name
        data = read_toml(path)
        if not isinstance(data.get("target"), str) or data["target"] not in {"cloudflare", "vps"}:
            raise CatalogError(f"Invalid service catalog field: {app}.target")
        if app in platforms or app in public:
            raise CatalogError(f"Invalid service catalog field: {app}.id")
        homes[path.parent] = app
        platforms[app] = platform_block(data, app)
    return homes, platforms


def private_owner(homes: dict[Path, str], path: Path) -> str | None:
    """The private application whose directory holds `path`, None where no app.toml directory does."""
    return next((homes[parent] for parent in path.parents if parent in homes), None)


def private_configs(
    root: Path, homes: dict[Path, str], apps: Iterable[str]
) -> tuple[dict[str, list[dict]], list[Finding]]:
    """Each private app's Worker configs, and a finding for each config outside every app's directory."""
    configs: dict[str, list[dict]] = {app: [] for app in apps}
    findings = []
    for path in private_files(root, "wrangler*.toml"):
        home = private_owner(homes, path)
        if home is None:
            findings.append(
                Finding(
                    "PLATFORM_UNOWNED", "", "", f"{path.relative_to(root)}：Worker 配置不在任何有 app.toml 的目录下"
                )
            )
        else:
            configs[home].append(read_toml(path))
    return configs, findings


def private_objects(
    root: Path, homes: dict[Path, str], apps: Iterable[str]
) -> tuple[dict[str, list[dict]], list[dict], list[Finding]]:
    """Each private app's k3s objects (from its manifests that hold a workload or a volume claim), every object in the
    checkout, and a finding for each such manifest outside every app's directory."""
    objects: dict[str, list[dict]] = {app: [] for app in apps}
    every: list[dict] = []
    findings = []
    for path in private_files(root, "*.yaml"):
        found = manifest_objects([path])
        every.extend(found)
        units = [o for o in found if o["kind"] in {"CronJob", "PersistentVolumeClaim", "Deployment", "StatefulSet"}]
        if not units:
            continue
        home = private_owner(homes, path)
        if home is None:
            findings.append(
                Finding(
                    "PLATFORM_UNOWNED", "", "", f"{path.relative_to(root)}：k3s 工作负载不在任何有 app.toml 的目录下"
                )
            )
        else:
            objects[home].extend(found)
    return objects, every, findings


def private_sources(root: Path, homes: dict[Path, str], apps: Iterable[str]) -> tuple[dict[str, str], set[str]]:
    """Each private app's sources, joined, and the volume claims that sources outside every app's directory
    create."""
    sources: dict[str, str] = {app: "" for app in apps}
    unowned_claims: set[str] = set()
    for suffix in PRIVATE_SOURCES:
        for path in private_files(root, f"*{suffix}"):
            text = path.read_text(encoding="utf-8", errors="replace")
            home = private_owner(homes, path)
            if home is not None:
                sources[home] += text + "\n"
            else:
                unowned_claims |= set(GENERATED_CLAIM.findall(text))
    return sources, unowned_claims


def private_backup_evidence(app: str, backup: dict, configs: list[dict], source: str) -> list[Finding]:
    """A private app's backup evidence: its Worker's bucket binding or its own staleness signal. A private app has no
    public archive format."""
    findings = []
    if backup["form"] == "binding" and backup["name"] not in r2_bindings(configs):
        findings.append(
            Finding("PLATFORM_EVIDENCE_MISSING", app, "backup", f"它的 Worker 配置没有 R2 绑定 {backup['name']}")
        )
    if backup["form"] == "process" and "backup_stale" not in source:
        findings.append(Finding("PLATFORM_EVIDENCE_MISSING", app, "backup", "进程自己写的备份要报 backup_stale"))
    if backup["form"] == "archive":
        findings.append(Finding("PLATFORM_CAPABILITY_NOT_APPLICABLE", app, "backup", "私有应用没有公开的存档格式"))
    return findings


def private_copy_evidence(app: str, copy: dict, configs: list[dict]) -> list[Finding]:
    """A private app's second-copy evidence: exactly one Storage binding under a private caller name. Storage copies
    only the public VPS backup job's backups."""
    if copy["by"] is not None:
        return [
            Finding("PLATFORM_CAPABILITY_NOT_APPLICABLE", app, "second_copy", "Storage 只复制公开 VPS 备份作业的备份")
        ]
    matching = [
        props
        for props in copy_bindings(configs)
        if props.get("namespace") == copy["namespace"] and str(props.get("app", "")).startswith(PRIVATE_CALLER_PREFIX)
    ]
    if len(matching) == 1:
        return []
    return [
        Finding(
            "PLATFORM_EVIDENCE_MISSING",
            app,
            "second_copy",
            f'要有一个 Storage BackupObjects 绑定（props.app 以 private- 开头，namespace = "{copy["namespace"]}"）',
        )
    ]


def private_evidence(app: str, platform: dict, domain: object, configs: list[dict], source: str) -> list[Finding]:
    """A private app's evidence in its own Worker configs and sources (its switcher row stands in its `domain`), and
    what those configs hold that its declaration does not."""
    findings = []
    backup, copy = active(platform, "backup"), active(platform, "second_copy")
    drill, switcher = active(platform, "restore_drill"), active(platform, "switcher")
    if backup is not None:
        findings.extend(private_backup_evidence(app, backup, configs, source))
    if copy is not None:
        findings.extend(private_copy_evidence(app, copy, configs))
    if drill is not None and drill["by"] == "storage":
        findings.append(
            Finding(
                "PLATFORM_EVIDENCE_MISSING",
                app,
                "restore_drill",
                'Storage 的月度演练不恢复私有应用的副本：改成 by = "self"',
            )
        )
    elif drill is not None and drill["job"] is None and not re.search(r"restore_(?:drill|check)_stale", source):
        findings.append(
            Finding("PLATFORM_EVIDENCE_MISSING", app, "restore_drill", "自己的演练要报 restore_drill_stale（或写 job）")
        )
    listed = re.search(rf"\bgroup: '{domain}'", source) is not None
    if switcher is not None and not (SWITCHER_EXTRA.search(source) and listed):
        findings.append(
            Finding(
                "PLATFORM_EVIDENCE_MISSING",
                app,
                "switcher",
                f"页面要用 mountAppSwitcher 的 extra 把自己加进 '{domain}' 组",
            )
        )
    findings.extend(
        Finding("PLATFORM_UNDECLARED", app, "backup", f"R2 绑定 {binding} 是备份桶：声明 [platform.backup]")
        for binding in sorted(b for b in r2_bindings(configs) if b and "BACKUP" in b)
        if backup is None
    )
    findings.extend(undeclared_copies(app, copy, configs))
    if platform["state"] == "stateless" and platform["note"] is None and binds_storage(platform, configs):
        findings.append(
            Finding("PLATFORM_STATE_NOTE_MISSING", app, "", "绑定了存储却声明 stateless：在 [platform] 写 note")
        )
    return findings


def private_check(root: Path, public: dict[str, dict | None], taken: frozenset[str] = frozenset()) -> list[Finding]:
    """The private applications' declarations under the same rules, against the private checkout's own files.
    `public` holds the public apps' declarations, which a private `covered_by` may name; `taken`, the public workload
    aliases, which a private workload may not reuse."""
    homes, platforms = private_apps(root, public)
    configs, findings = private_configs(root, homes, platforms)
    objects, every, unowned = private_objects(root, homes, platforms)
    findings.extend(unowned)
    sources, unowned_claims = private_sources(root, homes, platforms)
    generated = {app: set(GENERATED_CLAIM.findall(sources[app])) for app in platforms}
    cronjobs = {o["name"]: o for o in every if o["kind"] == "CronJob"}
    volumes = (
        {o["name"] for o in every if o["kind"] == "PersistentVolumeClaim"}
        | unowned_claims
        | set().union(set(), *generated.values())
    )

    everyone = {**public, **platforms}
    for app, platform in sorted(platforms.items()):
        home = next(p for p, a in homes.items() if a == app)
        manifest = f"{home.relative_to(root)}/app.toml"
        findings.extend(declaration_findings(app, platform, manifest, root / "handoff", everyone))
        if platform is None:
            continue
        others = workload_aliases([o for other in objects if other != app for o in objects[other]])
        findings.extend(workload_findings(objects[app], platforms, f"{app}/", home=app, taken=taken | others))
        own_jobs = {o["name"]: o for o in objects[app] if o["kind"] == "CronJob"}
        own_volumes = {o["name"] for o in objects[app] if o["kind"] == "PersistentVolumeClaim"} | generated[app]
        findings.extend(job_findings(app, platform, own_jobs, own_volumes, "它的目录"))
        declared = read_toml(home / "app.toml")
        findings.extend(clock_findings(app, declared, platform, configs[app], objects[app]))
        findings.extend(private_evidence(app, platform, declared.get("domain"), configs[app], sources[app]))
        findings.extend(data_findings(app, platform, manifest, configs[app], own_volumes))
    findings.extend(ownership_findings(cronjobs, volumes, platforms, "私有仓库"))
    return sorted(set(findings))


def private_capabilities(root: Path, entries: list[dict]) -> list[dict]:
    """The capability reports of the private checkout `root`'s applications, for Home's private catalogue: each app's
    `[platform]` (its app.toml) against its entries of the catalogue, those whose id is the app's directory name or
    starts with it and a hyphen. An entry Home reads as an ops-v1 status that belongs to no app, or to two, is
    refused."""
    apps = {}
    for path in private_files(root, "app.toml"):
        app = path.parent.name
        if app in apps:
            raise CatalogError(f"Invalid service catalog field: {app}.id")
        apps[app] = platform_block(read_toml(path), app)

    def owners(entry: dict) -> list[str]:
        return [app for app in apps if entry["id"] == app or entry["id"].startswith(f"{app}-")]

    for entry in entries:
        if (
            entry["status"]["type"] == "public_http"
            and entry["status"].get("body") == "ops_v1"
            and len(owners(entry)) != 1
        ):
            raise CatalogError("Invalid private catalogue: status entry owner")
    return [
        row
        for app, block in sorted(apps.items())
        for row in private_capability_reports(block, [entry for entry in entries if owners(entry) == [app]])
    ]


def private_fix_roots(root: Path, entries: list[dict]) -> list[dict]:
    """Where a code change for each of the private checkout `root`'s catalogue entries starts, which Home names to the
    repair run (dashboard/worker/src/repair-root.ts): the directory of the one app that owns the entry (as
    private_capabilities finds owners), as the parent sees it (`private/<dir>`). An entry no app owns has none."""
    homes = {path.parent.name: path.parent.relative_to(root).as_posix() for path in private_files(root, "app.toml")}
    rows = []
    for entry in entries:
        owners = [app for app in homes if entry["id"] == app or entry["id"].startswith(f"{app}-")]
        if len(owners) == 1:
            rows.append({"entry": entry["id"], "root": f"private/{homes[owners[0]]}"})
    return sorted(rows, key=lambda row: row["entry"])


def private_domains(root: Path, entries: list[dict]) -> dict[str, str]:
    """The domain of each of the private checkout `root`'s catalogue entries: that of the one app that owns it (as
    private_capabilities finds owners). An entry without one is refused; the message names nothing, since the
    catalogue's errors reach a public log."""
    apps = {path.parent.name: domain_of(read_toml(path), path.parent.name) for path in private_files(root, "app.toml")}
    domains = {}
    for entry in entries:
        owners = [app for app in apps if entry["id"] == app or entry["id"].startswith(f"{app}-")]
        require(len(owners) == 1, "private entry domain")
        domains[entry["id"]] = apps[owners[0]]
    return domains


def private_switcher(root: Path, entries: list[dict]) -> list[dict]:
    """The private checkout `root`'s applications' places in the shared app switcher, for Home's private catalogue:
    each app's `[platform.switcher]` against its entries of the catalogue (as private_capabilities finds them), by
    order. Its domain is its entry's (private_domains)."""
    apps = {
        path.parent.name: platform_block(read_toml(path), path.parent.name) for path in private_files(root, "app.toml")
    }
    places = [
        place
        for app, block in sorted(apps.items())
        for place in private_switcher_places(
            block, [entry for entry in entries if entry["id"] == app or entry["id"].startswith(f"{app}-")]
        )
    ]
    return sorted(places, key=lambda place: (place["order"], place["entry"]))


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--root", type=Path, default=None)
    parser.add_argument(
        "--vault-checklist", action="store_true", help="print the names a rebuild needs from the vault, as JSON"
    )
    parser.add_argument(
        "--private",
        type=Path,
        default=None,
        help="check the private checkout's applications instead; prints only finding codes (CI logs are public)",
    )
    parser.add_argument(
        "--names", action="store_true", help="with --private: print each finding in full (a local run only)"
    )
    parser.add_argument(
        "--write-baseline", action="store_true", help="drop the cards that have a test now from the signal baseline"
    )
    args = parser.parse_args(argv)
    try:
        catalog = load_catalog(args.root) if args.root is not None else load_catalog()
        if args.private is not None:
            if not args.private.is_dir():
                print("::error::PRIVATE_PLATFORM_UNREADABLE")
                return 1
            # A refused declaration's message and a traceback name private paths: CI prints a fixed code only.
            root = args.private.resolve()
            try:
                if args.write_baseline:
                    cards = signals.load_private(catalog.root, catalog.apps, signals.manifests(root))
                    known = signals.read_baseline(root, signals.PRIVATE_BASELINE) & signals.unproven(cards)
                    (root / signals.PRIVATE_BASELINE).write_text(signals.baseline_text(known), encoding="utf-8")
                findings = private_check(root, catalog.platform, workload_aliases(k3s_objects(catalog.root)))
                findings += private_signal_findings(catalog, root)
            except (CatalogError, signals.SignalError) as error:
                print(error if args.names else "::error::PRIVATE_PLATFORM_INVALID")
                return 1
            except Exception:
                if args.names:
                    raise
                print("::error::PRIVATE_PLATFORM_UNREADABLE")
                return 1
            for finding in findings:
                print(finding.render() if args.names else finding.code)
            if findings:
                print("::error::PRIVATE_PLATFORM_INCOMPLETE")
                return 1
            print("PRIVATE_PLATFORM_COMPLETE")
            return 0
        if args.vault_checklist:
            print(json.dumps(vault_checklist(catalog), ensure_ascii=False, indent=2))
            return 0
        if args.write_baseline:
            known = signals.read_baseline(catalog.root) & signals.unproven(catalog.signals)
            (catalog.root / signals.BASELINE).write_text(signals.baseline_text(known), encoding="utf-8")
        findings = check(catalog)
    except (CatalogError, signals.SignalError) as error:
        print(error, file=sys.stderr)
        return 2
    for finding in findings:
        print(finding.render())
    print(f"platform completeness: {len(catalog.apps)} apps, {len(findings)} findings")
    return 1 if findings else 0


if __name__ == "__main__":
    raise SystemExit(main())
