#!/usr/bin/env python3
"""The order a fresh Cloudflare account deploys the Workers in, derived from their bindings (no hand list).

A Worker that binds another one (a service binding, or a Durable Object class that another script hosts) deploys only
once that Worker exists: Cloudflare refuses the deploy otherwise. Workers that bind each other in a cycle cannot all be
ordered, so a fresh account first deploys a placeholder under a few names: in each cycle, the fewest members whose
placeholders leave the rest of the cycle orderable (the first such set by name), and every bound Worker outside the
public catalog (a private one, released by its own repository). A placeholder exports the entrypoints the bindings
name and nothing else. Then every catalog Worker deploys callee first, a binding to a placeholder not counting. A
Durable Object host cannot be a placeholder (its classes and migrations are the real Worker's): a cycle is broken only
at other members, and a plan that cannot avoid one is refused.

`python3 tools/service-catalog/rebuild_order.py` prints the plan as JSON; `--write` regenerates the plan's region in
docs/rebuild.md (the deploy order, and each app's data, backup, off-account copy and restore drill from its `[platform]`
declaration), and `--check` refuses a stale one. No credentials, network calls or deployment commands.
"""

from __future__ import annotations

import argparse
import functools
import graphlib
import itertools
import json
import sys
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from catalog import REPO, Catalog, CatalogError, fail, load_catalog, storage_job_copy

DOC = "docs/rebuild.md"
DOC_START = "<!-- BEGIN rebuild-plan -->"
DOC_END = "<!-- END rebuild-plan -->"
TARGETS = {"cloudflare": "Cloudflare", "vps": "VPS"}
BACKUP_FORMS = {"binding": "R2 `{}`", "job": "VPS 作业 `{}`", "archive": "存档 `{}`", "process": "进程 `{}`"}
OPT_OUT_LABELS = {"pending": "待补", "single_copy_by_design": "不做", "third_party_ui": "第三方界面"}


@dataclass(frozen=True)
class Edge:
    caller: str
    callee: str
    kind: str  # "service" or "durable_object"
    entrypoint: str | None = None


@dataclass(frozen=True)
class Plan:
    placeholders: dict[str, list[str]]  # Worker -> the entrypoints its placeholder exports (sorted, may be empty)
    order: list[str]
    external: list[str]
    cycles: list[list[str]]


def edges(configs: dict[str, dict]) -> list[Edge]:
    """Every binding from one Worker to another, from each production wrangler configuration."""
    found = []
    for caller, config in sorted(configs.items()):
        for binding in config.get("services", []):
            callee = binding.get("service")
            if isinstance(callee, str) and callee != caller:
                found.append(Edge(caller, callee, "service", binding.get("entrypoint")))
        for binding in config.get("durable_objects", {}).get("bindings", []):
            callee = binding.get("script_name")
            if isinstance(callee, str) and callee != caller:
                found.append(Edge(caller, callee, "durable_object"))
    return found


def components(workers: set[str], graph: dict[str, set[str]]) -> list[set[str]]:
    """Strongly connected components (Tarjan), each a set of Workers."""
    index: dict[str, int] = {}
    low: dict[str, int] = {}
    stack: list[str] = []
    on_stack: set[str] = set()
    result: list[set[str]] = []

    def visit(node: str) -> None:
        index[node] = low[node] = len(index)
        stack.append(node)
        on_stack.add(node)
        for target in sorted(graph.get(node, ())):
            if target not in index:
                visit(target)
                low[node] = min(low[node], low[target])
            elif target in on_stack:
                low[node] = min(low[node], index[target])
        if low[node] == index[node]:
            component = set()
            while True:
                member = stack.pop()
                on_stack.discard(member)
                component.add(member)
                if member == node:
                    break
            result.append(component)

    for node in sorted(workers):
        if node not in index:
            visit(node)
    return result


def acyclic(nodes: set[str], graph: dict[str, set[str]]) -> bool:
    try:
        graphlib.TopologicalSorter({node: graph.get(node, set()) & nodes for node in nodes}).prepare()
    except graphlib.CycleError:
        return False
    return True


def breaking_set(group: set[str], graph: dict[str, set[str]], hosts: set[str]) -> set[str]:
    """The fewest members, never a Durable Object host, whose placeholders (their incoming bindings no longer ordering
    anything) leave the group orderable; among sets of that size, the first by name. Groups are a handful of Workers,
    so this tries them all."""
    members = sorted(group - hosts)
    for size in range(1, len(members) + 1):
        for chosen in itertools.combinations(members, size):
            reduced = {node: {target for target in graph.get(node, set()) if target not in chosen} for node in group}
            if acyclic(group, reduced):
                return set(chosen)
    raise CatalogError(
        f"Invalid service catalog field: rebuild order (the cycle {', '.join(sorted(group))} binds Durable Objects "
        "both ways, so no placeholder breaks it)"
    )


