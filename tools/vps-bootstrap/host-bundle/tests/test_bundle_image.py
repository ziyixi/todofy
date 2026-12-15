"""The bundle image against an in-process registry and package CDN (no network): what `push` uploads and tags, what
`pull` accepts, and that the registry token never reaches another host."""

import contextlib
import hashlib
import http.client
import io
import json
import os
import sys
import tempfile
import tomllib
import unittest
import urllib.error
import urllib.request
from email.message import Message
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).absolute().parents[1]))
sys.path.insert(0, str(Path(__file__).absolute().parent))

import bundle_image
import bundle_tar
from bundle_fixture import ROOT, SOURCE, fixture_bundle
from fake_registry import NAME, PASSWORD, USER, FakeRegistry


class Clock:
    """A fake monotonic clock: `sleep` moves it, and so does each reading by `tick` (an exchange that takes time)."""

    def __init__(self, tick: float = 0.0) -> None:
        self.now, self.tick, self.slept = 1000.0, tick, 0.0

    def __call__(self) -> float:
        self.now += self.tick
        return self.now

    def sleep(self, seconds: float) -> None:
        self.now += seconds
        self.slept += seconds


class Timeouts:
    """Wraps an opener to record the timeout each request was given."""

    def __init__(self, opener: urllib.request.OpenerDirector) -> None:
        self.opener = opener
        self.seen: list[float] = []

    def open(self, request: urllib.request.Request, timeout: float) -> object:
        self.seen.append(timeout)
        return self.opener.open(request, timeout=timeout)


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

    def push(
        self,
        tar: Path | None = None,
        sha: str = SOURCE,
        password: str = PASSWORD,
        expected: tuple[str, int] | None = None,
    ) -> dict[str, str]:
        tar = tar or self.tar
        return bundle_image.push(self.registry(), tar, sha, USER, password, expected=expected or bundle_tar.digest(tar))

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
            self.push(password="other-token")

    def test_an_answer_cut_short_is_retried_like_a_broken_connection(self):
        registry = self.registry()
        calls = []

        def cut_once() -> str:
            calls.append(1)
            if len(calls) == 1:
                raise http.client.IncompleteRead(b"partial", 10)
            return "whole"

        self.assertEqual(registry.retrying("BUNDLE_IMAGE_PUSH_FAILED", cut_once), "whole")
        self.assertEqual(len(calls), 2)

        def always_cut() -> str:
            raise http.client.IncompleteRead(b"", 10)

        with self.assertRaisesRegex(bundle_image.ImageError, "^BUNDLE_IMAGE_PUSH_FAILED$"):
            registry.retrying("BUNDLE_IMAGE_PUSH_FAILED", always_cut)

    def test_push_stops_at_its_deadline_rather_than_pausing_past_it(self):
        # Every manifest put fails; pauses of 200 and then 400 seconds: the second would end past the 480-second
        # deadline, so the push gives up before it with its own code instead of running into the job's timeout.
        self.fake.fail("PUT", f"/v2/{NAME}/manifests/", bundle_image.ATTEMPTS)
        clock = Clock()
        registry = bundle_image.Registry(NAME, base=self.fake.registry.base, sleep=clock.sleep, clock=clock)
        with (
            patch.object(bundle_image, "BACKOFF_SECONDS", 200.0),
            self.assertRaisesRegex(bundle_image.ImageError, "^BUNDLE_IMAGE_DEADLINE$"),
        ):
            bundle_image.push(registry, self.tar, SOURCE, USER, PASSWORD, expected=bundle_tar.digest(self.tar))
        self.assertEqual(clock.slept, 200.0)
        self.assertLess(clock.slept, bundle_image.PUSH_DEADLINE_SECONDS)
        puts = [request for request in self.fake.registry.requests if "/manifests/" in request["path"]]
        self.assertEqual(sum(request["method"] == "PUT" for request in puts), 2)

    def test_push_sends_no_request_past_its_deadline_and_each_waits_at_most_the_time_left(self):
        # Each reading of the fake clock (two per exchange) moves it 70 seconds: the deadline passes partway through
        # the push, the last request getting only the minute left.
        clock = Clock(tick=70.0)
        registry = bundle_image.Registry(NAME, base=self.fake.registry.base, sleep=clock.sleep, clock=clock)
        recorded = Timeouts(registry.opener)
        registry.opener = recorded
        with self.assertRaisesRegex(bundle_image.ImageError, "^BUNDLE_IMAGE_DEADLINE$"):
            bundle_image.push(registry, self.tar, SOURCE, USER, PASSWORD, expected=bundle_tar.digest(self.tar))
        self.assertFalse(self.fake.manifests)
        self.assertTrue(recorded.seen)
        self.assertTrue(all(0 < timeout <= bundle_image.TIMEOUT_SECONDS for timeout in recorded.seen), recorded.seen)
        self.assertEqual(recorded.seen[-1], 60.0)
        self.assertEqual(len(self.fake.registry.requests), len(recorded.seen))
        # Without a deadline (a pull whose caller set none), a request waits TIMEOUT_SECONDS.
        self.assertEqual(self.registry().remaining(), bundle_image.TIMEOUT_SECONDS)

    def test_push_refuses_a_tar_of_another_commit_or_one_write_did_not_make_before_any_request(self):
        with self.assertRaisesRegex(bundle_image.ImageError, "^BUNDLE_IMAGE_SOURCE_MISMATCH$"):
            self.push(sha="b" * 40)
        (self.base / "other.tar").write_bytes(self.tar.read_bytes()[:-2048])
        with self.assertRaises(bundle_tar.BundleTarError):
            self.push(self.base / "other.tar")
        self.assertFalse(self.fake.registry.requests)

    def test_push_takes_only_the_tar_the_bundle_job_packed_before_any_request(self):
        digest, size = bundle_tar.digest(self.tar)
        # A well-formed tar of the same commit under the artifact's name, but not the bytes the bundle job answered.
        other = self.base / "other.tar"
        bundle_tar.write(fixture_bundle(self.base / "other", SOURCE, {"runtime.json": b"{}"}), other)
        for tar, expected in ((other, (digest, size)), (self.tar, (digest, size + 1)), (self.tar, ("0" * 64, size))):
            with (
                self.subTest(expected=expected),
                self.assertRaisesRegex(bundle_image.ImageError, "^BUNDLE_IMAGE_NOT_PACKED$"),
            ):
                self.push(tar, expected=expected)
        self.assertFalse(self.fake.registry.requests)
        for sha256_hex, size_text in ((digest.upper(), str(size)), (digest, "0" + str(size)), ("", ""), (digest, "-1")):
            with (
                self.subTest(packed=(sha256_hex, size_text)),
                self.assertRaisesRegex(bundle_image.ImageError, "^BUNDLE_IMAGE_INPUT_INVALID$"),
            ):
                bundle_image.packed(sha256_hex, size_text)
        self.assertEqual(bundle_image.packed(digest, str(size)), (digest, size))

    def test_a_tag_that_names_another_image_is_never_moved(self):
        first = self.push()
        # The same commit packed again with other images (a later dispatched run): another tar, another digest.
        other = self.base / "other.tar"
        bundle_tar.write(fixture_bundle(self.base / "other", SOURCE, {"runtime.json": b"{}"}), other)
        self.fake.registry.requests.clear()
        with self.assertRaisesRegex(bundle_image.ImageError, "^BUNDLE_IMAGE_TAG_TAKEN$"):
            self.push(other)
        self.assertEqual(
            self.fake.manifests["vps-bundle-" + SOURCE],
            bundle_image.manifest(bundle_image.config(self.layer), self.layer, self.size),
        )
        self.assertFalse([request for request in self.fake.registry.requests if request["method"] in ("POST", "PUT")])
        # The same tar again is the same image: published again, nothing moves.
        self.assertEqual(self.push(), first)

    def test_no_redirect_or_upload_location_leaves_the_registry_s_scheme_and_the_token_stays_on_its_origin(self):
        class Opener:
            """Answers every request with a redirect to `location`, recording what was sent."""

            def __init__(self, location: str) -> None:
                self.location = location
                self.requests: list[tuple[str, str | None]] = []

            def open(self, request: urllib.request.Request, timeout: int) -> None:
                self.requests.append((request.full_url, request.get_header("Authorization")))
                headers = Message()
                headers["Location"] = self.location
                raise urllib.error.HTTPError(request.full_url, 307, "moved", headers, None)

        registry = bundle_image.Registry(NAME, base="https://registry.example.invalid", sleep=lambda seconds: None)
        registry.bearer = "synthetic-bearer"
        downgrade = Opener("http://registry.example.invalid/v2/elsewhere")
        registry.opener = downgrade
        with self.assertRaisesRegex(bundle_image.ImageError, "^BUNDLE_IMAGE_LOCATION_REFUSED$"):
            registry.get("manifests/x", "BUNDLE_IMAGE_PULL_FAILED")
        self.assertEqual(downgrade.requests, [(registry.url("manifests/x"), "Bearer synthetic-bearer")])
        self.assertTrue(registry.own("https://registry.example.invalid/token"))
        for other in ("http://registry.example.invalid/token", "https://cdn.example.invalid/blob"):
            self.assertFalse(registry.own(other))
        self.assertEqual(registry.follow(registry.url("blobs/x"), "/v2/y"), "https://registry.example.invalid/v2/y")
        with self.assertRaisesRegex(bundle_image.ImageError, "^BUNDLE_IMAGE_LOCATION_REFUSED$"):
            registry.follow(registry.base + "/", "http://registry.example.invalid/v2/upload")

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
        packed = ["--bundle-sha256", self.layer.removeprefix("sha256:"), "--bundle-bytes", str(self.size)]
        argv = ["push", "--tar", str(self.tar), "--sha", SOURCE, *packed, "--github-output", str(outputs)]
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
        failures = {
            "BUNDLE_IMAGE_CREDENTIALS_MISSING": ({"GITHUB_ACTOR": USER, "GH_TOKEN": ""}, argv),
            "BUNDLE_IMAGE_INPUT_INVALID": (environment, [*argv[:5], "--bundle-sha256", "", *argv[7:]]),
        }
        for code, (failing, arguments) in failures.items():
            printed = io.StringIO()
            with self.subTest(code=code), patch.dict(os.environ, failing), contextlib.redirect_stdout(printed):
                self.assertEqual(bundle_image.main(arguments), 1)
                first, warning = printed.getvalue().splitlines()
                self.assertEqual(json.loads(first)["code"], code)
                # The job continues on error until PR 7: the code is also a warning annotation.
                self.assertEqual(warning, f"::warning title=VPS bundle publish::{first}")


if __name__ == "__main__":
    unittest.main()
