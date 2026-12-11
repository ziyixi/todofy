#!/usr/bin/env python3
"""Every app's cross-cutting platform capabilities: declared, or not there for a stated reason; and each declaration
backed by the repository. No credentials, network calls or deployment commands. This is rule PLATFORM of
tools/rules/rules.toml.

Python 3.11+. catalog.py reads each app.toml's `[platform]` (the one loader); this module checks it against the matrix
in docs/service-catalog.md "Platform capabilities" and against the files that wire each capability up: the app's
wrangler.toml bindings, Storage's second-copy allowlist, the switcher's app list, the VPS manifests and the open
handoffs. The reverse holds too: a backup bucket, a second-copy caller, a switcher row, a backup CronJob, a backed-up
VPS database or a VPS volume that no app.toml declares is a finding. `--vault-checklist` prints what a rebuild must find
outside the account: every manually set Worker secret and every held credential marked for the vault.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from dataclasses import dataclass
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from catalog import (
    CAPABILITIES,
    Catalog,
    CatalogError,
    load_catalog,
    platform_block,
    private_capability_reports,
    read_toml,
    vault_checklist,
)

# The capabilities each kind of app needs (docs/service-catalog.md "Platform capabilities"). A stateless app needs none
# of the three data capabilities; an owner app has a page the switcher lists; a service may have one.
DATA_CAPABILITIES = ("backup", "second_copy", "restore_drill")
SWITCHER_PROFILES = {"owner-app": "required", "service": "optional"}
# Storage's monthly drill restores every second-copy caller's newest backup except the private apps' shared namespace
# and the other callers its DRILL_EXCLUDED names (storage/worker/src/drill.ts), and the VPS copy the platform backup job
# writes (vps-backup.ts).
PRIVATE_CALLER_PREFIX = "private-"
DRILL_SOURCE = "storage/worker/src/drill.ts"
DRILL_EXCLUDED_LINE = re.compile(r"DRILL_EXCLUDED: ReadonlySet<string> = new Set\(\[([^\]]*)\]\)")
DRILL_SIGNALS = ("restore_drill_failed", "restore_drill_stale")
# Storage's copy of the VPS backup job's backups into its R2 bucket reports this when it falls behind (vps-copy.ts).
VPS_COPY_SIGNAL = "vps_copy_stale"
SWITCHER_LINE = re.compile(r"\{ id: '([a-z0-9-]+)', name: '[^']*', group: '([a-z]+)',")
K3S_ROOT = "platform/k3s"
# Fleet finds a VPS workload by its alias label, on the workload and on its Pods (the observer's discovery,
# platform/src/personal_cloud/observer/discovery.py), and shows it under the app its part-of label names: an app.toml id
# that declares [platform.vps]. The alias has the observer's shape (WORKLOAD_KEY in observer/metrics.py).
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


def switcher_rows(root: Path) -> dict[str, str]:
    """The switcher's apps (packages/ui-shell/src/apps.ts, one per line): entry id → group."""
    source = (root / "packages/ui-shell/src/apps.ts").read_text(encoding="utf-8")
    return {match.group(1): match.group(2) for match in SWITCHER_LINE.finditer(source)}


def k3s_objects(root: Path) -> list[dict]:
    """Each object in the VPS manifests (platform/k3s)."""
    return manifest_objects(sorted((root / K3S_ROOT).rglob("*.yaml")))


def manifest_objects(paths: list[Path]) -> list[dict]:
    """Each object in these k3s manifests, as kind, name, the BACKUP_DATABASES it names, its labels (with those its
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
            databases = re.search(r"- name: BACKUP_DATABASES\s*\n\s+value:\s*(\S+)", document)
            pods = POD_LABELS.get(kind.group(1), ("spec", "template", "metadata", "labels"))
            objects.append(
                {
                    "kind": kind.group(1),
                    "name": name.group(1).strip("'\""),
                    "databases": [item.split("=", 1)[0] for item in databases.group(1).split(",")] if databases else [],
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


def entry_signals(catalog: Catalog, app: str) -> set[str]:
    return {code for entry in catalog.apps[app]["entries"] for code in entry["app_only_signals"]}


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
                f"在 {manifest} 写 [platform.vps] volumes = [...]（可以为空）",
            )
        )
    return findings


def active(platform: dict | None, name: str) -> dict | None:
    """The capability's declaration where its profile uses it and it is not opted out (what needs evidence)."""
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
                    f"{where} 的卷 {volume} 要正好属于一个应用的 [platform.vps] volumes"
                    f"（现在：{len(claimed.get(volume, []))} 个）",
                )
            )
    return findings


