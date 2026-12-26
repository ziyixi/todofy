"""The image and deploy jobs of the VPS services (tools/service-catalog/vps_jobs.py)."""

import dataclasses
import unittest
from pathlib import Path

import vps_jobs
import yaml
from catalog import Catalog, CatalogError, load_catalog

ROOT = Path(__file__).absolute().parents[3]


def with_service(**deployment: object) -> Catalog:
    """The repository's catalog and one new app that says no more than that it runs on the VPS."""
    loaded = load_catalog(ROOT)
    ledger = {"id": "ledger", "target": "vps", **({"deployment": deployment} if deployment else {})}
    return dataclasses.replace(loaded, apps={**loaded.apps, "ledger": ledger})


def jobs(region: str) -> dict:
    return yaml.safe_load(region)


class VpsJobsTests(unittest.TestCase):
    def test_every_service_has_an_image_job_and_a_deploy_job(self) -> None:
        loaded = load_catalog(ROOT)
        ci, deploy = (
            yaml.safe_load((ROOT / ".github/workflows" / name).read_text())["jobs"] for name in ("ci.yml", "deploy.yml")
        )
        self.assertLessEqual(set(vps_jobs.HAND_KEPT), set(vps_jobs.services(loaded)))
        for app in vps_jobs.services(loaded):
            with self.subTest(app=app):
                self.assertEqual(ci[f"{app}-image"]["steps"][-1]["with"]["service"], app)
                self.assertEqual(deploy[f"{app}-deploy"]["steps"][-1]["with"]["unit"], app)

    def test_a_dispatch_can_name_every_app_that_has_a_release(self) -> None:
        # PyYAML reads the key `on` as true.
        ci, deploy = (
            yaml.safe_load((ROOT / ".github/workflows" / name).read_text()) for name in ("ci.yml", "deploy.yml")
        )
        shortcuts, apps = ["both", "all"], {path.parent.name for path in ROOT.glob("*/app.toml")}
        options = ci[True]["workflow_dispatch"]["inputs"]["app"]["options"]
        self.assertEqual(sorted(options), sorted([*shortcuts, *apps]))
        self.assertLessEqual({f"{app}-deploy" for app in apps}, set(deploy["jobs"]))

    def test_an_image_job_gives_its_address_only_to_a_job_that_reads_it(self) -> None:
        text = (ROOT / ".github/workflows/ci.yml").read_text()
        for app in vps_jobs.services(load_catalog(ROOT)):
            with self.subTest(app=app):
                self.assertEqual("outputs" in jobs(text)["jobs"][f"{app}-image"], f"needs.{app}-image.outputs" in text)

    def test_a_new_service_is_built_published_and_released_from_its_declaration_alone(self) -> None:
        catalog = with_service(stop_seconds=1500, after=["fleet", "codex-gateway"])
        image = jobs(vps_jobs.images_region(catalog))["ledger-image"]
        self.assertIn("needs.changes.outputs.ledger_deploy == 'true'", image["if"])
        release = jobs(vps_jobs.deploys_region(catalog))["ledger-deploy"]
        self.assertEqual(release["needs"], ["record", "fleet-deploy", "codex-gateway-deploy"])
        self.assertIn("needs.record.outputs.codex_gateway_deploy == 'false'", release["if"])
        # The old process may take 25 minutes to finish: the job outlasts it.
        self.assertEqual(release["timeout-minutes"], 50)
        outputs = yaml.safe_load(vps_jobs.outputs_region(catalog))
        self.assertEqual(outputs["ledger_image"], "${{ steps.record.outputs.ledger_image }}")

    def test_a_service_without_a_release_or_after_an_unknown_one_is_refused(self) -> None:
        for catalog in (with_service(), with_service(stop_seconds=1, after=["nothing"])):
            with self.assertRaisesRegex(CatalogError, "ledger"):
                vps_jobs.deploys_region(catalog)


if __name__ == "__main__":
    unittest.main()
