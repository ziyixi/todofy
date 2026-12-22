#!/usr/bin/env python3
"""One app's declaration, checked while the app is built (tools/service-kit/plugin.bzl `service_check`).

    python3 tools/service-catalog/service_check.py <app.toml> --wrangler <wrangler.toml> --bundle <index.js> \\
        --needs <plugin>.json --out ok

An app of two Workers gives both files of each; what app.toml and the plugins need, one of the two has, but where the
spans go, which both say.
It refuses an app.toml that leaves out a platform capability its profile needs (backup, second copy, restore drill,
switcher; rule PLATFORM) or a store its wrangler.toml binds, and an app that leaves out what a plugin it uses needs
(docs/service-plugins.md): a dependency within the plugin's limits, a resource, variable or secret, an Access
application, an export of the Worker's entry file, a capability. completeness.py checks the rest, which takes the
whole repository, in CI.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
import tomllib
from pathlib import Path
from typing import NamedTuple

sys.path.insert(0, str(Path(__file__).resolve().parent))
from catalog import CAPABILITIES, CatalogError, platform_block
from completeness import (
    Finding,
    cloudflare_only_findings,
    data_findings,
    declaration_findings,
    declared,
    undeclared_findings,
)
from service_sections import PLUGIN_BINDINGS, SectionError, service_sections

NEEDS = {"plugin", "access", "dependencies", "exports", "platform", "resources"}
DEPENDENCY_NEEDS = {"app", "service", "via", "name", "attempt_ms", "deadline_ms", "attempts"}
# A resource by what it is, not by whose product it is, so a plugin asks the same of a Worker and of a VPS program. For
# a Worker, where wrangler.toml keeps each kind: the path of its list, and the field with the binding's name.
WORKER_RESOURCES = {
    "database": (("d1_databases",), "binding"),
    "files": (("r2_buckets",), "binding"),
    "key_value": (("kv_namespaces",), "binding"),
    "queue": (("queues", "producers"), "binding"),
    "service": (("services",), "binding"),
    "single_instance": (("durable_objects", "bindings"), "name"),
}
KINDS = WORKER_RESOURCES.keys() | {"secret", "span_export", "var"}
EXPORTS = re.compile(r"^export \{\n(.*?)^\};", re.MULTILINE | re.DOTALL)
# What only the whole repository can say: a handoff that is still open, the app that covers for this one.
REPOSITORY_WIDE = {"PLATFORM_PENDING_WITHOUT_HANDOFF", "PLATFORM_COVER_INVALID"}
# What this Worker's own configuration holds and app.toml does not say. Not the reverse: a store may be another Worker's
# of the same app, or a VPS volume.
UNSAID = {"PLATFORM_DATA_MISSING", "PLATFORM_STATE_NOTE_MISSING", "PLATFORM_UNDECLARED"}


class App(NamedTuple):
    """What an app declares and builds, as the needs of a plugin see it."""

    sections: dict
    platform: dict | None
    configs: list[dict]
    secrets: set[str]
    access: set[str]
    exports: set[str]


def exported(bundle: str) -> set[str]:
    lists = EXPORTS.findall(bundle)
    return {line.split(" as ")[-1].strip(" ,") for line in lists[-1].splitlines()} if lists else set()


def read_app(manifest: dict, configs: list[dict], bundles: list[str]) -> App:
    return App(
        sections=service_sections(manifest, manifest["id"]),
        platform=platform_block(manifest, manifest["id"]),
        configs=configs,
        secrets={
            name
            for worker in manifest.get("workers", [])
            for kind in ("personal_secrets", "manual_secrets")
            for name in worker.get(kind, [])
        },
        access={item.get("kind") for item in manifest.get("access", [])},
        exports={name for bundle in bundles for name in exported(bundle)},
    )


def dependency_problem(need: dict, dependencies: list[dict]) -> str | None:
    """Why no declared dependency gives a plugin what it asks for, None when one does."""
    unknown = sorted(set(need) - DEPENDENCY_NEEDS)
    if unknown:
        return f"unknown fields {unknown}"
    named = [
        item
        for item in dependencies
        if all(item[field] == need[field] for field in ("app", "service", "via", "name") if field in need)
    ]
    if not named:
        return "app.toml 没有这个 [[dependencies]]"
    for field in ("attempt_ms", "deadline_ms"):
        if all(item[field] < need.get(field, 0) for item in named):
            return f"app.toml 的 {field} 小于插件要的 {need[field]}"
    if "attempts" in need and all(item["attempts"] != need["attempts"] for item in named):
        return f"app.toml 的 attempts 要等于 {need['attempts']}"
    return None


def bindings(config: dict, path: tuple[str, ...]) -> list[dict]:
    """The rows of one kind of binding in a wrangler.toml."""
    rows: object = config
    for key in path:
        rows = rows.get(key, {}) if isinstance(rows, dict) else {}
    return rows if isinstance(rows, list) else []


def span_export_problem(name: str, configs: list[dict]) -> str | None:
    """Why the spans of one of the app's Workers do not go to the account's destination `name`, and nowhere else."""
    wanted = {"enabled": True, "destinations": [name], "persist": False}
    # The account has no destination yet, and Cloudflare refuses a Worker that names a missing one.
    allowed = (wanted, {"enabled": False})
    if configs and all(config.get("observability", {}).get("traces") in allowed for config in configs):
        return None
    return f'wrangler.toml 的 [observability.traces] 要写 enabled = true、destinations = ["{name}"]、persist = false'


def resource_problem(need: dict, app: App) -> str | None:
    kind, name = need.get("kind"), need.get("name")
    if set(need) - {"kind", "name", "entrypoint"} or kind not in KINDS:
        return f"resources 的 kind 只能是 {sorted(KINDS)}"
    if kind == "var":
        held = any(name in config.get("vars", {}) for config in app.configs)
        return None if held else f"wrangler.toml 的 [vars] 没有 {name}"
    if kind == "secret":
        return None if name in app.secrets else f"app.toml 的 personal_secrets 和 manual_secrets 都没有 {name}"
    if kind == "span_export":
        return span_export_problem(str(name), app.configs)
    path, field = WORKER_RESOURCES[kind]
    rows = [row for config in app.configs for row in bindings(config, path)]
    row = next((row for row in rows if row.get(field) == name), None)
    if row is None:
        return f"wrangler.toml 没有名为 {name} 的 {kind} 绑定"
    entrypoint = need.get("entrypoint")
    return f"绑定 {name} 的 entrypoint 要是 {entrypoint}" if entrypoint not in (None, row.get("entrypoint")) else None


def plugin_problems(need: dict, app: App) -> list[str]:
    """What the app lacks for one plugin."""
    unknown = sorted(set(need) - NEEDS)
    if unknown or not isinstance(need.get("plugin"), str):
        return [f"needs 的字段不对：{unknown or 'plugin'}"]
    problems = [
        f"依赖 {item.get('app')}：{problem}"
        for item in need.get("dependencies", [])
        if (problem := dependency_problem(item, app.sections["dependencies"]))
    ]
    problems += [problem for item in need.get("resources", []) if (problem := resource_problem(item, app))]
    problems += [
        f"app.toml 没有声明 [platform.{name}]"
        for name in need.get("platform", [])
        if name not in CAPABILITIES or declared(app.platform, name) is None
    ]
    problems += [f"入口文件没有导出 {name}" for name in need.get("exports", []) if name not in app.exports]
    if "access" in need and need["access"] not in app.access:
        problems.append(f'app.toml 没有 kind = "{need["access"]}" 的 [[access]]')
    return [f"插件 {need['plugin']}：{problem}" for problem in problems]


def platform_findings(app: App, name: str) -> list[Finding]:
    """What the app's platform declaration lacks, as far as its own files say."""
    manifest = f"{name}/app.toml"
    findings = declaration_findings(name, app.platform, manifest, Path("handoff"), {name: app.platform})
    if app.platform is not None and app.configs:
        held = undeclared_findings(name, app.platform, app.configs)
        held += data_findings(name, app.platform, manifest, app.configs, set())
        findings += [finding for finding in held if finding.code in UNSAID]
        findings += cloudflare_only_findings(name, app.platform, app.configs)
    return [finding for finding in findings if finding.code not in REPOSITORY_WIDE]