def check(catalog: Catalog) -> list[Finding]:
    root = catalog.root
    findings: list[Finding] = []

    def find(code: str, app: str, capability: str, hint: str) -> None:
        findings.append(Finding(code, app, capability, hint))

    callers = storage_callers(root)
    excluded = drill_excluded(root)
    rows = switcher_rows(root)
    objects = k3s_objects(root)
    cronjobs = {o["name"]: o for o in objects if o["kind"] == "CronJob"}
    volumes = {o["name"] for o in objects if o["kind"] == "PersistentVolumeClaim"}

    for app in sorted(catalog.apps):
        platform = catalog.platform.get(app)
        findings.extend(declaration_findings(app, platform, f"{app}/app.toml", root / "handoff", catalog.platform))
        if platform is None:
            continue
        configs = app_configs(catalog, app)
        entry_ids = {entry["id"] for entry in catalog.apps[app]["entries"]}
        findings.extend(job_findings(app, platform, cronjobs, volumes, K3S_ROOT))
        backup, copy = active(platform, "backup"), active(platform, "second_copy")
        drill, switcher = active(platform, "restore_drill"), active(platform, "switcher")
        if backup is not None:
            if backup["form"] == "binding" and backup["name"] not in r2_bindings(configs):
                find(
                    "PLATFORM_EVIDENCE_MISSING", app, "backup", f"{app} 的 wrangler.toml 没有 R2 绑定 {backup['name']}"
                )
            if (
                backup["form"] == "archive"
                and not (root / "contracts" / backup["name"] / f"{backup['name']}.schema.json").is_file()
            ):
                find("PLATFORM_EVIDENCE_MISSING", app, "backup", f"contracts/{backup['name']} 没有存档格式")
            if backup["form"] == "process" and "backup_stale" not in entry_signals(catalog, app):
                find(
                    "PLATFORM_EVIDENCE_MISSING",
                    app,
                    "backup",
                    "进程自己写的备份要在条目的 app_only_signals 报 backup_stale",
                )
        if copy is not None and copy["by"] == "storage":
            if backup is None or backup["form"] != "job":
                find(
                    "PLATFORM_EVIDENCE_MISSING",
                    app,
                    "second_copy",
                    'by = "storage" 只复制 VPS 备份作业写进 vps-copies 的备份：[platform.backup] 要写 job',
                )
            if "storage" not in catalog.apps or VPS_COPY_SIGNAL not in entry_signals(catalog, "storage"):
                find(
                    "PLATFORM_EVIDENCE_MISSING",
                    app,
                    "second_copy",
                    f"Storage 的条目要在 app_only_signals 报 {VPS_COPY_SIGNAL}（它把 vps-copies 复制进自己的 R2 桶）",
                )
        elif copy is not None:
            matching = [props for props in copy_bindings(configs) if props.get("namespace") == copy["namespace"]]
            if len(matching) != 1 or callers.get(matching[0].get("app")) != copy["namespace"]:
                find(
                    "PLATFORM_EVIDENCE_MISSING",
                    app,
                    "second_copy",
                    f'要有一个 Storage BackupObjects 绑定（props.namespace = "{copy["namespace"]}"），'
                    f"并在 storage/wrangler.toml 的 BACKUP_OBJECT_CALLERS 里登记同一对",
                )
        if drill is not None:
            if drill["by"] == "storage":
                drilled = copy is not None and any(
                    props.get("namespace") == copy["namespace"]
                    and not str(props.get("app", "")).startswith(PRIVATE_CALLER_PREFIX)
                    and props.get("app") not in excluded
                    for props in copy_bindings(configs)
                )
                vps_copy = backup is not None and backup["form"] == "job"
                if not (drilled or vps_copy):
                    find(
                        "PLATFORM_EVIDENCE_MISSING",
                        app,
                        "restore_drill",
                        "Storage 的月度演练只恢复它保管且没有排除（drill.ts DRILL_EXCLUDED）的第二份副本或 VPS 备份："
                        '先声明 second_copy，或改成 by = "self"',
                    )
            elif drill["job"] is None and not set(DRILL_SIGNALS) <= entry_signals(catalog, app):
                find(
                    "PLATFORM_EVIDENCE_MISSING",
                    app,
                    "restore_drill",
                    f'by = "self" 要求条目的 app_only_signals 有 {", ".join(DRILL_SIGNALS)}，或写 job = "<CronJob>"',
                )
        if switcher is not None and not any(rows.get(entry) == switcher["group"] for entry in entry_ids):
            find(
                "PLATFORM_EVIDENCE_MISSING",
                app,
                "switcher",
                f"packages/ui-shell/src/apps.ts 要有 {app} 的条目，group 为 '{switcher['group']}'",
            )
        # What the declarations cannot leave out: a backup bucket and a Storage copy binding are declared capabilities.
        for binding in sorted(b for b in r2_bindings(configs) if b and "BACKUP" in b):
            if backup is None or backup["form"] != "binding" or backup["name"] != binding:
                find(
                    "PLATFORM_UNDECLARED",
                    app,
                    "backup",
                    f'R2 绑定 {binding} 是备份桶：在 [platform.backup] 写 binding = "{binding}"',
                )
        for props in copy_bindings(configs):
            if copy is None or props.get("namespace") != copy["namespace"]:
                find(
                    "PLATFORM_UNDECLARED",
                    app,
                    "second_copy",
                    f"有 Storage BackupObjects 绑定（{props.get('namespace')}）："
                    "在 [platform.second_copy] 写 namespace",
                )
        if platform["state"] == "stateless" and platform["note"] is None and (stores(configs) or platform["vps"]):
            find(
                "PLATFORM_STATE_NOTE_MISSING",
                app,
                "",
                f"{app} 绑定了存储却声明 stateless：在 [platform] 写 note，说明丢了也能自己重建的理由",
            )
        credentials = {
            secret.lower()
            for worker in catalog.apps[app].get("workers", [])
            for kind in ("manual_secrets", "owner_machine_secrets")
            for secret in worker.get(kind, [])
        }
        for credential in platform["held_credentials"]:
            if credential["name"] in credentials:
                find(
                    "PLATFORM_CREDENTIAL_DUPLICATE",
                    app,
                    "held_credentials",
                    f"{credential['name']} 已是 Worker secret，不用再登记为 held_credentials",
                )

    # No unowned deployment unit: each of these belongs to an app.toml declaration.
    copiers = {
        props.get("app"): app
        for app in catalog.apps
        for props in copy_bindings(app_configs(catalog, app))
        if declared(catalog.platform.get(app), "second_copy") is not None
    }
    for caller in sorted(callers):
        if not caller.startswith(PRIVATE_CALLER_PREFIX) and caller not in copiers:
            find(
                "PLATFORM_UNOWNED",
                "",
                "second_copy",
                f"storage/wrangler.toml 的 BACKUP_OBJECT_CALLERS 有 {caller}，但没有应用声明这份副本",
            )
    for entry, group in sorted(rows.items()):
        owner = next((app for app in catalog.apps if any(e["id"] == entry for e in catalog.apps[app]["entries"])), None)
        if owner is None or declared(catalog.platform.get(owner), "switcher") is None:
            find(
                "PLATFORM_UNOWNED",
                owner or "",
                "switcher",
                f"切换器列出 {entry}（{group}），但它的 app.toml 没有 [platform.switcher]",
            )
    findings.extend(ownership_findings(cronjobs, volumes, catalog.platform, K3S_ROOT))
    findings.extend(workload_findings(objects, catalog.platform, K3S_ROOT))
    return sorted(set(findings))


