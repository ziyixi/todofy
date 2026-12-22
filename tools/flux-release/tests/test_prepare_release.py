"""prepare_release.py: the last checks before Deploy publishes a release for Flux, and the manifests it publishes."""

import subprocess
import tempfile
import unittest
from pathlib import Path
from shutil import copytree

import prepare_release
import removals
import yaml
from api import ReleaseError
from release_identity import release_id

ROOT = Path(__file__).absolute().parents[3]
SOURCE = "1" * 40
IMAGE = "ghcr.io/ziyixi/todofy-kv-store@sha256:" + "d" * 64


class Prepare(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.directories = {
            unit: Path(copytree(ROOT / "platform/k3s" / unit, Path(temporary.name) / unit))
            for unit in prepare_release.UNITS
        }
        self.directory = self.directories["kv-store"]
        self.checked: list[tuple[str, ...]] = []

    def prepare(self, *, green=True, forward=True, **changes):
        def ci_green(_github, repository, source):
            self.checked.append(("ci", repository, source))
            if not green:
                raise ReleaseError("RELEASE_CI_NOT_GREEN")

        def on_history(_github, repository, unit, source):
            self.checked.append(("forward", repository, unit, source))
            return forward

        values = {"unit": "kv-store", "source": SOURCE, "image": IMAGE, "directory": self.directory} | changes
        return prepare_release.prepare(None, "owner/repo", ci_green=ci_green, forward=on_history, **values)

    def rendered(self, unit: str = "kv-store") -> dict[tuple[str, str], dict]:
        text = subprocess.run(
            ["kubectl", "kustomize", str(self.directories[unit])], capture_output=True, text=True, check=True
        ).stdout
        return {(item["kind"], item["metadata"]["name"]): item for item in yaml.safe_load_all(text) if item}

    def test_no_service_marks_an_object_it_still_releases_for_deletion(self):
        for unit, directory in self.directories.items():
            with self.subTest(unit=unit):
                names = {f"{kind}/{name}" for kind, name in self.rendered(unit)}
                self.assertEqual(names & removals.declared(directory), set())

    def test_the_release_names_its_commit_image_and_request_in_every_object(self):
        publish, event = self.prepare()
        identity = release_id(SOURCE, standalone="kv-store")
        self.assertTrue(publish)
        self.assertEqual(event, f"FLUX_RELEASE_PREPARED kv-store source={SOURCE[:12]} release={identity}")
        self.assertEqual(self.checked, [("ci", "owner/repo", SOURCE), ("forward", "owner/repo", "kv-store", SOURCE)])
        found = self.rendered()
        self.assertEqual({item["metadata"]["namespace"] for item in found.values()}, {"personal-cloud"})
        # What the status API compares the running Pod with; a commit of digits alone stays text.
        self.assertEqual(
            found["ConfigMap", "kv-store-release"]["data"],
            {"source_sha": SOURCE, "image": IMAGE, "request_id": identity, "phase": "activated"},
        )
        pods = {
            name: item["spec"]["template"]["spec"]
            if kind == "Deployment"
            else item["spec"]["jobTemplate"]["spec"]["template"]["spec"]
            for (kind, name), item in found.items()
            if kind in {"Deployment", "CronJob"}
        }
        self.assertEqual(set(pods), {"kv-store", "kv-store-flush", "kv-store-backup"})
        for name, pod in pods.items():
            for container in (*pod.get("initContainers", []), *pod["containers"]):
                self.assertEqual(container["image"], IMAGE, name)
        environment = {item["name"]: item.get("value") for item in pods["kv-store"]["containers"][0]["env"]}
        self.assertEqual(environment["KV_STORE_RELEASE_REQUEST_ID"], identity)

    def test_the_gateway_mounts_only_its_login_volume(self):
        image = "ghcr.io/ziyixi/todofy-codex-gateway@sha256:" + "e" * 64
        self.prepare(unit="codex-gateway", image=image, directory=self.directories["codex-gateway"])
        identity = release_id(SOURCE, standalone="codex-gateway")
        found = self.rendered("codex-gateway")
        self.assertEqual(
            set(found),
            {("Deployment", "codex-gateway"), ("Service", "codex-gateway"), ("ConfigMap", "codex-gateway-release")},
        )
        self.assertEqual(
            found["ConfigMap", "codex-gateway-release"]["data"],
            {"source_sha": SOURCE, "image": image, "request_id": identity, "phase": "activated"},
        )
        pod = found["Deployment", "codex-gateway"]["spec"]["template"]["spec"]
        self.assertFalse(pod["automountServiceAccountToken"])
        self.assertEqual(pod["volumes"], [{"name": "auth", "persistentVolumeClaim": {"claimName": "newsletter-auth"}}])
        (container,) = pod["containers"]
        self.assertEqual(container["image"], image)
        self.assertEqual(container["volumeMounts"], [{"name": "auth", "mountPath": "/var/lib/newsletter-auth"}])
        # Its settings hold no secret and no Access identity: the image carries the audience it checks.
        self.assertEqual(
            container["env"],
            [
                {"name": "CODEX_HOME", "value": "/var/lib/newsletter-auth"},
                {"name": "CODEX_GATEWAY_RELEASE_REQUEST_ID", "value": identity},
            ],
        )

    def test_a_superseded_or_unchecked_commit_is_not_filled_in(self):
        before = (self.directory / prepare_release.FILE).read_text()
        publish, event = self.prepare(forward=False)
        self.assertEqual((publish, event), (False, f"FLUX_RELEASE_SUPERSEDED kv-store source={SOURCE[:12]}"))
        for code, changes in (
            ("RELEASE_CI_NOT_GREEN", {"green": False}),
            ("RELEASE_INPUT_INVALID", {"source": "main"}),
            ("RELEASE_INPUT_INVALID", {"image": "ghcr.io/ziyixi/todofy-kv-store:latest"}),
            ("RELEASE_INPUT_INVALID", {"image": "ghcr.io/ziyixi/todofy-platform@sha256:" + "d" * 64}),
        ):
            with self.subTest(code=code, **changes), self.assertRaisesRegex(ReleaseError, f"^{code}$"):
                self.prepare(**changes)
        self.assertEqual((self.directory / prepare_release.FILE).read_text(), before)

    def test_a_release_file_of_another_shape_is_refused(self):
        for text in (
            "",
            "image=x\n",
            "source_sha\nimage=x\nrequest_id=y\n",
            "image=a\nimage=b\nsource_sha=c\nrequest_id=d\n",
        ):
            (self.directory / prepare_release.FILE).write_text(text)
            with self.subTest(text=text), self.assertRaisesRegex(ReleaseError, "^RELEASE_FILE_INVALID$"):
                self.prepare()
        (self.directory / prepare_release.FILE).unlink()
        with self.assertRaisesRegex(ReleaseError, "^RELEASE_FILE_INVALID$"):
            self.prepare()

    def test_flux_converges_exactly_the_units_deploy_publishes(self):
        documents = yaml.safe_load_all((ROOT / "platform/flux/releases/releases.yaml").read_text())
        names = {item["metadata"]["name"] for item in documents if item["kind"] == "OCIRepository"}
        self.assertEqual(names, set(prepare_release.UNITS))


if __name__ == "__main__":
    unittest.main()