def check(manifest: dict, configs: list[dict], bundles: list[str], needs: list[dict]) -> list[str]:
    name = manifest["id"]
    app = read_app(manifest, configs, bundles)
    problems = [f"{finding.code} {finding.capability}：{finding.hint}" for finding in platform_findings(app, name)]
    called = {item["name"] for item in app.sections["dependencies"] if item["via"] == "binding"}
    # The binding of another app's plugin is written by the catalog, and that app declares it.
    problems += [
        f"绑定 {row['binding']} 调用别的服务，却没有 [[dependencies]]：写明接口、时限和次数，测试才能模拟它"
        for config in app.configs
        for row in config.get("services", [])
        if row["binding"] not in called and not row["binding"].startswith(tuple(PLUGIN_BINDINGS.values()))
    ]
    for need in needs:
        problems += plugin_problems(need, app)
    used, listed = {str(need.get("plugin")) for need in needs}, set(app.sections["plugins"])
    if used != listed:
        problems.append(f"app.toml 写了插件 {sorted(listed)}，构建文件引入的是 {sorted(used)}：两边要一样")
    return problems


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("manifest", type=Path)
    parser.add_argument("--wrangler", type=Path, action="append", default=[])
    parser.add_argument("--bundle", type=Path, action="append", default=[])
    parser.add_argument("--needs", type=Path, action="append", default=[])
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    configs = [tomllib.loads(path.read_text()) for path in args.wrangler]
    bundles = [path.read_text() for path in args.bundle]
    needs = [json.loads(path.read_text()) for path in args.needs]
    try:
        problems = check(tomllib.loads(args.manifest.read_text()), configs, bundles, needs)
    except (CatalogError, SectionError) as error:
        problems = [str(error)]
    for problem in problems:
        print(problem, file=sys.stderr)
    if not problems:
        args.out.write_text("ok\n")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
