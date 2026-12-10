"""The CI workflow's per-Worker release jobs, generated from the catalog: one `<unit>-deploy` job per Worker release
unit, after the units its Workers bind.

Python 3.11+. catalog.py writes the output into `.github/workflows/ci.yml` (regions `worker-deploy-outputs`, the Changes
job's outputs, and `worker-deploys`, the jobs) and the list of Workers the reconcile compares into
`.github/workflows/personal-cloud-reconcile.yml` (regions `reconcile-matrix` and `reconcile-record-options`). A release unit's job waits for the release of every other unit whose
Worker one of its Workers binds (a service binding or a Durable Object another script hosts: rebuild_order.edges), so a
callee's new entrypoint is live before its caller deploys. A binding that closes a cycle does not order (the members
rebuild_order would deploy as placeholders on a fresh account), and Home binds every app, so it releases last in its own
hand-kept job. The jobs in HAND_KEPT are written in ci.yml outside the regions, for the reason each names.
"""

from __future__ import annotations

import graphlib
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from catalog import Catalog, CatalogError
from rebuild_order import edges, plan

# Release units whose job is not the plain Worker release: why each stays outside the generated regions.
HAND_KEPT = {
    "dashboard": "Home binds every app: it releases after all of them, and holds for a pending private release",
    "model-router": "waits for the Codex gateway's VPS release, which no binding names",
    "newsletter-console": "waits for the VPS release (its engine), which no binding names",
    "website": "a static site published by the website repository's workflow",
}
HOME = "dashboard"
WEBSITE = "website"


def units(catalog: Catalog) -> list[str]:
    """Every Worker release unit, in the order of its first Worker's position."""
    seen: dict[str, None] = {}
    for worker in catalog.workers:
        seen.setdefault(worker["release"], None)
    return list(seen)


def predecessors(catalog: Catalog) -> dict[str, list[str]]:
    """Each release unit's predecessors: the other units its Workers bind. A binding to Home does not order (Home binds
    every app and releases last), nor does a binding to a Worker rebuild_order deploys as a placeholder when it closes a
    cycle (the callee already waits for the caller)."""
    unit_of = {worker["script"]: worker["release"] for worker in catalog.workers}
    order = units(catalog)
    placeholders = set(plan(catalog).placeholders)
    graph: dict[str, set[str]] = {unit: set() for unit in order}
    held: list[tuple[str, str]] = []
    for edge in edges(catalog.configs):
        caller, callee = unit_of.get(edge.caller), unit_of.get(edge.callee)
        if caller is None or callee is None or caller == callee or callee == HOME:
            continue
        if edge.callee in placeholders:
            held.append((caller, callee))
        else:
            graph[caller].add(callee)
    for caller, callee in held:
        if not reaches(graph, callee, caller):
            graph[caller].add(callee)
    try:
        graphlib.TopologicalSorter(graph).prepare()
    except graphlib.CycleError as error:
        raise CatalogError(f"Worker release units bind each other in a cycle: {error.args[1]}") from None
    return {unit: [other for other in order if other in graph[unit]] for unit in order}


def reaches(graph: dict[str, set[str]], start: str, goal: str) -> bool:
    seen, stack = set(), [start]
    while stack:
        unit = stack.pop()
        if unit == goal:
            return True
        if unit not in seen:
            seen.add(unit)
            stack.extend(graph[unit])
    return False


def released_units(catalog: Catalog) -> list[str]:
    """The units the shared Worker release recipe publishes (worker-release.yml): all but the static website."""
    return [unit for unit in units(catalog) if unit != WEBSITE]


def reconcile_region(catalog: Catalog) -> str:
    """The reconcile's Worker list (its comparison matrix, and the Workers a record dispatch may name)."""
    return "          [" + ", ".join(released_units(catalog)) + "]"


def output_name(unit: str) -> str:
    return unit.replace("-", "_") + "_deploy"


def outputs_region(catalog: Catalog) -> str:
    """The Changes job's output for each generated unit."""
    return "\n".join(f"      {output_name(unit)}: ${{{{ steps.releases.outputs.{output_name(unit)} }}}}"
                     for unit in sorted(units(catalog)) if unit not in HAND_KEPT)


def job(unit: str, after: list[str]) -> str:
    needs = ", ".join(["changes", "gate", "worker-recipe-check", *(f"{other}-deploy" for other in after)])
    conditions = [
        "!cancelled()",
        "needs.changes.result == 'success'",
        "needs.gate.result == 'success'",
        "(needs.worker-recipe-check.result == 'success' || needs.changes.outputs.recipe_check != 'true')",
        # A predecessor that releases in this run must succeed first; one that does not release does not hold it.
        *(f"(needs.{other}-deploy.result == 'success' || needs.changes.outputs.{output_name(other)} != 'true')" for other in after),
        "github.ref == 'refs/heads/main'",
        f"needs.changes.outputs.{output_name(unit)} == 'true' }}}}",
    ]
    condition = "${{ " + "\n      && ".join(conditions)
    return f"""  {unit}-deploy:
    name: {unit} deploy
    needs: [{needs}]
    if: >-
      {condition}
    permissions:
      contents: read
      actions: read
      deployments: write
    uses: ./.github/workflows/worker-release.yml
    with:
      app: {unit}
      source_sha: ${{{{ github.sha }}}}
      artifact_run_id: ${{{{ needs.changes.outputs.artifact_run_id || github.run_id }}}}
    secrets: inherit"""


def jobs_region(catalog: Catalog) -> str:
    after = predecessors(catalog)
    return "\n\n".join(job(unit, after[unit]) for unit in units(catalog) if unit not in HAND_KEPT)
