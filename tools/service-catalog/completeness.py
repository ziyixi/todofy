#!/usr/bin/env python3
"""Every app's cross-cutting platform capabilities: declared, or not there for a stated reason; and each declaration backed
by the repository. No credentials, network calls or deployment commands.

Python 3.11+. catalog.py reads each app.toml's `[platform]` (the one loader); this module checks it against the matrix in
docs/service-catalog.md "Platform capabilities" and against the files that wire each capability up: the app's
wrangler.toml bindings, Storage's second-copy allowlist, the switcher's app list, the VPS manifests and the open
handoffs. The reverse holds too: a backup bucket, a second-copy caller, a switcher row, a backup CronJob, a backed-up VPS
database or a VPS volume that no app.toml declares is a finding. `--vault-checklist` prints what a rebuild must find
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
from catalog import CAPABILITIES, Catalog, CatalogError, load_catalog, read_toml  # noqa: E402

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
SWITCHER_LINE = re.compile(r"\{ id: '([a-z0-9-]+)', name: '[^']*', group: '([a-z]+)',")
K3S_ROOT = "platform/k3s"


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
    return any(config.get("r2_buckets") or config.get("d1_databases") or config.get("durable_objects", {}).get("bindings")
               for config in configs)


def copy_bindings(configs: list[dict]) -> list[dict]:
    """The props of each Storage BackupObjects binding: {app, namespace}."""
    return [service.get("props", {}) for config in configs for service in config.get("services", [])
            if service.get("service") == "storage" and service.get("entrypoint") == "BackupObjects"]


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
    """Each object in the VPS manifests, as kind, name and the BACKUP_DATABASES it names (a plain line reader: the
    manifests keep `kind:` and the metadata name at fixed indents)."""
    objects = []
    for path in sorted((root / K3S_ROOT).rglob("*.yaml")):
        for document in re.split(r"(?m)^---\s*$", path.read_text(encoding="utf-8")):
            kind = re.search(r"(?m)^kind:\s*(\S+)", document)
            name = re.search(r"(?m)^metadata:\s*\n(?:[ ]{2}\S.*\n)*?[ ]{2}name:\s*(\S+)", document)
            if kind is None or name is None:
                continue
            databases = re.search(r"- name: BACKUP_DATABASES\s*\n\s+value:\s*(\S+)", document)
            objects.append({"kind": kind.group(1), "name": name.group(1).strip("'\""),
                            "databases": [item.split("=", 1)[0] for item in databases.group(1).split(",")] if databases else []})
    return objects


def entry_signals(catalog: Catalog, app: str) -> set[str]:
    return {code for entry in catalog.apps[app]["entries"] for code in entry["app_only_signals"]}


def declared(platform: dict | None, name: str) -> dict | None:
    """The capability's declaration, None where it is absent or opted out."""
    if platform is None:
        return None
    item = platform["capabilities"].get(name)
    return item if item is not None and item["opt_out"] is None else None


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
        manifest = f"{app}/app.toml"
        if platform is None:
            find("PLATFORM_DECLARATION_MISSING", app, "",
                 f"在 {manifest} 写 [platform]：profile、state，以及该 profile 需要的每项能力（或 opt_out 和理由）")
            continue
        configs = app_configs(catalog, app)
        needs = required(platform)
        entry_ids = {entry["id"] for entry in catalog.apps[app]["entries"]}
        for name in CAPABILITIES:
            item = platform["capabilities"].get(name)
            if item is None:
                if needs.get(name) == "required":
                    find("PLATFORM_CAPABILITY_MISSING", app, name,
                         f"在 {manifest} 写 [platform.{name}]，或写 opt_out = \"pending\" 和 handoff = \"<slug>\"")
                continue
            if name not in needs:
                find("PLATFORM_CAPABILITY_NOT_APPLICABLE", app, name,
                     f"{platform['profile']}（{platform['state']}）不用 {name}：从 {manifest} 删掉 [platform.{name}]")
                continue
            if item["opt_out"] == "pending":
                if not (root / "handoff" / f"{item['handoff']}.md").is_file():
                    find("PLATFORM_PENDING_WITHOUT_HANDOFF", app, name,
                         f"handoff/{item['handoff']}.md 不在（已归档或没建）：补上 {name}，或把它记在一个未归档的 handoff 里")
                continue
            if item["opt_out"] == "covered_by":
                if declared(catalog.platform.get(item["app"]), name) is None:
                    find("PLATFORM_COVER_INVALID", app, name, f"{item['app']} 自己没有声明 {name}，不能代管")
                continue
            if item["opt_out"] is not None:
                continue
            if name == "backup":
                if item["form"] == "binding" and item["name"] not in r2_bindings(configs):
                    find("PLATFORM_EVIDENCE_MISSING", app, name, f"{app} 的 wrangler.toml 没有 R2 绑定 {item['name']}")
                if item["form"] == "job":
                    job = cronjobs.get(item["name"])
                    if job is None:
                        find("PLATFORM_EVIDENCE_MISSING", app, name, f"{K3S_ROOT} 里没有 CronJob {item['name']}")
                    elif job["databases"] and app not in job["databases"]:
                        find("PLATFORM_EVIDENCE_MISSING", app, name, f"CronJob {item['name']} 的 BACKUP_DATABASES 没有 {app}")
                if item["form"] == "archive" and not (root / "contracts" / item["name"] / f"{item['name']}.schema.json").is_file():
                    find("PLATFORM_EVIDENCE_MISSING", app, name, f"contracts/{item['name']} 没有存档格式")
            if name == "second_copy":
                matching = [props for props in copy_bindings(configs) if props.get("namespace") == item["namespace"]]
                if len(matching) != 1 or callers.get(matching[0].get("app")) != item["namespace"]:
                    find("PLATFORM_EVIDENCE_MISSING", app, name,
                         f"要有一个 Storage BackupObjects 绑定（props.namespace = \"{item['namespace']}\"），"
                         f"并在 storage/wrangler.toml 的 BACKUP_OBJECT_CALLERS 里登记同一对")
            if name == "restore_drill":
                backup, copy = declared(platform, "backup"), declared(platform, "second_copy")
                if item["by"] == "storage":
                    drilled = copy is not None and any(props.get("namespace") == copy["namespace"]
                                                       and not str(props.get("app", "")).startswith(PRIVATE_CALLER_PREFIX)
                                                       and props.get("app") not in excluded
                                                       for props in copy_bindings(configs))
                    vps_copy = backup is not None and backup["form"] == "job"
                    if not (drilled or vps_copy):
                        find("PLATFORM_EVIDENCE_MISSING", app, name,
                             "Storage 的月度演练只恢复它保管且没有排除（drill.ts DRILL_EXCLUDED）的第二份副本或 VPS 备份："
                             "先声明 second_copy，或改成 by = \"self\"")
                elif not set(DRILL_SIGNALS) <= entry_signals(catalog, app):
                    find("PLATFORM_EVIDENCE_MISSING", app, name, f"by = \"self\" 要求条目的 app_only_signals 有 {', '.join(DRILL_SIGNALS)}")
            if name == "switcher" and not any(rows.get(entry) == item["group"] for entry in entry_ids):
                find("PLATFORM_EVIDENCE_MISSING", app, name,
                     f"packages/ui-shell/src/apps.ts 要有 {app} 的条目，group 为 '{item['group']}'")
        # What the declarations cannot leave out: a backup bucket and a Storage copy binding are declared capabilities.
        backup = declared(platform, "backup")
        for binding in sorted(b for b in r2_bindings(configs) if b and "BACKUP" in b):
            if backup is None or backup["form"] != "binding" or backup["name"] != binding:
                find("PLATFORM_UNDECLARED", app, "backup", f"R2 绑定 {binding} 是备份桶：在 [platform.backup] 写 binding = \"{binding}\"")
        copy = declared(platform, "second_copy")
        for props in copy_bindings(configs):
            if copy is None or props.get("namespace") != copy["namespace"]:
                find("PLATFORM_UNDECLARED", app, "second_copy",
                     f"有 Storage BackupObjects 绑定（{props.get('namespace')}）：在 [platform.second_copy] 写 namespace")
        if platform["state"] == "stateless" and platform["note"] is None and (stores(configs) or platform["vps"]):
            find("PLATFORM_STATE_NOTE_MISSING", app, "",
                 f"{app} 绑定了存储却声明 stateless：在 [platform] 写 note，说明丢了也能自己重建的理由")
        if platform["profile"] == "vps-service":
            if platform["vps"] is None:
                find("PLATFORM_CAPABILITY_MISSING", app, "vps", f"在 {manifest} 写 [platform.vps] volumes = [...]（可以为空）")
            else:
                for volume in platform["vps"]["volumes"]:
                    if volume not in volumes:
                        find("PLATFORM_EVIDENCE_MISSING", app, "vps", f"{K3S_ROOT} 里没有 PersistentVolumeClaim {volume}")
        credentials = {secret.lower() for worker in catalog.apps[app].get("workers", [])
                       for kind in ("manual_secrets", "owner_machine_secrets") for secret in worker.get(kind, [])}
        for credential in platform["held_credentials"]:
            if credential["name"] in credentials:
                find("PLATFORM_CREDENTIAL_DUPLICATE", app, "held_credentials",
                     f"{credential['name']} 已是 Worker secret，不用再登记为 held_credentials")

    # No unowned deployment unit: each of these belongs to an app.toml declaration.
    copiers = {props.get("app"): app for app in catalog.apps for props in copy_bindings(app_configs(catalog, app))
               if declared(catalog.platform.get(app), "second_copy") is not None}
    for caller in sorted(callers):
        if not caller.startswith(PRIVATE_CALLER_PREFIX) and caller not in copiers:
            find("PLATFORM_UNOWNED", "", "second_copy",
                 f"storage/wrangler.toml 的 BACKUP_OBJECT_CALLERS 有 {caller}，但没有应用声明这份副本")
    for entry, group in sorted(rows.items()):
        owner = next((app for app in catalog.apps if any(e["id"] == entry for e in catalog.apps[app]["entries"])), None)
        if owner is None or declared(catalog.platform.get(owner), "switcher") is None:
            find("PLATFORM_UNOWNED", owner or "", "switcher",
                 f"切换器列出 {entry}（{group}），但它的 app.toml 没有 [platform.switcher]")
    backups = {app: declared(catalog.platform.get(app), "backup") for app in catalog.apps}
    jobs = {app: item["name"] for app, item in backups.items() if item is not None and item["form"] == "job"}
    for name, job in sorted(cronjobs.items()):
        if re.search(r"backup|drill|snapshot", name) and name not in jobs.values():
            find("PLATFORM_UNOWNED", "", "backup", f"CronJob {name} 没有应用在 [platform.backup] job 里认领")
        for database in job["databases"]:
            if jobs.get(database) != name:
                find("PLATFORM_UNOWNED", "", "backup", f"CronJob {name} 备份 {database}，但这个应用没有声明 job = \"{name}\"")
    claimed: dict[str, list[str]] = {}
    for app in sorted(catalog.apps):
        vps = (catalog.platform.get(app) or {}).get("vps") or {"volumes": []}
        for volume in vps["volumes"]:
            claimed.setdefault(volume, []).append(app)
    for volume in sorted(volumes):
        if len(claimed.get(volume, [])) != 1:
            find("PLATFORM_UNOWNED", "", "vps",
                 f"VPS 卷 {volume} 要正好属于一个应用的 [platform.vps] volumes（现在：{len(claimed.get(volume, []))} 个）")
    return sorted(set(findings))


def vault_checklist(catalog: Catalog) -> list[dict]:
    """What a rebuild must find outside the account: every Worker secret set by hand or from the owner's machine, and
    every held credential marked for the vault. Values never pass through here; only names."""
    rows = []
    for app in sorted(catalog.apps):
        for worker in catalog.apps[app].get("workers", []):
            for kind in ("manual_secrets", "owner_machine_secrets"):
                for name in worker.get(kind, []):
                    rows.append({"app": app, "name": name, "held_in": "worker_secret", "source": kind})
        for credential in (catalog.platform.get(app) or {}).get("held_credentials", []):
            if credential["vault"]:
                rows.append({"app": app, "name": credential["name"], "held_in": credential["held_in"], "source": "held_credentials"})
    return sorted({(r["app"], r["name"]): r for r in rows}.values(), key=lambda r: (r["app"], r["name"]))


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--root", type=Path, default=None)
    parser.add_argument("--vault-checklist", action="store_true", help="print the names a rebuild needs from the vault, as JSON")
    args = parser.parse_args(argv)
    try:
        catalog = load_catalog(args.root) if args.root is not None else load_catalog()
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
