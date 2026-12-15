"""The per-Worker release jobs, generated from the catalog: one `<unit>-deploy` job per Worker release unit, after the
units its Workers bind. The Deploy workflow releases the controlled units from desired.json (every unit but
CI_RELEASED: tools/deploy-state/README.md#desired-state); CI still releases the ones in CI_RELEASED itself.

Python 3.11+. catalog.py writes the output into `.github/workflows/ci.yml` (regions `worker-deploy-outputs`, the Changes
job's outputs, `worker-artifact-uploads`, the artifact job's upload of each Worker archive, and `worker-deploys`, the
jobs of the units CI releases), into `.github/workflows/deploy.yml` (regions `controlled-outputs`, the record job's
outputs, `controlled-deploys`, the controlled units' jobs, and `home-deploy`, Home's job) and the list of Workers the
reconcile compares
into `.github/workflows/personal-cloud-reconcile.yml` (regions `reconcile-matrix` and `reconcile-record-options`), and
Home's secrets into the Private lane's redeploy of it (`.github/workflows/private-deploy.yml`, region
`home-deploy-secrets`). A release unit's job waits for the release of every other unit whose Worker one of its Workers
binds (a service binding or a Durable Object another script hosts: rebuild_order.edges), so a callee's new entrypoint is
live before its caller deploys. A binding that closes a cycle does not order (the members rebuild_order would deploy as
placeholders on a fresh account), and Home binds every app, so it releases last in its own job (home_region). The jobs
in HAND_KEPT are written in ci.yml outside the regions, for the reason each names. A job passes the recipe only the
secrets its unit's release reads (release_secrets), never `secrets: inherit`, and says what each permission is for.

It also writes the shared release recipe's call of each unit's own action, `.github/actions/release-<unit>`, into
`.github/workflows/worker-release.yml` (regions `release-url`, the deployment's URL, and `release-steps`, one step per
unit). Each input the action declares gets the GitHub secret of the same name in upper snake case, apart from
RELEASE_INPUTS and an input `<name>-file`, which names the file `<name>.json` the recipe writes for it. The recipe
declares every secret a unit's release reads (region `release-secrets`), so a caller can name them one by one.

A unit with no action file, or one whose action starts with GENERATED_ACTION, gets the standard action
(standard_action): prepare the release workspace, write the secrets file from the owner's identity and the Worker's
secrets map, deploy and verify through worker-deploy, remove the file. Every value comes from the app's own files, so a
new app needs no action of its own; an action written by hand (no such first line) stays as it is.
"""

from __future__ import annotations

import graphlib
import json
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from catalog import Catalog, CatalogError, worker_secret_specs
from rebuild_order import edges, plan

# Release units whose job is not the plain Worker release: why each stays outside the generated regions.
HAND_KEPT = {
    "dashboard": "Home binds every app: its own job (home_region) releases after all of them and leaves Home to the "
    "private lane while its private source is pending",
    "model-router": "waits for the Codex gateway's VPS release, which no binding names",
    "newsletter-console": "waits for the VPS release (its engine), which no binding names",
    "website": "a static site published by the website repository's workflow",
}
HOME = "dashboard"
CANARY = "ui"
WEBSITE = "website"
# The units CI still releases itself (tools/deploy-state/desired.py RELEASED_BY_CI names them with the VPS workloads):
# the canary, which every Worker waits for; Fleet and Model Router, which the VPS release waits for; Newsletter console,
# which waits for it; and the static website. None of them waits for a unit the Deploy workflow releases (split), so
# a CI run on main is green only once they have; the Deploy workflow then releases the rest from green commits.
CI_RELEASED = ("ui", "fleet", "model-router", "newsletter-console", "website")


def units(catalog: Catalog) -> list[str]:
    """Every Worker release unit, in the order of its first Worker's position."""
    seen: dict[str, None] = {}
    for worker in catalog.workers:
        seen.setdefault(worker["release"], None)
    return list(seen)


