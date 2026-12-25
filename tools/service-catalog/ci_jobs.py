"""The per-Worker release jobs, generated from the catalog: one `<unit>-deploy` job per Worker release unit, after the
units its Workers bind. The Deploy workflow releases every unit from desired.json (tools/deploy-state/README.md#desired-
state); CI only checks and builds what the releases download.

Python 3.11+. catalog.py writes the output into `.github/workflows/ci.yml` (region `worker-artifact-uploads`, the
artifact job's upload of each Worker archive), into `.github/workflows/deploy.yml` (regions `controlled-outputs`, the
record job's outputs, `controlled-deploys`, the units' jobs and the one that follows a release that waits, and
`home-deploy`, Home's job) and the list of Workers the
reconcile compares into `.github/workflows/personal-cloud-reconcile.yml` (regions `reconcile-matrix` and
`reconcile-record-options`), and Home's secrets into the Private lane's redeploy of it
(`.github/workflows/private-deploy.yml`, region `home-deploy-secrets`). A release unit's job waits for the release of
every other unit whose Worker one of its Workers binds (a service binding or a Durable Object another script hosts:
rebuild_order.edges), so a callee's new entrypoint is live before its caller deploys, and for the VPS releases of
VPS_WAITS, which no binding names. A binding that closes a cycle does not order (the members rebuild_order would deploy
as placeholders on a fresh account), and Home binds every app, so it releases last in its own job (home_region). The
jobs in HAND_KEPT are written in deploy.yml outside the regions, for the reason each names. A job passes the recipe only
the secrets its unit's release reads (release_secrets), never `secrets: inherit`, and says what each permission is for.

The recipe itself is one release for every application (tools/cloud-release/release.py, which reads what differs from
the application's own files). Of it, only the secrets are generated: the ones it declares, every one a unit's release
reads, so that a caller can name them one by one (region `release-secrets`), and the same ones handed to the step that
writes the Workers' secrets files (region `release-secret-env`). Both come from the applications' deploy wrappers
(release_unit.secret_inputs).
"""

from __future__ import annotations

import graphlib
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "cloud-release"))
sys.path.insert(0, str(Path(__file__).resolve().parent))
import release_unit
from catalog import Catalog, CatalogError
from rebuild_order import edges, plan

# Release units whose job is not the plain Worker release: why each stays outside the generated regions.
HAND_KEPT = {
    "dashboard": "Home binds every app: its own job (home_region) releases after all of them and leaves Home to the "
    "private lane while its private source is pending",
    "website": "a static site published by the website repository's workflow",
}
HOME = "dashboard"
CANARY = "ui"
WEBSITE = "website"
# The VPS releases (deploy.yml's `<unit>-deploy` jobs, vps_jobs.py) a Worker unit waits for, which no binding names:
# Model Router calls the Codex gateway's new version, and Newsletter console reads its engine's.
VPS_WAITS = {"model-router": ("codex-gateway",), "newsletter-console": ("newsletter",)}


def units(catalog: Catalog) -> list[str]:
    """Every Worker release unit, in the order of its first Worker's position."""
    seen: dict[str, None] = {}
    for worker in catalog.workers:
        seen.setdefault(worker["app"], None)
    return list(seen)


def predecessors(catalog: Catalog) -> dict[str, list[str]]:
    """Each release unit's predecessors: the other units its Workers bind, plus the vanguard canary `ui` when present
    in the catalog (so a broken toolchain or release recipe fails on `ui-deploy` before rolling out to other Workers).
    A binding to Home does not order (Home binds every app and releases last), nor does a binding to a Worker
    rebuild_order deploys as a placeholder when it closes a cycle (the callee already waits for the caller)."""
    unit_of = {worker["script"]: worker["app"] for worker in catalog.workers}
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
    if CANARY in graph:
        for unit in order:
            if unit != CANARY:
                graph[unit].add(CANARY)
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


def controlled_units(catalog: Catalog) -> list[str]:
    """The units the Deploy workflow releases: every unit."""
    return units(catalog)


def waits(catalog: Catalog) -> dict[str, list[str]]:
    """Each unit's Deploy predecessors: the units it binds (predecessors) and the VPS releases of VPS_WAITS."""
    return {unit: [*after, *VPS_WAITS.get(unit, ())] for unit, after in predecessors(catalog).items()}


def released_units(catalog: Catalog) -> list[str]:
    """The units the shared Worker release recipe publishes (worker-release.yml): all but the static website."""
    return [unit for unit in units(catalog) if unit != WEBSITE]


# The pinned upload action of the Worker archives (the private lane's Home archive uses the same one).
UPLOAD_ARTIFACT = "actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2"