# The private checkout's own files (the parent's private-check job runs `--private private`): an application is a
# directory with an app.toml (a top-level `target` and the same `[platform]` block); its Worker configs, k3s manifests
# and sources are the files under it. Test data and dependencies are not deployable.
PRIVATE_SKIPPED = {"node_modules", ".git", "tests", "test", "testdata", "fixtures", "docs"}
PRIVATE_SOURCES = (".py", ".ts", ".tsx", ".mjs", ".js")
# The workload rule (workload_findings) holds for the private applications once the pinned checkout carries the labels;
# until then the pinned private revision would fail every run's private check.
PRIVATE_WORKLOADS_CHECKED = False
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


def private_check(root: Path, public: dict[str, dict | None], taken: frozenset[str] = frozenset()) -> list[Finding]:
    """The private applications' declarations under the same rules, against the private checkout's own files.
    `public` holds the public apps' declarations, which a private `covered_by` may name; `taken`, the public workload
    aliases, which a private workload may not reuse."""
    findings: list[Finding] = []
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

    def owner(path: Path) -> str | None:
        return next((homes[parent] for parent in path.parents if parent in homes), None)

    configs: dict[str, list[dict]] = {app: [] for app in platforms}
    for path in private_files(root, "wrangler*.toml"):
        if owner(path) is None:
            findings.append(
                Finding(
                    "PLATFORM_UNOWNED", "", "", f"{path.relative_to(root)}：Worker 配置不在任何有 app.toml 的目录下"
                )
            )
        else:
            configs[owner(path)].append(read_toml(path))
    objects: dict[str, list[dict]] = {app: [] for app in platforms}
    every: list[dict] = []
    for path in private_files(root, "*.yaml"):
        found = manifest_objects([path])
        every.extend(found)
        units = [o for o in found if o["kind"] in {"CronJob", "PersistentVolumeClaim", "Deployment", "StatefulSet"}]
        if units and owner(path) is None:
            findings.append(
                Finding(
                    "PLATFORM_UNOWNED", "", "", f"{path.relative_to(root)}：k3s 工作负载不在任何有 app.toml 的目录下"
                )
            )
        elif units:
            objects[owner(path)].extend(found)
    sources: dict[str, str] = {app: "" for app in platforms}
    unowned_claims: set[str] = set()
    for suffix in PRIVATE_SOURCES:
        for path in private_files(root, f"*{suffix}"):
            text = path.read_text(encoding="utf-8", errors="replace")
            if owner(path) is not None:
                sources[owner(path)] += text + "\n"
            else:
                unowned_claims |= set(GENERATED_CLAIM.findall(text))
    generated = {app: set(GENERATED_CLAIM.findall(sources[app])) for app in platforms}
    cronjobs = {o["name"]: o for o in every if o["kind"] == "CronJob"}
    volumes = (
        {o["name"] for o in every if o["kind"] == "PersistentVolumeClaim"}
        | unowned_claims
        | set().union(set(), *generated.values())
    )

    everyone = {**public, **platforms}
    for app, platform in sorted(platforms.items()):
        manifest = f"{next(p for p, a in homes.items() if a == app).relative_to(root)}/app.toml"
        findings.extend(declaration_findings(app, platform, manifest, root / "handoff", everyone))
        if platform is None:
            continue
        if PRIVATE_WORKLOADS_CHECKED:
            findings.extend(
                workload_findings(
                    objects[app],
                    platforms,
                    f"{app}/",
                    home=app,
                    taken=taken | workload_aliases([o for other in objects if other != app for o in objects[other]]),
                )
            )
        own_jobs = {o["name"]: o for o in objects[app] if o["kind"] == "CronJob"}
        own_volumes = {o["name"] for o in objects[app] if o["kind"] == "PersistentVolumeClaim"} | generated[app]
        findings.extend(job_findings(app, platform, own_jobs, own_volumes, "它的目录"))
        backup, copy = active(platform, "backup"), active(platform, "second_copy")
        drill, switcher = active(platform, "restore_drill"), active(platform, "switcher")
        if backup is not None:
            if backup["form"] == "binding" and backup["name"] not in r2_bindings(configs[app]):
                findings.append(
                    Finding(
                        "PLATFORM_EVIDENCE_MISSING", app, "backup", f"它的 Worker 配置没有 R2 绑定 {backup['name']}"
                    )
                )
            if backup["form"] == "process" and "backup_stale" not in sources[app]:
                findings.append(
                    Finding("PLATFORM_EVIDENCE_MISSING", app, "backup", "进程自己写的备份要报 backup_stale")
                )
            if backup["form"] == "archive":
                findings.append(
                    Finding("PLATFORM_CAPABILITY_NOT_APPLICABLE", app, "backup", "私有应用没有公开的存档格式")
                )
        if copy is not None and copy["by"] is not None:
            findings.append(
                Finding(
                    "PLATFORM_CAPABILITY_NOT_APPLICABLE", app, "second_copy", "Storage 只复制公开 VPS 备份作业的备份"
                )
            )
        elif (
            copy is not None
            and len(
                [
                    props
                    for props in copy_bindings(configs[app])
                    if props.get("namespace") == copy["namespace"]
                    and str(props.get("app", "")).startswith(PRIVATE_CALLER_PREFIX)
                ]
            )
            != 1
        ):
            findings.append(
                Finding(
                    "PLATFORM_EVIDENCE_MISSING",
                    app,
                    "second_copy",
                    "要有一个 Storage BackupObjects 绑定（props.app 以 private- 开头，"
                    f'namespace = "{copy["namespace"]}"）',
                )
            )
        if drill is not None and drill["by"] == "storage":
            findings.append(
                Finding(
                    "PLATFORM_EVIDENCE_MISSING",
                    app,
                    "restore_drill",
                    'Storage 的月度演练不恢复私有应用的副本：改成 by = "self"',
                )
            )
        elif (
            drill is not None and drill["job"] is None and not re.search(r"restore_(?:drill|check)_stale", sources[app])
        ):
            findings.append(
                Finding(
                    "PLATFORM_EVIDENCE_MISSING", app, "restore_drill", "自己的演练要报 restore_drill_stale（或写 job）"
                )
            )
        if switcher is not None and not (
            SWITCHER_EXTRA.search(sources[app]) and f"group: '{switcher['group']}'" in sources[app]
        ):
            findings.append(
                Finding(
                    "PLATFORM_EVIDENCE_MISSING",
                    app,
                    "switcher",
                    f"页面要用 mountAppSwitcher 的 extra 把自己加进 '{switcher['group']}' 组",
                )
            )
        for binding in sorted(b for b in r2_bindings(configs[app]) if b and "BACKUP" in b):
            if backup is None:
                findings.append(
                    Finding("PLATFORM_UNDECLARED", app, "backup", f"R2 绑定 {binding} 是备份桶：声明 [platform.backup]")
                )
        for props in copy_bindings(configs[app]):
            if copy is None or props.get("namespace") != copy["namespace"]:
                findings.append(
                    Finding(
                        "PLATFORM_UNDECLARED",
                        app,
                        "second_copy",
                        f"有 Storage BackupObjects 绑定（{props.get('namespace')}）："
                        "在 [platform.second_copy] 写 namespace",
                    )
                )
        if platform["state"] == "stateless" and platform["note"] is None and (stores(configs[app]) or platform["vps"]):
            findings.append(
                Finding("PLATFORM_STATE_NOTE_MISSING", app, "", "绑定了存储却声明 stateless：在 [platform] 写 note")
            )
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
    args = parser.parse_args(argv)
    try:
        catalog = load_catalog(args.root) if args.root is not None else load_catalog()
        if args.private is not None:
            if not args.private.is_dir():
                print("::error::PRIVATE_PLATFORM_UNREADABLE")
                return 1
            # A refused declaration's message and a traceback name private paths: CI prints a fixed code only.
            try:
                findings = private_check(
                    args.private.resolve(), catalog.platform, workload_aliases(k3s_objects(catalog.root))
                )
            except CatalogError as error:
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
        findings = check(catalog)
    except CatalogError as error:
        print(error, file=sys.stderr)
        return 2
    for finding in findings:
        print(finding.render())
    print(f"platform completeness: {len(catalog.apps)} apps, {len(findings)} findings")
    return 1 if findings else 0


if __name__ == "__main__":
    raise SystemExit(main())
