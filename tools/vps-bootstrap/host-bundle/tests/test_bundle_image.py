"""The bundle image against an in-process registry and package CDN (no network): what `push` uploads and tags, what
`pull` accepts, and that the registry token never reaches another host."""

import contextlib
import hashlib
import io
import json
import os
import sys
import tempfile
import tomllib
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).absolute().parents[1]))
sys.path.insert(0, str(Path(__file__).absolute().parent))

import bundle_image
import bundle_tar
from bundle_fixture import ROOT, SOURCE, fixture_bundle
from fake_registry import NAME, PASSWORD, USER, FakeRegistry


class ImageTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.base = Path(temporary.name).resolve()
        bundle_tar.write(fixture_bundle(self.base / "source"), self.base / "bundle.tar")
        self.tar = self.base / "bundle.tar"
        self.layer = "sha256:" + hashlib.sha256(self.tar.read_bytes()).hexdigest()
        self.size = self.tar.stat().st_size
        self.fake = FakeRegistry()
        self.addCleanup(self.fake.close)

    def registry(self) -> bundle_image.Registry:
        return bundle_image.Registry(NAME, base=self.fake.registry.base, sleep=lambda seconds: None)

    def push(self) -> dict[str, str]:
        return bundle_image.push(self.registry(), self.tar, SOURCE, USER, PASSWORD)

    def test_the_image_is_the_tar_as_one_uncompressed_layer_with_the_host_agent_as_entrypoint(self):
        config = bundle_image.config(self.layer)
        self.assertEqual(
            json.loads(config),
            {
                "architecture": "amd64",
                "config": {"Entrypoint": ["/bundle/installer/host-agent"]},
                "os": "linux",
                "rootfs": {"diff_ids": [self.layer], "type": "layers"},
            },
        )
        manifest = bundle_image.manifest(config, self.layer, self.size)
        self.assertEqual(
            json.loads(manifest),
            {
                "config": {
                    "digest": "sha256:" + hashlib.sha256(config).hexdigest(),
                    "mediaType": "application/vnd.oci.image.config.v1+json",
                    "size": len(config),
                },
                "layers": [
                    {"digest": self.layer, "mediaType": "application/vnd.oci.image.layer.v1.tar", "size": self.size}
                ],
                "mediaType": "application/vnd.oci.image.manifest.v1+json",
                "schemaVersion": 2,
            },
        )
        self.assertNotIn(b" ", manifest + config)
        self.assertNotIn(b"annotations", manifest)
        self.assertNotIn(b"created", config)

    def test_the_package_is_the_platform_package_of_the_repository_cloud_toml_names(self):
        profile = tomllib.loads((ROOT / "config/cloud.toml").read_text())
        self.assertEqual(bundle_image.repository(), profile["repository"].lower() + "-platform")
        self.assertEqual(bundle_image.tag(SOURCE), "vps-bundle-" + SOURCE)
        with self.assertRaisesRegex(bundle_image.ImageError, "BUNDLE_IMAGE_SHA_INVALID"):
            bundle_image.tag("A" * 40)

    def test_push_uploads_the_layer_and_config_tags_the_manifest_and_answers_the_pinned_image(self):
        published = self.push()
        manifest = self.fake.manifests["vps-bundle-" + SOURCE]
        name = "127.0.0.1:" + self.fake.registry.base.rsplit(":", 1)[1] + "/" + NAME
        self.assertEqual(
            published,
            {
                "name": name,
                "digest": bundle_image.sha256(manifest),
                "image": name + "@" + bundle_image.sha256(manifest),
                "tag": "vps-bundle-" + SOURCE,
                "layer": self.layer,
            },
        )
        self.assertEqual(manifest, bundle_image.manifest(bundle_image.config(self.layer), self.layer, self.size))
        self.assertEqual(self.fake.blobs[self.layer], self.tar.read_bytes())
        self.assertEqual(
            self.fake.blobs[bundle_image.sha256(bundle_image.config(self.layer))], bundle_image.config(self.layer)
        )
        for request in self.fake.registry.requests:
            expected = "Basic" if request["path"].startswith("/token") else "Bearer"
            self.assertEqual(request["headers"]["Authorization"].split(" ")[0], expected, request["path"])
        self.assertFalse(self.fake.cdn.requests)

    def test_a_second_push_of_the_same_tar_uploads_nothing_and_gives_the_same_digest(self):
        first = self.push()
        uploads = sum(request["method"] == "POST" for request in self.fake.registry.requests)
        self.assertEqual(uploads, 2)
        second = self.push()
        self.assertEqual(second, first)
        self.assertEqual(sum(request["method"] == "POST" for request in self.fake.registry.requests), uploads)

    def test_push_retries_a_transient_failure_and_refuses_what_it_cannot_confirm(self):
        self.fake.fail("PUT", f"/v2/{NAME}/manifests/", 2)
        self.fake.fail("POST", f"/v2/{NAME}/blobs/uploads/", 1)
        self.assertEqual(self.push()["layer"], self.layer)
        self.fake.confirm = "sha256:" + "0" * 64
        with self.assertRaisesRegex(bundle_image.ImageError, "^BUNDLE_IMAGE_PUSH_UNCONFIRMED$"):
            self.push()
        self.fake.fail("PUT", f"/v2/{NAME}/manifests/", bundle_image.ATTEMPTS)
        with self.assertRaisesRegex(bundle_image.ImageError, "^BUNDLE_IMAGE_PUSH_FAILED$"):
            self.push()
        with self.assertRaisesRegex(bundle_image.ImageError, "^BUNDLE_IMAGE_AUTH_FAILED$"):
            bundle_image.push(self.registry(), self.tar, SOURCE, USER, "other-token")

    def test_push_refuses_a_tar_of_another_commit_or_one_write_did_not_make_before_any_request(self):
        with self.assertRaisesRegex(bundle_image.ImageError, "^BUNDLE_IMAGE_SOURCE_MISMATCH$"):
            bundle_image.push(self.registry(), self.tar, "b" * 40, USER, PASSWORD)
        (self.base / "other.tar").write_bytes(self.tar.read_bytes()[:-2048])
        with self.assertRaises(bundle_tar.BundleTarError):
            bundle_image.push(self.registry(), self.base / "other.tar", SOURCE, USER, PASSWORD)
        self.assertFalse(self.fake.registry.requests)

    def test_pull_reads_the_tag_anonymously_and_the_layer_from_the_cdn_without_the_token(self):
        published = self.push()
        self.fake.registry.requests.clear()
        target = self.base / "pulled.tar"
        self.assertEqual(bundle_image.pull(self.registry(), SOURCE, self.layer, self.size, target), published["digest"])
        self.assertEqual(target.read_bytes(), self.tar.read_bytes())
        token = self.fake.registry.requests[0]
        self.assertTrue(token["path"].startswith("/token") and token["path"].endswith("%3Apull"))
        self.assertNotIn("Authorization", token["headers"])
        self.assertTrue(self.fake.cdn.requests)
        for request in self.fake.cdn.requests:
            self.assertNotIn("Authorization", request["headers"])

    def test_pull_refuses_any_other_image_at_the_tag(self):
        self.push()
        tag = "vps-bundle-" + SOURCE
        exact = self.fake.manifests[tag]
        value = json.loads(exact)
        cases = {
            "BUNDLE_IMAGE_LAYERS": {**value, "layers": value["layers"] * 2},
            "BUNDLE_IMAGE_LAYER_MISMATCH": {**value, "layers": [{**value["layers"][0], "mediaType": "other"}]},
            "BUNDLE_IMAGE_MANIFEST_MISMATCH": {**value, "annotations": {"created": "synthetic"}},
        }
        for code, changed in cases.items():
            self.fake.manifests[tag] = json.dumps(changed).encode()
            with self.subTest(code=code), self.assertRaisesRegex(bundle_image.ImageError, "^" + code + "$"):
                bundle_image.pull(self.registry(), SOURCE, self.layer, self.size, self.base / "pulled.tar")
        self.fake.manifests[tag] = exact
        with self.assertRaisesRegex(bundle_image.ImageError, "^BUNDLE_IMAGE_LAYER_MISMATCH$"):
            bundle_image.pull(self.registry(), SOURCE, self.layer, self.size + 1, self.base / "pulled.tar")
        config = bundle_image.sha256(bundle_image.config(self.layer))
        self.fake.served[config] = b"{}"
        with self.assertRaisesRegex(bundle_image.ImageError, "^BUNDLE_IMAGE_CONFIG_MISMATCH$"):
            bundle_image.pull(self.registry(), SOURCE, self.layer, self.size, self.base / "pulled.tar")
        del self.fake.served[config]
        self.fake.served[self.layer] = self.tar.read_bytes()[:-1] + b"x"
        with self.assertRaisesRegex(bundle_image.ImageError, "^BUNDLE_IMAGE_LAYER_MISMATCH$"):
            bundle_image.pull(self.registry(), SOURCE, self.layer, self.size, self.base / "pulled.tar")
        with self.assertRaisesRegex(bundle_image.ImageError, "^BUNDLE_IMAGE_PULL_FAILED$"):
            bundle_image.pull(self.registry(), "c" * 40, self.layer, self.size, self.base / "pulled.tar")

    def test_the_command_writes_the_attestation_s_outputs_and_takes_the_token_from_the_environment_only(self):
        outputs = self.base / "github_output"
        registry = self.registry()
        argv = ["push", "--tar", str(self.tar), "--sha", SOURCE, "--github-output", str(outputs)]
        environment = {"GITHUB_ACTOR": USER, "GH_TOKEN": PASSWORD}
        printed = io.StringIO()
        with (
            patch.dict(os.environ, environment),
            patch.object(bundle_image, "Registry", return_value=registry) as made,
            contextlib.redirect_stdout(printed),
        ):
            self.assertEqual(bundle_image.main(argv), 0)
        made.assert_called_once_with(bundle_image.repository())
        digest = bundle_image.sha256(self.fake.manifests["vps-bundle-" + SOURCE])
        name = registry.host + "/" + NAME
        self.assertEqual(outputs.read_text(), f"name={name}\ndigest={digest}\nimage={name}@{digest}\n")
        line = json.loads(printed.getvalue())
        self.assertEqual((line["status"], line["digest"]), ("published", digest))
        self.assertNotIn(PASSWORD, printed.getvalue())
        printed = io.StringIO()
        with patch.dict(os.environ, {"GITHUB_ACTOR": USER, "GH_TOKEN": ""}), contextlib.redirect_stdout(printed):
            self.assertEqual(bundle_image.main(argv), 1)
        self.assertEqual(json.loads(printed.getvalue())["code"], "BUNDLE_IMAGE_CREDENTIALS_MISSING")


if __name__ == "__main__":
    unittest.main()