def artifact_uploads_region(catalog: Catalog) -> str:
    """The artifact job's upload of each Worker archive: one job builds every selected Worker (the matrix entry's
    `apps`, releases.artifact_matrix), and an action uploads one artifact, so each Worker has its own step."""
    steps = []
    for unit in sorted(released_units(catalog)):
        steps.append(
            "\n".join(
                [
                    f"      - uses: {UPLOAD_ARTIFACT}",
                    f"        if: matrix.kind == 'worker' && contains(matrix.apps, '{unit}')",
                    "        with:",
                    f"          name: worker-{unit}-${{{{ needs.changes.outputs.tree }}}}",
                    f"          path: ${{{{ runner.temp }}}}/worker-artifacts/{unit}",
                    "          if-no-files-found: error",
                    "          retention-days: 7",
                ]
            )
        )
    return "\n".join(steps)


def reconcile_region(catalog: Catalog) -> str:
    """The reconcile's Worker list (its comparison matrix, and the Workers a record dispatch may name)."""
    return "          [" + ", ".join(released_units(catalog)) + "]"


def plan_key(unit: str) -> str:
    """A controlled unit's prefix among the Deploy record job's outputs (desired.release_plan)."""
    return unit.replace("-", "_")


def controlled_outputs_region(catalog: Catalog) -> str:
    """The Deploy record job's outputs: per unit whether it releases, from which commit and which run's Worker archive
    (desired.py release_plan)."""
    return "\n".join(
        f"      {plan_key(unit)}_{field}: ${{{{ steps.record.outputs.{plan_key(unit)}_{field} }}}}"
        for unit in sorted(controlled_units(catalog))
        for field in ("deploy", "source", "run")
    )


def passes(other: str) -> str:
    """When a unit goes on past one it waits for: that one released in this run, does not release, or is a Worker
    without a verified release so far (desired.py `unreleased`), whose placeholder stands in for it. A Worker's release
    that waits out a busy time (`busy_until`) ends well without having released: the unit follows it later."""
    key = f"needs.record.outputs.{plan_key(other)}_deploy"
    released = f"needs.{other}-deploy.result == 'success' || {key} == 'false'"
    if any(other in waited for waited in VPS_WAITS.values()):
        return f"({released})"
    first = f"contains(needs.record.outputs.unreleased, '|{other}|')"
    return f"({released} || {first}) && needs.{other}-deploy.outputs.busy_until == ''"


def deploy_job(catalog: Catalog, unit: str, after: list[str], *, name: str, extra: tuple[str, ...] = ()) -> str:
    """A unit's Deploy job: after each unit it waits for that releases in this run (one whose failed release waits for
    a retry holds it too: the record answers `failed`, not `false`; an application's failed first release does not:
    passes), forward only from the desired commit, whose CI on main must have succeeded."""
    # The canary waits for infra/ to be applied, and every other Worker waits for the canary. A failed apply holds none
    # of them: only the one that needs what it did not create fails.
    needs = ", ".join(
        ["record", *(["infra-deploy"] if unit == CANARY else []), *(f"{other}-deploy" for other in after)]
    )
    key = plan_key(unit)
    conditions = [
        "!cancelled()",
        "needs.record.result == 'success'",
        *(passes(other) for other in after),
        "github.ref == 'refs/heads/main'",
        f"needs.record.outputs.{key}_deploy == 'true'",
        *extra,
    ]
    condition = "${{ " + "\n      && ".join(conditions) + " }}"
    return f"""  {unit}-deploy:
    name: {name}
    needs: [{needs}]
    if: >-
      {condition}
    permissions:
{PERMISSIONS}
    uses: ./.github/workflows/worker-release.yml
    with:
      app: {unit}
      source_sha: ${{{{ needs.record.outputs.{key}_source }}}}
      artifact_run_id: ${{{{ needs.record.outputs.{key}_run }}}}
      forward_only: true
      require_ci_success: true
      through_busy_times: ${{{{ inputs.through_busy_times == true }}}}
{secrets_block(catalog, unit)}"""


def controlled_jobs_region(catalog: Catalog) -> str:
    after = waits(catalog)
    generated = [unit for unit in controlled_units(catalog) if unit not in HAND_KEPT]
    releases = (deploy_job(catalog, unit, after[unit], name=f"{unit} deploy") for unit in generated)
    return "\n\n".join([*releases, resume_job(generated)])


