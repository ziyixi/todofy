"""host_input.py finds the host intent main's CI signed for the platform release's commit and checks it, its token and
its bundle image before Deploy's host converge job hands it on; anything else is one code, and it always exits 0."""

import base64
import contextlib
import io
import json
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest import mock

import bundle_image
import bundle_tar
import desired
import host_input
from api import ReleaseError

REPO = "Owner/Cloud"
BASE = "/repos/Owner/Cloud"
REPOSITORY_ID = "123456"
SOURCE = "a" * 40
OTHER = "b" * 40
BUNDLE = "e" * 64
SIZE = 40960
ENVIRON = {"GITHUB_REPOSITORY": REPO, "GITHUB_REPOSITORY_ID": REPOSITORY_ID, "GITHUB_TOKEN": "synthetic"}
DIGEST = "sha256:" + "9" * 64


def intent(
    *,
    epoch: int = 1,
    repository_id: str = REPOSITORY_ID,
    source_sha: str = SOURCE,
    sequence: int = 42,
    bundle_sha256: str = BUNDLE,
    bundle_bytes: int = SIZE,
) -> bytes:
    return bundle_tar.intent(
        epoch=epoch,
        repository_id=repository_id,
        source_sha=source_sha,
        sequence=sequence,
        bundle_sha256=bundle_sha256,
        bundle_bytes=bundle_bytes,
    )


def token(audience: object) -> bytes:
    def part(value: object) -> str:
        return base64.urlsafe_b64encode(json.dumps(value).encode()).decode().rstrip("=")

    return f"{part({'alg': 'RS256'})}.{part({'aud': audience})}.c2lnbmF0dXJl".encode()


def archive(files: dict[str, bytes]) -> bytes:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as bundle:
        for name, body in files.items():
            bundle.writestr(name, body)
    return buffer.getvalue()


def ci_run(identifier: int, **changes) -> dict:
    value = {
        "id": identifier,
        "head_sha": SOURCE,
        "head_branch": "main",
        "event": "push",
        "conclusion": "success",
    }
    return value | changes


def pushed(digest: str = "sha256:" + BUNDLE, size: int = SIZE) -> dict:
    """The manifest bundle_image.py pushes for that tar."""
    return json.loads(bundle_image.manifest(b"{}", digest, size))


class FakeApi:
    """CI's runs at SOURCE and each run's artifacts by name; `zips` maps an artifact ID to its archive."""

    def __init__(self, runs=None, artifacts=None, zips=None):
        self.runs = [ci_run(7001)] if runs is None else runs
        self.artifacts = {7001: [{"id": 801, "expired": False}]} if artifacts is None else artifacts
        good = intent()
        self.zips = {801: archive({"intent.json": good, "token": token(bundle_tar.audience(good))})}
        self.zips |= zips or {}
        self.paths = []

    def call(self, path):
        self.paths.append(path)
        if path in (
            f"{BASE}/actions/workflows/ci.yml/runs?head_sha={SOURCE}&per_page=20",
            f"{BASE}/actions/workflows/ci.yml/runs?branch=main&per_page=30",
        ):
            return {"workflow_runs": self.runs}
        prefix = f"{BASE}/actions/runs/"
        if path.startswith(prefix) and "/artifacts?name=vps-host-intent-" in path:
            run_id = int(path[len(prefix) :].split("/", 1)[0])
            return {"artifacts": self.artifacts.get(run_id, [])}
        raise ReleaseError("PROVIDER_HTTP_404")

    def download(self, path):
        self.paths.append(path)
        return self.zips[int(path.removeprefix(f"{BASE}/actions/artifacts/").removesuffix("/zip"))]


