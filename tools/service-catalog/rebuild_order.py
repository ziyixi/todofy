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

`python3 tools/service-catalog/rebuild_order.py` prints the plan as JSON. No credentials, network calls or deployment
commands.
"""

from __future__ import annotations

import graphlib
import itertools
import json
import sys
from dataclasses import dataclass
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from catalog import Catalog, CatalogError, load_catalog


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
    ordering = {worker: {callee for callee in graph.get(worker, set()) if callee not in standing_in}
                for worker in sorted(workers)}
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


def main() -> int:
    try:
        result = plan(load_catalog())
    except CatalogError as error:
        print(str(error), file=sys.stderr)
        return 1
    print(json.dumps({"placeholders": result.placeholders, "order": result.order, "external": result.external,
                      "cycles": result.cycles}, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
