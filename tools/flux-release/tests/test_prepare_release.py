"""prepare_release.py and manifests.py: the last checks before Deploy publishes a release, and its manifests."""

import tempfile
import unittest
from pathlib import Path
from shutil import copytree

import manifests
import prepare_release
import removals
import yaml
from api import ReleaseError
from release_identity import UNITS, image_package, release_id, verified_image, workload_key

ROOT = Path(__file__).absolute().parents[3]
SOURCE = "1" * 40
IMAGE = "ghcr.io/ziyixi/todofy-codex-gateway@sha256:" + "d" * 64


class Prepare(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.directories = {
            unit: Path(copytree(ROOT / "platform/k3s" / unit, Path(temporary.name) / unit)) for unit in UNITS
        }
        self.directory = self.directories["codex-gateway"]
        self.checked: list[tuple[str, ...]] = []

    def prepare(self, *, green=True, forward=True, **changes):
        def ci_green(_github, repository, source):
            self.checked.append(("ci", repository, source))
            if not green:
                raise ReleaseError("RELEASE_CI_NOT_GREEN")

        def on_history(_github, repository, unit, source):
            self.checked.append(("forward", repository, unit, source))
            return forward

        values = {"unit": "codex-gateway", "source": SOURCE, "image": IMAGE, "directory": self.directory} | changes
        return prepare_release.prepare(None, "owner/repo", ci_green=ci_green, forward=on_history, **values)

    def rendered(self, unit: str) -> dict[tuple[str, str], dict]:
        image = f"ghcr.io/ziyixi/todofy-{image_package(ROOT, unit)}@sha256:" + "d" * 64
        objects = manifests.render(ROOT, unit, SOURCE, image)
        self.assertEqual({item["metadata"]["namespace"] for item in objects}, {"personal-cloud"})
        found = {(item["kind"], item["metadata"]["name"]): item for item in objects}
        self.assertEqual(len(found), len(objects))
        # What the status API compares the running Pod with; a commit of digits alone stays text.
        self.assertEqual(
            found["ConfigMap", unit + "-release"]["data"],
            {"source_sha": SOURCE, "image": image, "request_id": release_id(SOURCE, unit), "phase": "activated"},
        )
        return found

    def test_no_service_marks_an_object_it_still_releases_for_deletion(self):
        for unit, directory in self.directories.items():
            with self.subTest(unit=unit):
                names = {f"{kind}/{name}" for kind, name in self.rendered(unit)}
                self.assertEqual(names & removals.declared(directory), set())

    def test_the_release_is_checked_then_written_into_its_directory(self):
        publish, event = self.prepare()
        identity = release_id(SOURCE, "codex-gateway")
        self.assertTrue(publish)
        self.assertEqual(event, f"FLUX_RELEASE_PREPARED codex-gateway source={SOURCE[:12]} release={identity}")
        self.assertEqual(
            self.checked, [("ci", "owner/repo", SOURCE), ("forward", "owner/repo", "codex-gateway", SOURCE)]
        )
        self.assertEqual(
            (self.directory / manifests.FILE).read_text(),
            f"source_sha={SOURCE}\nimage={IMAGE}\nrequest_id={identity}\nphase=activated\n",
        )

    def test_every_pod_of_a_service_runs_its_image_and_its_process_names_the_request(self):
        # The programs of the services that have more than one.
        expected = {
            "newsletter": {"newsletter", "newsletter-config-sync", "newsletter-daily"},
            "platform": {"platform-runtime", "platform-backup", "platform-observer", "platform-services-tunnel"},
        }
        for unit in UNITS:
            found = self.rendered(unit)
            image = found["ConfigMap", unit + "-release"]["data"]["image"]
            pods = {
                name: item["spec"]["template"]["spec"]
                if kind == "Deployment"
                else item["spec"]["jobTemplate"]["spec"]["template"]["spec"]
                for (kind, name), item in found.items()
                if kind in {"Deployment", "CronJob"}
            }
            self.assertEqual(set(pods), expected.get(unit, set(pods)))
            for name, pod in pods.items():
                with self.subTest(unit=unit, pod=name):
                    images = {item["image"] for item in (*pod.get("initContainers", []), *pod["containers"])}
                    if name == "platform-services-tunnel":
                        self.assertRegex(
                            images.pop(), r"^docker.io/cloudflare/cloudflared:[0-9.]+@sha256:[0-9a-f]{64}$"
                        )
                    else:
                        self.assertEqual(images, {image})
            (container,) = pods[workload_key(unit)]["containers"]
            environment = {item["name"]: item.get("value") for item in container["env"]}
            variable = unit.upper().replace("-", "_") + "_RELEASE_REQUEST_ID"
            self.assertEqual(environment[variable], release_id(SOURCE, unit))

    def test_the_gateway_mounts_only_its_login_volume(self):
        found = self.rendered("codex-gateway")
        self.assertEqual(
            set(found),
            {("Deployment", "codex-gateway"), ("Service", "codex-gateway"), ("ConfigMap", "codex-gateway-release")},
        )
        pod = found["Deployment", "codex-gateway"]["spec"]["template"]["spec"]
        self.assertFalse(pod["automountServiceAccountToken"])
        login, prepared = pod["volumes"]
        self.assertEqual(login, {"name": "data", "persistentVolumeClaim": {"claimName": "newsletter-auth"}})
        self.assertEqual(prepared["emptyDir"]["medium"], "Memory")
        (container,) = pod["containers"]
        self.assertEqual(
            container["volumeMounts"],
            [
                {"name": "data", "mountPath": "/var/lib/newsletter-auth"},
                {"name": prepared["name"], "mountPath": "/run/prepared", "readOnly": True},
            ],
        )
        # Its settings hold no secret and no Access identity: the image carries the audience it checks.
        self.assertEqual(
            {item["name"] for item in container["env"]},
            {"CODEX_HOME", "CODEX_GATEWAY_RELEASE_REQUEST_ID", "TRACES_ORIGIN", "TRACES_TOKEN_FILE"},
        )
        self.assertFalse([item for item in container["env"] if "valueFrom" in item])
        # The command before it holds the one secret, and never sees the login.
        (prepare,) = pod["initContainers"]
        self.assertEqual([item["name"] for item in prepare["volumeMounts"]], [prepared["name"]])

    def test_only_the_units_own_pinned_image_is_accepted(self):
        for image in (
            IMAGE.replace("ziyixi/", "other/"),
            IMAGE.replace("codex-gateway", "platform"),
            IMAGE[:-1],
            "ghcr.io/ziyixi/todofy-codex-gateway:latest",
        ):
            with self.subTest(image=image), self.assertRaises(ValueError):
                verified_image(ROOT, "codex-gateway", image)
        # The converter's images are in the platform's package (its app.toml), and only there.
        shared = "ghcr.io/ziyixi/todofy-platform@sha256:" + "d" * 64
        self.assertEqual(verified_image(ROOT, "books-convert", shared)[1], "sha256:" + "d" * 64)
        with self.assertRaises(ValueError):
            verified_image(ROOT, "books-convert", shared.replace("todofy-platform", "todofy-books-convert"))
        requests = {release_id(SOURCE, unit) for unit in UNITS}
        self.assertEqual(len(requests), len(UNITS))
        self.assertEqual(release_id(SOURCE, "codex-gateway"), release_id(SOURCE, "codex-gateway"))
        for sha, unit in (
            ("main", "codex-gateway"),
            ("a" * 39, "codex-gateway"),
            ("A" * 40, "codex-gateway"),
            (SOURCE, "website"),
        ):
            with self.subTest(sha=sha, unit=unit), self.assertRaises(ValueError):
                release_id(sha, unit)

    def test_a_superseded_or_unchecked_commit_is_not_filled_in(self):
        before = (self.directory / manifests.FILE).read_text()
        publish, event = self.prepare(forward=False)
        self.assertEqual((publish, event), (False, f"FLUX_RELEASE_SUPERSEDED codex-gateway source={SOURCE[:12]}"))
        for code, changes in (
            ("RELEASE_CI_NOT_GREEN", {"green": False}),
            ("RELEASE_INPUT_INVALID", {"source": "main"}),
            ("RELEASE_INPUT_INVALID", {"image": "ghcr.io/ziyixi/todofy-codex-gateway:latest"}),
            ("RELEASE_INPUT_INVALID", {"image": "ghcr.io/ziyixi/todofy-platform@sha256:" + "d" * 64}),
        ):
            with self.subTest(code=code, **changes), self.assertRaisesRegex(ReleaseError, f"^{code}$"):
                self.prepare(**changes)
        self.assertEqual((self.directory / manifests.FILE).read_text(), before)

    def test_a_release_file_of_another_shape_is_refused(self):
        for text in (
            "",
            "image=x\n",
            "source_sha\nimage=x\nrequest_id=y\n",
            "image=a\nimage=b\nsource_sha=c\nrequest_id=d\n",
        ):
            (self.directory / manifests.FILE).write_text(text)
            with self.subTest(text=text), self.assertRaisesRegex(ReleaseError, "^RELEASE_FILE_INVALID$"):
                self.prepare()
        (self.directory / manifests.FILE).unlink()
        with self.assertRaisesRegex(ReleaseError, "^RELEASE_FILE_INVALID$"):
            self.prepare()

    def test_flux_converges_exactly_the_units_deploy_publishes(self):
        names = {
            item["metadata"]["name"]
            for path in (ROOT / "platform/flux/releases").glob("*.yaml")
            for item in yaml.safe_load_all(path.read_text())
            if item["kind"] == "OCIRepository"
        }
        # settings-newsletter is published by settings.yml rather than Deploy.
        self.assertEqual(names, set(UNITS) | {"settings-newsletter"})


if __name__ == "__main__":
    unittest.main()