def resume_job(units: list[str]) -> str:
    """The job that has Deploy start again once the first release that waits may go on. A release waits where
    config/deploy.toml gives its unit busy times (tools/cloud-release/busy_times.py), which any of `units` may get."""
    return f"""  # A release that fell into a busy time of its unit (config/deploy.toml) changed nothing and waits. A
  # run of deploy-resume.yml waits for it, outside this workflow's queue, so that nothing else does.
  resume:
    name: Go on once the waiting releases may
    needs: [{", ".join(f"{unit}-deploy" for unit in units)}]
    if: ${{{{ !cancelled() && github.ref == 'refs/heads/main' && join(needs.*.outputs.busy_until, '') != '' }}}}
    runs-on: ubuntu-24.04
    timeout-minutes: 5
    permissions:
      actions: write # starts deploy-resume.yml
    steps:
      - name: Have Deploy start again at the first of their times
        env:
          BUSY_UNTIL: ${{{{ join(needs.*.outputs.busy_until, ' ') }}}}
          GH_TOKEN: ${{{{ github.token }}}}
        run: |
          at=$(for time in $BUSY_UNTIL; do echo "$time"; done | sort | head -n 1)
          workflow="repos/$GITHUB_REPOSITORY/actions/workflows/deploy-resume.yml"
          for wait in 5 20 0; do
            gh api -X POST "$workflow/dispatches" -f ref=main -f "inputs[at]=$at" && exit 0
            sleep "$wait"
          done
          exit 1"""


def home_region(catalog: Catalog) -> str:
    """Home's Deploy job: after every controlled unit it binds (each that releases in this run must succeed first),
    and only once its source's private commit is released (the private lane releases Home before then)."""
    return deploy_job(
        catalog,
        HOME,
        waits(catalog)[HOME],
        name="Dashboard deploy",
        extra=("needs.record.outputs.dashboard_private_pending == 'false'",),
    )


def release_table_region(catalog: Catalog) -> str:
    """docs/ci-cd.md's table of the Worker release units: each one's Deploy job and the units it waits for."""
    after = waits(catalog)
    rows = ["| Release unit | Deploy job | Waits for |", "| --- | --- | --- |"]
    for unit in units(catalog):
        if unit == HOME:
            job = f"`{unit}-deploy`, generated; left to the private lane while its private source is pending"
        elif unit in HAND_KEPT:
            job = f"hand-written: {HAND_KEPT[unit]}"
        else:
            job = f"`{unit}-deploy`, generated"
        waited = ", ".join(f"`{other}`" for other in after[unit]) or "—"
        rows.append(f"| `{unit}` | {job} | {waited} |")
    return "\n".join(rows)


# What a release job's token may do, each with what the recipe (worker-release.yml) uses it for.
PERMISSIONS = """      contents: read # check out the released source
      actions: read # download the Worker archive CI built
      deployments: write # the production environment records the release"""
# The secrets the recipe reads for more than the Workers' secrets files: the deploy token, and for Home only the key
# that checks out the private source its registration is generated from.
RECIPE_SECRETS = ("CF_DEPLOY_TOKEN",)
HOME_SECRETS = ("TODOFY_PRIVATE_SSH_KEY",)


def worker_secrets(catalog: Catalog, unit: str) -> list[str]:
    """The GitHub secrets the unit's deploy wrappers build its Workers' secrets files from."""
    try:
        return release_unit.github_secrets(catalog.root, unit)
    except release_unit.UnitError as error:
        raise CatalogError(str(error)) from None


def release_secrets(catalog: Catalog, unit: str) -> list[str]:
    """Every GitHub secret a unit's release reads."""
    return sorted({*RECIPE_SECRETS, *(HOME_SECRETS if unit == HOME else ()), *worker_secrets(catalog, unit)})


def secrets_block(catalog: Catalog, unit: str) -> str:
    """A release job's `secrets:`: only the ones its unit's release reads."""
    return "\n".join(
        ["    secrets:", *(f"      {name}: ${{{{ secrets.{name} }}}}" for name in release_secrets(catalog, unit))]
    )


def recipe_secrets_region(catalog: Catalog) -> str:
    """worker-release.yml's declared secrets: every one a unit's release reads, none required (a caller passes its
    unit's; a release whose secret is missing fails in its own deploy-vars check)."""
    names = sorted({name for unit in released_units(catalog) for name in release_secrets(catalog, unit)})
    return "\n".join(["    secrets:", *(f"      {name}:\n        required: false" for name in names)])


def recipe_secret_env_region(catalog: Catalog) -> str:
    """The environment of worker-release.yml's step that writes the secrets files: every secret a wrapper reads, by its
    own name. A caller passes only its unit's, so the others are empty, and each wrapper gets only those it names."""
    names = sorted({name for unit in released_units(catalog) for name in worker_secrets(catalog, unit)})
    return "\n".join(f"          {name}: ${{{{ secrets.{name} }}}}" for name in names)
