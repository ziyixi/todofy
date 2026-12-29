"""The jobs that build, publish and release the VPS services, generated from the catalog like the Workers' (ci_jobs.py).

Every app with `target = "vps"` has an image: CI builds it in the artifact job, tests it and publishes it from main (the
`<app>-image` job, `.github/workflows/ci.yml`, regions `vps-image-outputs` and `vps-images`). An app with a
`[deployment]` also has its Deploy job here (`<app>-deploy`, `.github/workflows/deploy.yml`, regions `vps-outputs` and
`vps-deploys`), after the releases its `after` names. The apps in HAND_KEPT have theirs outside the regions.
The list of apps a dispatch of CI can release (region `dispatch-options`) names these services and every Worker unit.
"""

from __future__ import annotations

import math
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from catalog import Catalog, CatalogError
from ci_jobs import plan_key, units

# Services whose Deploy job is written by hand: why.
HAND_KEPT = {
    "platform": "its release is several workloads whose manifests are written by hand, which no [deployment] describes",
}
# How long a release may take beside the time the old process has to finish and the new one to start: publishing it, a
# restore, and Flux's own tries.
RELEASE_MINUTES = 25
SHORTEST_MINUTES = 40


def services(catalog: Catalog) -> list[str]:
    return sorted(app for app, data in catalog.apps.items() if data["target"] == "vps")


def deployed(catalog: Catalog) -> list[str]:
    """The services whose Deploy job is generated."""
    found = [app for app in services(catalog) if catalog.apps[app].get("deployment") is not None]
    missing = set(services(catalog)) - set(found) - set(HAND_KEPT)
    if missing or set(found) & set(HAND_KEPT):
        raise CatalogError(f"{', '.join(sorted(missing or found))}: a VPS service needs a [deployment] or a reason")
    return found


def _outputs(catalog: Catalog, step: str, fields: tuple[str, ...]) -> str:
    return "\n".join(
        f"      {plan_key(app)}_{field}: ${{{{ steps.{step}.outputs.{plan_key(app)}_{field} }}}}"
        for app in services(catalog)
        for field in fields
    )


def image_outputs_region(catalog: Catalog) -> str:
    """CI's Changes outputs: whether each service's image is published (releases.py)."""
    return _outputs(catalog, "releases", ("deploy",))


def dispatch_options_region(catalog: Catalog) -> str:
    """What a dispatch of CI can release: every unit, or the two shortcuts (releases.py select)."""
    return "          [" + ", ".join(["both", "all", *units(catalog), *services(catalog)]) + "]"


def outputs_region(catalog: Catalog) -> str:
    """The Deploy record job's outputs: whether each service releases, from which commit and with which image
    (desired.py release_plan)."""
    return _outputs(catalog, "record", ("deploy", "source", "image"))


def _checkout(catalog: Catalog) -> str:
    """The pinned checkout action, as CI's first job names it: an upgrade changes them all."""
    found = re.search(r"uses: (actions/checkout@\S+ # \S+)", (catalog.root / ".github/workflows/ci.yml").read_text())
    if found is None:
        raise CatalogError("ci.yml pins no checkout action")
    return found[1]


def _image_output(catalog: Catalog, app: str) -> str:
    """The pushed address, for the services whose address a later job of ci.yml reads. Deploy reads desired.json."""
    if f"needs.{app}-image.outputs.image" not in (catalog.root / ".github/workflows/ci.yml").read_text():
        return ""
    return """
    outputs:
      image: ${{ steps.publish.outputs.image }}"""


def _image_job(catalog: Catalog, app: str) -> str:
    return f"""  {app}-image:
    name: {app} image
    needs: [changes, gate]
    if: >-
      ${{{{ !cancelled()
      && needs.changes.result == 'success'
      && needs.gate.result == 'success'
      && github.ref == 'refs/heads/main'
      && needs.changes.outputs.{plan_key(app)}_deploy == 'true' }}}}
    runs-on: ubuntu-24.04
    timeout-minutes: 15
    permissions:
      contents: read
      actions: read # downloads the checked image artifact
      packages: write # publishes the image to GHCR
      attestations: write # publish-image records the pushed digest's provenance attestation
      id-token: write # the attestation is signed with this job's OIDC token
    environment: production
    concurrency:
      group: {app}-image-production
      cancel-in-progress: false{_image_output(catalog, app)}
    steps:
      - uses: {_checkout(catalog)}
        with:
          persist-credentials: false
      - name: Publish the tested {app} image
        id: publish
        uses: ./.github/actions/publish-image
        with:
          service: {app}
          artifact-run-id: ${{{{ needs.changes.outputs.image_artifact_run_id || github.run_id }}}}"""


def images_region(catalog: Catalog) -> str:
    return "\n\n".join(_image_job(catalog, app) for app in services(catalog))


def _deploy_job(catalog: Catalog, app: str) -> str:
    declared, key = catalog.apps[app]["deployment"], plan_key(app)
    after = declared.get("after", [])
    if not set(after) <= {*units(catalog), *services(catalog)} - {app}:
        raise CatalogError(f"{app}.deployment.after names no release")
    needs = ", ".join(["record", *(f"{other}-deploy" for other in after)])
    conditions = [
        "!cancelled()",
        "needs.record.result == 'success'",
        "github.ref == 'refs/heads/main'",
        f"needs.record.outputs.{key}_deploy == 'true'",
        *(
            f"(needs.{other}-deploy.result == 'success' || needs.record.outputs.{plan_key(other)}_deploy == 'false')"
            for other in after
        ),
    ]
    condition = "${{ " + "\n      && ".join(conditions) + " }}"
    waits = math.ceil((declared["stop_seconds"] + declared.get("start_seconds", 0)) / 60)
    minutes = max(SHORTEST_MINUTES, RELEASE_MINUTES + waits)
    return f"""  {app}-deploy:
    name: {app} deploy
    needs: [{needs}]
    if: >-
      {condition}
    runs-on: ubuntu-24.04
    timeout-minutes: {minutes}
    environment: production
    permissions:
      contents: read # the release tools and the released commit's manifests
      actions: read # main's CI run at the released commit
      packages: write # pushes the release artifact beside the platform image
      id-token: write # signs the artifact's provenance, which Flux checks
      attestations: write # records that provenance on GitHub
      deployments: write # reads the newest verified release and records this one
    concurrency:
      group: {app}-production
      cancel-in-progress: false
    steps:
      - uses: {_checkout(catalog)}
        with:
          persist-credentials: false
      - name: Release {app}
        uses: ./.github/actions/deploy-flux
        with:
          unit: {app}
          source-sha: ${{{{ needs.record.outputs.{key}_source }}}}
          image: ${{{{ needs.record.outputs.{key}_image }}}}
          platform-access-client-id: ${{{{ secrets.PLATFORM_ACCESS_CLIENT_ID }}}}
          platform-access-client-secret: ${{{{ secrets.PLATFORM_ACCESS_CLIENT_SECRET }}}}"""


def deploys_region(catalog: Catalog) -> str:
    return "\n\n".join(_deploy_job(catalog, app) for app in deployed(catalog))