class HostInput(unittest.TestCase):
    def setUp(self):
        self.reads = []
        self.verified = []
        self.manifest = pushed()

    def read(self, name, tag):
        self.reads.append((name, tag))
        return DIGEST, self.manifest

    def verify(self, repository, image, source):
        self.verified.append((repository, image, source))
        return True

    def run_main(self, api, environ=None, source=SOURCE):
        with (
            tempfile.TemporaryDirectory() as directory,
            mock.patch.object(desired, "registry_manifest", self.read),
            mock.patch.object(desired, "attested", self.verify),
        ):
            out = Path(directory) / "intent"
            output = Path(directory) / "output"
            stdout = io.StringIO()
            arguments = ["--source", source, "--out", str(out), "--github-output", str(output)]
            with contextlib.redirect_stdout(stdout):
                status = host_input.main(arguments, environ or ENVIRON, api.download, api)
            files = {path.name: path.read_bytes() for path in out.iterdir()} if out.exists() else {}
            self.assertEqual(status, 0)
            return stdout.getvalue().splitlines(), output.read_text(), files

    def assert_skipped(self, code, api, level="warning", **options):
        lines, output, files = self.run_main(api, **options)
        self.assertEqual(lines[0], f"::{level} title=VPS host converge::{code}")
        self.assertEqual(json.loads(lines[1])["code"], code)
        self.assertEqual((output, files), ("found=false\n", {}))

    def test_the_newest_green_run_s_intent_is_checked_and_written(self):
        api = FakeApi(runs=[ci_run(7001), ci_run(7005, event="workflow_dispatch")], artifacts={7005: [{"id": 801}]})
        lines, output, files = self.run_main(api)
        self.assertEqual(output, "found=true\n")
        good = intent()
        self.assertEqual(files, {"intent.json": good, "token": token(bundle_tar.audience(good))})
        line = json.loads(lines[0])
        self.assertEqual(
            line,
            {
                "event": "vps_host_input",
                "status": "found",
                "source": SOURCE,
                "run": 7005,
                "sequence": 42,
                "image": f"ghcr.io/owner/cloud-platform@{DIGEST}",
            },
        )
        # The tag of the platform package, read anonymously; the provenance of exactly that digest.
        self.assertEqual(self.reads, [("owner/cloud-platform", "vps-bundle-" + SOURCE)])
        self.assertEqual(self.verified, [(REPO, f"ghcr.io/owner/cloud-platform@{DIGEST}", SOURCE)])
        # The token is public, but the log needs nothing of it.
        self.assertNotIn(token(bundle_tar.audience(good)).decode(), "\n".join(lines))

    def test_a_commit_whose_ci_signed_nothing_is_a_notice(self):
        for name, api in (
            ("no run", FakeApi(runs=[])),
            ("no artifact", FakeApi(artifacts={})),
            ("expired", FakeApi(artifacts={7001: [{"id": 801, "expired": True}]})),
            ("failed run", FakeApi(runs=[ci_run(7001, conclusion="failure")])),
            ("branch", FakeApi(runs=[ci_run(7001, head_branch="feature")])),
            ("pull request", FakeApi(runs=[ci_run(7001, event="pull_request")])),
            ("other commit", FakeApi(runs=[ci_run(7001, head_sha=OTHER)])),
        ):
            with self.subTest(name):
                self.assert_skipped("HOST_INTENT_NOT_FOUND", api, level="notice")
        # An older green run at the commit still holds one when the newest does not.
        api = FakeApi(runs=[ci_run(7001), ci_run(7009)], artifacts={7001: [{"id": 801}], 7009: []})
        self.assertEqual(self.run_main(api)[1], "found=true\n")

    def test_the_intent_must_be_canonical_for_this_commit_and_repository_and_the_token_for_it(self):
        good = intent()
        for code, files in (
            ("HOST_INTENT_ARTIFACT_INVALID", {"intent.json": good + b"\n", "token": token(bundle_tar.audience(good))}),
            ("HOST_INTENT_ARTIFACT_INVALID", {"intent.json": b"[]", "token": b"x.y.z"}),
            ("HOST_INTENT_ARTIFACT_INVALID", {"intent.json": good}),
            ("HOST_INTENT_ARTIFACT_INVALID", {"intent.json": good, "token": b"x", "extra": b""}),
            (
                "HOST_INTENT_ARTIFACT_INVALID",
                {"intent.json": good.replace(b'"sequence":42', b'"sequence":"42"'), "token": b"a.b.c"},
            ),
            ("HOST_INTENT_SOURCE_MISMATCH", {"intent.json": intent(source_sha=OTHER), "token": b"a.b.c"}),
            ("HOST_INTENT_REPOSITORY_MISMATCH", {"intent.json": intent(repository_id="999"), "token": b"a.b.c"}),
            ("HOST_INTENT_TOKEN_INVALID", {"intent.json": good, "token": b"not a token"}),
            (
                "HOST_INTENT_TOKEN_MISMATCH",
                {"intent.json": good, "token": token(bundle_tar.audience(intent(sequence=41)))},
            ),
            ("HOST_INTENT_TOKEN_MISMATCH", {"intent.json": good, "token": token([bundle_tar.audience(good)])}),
        ):
            with self.subTest(code=code, files=sorted(files)):
                self.assert_skipped(code, FakeApi(zips={801: archive(files)}))
                self.assertEqual(self.reads, [])
        self.assert_skipped("HOST_INTENT_ARTIFACT_INVALID", FakeApi(zips={801: b"not a zip"}))

    def test_the_bundle_image_must_be_the_intent_s_one_layer_with_main_s_provenance(self):
        for code, manifest in (
            ("BUNDLE_IMAGE_MISMATCH", pushed(digest="sha256:" + "f" * 64)),
            ("BUNDLE_IMAGE_MISMATCH", pushed(size=SIZE + 1)),
            ("BUNDLE_IMAGE_MISMATCH", {"layers": [*pushed()["layers"], *pushed()["layers"]]}),
            ("BUNDLE_IMAGE_MISMATCH", {"manifests": []}),
        ):
            with self.subTest(code=code, manifest=manifest):
                self.manifest = manifest
                self.assert_skipped(code, FakeApi())
        self.manifest = pushed()
        for error, code in (("DEPLOY_IMAGE_MISSING", "BUNDLE_IMAGE_MISSING"), ("X", "BUNDLE_IMAGE_UNREADABLE")):
            with self.subTest(code=code):

                def read(name, tag, error=error):
                    raise desired.DesiredError(error)

                self.read = read
                self.assert_skipped(code, FakeApi())
        del self.read
        self.verify = lambda repository, image, source: False
        self.assert_skipped("BUNDLE_ATTESTATION_UNVERIFIED", FakeApi())

    def test_bad_inputs_and_an_unreadable_listing_are_warnings_never_a_failure(self):
        self.assert_skipped("HOST_INPUT_INVALID", FakeApi(), source="main")
        self.assert_skipped("HOST_INPUT_INVALID", FakeApi(), environ={**ENVIRON, "GITHUB_REPOSITORY_ID": "0x1"})

        class Broken(FakeApi):
            def call(self, path):
                raise ReleaseError("PROVIDER_HTTP_500")

        self.assert_skipped("HOST_INTENT_LOOKUP_UNAVAILABLE", Broken())

        class TooLarge(FakeApi):
            def download(self, path):
                raise ValueError("synthetic size bound")

        self.assert_skipped("HOST_INTENT_LOOKUP_UNAVAILABLE", TooLarge())
        self.assert_skipped("HOST_INTENT_LOOKUP_UNAVAILABLE", FakeApi(runs={"message": "synthetic"}))

    def run_latest_bundle(self, api, environ=None, head="", ancestor=None):
        with (
            tempfile.TemporaryDirectory() as directory,
            mock.patch.object(desired, "registry_manifest", self.read),
            mock.patch.object(desired, "attested", self.verify),
        ):
            output = Path(directory) / "output"
            stdout = io.StringIO()
            arguments = ["--latest-bundle", "--github-output", str(output)]
            if head:
                arguments.extend(["--head", head])
            with contextlib.redirect_stdout(stdout):
                status = host_input.main(arguments, environ or ENVIRON, api.download, api, ancestor)
            return status, stdout.getvalue().splitlines(), output.read_text()

    def test_latest_bundle_selects_newest_signed_green_run_up_to_head(self):
        newer = "c" * 40
        older = SOURCE
        ahead = "d" * 40
        api = FakeApi(
            runs=[
                ci_run(7010, head_sha=ahead),
                ci_run(7008, head_sha=newer),
                ci_run(7005, head_sha=older),
            ],
            artifacts={
                7010: [{"id": 809, "expired": False}],
                7008: [],
                7005: [{"id": 801, "expired": False}],
            },
        )
        status, lines, output = self.run_latest_bundle(
            api,
            head=newer,
            ancestor=lambda candidate, tip: candidate != ahead and tip == newer,
        )
        self.assertEqual(status, 0)
        self.assertEqual(
            output,
            f"found=true\nimage=ghcr.io/owner/cloud-platform@{DIGEST}\nsequence=42\nsource={older}\n",
        )
        self.assertEqual(
            json.loads(lines[0]),
            {
                "event": "vps_host_arm_input",
                "image": f"ghcr.io/owner/cloud-platform@{DIGEST}",
                "run": 7005,
                "sequence": 42,
                "source": older,
                "status": "found",
            },
        )
        self.assertEqual(self.verified, [(REPO, f"ghcr.io/owner/cloud-platform@{DIGEST}", older)])

    def test_latest_bundle_fails_closed_when_missing_or_unattested(self):
        status, lines, output = self.run_latest_bundle(FakeApi(artifacts={}))
        self.assertEqual(status, 1)
        self.assertEqual(lines[0], "::error title=VPS host arm::HOST_INTENT_NOT_FOUND")
        self.assertEqual(output, "found=false\n")
        self.verify = lambda repository, image, source: False
        status, lines, output = self.run_latest_bundle(FakeApi())
        self.assertEqual(status, 1)
        self.assertEqual(lines[0], "::error title=VPS host arm::BUNDLE_ATTESTATION_UNVERIFIED")
        self.assertEqual(output, "found=false\n")


if __name__ == "__main__":
    unittest.main()
