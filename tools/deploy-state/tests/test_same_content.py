"""same_content.py tells a VPS service's release that changes nothing but the commit from every other one, and
desired.py leaves the running service alone for it."""

import gzip
import hashlib
import io
import json
import tarfile
import unittest
from typing import Any, ClassVar
from unittest import mock

import desired
import same_content
import state
from api import ReleaseError
from test_desired import BASE, NOW, REPO, S0, S1, S2, S3, T1, T2, T3, FakeApi, branch, plan, run, runs_answer, zipped

PACKAGE = "ghcr.io/owner/cloud-"
POLICY = {"access_issuer": "https://team.example.com", "access_audience": "a" * 64}


def sha256(body: bytes) -> str:
    return "sha256:" + hashlib.sha256(body).hexdigest()


class Registry:
    """The packages' objects by digest, and what was asked for."""

    def __init__(self) -> None:
        self.objects: dict[str, bytes] = {}
        self.asked: list[str] = []

    def add(self, body: bytes) -> str:
        self.objects[sha256(body)] = body
        return sha256(body)

    def read(self, kind: str, digest: str) -> bytes:
        self.asked.append(f"{kind}/{digest}")
        if digest not in self.objects:
            raise desired.DesiredError("DEPLOY_IMAGE_MISSING")
        return self.objects[digest]

    def image(
        self,
        source: str,
        *,
        program: bytes = b"program",
        policy: dict[str, str] | None = None,
        env: tuple[str, ...] = ("HOME=/home/app",),
        mode: int = 0o444,
        user: str = "10001:10001",
        command: str = "serve",
        path: str = "opt/newsletter/build-info.json",
        revision: str | None = None,
        docker: bool = False,
    ) -> str:
        """The digest of an image as CI publishes it: its program, and the commit with whom it admits last."""
        identity = json.dumps({"source_sha": source, **(POLICY if policy is None else policy)}).encode()
        layers = [layer("opt/newsletter/app", program), layer(path, identity, mode)]
        configuration = {
            "architecture": "amd64",
            "os": "linux",
            "config": {
                "Env": list(env),
                "Entrypoint": ["/opt/newsletter/app"],
                "User": user,
                "Cmd": [command],
                "Labels": {"org.opencontainers.image.revision": revision or source},
            },
            "rootfs": {"type": "layers", "diff_ids": [sha256(body) for body in layers]},
        }

        def descriptor(data: bytes, kind: str) -> dict[str, object]:
            return {"digest": self.add(data), "mediaType": "application/vnd.oci.image." + kind, "size": len(data)}

        config_desc = descriptor(json.dumps(configuration).encode(), "config.v1+json")
        layer_descs = [descriptor(gzip.compress(body, mtime=0), "layer.v1.tar+gzip") for body in layers]
        manifest: dict[str, object] = {
            "schemaVersion": 2,
            "mediaType": "application/vnd.oci.image.manifest.v1+json",
            "config": config_desc,
            "layers": layer_descs,
        }
        if docker:
            manifest["mediaType"] = "application/vnd.docker.distribution.manifest.v2+json"
            config_desc["mediaType"] = "application/vnd.docker.container.image.v1+json"
            for item in layer_descs:
                item["mediaType"] = "application/vnd.docker.image.rootfs.diff.tar.gzip"
        return self.add(json.dumps(manifest).encode())


def layer(name: str, content: bytes, mode: int = 0o444) -> bytes:
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w") as archive:
        entry = tarfile.TarInfo(name)
        entry.size, entry.mode = len(content), mode
        archive.addfile(entry, io.BytesIO(content))
    return buffer.getvalue()


def files(source: str, unit: str, *, app: str = "1", **directories: str) -> dict[str, object]:
    """GitHub's answers for what a release brings besides the image; each identity is one digit, repeated."""
    held = {unit: "1", "observer-discovery": "1", "admission": source[-1], "another": source[-1]} | directories
    return {
        f"{BASE}/contents/platform/k3s?ref={source}": [
            {"name": name, "type": "dir", "sha": identity * 40} for name, identity in held.items()
        ],
        f"{BASE}/contents/{unit}/app.toml?ref={source}": {"name": "app.toml", "type": "file", "sha": app * 40},
    }