def plan_for(configs: dict[str, dict]) -> Plan:
    workers = set(configs)
    found = edges(configs)
    external = sorted({edge.callee for edge in found} - workers)
    graph: dict[str, set[str]] = {}
    for edge in found:
        if edge.callee in workers:
            graph.setdefault(edge.caller, set()).add(edge.callee)
    groups = components(workers, graph)
    cycles = sorted(sorted(group) for group in groups if len(group) > 1)
    hosts = {edge.callee for edge in found if edge.kind == "durable_object"}
    standing_in = set(external)
    for group in groups:
        if len(group) > 1:
            standing_in |= breaking_set(group, graph, hosts)
    placeholders: dict[str, set[str]] = {name: set() for name in sorted(standing_in)}
    for edge in found:
        if edge.callee not in standing_in:
            continue
        if edge.kind == "durable_object":
            raise CatalogError(
                f"Invalid service catalog field: rebuild order ({edge.caller} binds a Durable Object of "
                f"{edge.callee}, which would have to be a placeholder)"
            )
        if edge.entrypoint:
            placeholders[edge.callee].add(edge.entrypoint)
    # Callee first; a binding to a placeholder does not order anything.
    ordering = {
        worker: {callee for callee in graph.get(worker, set()) if callee not in standing_in}
        for worker in sorted(workers)
    }
    sorter = graphlib.TopologicalSorter(ordering)
    sorter.prepare()
    order: list[str] = []
    while sorter.is_active():
        ready = sorted(sorter.get_ready())
        order.extend(ready)
        sorter.done(*ready)
    return Plan({name: sorted(entrypoints) for name, entrypoints in placeholders.items()}, order, external, cycles)


def plan(catalog: Catalog) -> Plan:
    return plan_for(catalog.configs)


def cell(text: str) -> str:
    return text.replace("|", "\\|")


def skipped(item: dict) -> str:
    """A capability an app opts out of: the reason in words, and its note."""
    if item["opt_out"] == "covered_by":
        return f"随 `{item['app']}`"
    label = OPT_OUT_LABELS.get(item["opt_out"], item["opt_out"])
    return f"{label}：{item['note']}" if item.get("note") else label


def capability(block: dict, name: str, declared: Callable[[dict], str]) -> str:
    item = block["capabilities"].get(name)
    if item is None:
        return "—"
    return skipped(item) if item["opt_out"] is not None else declared(item)


def backup_cell(item: dict) -> str:
    text = BACKUP_FORMS[item["form"]].format(item["name"])
    return text + (f"，每 {item['every_hours']} 小时" if item.get("every_hours") else "")


def copy_cell(item: dict, block: dict) -> str:
    """An app's off-account copy: Storage's R2 copy of its VPS backup job's namespace, or its own Dropbox namespace."""
    if item.get("by") == "storage":
        job = storage_job_copy(block)
        if job is None:
            fail("second_copy job copy")
        return f"Storage 的 R2 桶（`{job['namespace']}/`）"
    return f"Dropbox `{item['namespace']}`"


def drill_cell(item: dict) -> str:
    if item["by"] == "storage":
        return "Storage 每月"
    return f"自带（`{item['job']}`）" if item.get("job") else "自带"


def state_cell(block: dict) -> str:
    volumes = (block.get("vps") or {}).get("volumes") or []
    text = "有" if block["state"] == "stateful" else "无"
    if block.get("note"):
        text += f"：{block['note']}"
    if volumes:
        text += "；卷 " + "、".join(f"`{volume}`" for volume in volumes)
    return text


def declared_blocks(catalog: Catalog) -> dict[str, dict]:
    """Each app's `[platform]` block. The document shows every app's; an app without one is refused (completeness.py
    reports it too)."""
    blocks = {}
    for app, block in catalog.platform.items():
        if block is None:
            fail(f"{app}.platform")
        blocks[app] = block
    return blocks


def app_order(catalog: Catalog, result: Plan) -> list[str]:
    """The apps in the order their first Worker deploys, then the apps without a Worker (the VPS services) by name."""
    owner = {worker["script"]: worker["app"] for worker in catalog.workers}
    ordered: list[str] = []
    for script in result.order:
        if owner[script] not in ordered:
            ordered.append(owner[script])
    return ordered + sorted(set(catalog.platform) - set(ordered))