def predecessors(catalog: Catalog) -> dict[str, list[str]]:
    """Each release unit's predecessors: the other units its Workers bind, plus the vanguard canary `ui` when present
    in the catalog (so a broken toolchain or release recipe fails on `ui-deploy` before rolling out to other Workers).
    A binding to Home does not order (Home binds every app and releases last), nor does a binding to a Worker
    rebuild_order deploys as a placeholder when it closes a cycle (the callee already waits for the caller)."""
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
    """The units the Deploy workflow releases: every unit CI does not release itself."""
    return [unit for unit in units(catalog) if unit not in CI_RELEASED]


def split(catalog: Catalog) -> dict[str, list[str]]:
    """predecessors, refusing a unit CI releases that waits for one the Deploy workflow releases (CI could not wait)."""
    after = predecessors(catalog)
    for unit in CI_RELEASED:
        late = [other for other in after.get(unit, []) if other not in CI_RELEASED]
        if late:
            raise CatalogError(
                f"CI releases {unit}, which waits for {', '.join(late)} that the Deploy workflow releases"
            )
    return after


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


def output_name(unit: str) -> str:
    return unit.replace("-", "_") + "_deploy"


def ci_generated(catalog: Catalog) -> list[str]:
    """The units with a generated job in CI."""
    return [unit for unit in units(catalog) if unit in CI_RELEASED and unit not in HAND_KEPT]


def outputs_region(catalog: Catalog) -> str:
    """The Changes job's output for each unit with a generated job in CI."""
    return "\n".join(
        f"      {output_name(unit)}: ${{{{ steps.releases.outputs.{output_name(unit)} }}}}"
        for unit in sorted(ci_generated(catalog))
    )