class ImageContent(unittest.TestCase):
    """Use only in-memory registry responses and Git tree identities."""

    def setUp(self):
        self.registry = Registry()

    def image(self, source: str, **options: Any) -> str:
        return self.registry.image(source, **options)

    def compare(self, older: str, newer: str, answers: dict | None = None, unit: str = "newsletter") -> bool:
        registry = self.registry
        api = FakeApi(files(S1, unit) | files(S2, unit) if answers is None else answers)
        running = {"source": S1, "image": f"{PACKAGE}{unit}@{older}"}
        wanted = {"source": S2, "image": f"{PACKAGE}{unit}@{newer}"}
        return same_content.same_release(api, REPO, unit, registry.read, running=running, wanted=wanted)

    def test_revision_only_rebuilds_read_only_the_last_layer(self):
        for unit, path in same_content.BUILD_INFO.items():
            with self.subTest(unit=unit):
                self.registry.asked.clear()
                old, new = (self.image(sha, path=path) for sha in (S1, S2))
                self.assertNotEqual(old, new)
                self.assertTrue(self.compare(old, new, unit=unit))
                self.assertEqual(len(self.registry.asked), 6)

    def test_the_docker_v2_image_also_compares_the_access_policy(self):
        old = self.image(S1, docker=True)
        self.assertTrue(self.compare(old, self.image(S2, docker=True)))
        self.assertFalse(self.compare(old, self.image(S2, docker=True, policy={})))

    def test_the_source_text_inside_access_rules_or_runtime_variables_is_real_content(self):
        for first, second in (
            ({"policy": {"access_audience": S1}}, {"policy": {"access_audience": S2}}),
            ({"env": ("TARGET=" + S1,)}, {"env": ("TARGET=" + S2,)}),
            ({"mode": 0o400}, {"mode": 0o444}),
            ({"user": "1001"}, {"user": "1002"}),
            ({"command": "serve"}, {"command": "other"}),
            ({"program": b"A"}, {"program": b"B"}),
            ({"policy": {}}, {"policy": POLICY}),
        ):
            with self.subTest(field=next(iter(first))):
                self.assertFalse(self.compare(self.image(S1, **first), self.image(S2, **second), {}))

    def test_an_identity_or_manifest_that_does_not_prove_equality_is_refused(self):
        new = self.image(S2)
        old = self.image(S1)
        base = json.loads(self.registry.objects[old])
        config = json.loads(self.registry.objects[base["config"]["digest"]])
        config["rootfs"]["diff_ids"][-1] = "sha256:" + "2" * 64
        wrong = self.registry.add(json.dumps(config).encode())
        tampered = self.image(S1, program=b"synthetic")
        self.registry.objects[tampered] += b" "
        for title, bad in {
            "gone": "sha256:" + "9" * 64,
            "overlong": self.image(S1, policy={"access_issuer": "x" * (2 << 20)}),
            "incorrect digest": tampered,
            "index": self.registry.add(b'{"manifests":[]}'),
            "wrong source": self.image(S3),
            "mislabelled": self.image(S1, revision=S3),
            "different identity path": self.image(S1, path="opt/other/build-info.json"),
            "wrong diff id": self.registry.add(
                json.dumps(base | {"config": base["config"] | {"digest": wrong}}).encode()
            ),
            "unknown schema": self.registry.add(json.dumps(base | {"schemaVersion": 3}).encode()),
            "missing layer": self.registry.add(json.dumps(base | {"layers": []}).encode()),
            "not an image": self.registry.add(json.dumps(base | {"mediaType": "application/octet-stream"}).encode()),
            "invalid reference": self.registry.add(json.dumps(base | {"config": {"digest": "../unsafe"}}).encode()),
        }.items():
            with (
                self.subTest(title=title),
                self.assertRaisesRegex(same_content.ContentError, "SAME_CONTENT_IMAGE_UNREADABLE"),
            ):
                self.compare(bad, new)
        self.assertFalse(any("unsafe" in request for request in self.registry.asked))

    def test_manifest_secret_reference_and_app_declaration_changes_are_not_suppressed(self):
        old, new = self.image(S1), self.image(S2)
        for changes in ({"app": "2"}, {"newsletter": "2"}):
            self.assertFalse(self.compare(old, new, files(S1, "newsletter") | files(S2, "newsletter", **changes)))
        with self.assertRaisesRegex(ReleaseError, "PROVIDER_HTTP_404"):
            self.compare(old, new, {})
        for manifest in ([], {"message": "missing"}, [{"name": "newsletter", "type": "file", "sha": "1" * 40}]):
            answers = files(S1, "newsletter") | files(S2, "newsletter")
            answers[f"{BASE}/contents/platform/k3s?ref={S1}"] = manifest
            with self.assertRaisesRegex(same_content.ContentError, "SAME_CONTENT_FILES_UNREADABLE"):
                self.compare(old, new, answers)

    def test_a_platform_release_always_synchronizes_its_secret_even_when_the_images_match(self):
        old, new = self.image(S1), self.image(S2)
        self.assertFalse(self.compare(old, new, unit="platform"))
        self.assertEqual(self.registry.asked, [])


