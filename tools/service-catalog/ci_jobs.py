"""The CI workflow's per-Worker release jobs, generated from the catalog: one `<unit>-deploy` job per Worker release
unit, after the units its Workers bind.

Python 3.11+. catalog.py writes the output into `.github/workflows/ci.yml` (regions `worker-deploy-outputs`, the Changes
job's outputs, and `worker-deploys`, the jobs) and the list of Workers the reconcile compares into
`.github/workflows/personal-cloud-reconcile.yml` (regions `reconcile-matrix` and `reconcile-record-options`). A release unit's job waits for the release of every other unit whose
Worker one of its Workers binds (a service binding or a Durable Object another script hosts: rebuild_order.edges), so a
callee's new entrypoint is live before its caller deploys. A binding that closes a cycle does not order (the members
rebuild_order would deploy as placeholders on a fresh account), and Home binds every app, so it releases last in its own
hand-kept job. The jobs in HAND_KEPT are written in ci.yml outside the regions, for the reason each names.

It also writes the shared release recipe's call of each unit's own action, `.github/actions/release-<unit>`, into
`.github/workflows/worker-release.yml` (regions `release-url`, the deployment's URL, and `release-steps`, one step per
unit). Each input the action declares gets the GitHub secret of the same name in upper snake case, apart from
RELEASE_INPUTS and an input `<name>-file`, which names the file `<name>.json` the recipe writes for it.
"""

from __future__ import annotations

import graphlib
import re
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


# The inputs of a unit's release action that no GitHub secret of the same name holds.
RELEASE_INPUTS = {
    "required": "${{ steps.preflight.outputs.required }}",
    "cf-api-token": "${{ secrets.CF_DEPLOY_TOKEN }}",
}
INPUT = re.compile(r"[a-z][a-z0-9-]*")


def release_action(root: Path, unit: str) -> tuple[list[str], bool]:
    """The inputs a unit's release action declares, in order, and whether it outputs the deployment's URL."""
    path = root / f".github/actions/release-{unit}/action.yml"
    if not path.is_file():
        raise CatalogError(f"release unit {unit} has no action {path.relative_to(root)}")
    sections = dict(re.findall(r"^([a-z]+):\n((?:(?: .*)?\n)*)", path.read_text(), re.M))
    inputs = re.findall(r"^  ([^ \n][^:\n]*):$", sections.get("inputs", ""), re.M)
    if "required" not in inputs or any(not INPUT.fullmatch(name) for name in inputs):
        raise CatalogError(f"release-{unit} inputs: lowercase names, one of them `required`")
    outputs = re.findall(r"^  ([^ \n][^:\n]*):$", sections.get("outputs", ""), re.M)
    return inputs, "url" in outputs


def release_input(name: str) -> str:
    if name in RELEASE_INPUTS:
        return RELEASE_INPUTS[name]
    if name.endswith("-file"):
        return f"${{{{ runner.temp }}}}/{name.removesuffix('-file')}.json"
    return f"${{{{ secrets.{name.upper().replace('-', '_')} }}}}"


def step_id(unit: str) -> str:
    return unit.replace("-", "_")


def release_steps_region(catalog: Catalog) -> str:
    """worker-release.yml's step that runs one unit's own release action, for every unit the recipe publishes."""
    steps = []
    for unit in released_units(catalog):
        inputs, _ = release_action(catalog.root, unit)
        lines = [
            f"      - name: Release {unit}",
            f"        id: {step_id(unit)}",
            f"        if: inputs.app == '{unit}' && steps.preflight.outputs.required == 'true'",
            f"        uses: ./.github/actions/release-{unit}",
            "        with:",
            *(f"          {name}: {release_input(name)}" for name in ["required", *(i for i in inputs if i != "required")]),
        ]
        steps.append("\n".join(lines))
    return "\n".join(steps)


def release_url_region(catalog: Catalog) -> str:
    """The release environment's URL: the one unit release step that ran and outputs it."""
    urls = [f"steps.{step_id(unit)}.outputs.url" for unit in released_units(catalog)
            if release_action(catalog.root, unit)[1]]
    return "      url: ${{ " + " || ".join(urls) + " }}"