def doc_region(catalog: Catalog) -> str:
    """The generated part of docs/rebuild.md: the deploy order and each app's data and recovery capabilities."""
    result = plan(catalog)
    public = {name: entrypoints for name, entrypoints in result.placeholders.items() if name not in result.external}
    stand_ins = "、".join(
        f"`{name}`" + (f"（入口 {'、'.join(f'`{e}`' for e in entrypoints)}）" if entrypoints else "")
        for name, entrypoints in public.items()
    )
    if result.external:
        stand_ins += ("，以及" if stand_ins else "") + f"私有仓库的 {len(result.external)} 个 Worker"
    lines = [
        "<!-- 由 tools/service-catalog/rebuild_order.py --write 按绑定和 app.toml 的 [platform] 生成，不要手改。 -->",
        "",
        "Cloudflare 拒绝绑定账户里还没有的 Worker。每次正常发布前，发布配方先给缺的被绑定 Worker 发一个占位",
        (
            "（只导出绑定用到的入口、一律回 503，随后被它自己的发布覆盖，"
            "见 [发布配方](../tools/cloud-release/README.md)），"
        ),
        (
            "所以新账户上 Deploy 的发布顺序不受服务绑定限制。"
            "按绑定排出的最少占位顺序如下，Durable Object 的宿主总在使用者之前："
        ),
        "",
    ]
    if stand_ins:
        lines.append(f"1. 先发占位：{stand_ins}。")
    lines.append(f"{'2' if stand_ins else '1'}. 依次发布：" + " → ".join(f"`{name}`" for name in result.order) + "。")
    for cycle in result.cycles:
        lines.append(f"   互相绑定的 {'、'.join(f'`{name}`' for name in cycle)} 靠占位打开循环。")
    lines += [
        "",
        "各应用的数据和恢复能力（`[platform]` 声明，`//tools/service-catalog:completeness_test` 逐项核对实现）：",
        "",
        "| 应用 | 运行在 | 状态 | 备份 | 账户外副本 | 恢复演练 |",
        "| --- | --- | --- | --- | --- | --- |",
    ]
    blocks = declared_blocks(catalog)
    for app in app_order(catalog, result):
        block = blocks[app]
        lines.append(
            "| "
            + " | ".join(
                cell(text)
                for text in (
                    f"`{app}`",
                    TARGETS.get(catalog.apps[app]["target"], catalog.apps[app]["target"]),
                    state_cell(block),
                    capability(block, "backup", backup_cell),
                    capability(block, "second_copy", functools.partial(copy_cell, block=block)),
                    capability(block, "restore_drill", drill_cell),
                )
            )
            + " |"
        )
    redo = [
        (app, item)
        for app, block in sorted(blocks.items())
        for item in block.get("held_credentials", [])
        if not item["vault"]
    ]
    if redo:
        lines += ["", "换服务器或账户后由 owner 重新做的凭据（不进 vault）：", ""]
        lines += [
            f"- `{app}` 的 `{item['name']}`" + (f"：{item['note']}" if item.get("note") else "") for app, item in redo
        ]
    lines.append("")
    lines.append("私有应用的声明和发布在私有仓库。")
    return "\n".join(lines)


def replace_doc_region(original: str, body: str) -> str:
    if original.count(DOC_START + "\n") != 1 or original.count(DOC_END + "\n") != 1:
        raise CatalogError(f"Invalid service catalog field: rebuild order ({DOC} needs one {DOC_START} region)")
    before, remaining = original.split(DOC_START + "\n", 1)
    _, after = remaining.split(DOC_END + "\n", 1)
    return before + DOC_START + "\n" + body + "\n" + DOC_END + "\n" + after


def doc_file(catalog: Catalog) -> str:
    return replace_doc_region((catalog.root / DOC).read_text(), doc_region(catalog))


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--write", action="store_true", help=f"Regenerate the plan's region in {DOC}")
    mode.add_argument("--check", action="store_true", help=f"Refuse a stale region in {DOC} without writing")
    args = parser.parse_args(argv)
    try:
        loaded = load_catalog()
        result = plan(loaded)
        if args.write or args.check:
            content = doc_file(loaded)
            current = (loaded.root / DOC).read_text()
            if args.check and content != current:
                raise CatalogError(
                    f"Rebuild plan in {DOC} is stale: run python3 tools/service-catalog/rebuild_order.py --write"
                )
            if args.write and content != current:
                (REPO / DOC).write_text(content)
            print(f"Rebuild plan: {len(result.order)} Workers, {len(loaded.platform)} apps; {DOC} current.")
            return 0
    except CatalogError as error:
        print(str(error), file=sys.stderr)
        return 1
    print(
        json.dumps(
            {
                "placeholders": result.placeholders,
                "order": result.order,
                "external": result.external,
                "cycles": result.cycles,
            },
            indent=2,
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