def job(catalog: Catalog, unit: str, after: list[str]) -> str:
    needs = ", ".join(["changes", "gate", "worker-recipe-check", *(f"{other}-deploy" for other in after)])
    conditions = [
        "!cancelled()",
        "needs.changes.result == 'success'",
        "needs.gate.result == 'success'",
        "(needs.worker-recipe-check.result == 'success' || needs.changes.outputs.recipe_check != 'true')",
        # A predecessor that releases in this run must succeed first; one that does not release does not hold it.
        *(
            f"(needs.{other}-deploy.result == 'success' || needs.changes.outputs.{output_name(other)} != 'true')"
            for other in after
        ),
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
{PERMISSIONS}
    uses: ./.github/workflows/worker-release.yml
    with:
      app: {unit}
      source_sha: ${{{{ github.sha }}}}
      artifact_run_id: ${{{{ needs.changes.outputs.artifact_run_id || github.run_id }}}}
{secrets_block(catalog, unit)}"""


def jobs_region(catalog: Catalog) -> str:
    after = split(catalog)
    return "\n\n".join(job(catalog, unit, after[unit]) for unit in ci_generated(catalog))


def plan_key(unit: str) -> str:
    """A controlled unit's prefix among the Deploy record job's outputs (desired.release_plan)."""
    return unit.replace("-", "_")


def controlled_outputs_region(catalog: Catalog) -> str:
    """The Deploy record job's outputs: per controlled unit whether it releases, from which commit and which run's
    Worker archive (desired.py release_plan)."""
    return "\n".join(
        f"      {plan_key(unit)}_{field}: ${{{{ steps.record.outputs.{plan_key(unit)}_{field} }}}}"
        for unit in sorted(controlled_units(catalog))
        for field in ("deploy", "source", "run")
    )


def deploy_job(catalog: Catalog, unit: str, after: list[str], *, name: str, extra: tuple[str, ...] = ()) -> str:
    """A controlled unit's Deploy job: after each controlled unit it binds that releases in this run, forward only
    from the desired commit, whose CI on main must have succeeded."""
    waits = [other for other in after if other not in CI_RELEASED]
    needs = ", ".join(["record", *(f"{other}-deploy" for other in waits)])
    key = plan_key(unit)
    conditions = [
        "!cancelled()",
        "needs.record.result == 'success'",
        *(
            f"(needs.{other}-deploy.result == 'success' || needs.record.outputs.{plan_key(other)}_deploy != 'true')"
            for other in waits
        ),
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
{secrets_block(catalog, unit)}"""


def controlled_jobs_region(catalog: Catalog) -> str:
    after = split(catalog)
    return "\n\n".join(
        deploy_job(catalog, unit, after[unit], name=f"{unit} deploy")
        for unit in controlled_units(catalog)
        if unit != HOME
    )


def home_region(catalog: Catalog) -> str:
    """Home's Deploy job: after every controlled unit it binds (each that releases in this run must succeed first),
    and only once its source's private commit is released (the private lane releases Home before then)."""
    return deploy_job(
        catalog,
        HOME,
        split(catalog)[HOME],
        name="Dashboard deploy",
        extra=("needs.record.outputs.dashboard_private_pending == 'false'",),
    )


def release_table_region(catalog: Catalog) -> str:
    """docs/ci-cd.md's table of the Worker release units: each one's CI job, the units it waits for and its action."""
    after = predecessors(catalog)
    standard = set(standard_units(catalog))
    rows = ["| Release unit | Job | Waits for | Release action |", "| --- | --- | --- | --- |"]
    for unit in units(catalog):
        workflow = "CI" if unit in CI_RELEASED else "Deploy"
        if unit == HOME:
            job = f"Deploy `{unit}-deploy`, generated; left to the private lane while its private source is pending"
        elif unit in HAND_KEPT:
            job = f"{workflow}, hand-written: {HAND_KEPT[unit]}"
        else:
            job = f"{workflow} `{unit}-deploy`, generated"
        waits = ", ".join(f"`{other}`" for other in after[unit]) or "—"
        if unit == WEBSITE:
            action = "— (its own workflow)"
        elif unit in standard:
            action = "standard, generated"
        else:
            action = f"[`release-{unit}`](../{action_path(unit)})"
        rows.append(f"| `{unit}` | {job} | {waits} | {action} |")
    return "\n".join(rows)


# What a release job's token may do, each with what the recipe (worker-release.yml) uses it for.
PERMISSIONS = """      contents: read # check out the released source
      actions: read # download the Worker archive CI built
      deployments: write # the production environment records the release"""
# The secrets the recipe reads outside the units' own actions: the deploy token (preflight, placeholders, the record),
# and for Home only the key that checks out the private source its registration is generated from.
RECIPE_SECRETS = ("CF_DEPLOY_TOKEN",)
HOME_SECRETS = ("TODOFY_PRIVATE_SSH_KEY",)
SECRET = re.compile(r"\$\{\{ secrets\.([A-Z][A-Z0-9_]*) \}\}")


def release_secrets(catalog: Catalog, unit: str) -> list[str]:
    """The GitHub secrets a unit's release reads: the recipe's own, and the one behind each input of its action."""
    inputs, _ = release_action(catalog.root, unit, action_text(catalog, unit))
    names = {*RECIPE_SECRETS, *(HOME_SECRETS if unit == HOME else ())}
    for name in inputs:
        names.update(SECRET.findall(release_input(name)))
    return sorted(names)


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


# The inputs of a unit's release action that no GitHub secret of the same name holds.
RELEASE_INPUTS = {
    "required": "${{ steps.preflight.outputs.required }}",
    "cf-api-token": "${{ secrets.CF_DEPLOY_TOKEN }}",
}
INPUT = re.compile(r"[a-z][a-z0-9-]*")


def action_path(unit: str) -> str:
    return f".github/actions/release-{unit}/action.yml"


def release_action(root: Path, unit: str, text: str | None = None) -> tuple[list[str], bool]:
    """The inputs a unit's release action declares, in order, and whether it outputs the deployment's URL (from `text`,
    the action as catalog.py writes it, or else the file)."""
    if text is None:
        path = root / action_path(unit)
        if not path.is_file():
            raise CatalogError(f"release unit {unit} has no action {action_path(unit)}")
        text = path.read_text()
    sections = dict(re.findall(r"^([a-z]+):\n((?:(?: .*)?\n)*)", text, re.MULTILINE))
    inputs = re.findall(r"^  ([^ \n][^:\n]*):$", sections.get("inputs", ""), re.MULTILINE)
    if "required" not in inputs or any(not INPUT.fullmatch(name) for name in inputs):
        raise CatalogError(f"release-{unit} inputs: lowercase names, one of them `required`")
    outputs = re.findall(r"^  ([^ \n][^:\n]*):$", sections.get("outputs", ""), re.MULTILINE)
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
        inputs, _ = release_action(catalog.root, unit, action_text(catalog, unit))
        lines = [
            f"      - name: Release {unit}",
            f"        id: {step_id(unit)}",
            f"        if: inputs.app == '{unit}' && steps.preflight.outputs.required == 'true'",
            f"        uses: ./.github/actions/release-{unit}",
            "        with:",
            *(
                f"          {name}: {release_input(name)}"
                for name in ["required", *(i for i in inputs if i != "required")]
            ),
        ]
        steps.append("\n".join(lines))
    return "\n".join(steps)


def release_url_region(catalog: Catalog) -> str:
    """The release environment's URL: the one unit release step that ran and outputs it."""
    urls = [
        f"steps.{step_id(unit)}.outputs.url"
        for unit in released_units(catalog)
        if release_action(catalog.root, unit, action_text(catalog, unit))[1]
    ]
    return "      url: ${{ " + " || ".join(urls) + " }}"


# The first line of an action catalog.py writes. Remove it to keep the action by hand from then on.
GENERATED_ACTION = "# Generated by tools/service-catalog/catalog.py (ci_jobs.standard_action) from the app's own files."


def standard_units(catalog: Catalog) -> list[str]:
    """The released units whose action catalog.py writes: no action file yet, or one it wrote."""
    result = []
    for unit in released_units(catalog):
        path = catalog.root / action_path(unit)
        if not path.is_file() or path.read_text().startswith(GENERATED_ACTION + "\n"):
            result.append(unit)
    return result


def action_text(catalog: Catalog, unit: str) -> str | None:
    """The unit's action as catalog.py writes it, or None for an action kept by hand."""
    return standard_action(catalog, unit) if unit in standard_units(catalog) else None


def standard_action(catalog: Catalog, unit: str) -> str:
    """The standard release action of a unit with one Worker at `<app>/wrangler.toml`, `worker/` and
    `deploy/deploy-vars.mjs`, whose owner is Home's (ACCESS_OWNER from Home's identity secrets) and whose Access
    application, if any, gates the whole host. The release checks that Access answers once the Worker records the
    application's AUD (ACCESS_AUDIENCE in its wrangler.toml): before "Infra apply" creates the application there is
    nothing to answer, and the Worker refuses every owner request. worker-deploy's literal inputs come from the app's
    files, as .github/scripts/test_composite_actions.py checks for every action that calls it."""

    def refuse(reason: str) -> CatalogError:
        return CatalogError(
            f"release unit {unit}: {reason}, so it needs its own {action_path(unit)} (no first line GENERATED_ACTION)"
        )

    workers = [worker for worker in catalog.workers if worker["release"] == unit]
    if len(workers) != 1 or workers[0]["app"] != unit or workers[0]["config"] != f"{unit}/wrangler.toml":
        raise refuse("the standard action releases one Worker whose config is <app>/wrangler.toml")
    script, app = workers[0]["script"], catalog.root / unit
    if not (app / "worker").is_dir() or not (app / "deploy/deploy-vars.mjs").is_file():
        raise refuse("the standard action runs worker/ and deploy/deploy-vars.mjs")
    spec = worker_secret_specs(catalog.root)[script]
    if "ACCESS_OWNER" not in spec["required"]:
        raise refuse("the standard action passes the owner's identity, and the Worker declares no ACCESS_OWNER")
    prefix = script.upper().replace("-", "_")
    secrets_map = spec["github_secret"].lower().replace("_", "-")
    environment = {
        f"{prefix}_ACCESS_OWNER": "dashboard-access-owner",
        f"{prefix}_ACCESS_OWNER_ALIASES": "dashboard-access-owner-aliases",
        spec["github_secret"]: secrets_map,
    }
    rules = [rule for rule in catalog.access if rule["kind"] == "owner" and rule["worker"] == script]
    if any(rule["paths"] != [""] for rule in rules):
        raise refuse("the standard action checks a whole-host Access application only")
    packages = []
    for directory in ("worker", "web"):
        manifest = app / directory / "package.json"
        if manifest.is_file():
            packages.append(json.loads(manifest.read_text())["name"] + "...")
    config = catalog.configs[script]
    access = bool(rules) and "ACCESS_AUDIENCE" in config.get("vars", {})
    flag = {True: "'true'", False: "'false'"}
    inputs = sorted({"cf-api-token", "required", *environment.values()})
    lines = [
        GENERATED_ACTION,
        f"name: release-{unit}",
        f'description: "release-{unit}; called by the repository workflow."',
        "inputs:",
        *(
            line
            for name in inputs
            for line in (
                f"  {name}:",
                f'    description: "{name.replace("-", " ")}"',
                "    required: false",
                "    default: ''",
            )
        ),
        "outputs:",
        "  url:",
        '    description: "url"',
        "    value: ${{ steps.config.outputs.url }}",
        "runs:",
        "  using: composite",
        "  steps:",
        "    - name: Prepare the release workspace",
        "      id: config",
        "      if: inputs.required == 'true'",
        "      uses: ./.github/actions/worker-prepare",
        "      with:",
        f"        app: {unit}",
        f"        filters: '{' '.join(packages)}'",
        "    - name: Write the Worker secrets file",
        "      if: inputs.required == 'true'",
        f"      working-directory: .release-source/{unit}/worker",
        "      env:",
        *(f"        {name}: ${{{{ inputs.{source} }}}}" for name, source in environment.items()),
        "      shell: bash -e {0}",
        f'      run: node ../deploy/deploy-vars.mjs secrets "$RUNNER_TEMP/{script}-secrets.json"',
        "    - name: Deploy and verify the Worker",
        "      if: inputs.required == 'true'",
        "      uses: ./.github/actions/worker-deploy",
        "      with:",
        f"        app: {unit}",
        f"        worker: {script}",
        "        worker-directory: worker",
        "        tools-directory: deploy",
        f"        bundle-size: {flag[(app / 'deploy/bundle-size.mjs').is_file()]}",
        f"        d1: {flag[bool(config.get('d1_databases'))]}",
        f"        assets: {flag['assets' in config]}",
        "        production: 'true'",
        f"        access-paths: {'/' if access else chr(39) * 2}",
        "        cf-api-token: ${{ inputs.cf-api-token }}",
        "        host: ${{ steps.config.outputs.host }}",
        "        access-issuer: ${{ steps.config.outputs.access_issuer }}",
        "    - name: Remove the secrets file",
        "      if: always() && inputs.required == 'true'",
        f"      working-directory: .release-source/{unit}",
        "      shell: bash -e {0}",
        f'      run: rm -f "$RUNNER_TEMP/{script}-secrets.json"',
    ]
    return "\n".join(lines) + "\n"


def action_files(catalog: Catalog) -> dict[str, str]:
    """The standard actions catalog.py writes."""
    return {action_path(unit): standard_action(catalog, unit) for unit in standard_units(catalog)}