class KeepRunning(unittest.TestCase):
    """A whole record: production runs S1, and main's green run of S2 built the service's image anew."""

    CONFIG = desired.Config("on", ())
    OTHERS: ClassVar[dict] = {"private": {"source": S1}}

    def setUp(self) -> None:
        self.registry = Registry()
        self.images: dict[str, str] = {}

    def entry(self, source: str, **image: Any) -> dict:
        self.images[source] = f"{PACKAGE}newsletter@{self.registry.image(source, **image)}"
        return {"kind": "vps", "source": source, "run": None, "image": self.images[source]}

    def record(
        self, before: dict | None, runs: dict | None, new: tuple[str, str] = (S2, T2), dispatches: tuple = ()
    ) -> tuple[dict, list[str], dict[str, str]]:
        """The record after the green run of `new`, whose plan releases the newsletter; its events; the jobs' inputs."""
        green, (source, tree) = run(10, S1, T1), new
        previous = {"format": desired.FORMAT, "green": green, "dispatch": 0, "units": {}}
        previous["units"] |= {"newsletter": before} if before else {}
        answers = runs_answer([green, run(11, source, tree)], dispatches)
        answers |= branch({"desired.json": state.render(previous)})
        answers[f"{BASE}/actions/runs/11/artifacts?name=bazel-plan-{tree}"] = {"artifacts": [{"id": 5}]}
        for item in dispatches:
            path = f"{BASE}/actions/runs/{item['id']}/artifacts?per_page={desired.DISPATCH_ARTIFACTS}"
            answers[path] = {"artifacts": [{"name": f"newsletter-image-{item['source']}"}]}
        for commit in (S0, S1, S2, S3):
            answers |= files(commit, "newsletter")
        answers |= {f"{BASE}/git/commits/{commit}": {"tree": {"sha": T1}} for commit in (S1, S2, S3)}
        observed = {"units": self.OTHERS | ({"newsletter": runs} if runs else {})}
        archive = zipped(plan(S1, tree, ["newsletter"]))

        with (
            mock.patch.object(state, "releases", return_value=observed),
            mock.patch.object(desired, "registry_objects", return_value=self.registry.read),
        ):
            api = FakeApi(answers)
            found, events, _ = desired.record(
                api, REPO, self.CONFIG, lambda _: archive, NOW, images=lambda _, commit: self.images[commit]
            )
            outputs, _ = desired.release_plan(api, REPO, found, {"newsletter"}, vps_enabled=True)
        return found, [event for event in events if "newsletter" in event], outputs

    def running(self, entry: dict, verified: str = "2026-12-15T09:00:00Z") -> dict:
        digest = entry["image"].split("@")[1]
        images = {"newsletter": digest}
        return {
            "kind": "vps",
            "source": entry["source"],
            "verified_at": verified,
            "images": images,
            "release": "releases/10000000-0000-4000-8000-000000000001",
        }

    def test_a_commit_with_the_same_content_leaves_the_service_running(self):
        before = self.entry(S1)
        self.entry(S2)
        found, events, outputs = self.record(before, self.running(before))
        self.assertEqual(found["units"]["newsletter"], before | {"same": {"source": S2, "run": "https://run/11"}})
        self.assertEqual(found["convergence"]["newsletter"], {"state": "converged", "desired": S1, "observed": S1})
        self.assertEqual(events, [f"DEPLOY_DESIRED_SAME newsletter source={S2[:12]} runs={S1[:12]}"])
        self.assertEqual((outputs["newsletter_deploy"], outputs["newsletter_image"]), ("false", ""))
        # The next commit is compared with what runs, too, and one that changes something is released.
        kept = found["units"]["newsletter"]
        self.entry(S3)
        found, _, _ = self.record(kept, self.running(before), (S3, T3))
        self.assertEqual(found["units"]["newsletter"], before | {"same": {"source": S3, "run": "https://run/11"}})
        changed = self.entry(S3, program=b"changed")
        found, events, outputs = self.record(kept, self.running(before), (S3, T3))
        self.assertEqual(found["units"]["newsletter"], changed | {"run": "https://run/11"})
        self.assertEqual(events, [f"DEPLOY_DESIRED_DUE newsletter desired={S3[:12]} observed={S1[:12]}"])
        self.assertEqual((outputs["newsletter_deploy"], outputs["newsletter_image"]), ("true", changed["image"]))

    def test_a_changed_login_or_environment_is_released(self):
        before = self.entry(S1)
        for change in ({"policy": POLICY | {"access_audience": "b" * 64}}, {"env": ("HOME=/home/app", "MODE=daily")}):
            with self.subTest(change=change):
                self.entry(S2, **change)
                found, _, outputs = self.record(before, self.running(before))
                self.assertEqual(found["convergence"]["newsletter"]["state"], "due")
                self.assertEqual((outputs["newsletter_deploy"], outputs["newsletter_source"]), ("true", S2))

    def test_a_first_release_and_one_that_never_ran_have_nothing_to_compare_with(self):
        before = self.entry(S1)
        self.entry(S2)
        rebuilt = self.running(before) | {"images": {"newsletter": "sha256:" + "8" * 64}}
        for name, entry, runs in (
            ("no entry and no receipt", None, None),
            ("no receipt", before, {"state": "none"}),
            ("another commit runs", before, self.running(before) | {"source": S0}),
            ("another image runs", before, rebuilt),
            ("invalid dispatch evidence", before | {"after": None}, self.running(before)),
            ("wrong workload", before, self.running(before) | {"images": {"other": before["image"].split("@")[1]}}),
            ("missing verification", before, self.running(before) | {"verified_at": None}),
            ("pending receipt", before, self.running(before) | {"unverified": {"source": S2}}),
            ("wrong kind", before, self.running(before) | {"kind": "worker"}),
            ("unknown release", before, self.running(before) | {"release": None}),
            ("unfulfilled dispatch", before | {"after": "2026-12-15T10:00:00Z"}, self.running(before)),
            ("the entry has no image", {key: before[key] for key in ("kind", "source", "run")}, self.running(before)),
        ):
            with self.subTest(name=name):
                self.registry.asked.clear()
                found, _, _ = self.record(entry, runs)
                self.assertEqual(found["units"]["newsletter"]["source"], S2)
                self.assertNotIn("same", found["units"]["newsletter"])
                self.assertEqual(self.registry.asked, [])

    def test_a_running_image_that_cannot_be_read_is_replaced(self):
        before = self.entry(S1)
        self.entry(S2)
        del self.registry.objects[before["image"].split("@")[1]]
        found, events, outputs = self.record(before, self.running(before))
        self.assertEqual((found["units"]["newsletter"]["source"], outputs["newsletter_deploy"]), (S2, "true"))
        self.assertIn(
            f"DEPLOY_DESIRED_UNCOMPARED newsletter source={S2[:12]} SAME_CONTENT_IMAGE_UNREADABLE",
            events,
        )

    def test_losing_the_receipt_revives_the_latest_candidate_without_another_commit(self):
        before = self.entry(S1)
        self.entry(S2)
        kept = before | {"same": {"source": S2, "run": "https://run/11"}}
        for found in ({}, self.running(before) | {"unverified": {"source": S3}}):
            desired_state = {"units": {"newsletter": kept}}
            desired.restore_unverified_targets(desired_state, {"newsletter": found})
            desired.attach_images(desired_state, lambda _, source: self.images[source])
            self.assertEqual(desired_state["units"]["newsletter"], self.entry(S2) | {"run": "https://run/11"})

    def test_an_optional_comparison_failure_cannot_block_or_report_the_response_body(self):
        before = self.entry(S1)
        self.entry(S2)
        with mock.patch.object(same_content, "release_files", side_effect=ReleaseError("synthetic opaque detail")):
            found, events, outputs = self.record(before, self.running(before))
        self.assertEqual(outputs["newsletter_deploy"], "true")
        self.assertEqual(found["units"]["newsletter"]["source"], S2)
        self.assertNotIn("opaque detail", str(events))

    def test_a_dispatch_with_no_creation_time_still_forces_public_deployment(self):
        before = self.entry(S1)
        self.entry(S2)
        dispatch = run(12, S2, T2) | {"created": None}
        _, _, outputs = self.record(before, self.running(before), dispatches=(dispatch,))
        self.assertEqual((outputs["newsletter_deploy"], outputs["newsletter_source"]), ("true", S2))

    def test_a_dispatch_releases_the_service_whatever_its_content(self):
        before = self.entry(S1)
        self.entry(S2)
        asked = run(12, S2, T2) | {"created": "2026-12-15T10:00:00Z"}
        found, _, outputs = self.record(before, self.running(before), dispatches=(asked,))
        self.assertEqual(found["units"]["newsletter"]["after"], "2026-12-15T10:00:00Z")
        self.assertEqual((outputs["newsletter_deploy"], outputs["newsletter_source"]), ("true", S2))
        # One of a commit before the newest it was given asks for the newest, never for an older program.
        kept = before | {"same": {"source": S3, "run": "https://run/11"}}
        followed, _ = desired.follow_dispatches(
            {"dispatch": 0, "units": {"newsletter": kept}}, [asked], lambda _: ["newsletter"], lambda *_: False
        )
        self.assertEqual(
            followed["units"]["newsletter"],
            {"kind": "vps", "source": S3, "run": "https://run/11", "after": "2026-12-15T10:00:00Z"},
        )


if __name__ == "__main__":
    unittest.main()
