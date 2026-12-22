"""Promotion starts only from the actual checkout and a matching loaded image."""

import io
import json
import os
import subprocess
import sys
import tarfile
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest.mock import patch

import build as image_build
import image as image_release

SHA = "a" * 40
IMAGE_ID = "sha256:" + "c" * 64
REPOSITORY = "ghcr.io/fixture/example-newsletter"
PINNED = f"{REPOSITORY}@sha256:" + "e" * 64


def tar(files):
    """A tar archive's bytes."""
    stream = io.BytesIO()
    with tarfile.open(fileobj=stream, mode="w") as archive:
        for name, content in files.items():
            member = tarfile.TarInfo(name)
            member.size = len(content)
            archive.addfile(member, io.BytesIO(content))
    return stream.getvalue()


def image_archive(source):
    """An image whose last layer holds what the service reads as its own commit."""
    identity = json.dumps({"source_sha": source}).encode()
    layers = {"base.tar": tar({}), "identity.tar": tar({"opt/newsletter/build-info.json": identity})}
    return tar({"manifest.json": json.dumps([{"Layers": list(layers)}]).encode(), **layers})


def docker_prints(*outputs):
    return patch.object(image_release.subprocess, "check_output", side_effect=[f"{output}\n" for output in outputs])


class ImageBuildIdentityTests(unittest.TestCase):
    def test_synthetic_zero_and_malformed_sha_never_start_tools(self):
        with patch.object(image_build.subprocess, "check_output") as run:
            for value in ("0" * 40, "HEAD", "a" * 39):
                with self.subTest(sha=value), self.assertRaises(ValueError):
                    image_build.build("newsletter", value)
            run.assert_not_called()

    def test_another_checkout_is_rejected_before_bazel_or_docker(self):
        with (
            patch.object(image_build.subprocess, "check_output", return_value="b" * 40 + "\n") as read,
            patch.object(image_build.subprocess, "run") as run,
        ):
            with self.assertRaisesRegex(ValueError, "checked-out HEAD"):
                image_build.build("newsletter", "a" * 40)
            self.assertEqual(read.call_count, 1)
            run.assert_not_called()

    def test_an_app_without_an_image_never_starts_tools(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            (root / "links").mkdir()
            (root / "links/app.toml").write_text('target = "cloudflare"\n')
            with (
                patch.object(image_build, "ROOT", root),
                patch.object(image_build.subprocess, "check_output") as run,
            ):
                for service in ("links", "unknown", "../links", ""):
                    with self.subTest(service=service), self.assertRaisesRegex(ValueError, "A service"):
                        image_build.build(service, SHA)
                run.assert_not_called()

    def loaded(self, revision, installed=SHA):
        """Build commit a… while Docker loads an image of `revision` whose files name `installed`: the result or the
        error, and the commands run."""
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        root = Path(temporary.name)
        (root / ".bazelversion").write_text("9.4.0\n")
        (root / "config").mkdir()
        (root / "config/cloud.toml").write_text('repository = "fixture/example"\n')
        (root / "newsletter").mkdir()
        (root / "newsletter/app.toml").write_text('target = "vps"\n')
        (root / "image.tar").write_bytes(image_archive(installed))
        image = {"id": IMAGE_ID, "revision": revision, "source": "https://github.com/fixture/example"}
        outputs = [SHA + "\n", "bazel 9.4.0\n", "image.tar\n", json.dumps(image)]
        with (
            patch.object(image_build, "ROOT", root),
            patch.object(image_build.subprocess, "check_output", side_effect=outputs),
            patch.object(image_build.subprocess, "run") as run,
        ):
            try:
                result = image_build.build("newsletter", SHA)
            except ValueError as error:
                result = str(error)
        return result, [call.args[0] for call in run.call_args_list]

    def test_only_a_loaded_image_of_the_checkout_is_tagged(self):
        result, commands = self.loaded("b" * 40)
        self.assertIn("identity does not match", result)
        self.assertFalse([command for command in commands if command[:2] == ["docker", "tag"]])
        result, commands = self.loaded(SHA)
        tag = f"newsletter-ci:{SHA}"
        self.assertEqual(result, {"source_sha": SHA, "service": "newsletter", "image_id": IMAGE_ID, "tag": tag})
        self.assertEqual(commands[-1], ["docker", "tag", IMAGE_ID, tag])

    def test_an_image_whose_files_name_another_commit_is_not_loaded(self):
        result, commands = self.loaded(SHA, installed="b" * 40)
        self.assertIn("installed identity does not match", result)
        self.assertFalse([command for command in commands if command[:2] == ["docker", "load"]])


class ImageReleaseTests(unittest.TestCase):
    def test_inspect_and_registry_digest_validate_docker_outputs(self):
        with docker_prints(IMAGE_ID, "not-a-digest"):
            self.assertEqual(image_release.inspect("newsletter:ci"), IMAGE_ID)
            with self.assertRaisesRegex(ValueError, "Invalid tested image ID"):
                image_release.inspect("newsletter:ci")
        with docker_prints(json.dumps([PINNED, "other/repo@sha256:" + "f" * 64])):
            self.assertEqual(image_release.registry_digest(f"{REPOSITORY}:service", REPOSITORY), PINNED)
        for digests in ([], [PINNED, f"{REPOSITORY}@sha256:" + "1" * 64]):
            with (
                self.subTest(digests=digests),
                docker_prints(json.dumps(digests)),
                self.assertRaisesRegex(ValueError, "Published registry digest is unavailable or ambiguous"),
            ):
                image_release.registry_digest(f"{REPOSITORY}:service", REPOSITORY)

    def test_save_verify_and_publish_enforce_manifest_and_checksum_integrity(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            saved = root / "artifact"

            def docker(command, check=False):
                if command[:3] == ["docker", "save", "--output"]:
                    Path(command[3]).write_bytes(b"tested-tar-stream")

            with docker_prints(IMAGE_ID), patch.object(image_release.subprocess, "run", side_effect=docker):
                image_release.save("newsletter-ci:" + SHA, SHA, saved)
            manifest = image_release.verify(SHA, saved)
            self.assertEqual((manifest["sha"], manifest["image_id"]), (SHA, IMAGE_ID))

            with (
                docker_prints(IMAGE_ID, json.dumps([PINNED])),
                patch.object(image_release.subprocess, "run") as run,
                redirect_stdout(io.StringIO()),
            ):
                receipt = image_release.publish(SHA, saved, REPOSITORY)
            self.assertEqual(receipt, {"source_sha": SHA, "tested_image_id": IMAGE_ID, "image": PINNED})
            self.assertEqual(len(run.call_args_list), 5)
            with (
                docker_prints("sha256:" + "9" * 64),
                patch.object(image_release.subprocess, "run"),
                self.assertRaisesRegex(ValueError, "Loaded image differs from the tested image"),
            ):
                image_release.publish(SHA, saved, REPOSITORY)

            oversized, symlink = root / "oversized", root / "symlink-dir"
            oversized.mkdir()
            (oversized / "image.tar").write_bytes(b"x")
            (oversized / "manifest.json").write_text(" " * 2049)
            symlink.symlink_to(saved)
            for sha, directory, error in (
                ("f" * 40, saved, "identity or checksum mismatch"),
                (SHA, oversized, "Invalid release manifest"),
                (SHA, symlink, "missing or unsafe"),
            ):
                with self.subTest(error=error), self.assertRaisesRegex(ValueError, error):
                    image_release.verify(sha, directory)
            (saved / "image.tar").write_bytes(b"tampered-tar-stream")
            with self.assertRaisesRegex(ValueError, "identity or checksum mismatch"):
                image_release.verify(SHA, saved)

    @staticmethod
    def cli(command, sha, directory, *options):
        with patch.object(sys, "argv", ["image.py", command, "--sha", sha, "--directory", str(directory), *options]):
            image_release.main()

    def test_main_save_and_publish_cli_branches(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            saved, receipt_file, output = root / "saved", root / "receipt.json", root / "github_output.txt"
            for sha in ("bad-sha", SHA):  # a commit that is none; no image to save
                with self.subTest(sha=sha), redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                    self.cli("save", sha, saved)
            with patch.object(image_release, "save") as save:
                self.cli("save", SHA, saved, "--image", "newsletter-ci:" + SHA)
            save.assert_called_once_with("newsletter-ci:" + SHA, SHA, saved)

            name, digest = "ghcr.io/ziyixi/todofy-platform", "sha256:" + "e" * 64
            receipt = {"source_sha": SHA, "tested_image_id": IMAGE_ID, "image": f"{name}@{digest}"}
            options = ("--service", "platform", "--receipt", str(receipt_file), "--github-output")
            with patch.object(image_release, "publish", return_value=receipt) as publish:
                with patch.dict(os.environ, {"GITHUB_OUTPUT": str(output)}):
                    self.cli("publish", SHA, saved, *options)
                publish.assert_called_once_with(SHA, saved, name, "service")
                self.assertEqual(json.loads(receipt_file.read_text()), receipt)
                self.assertEqual(output.read_text(), f"image={name}@{digest}\nname={name}\ndigest={digest}\n")
                # books-convert keeps its images in the platform's package, under its own tags.
                publish.reset_mock()
                self.cli("publish", SHA, saved, "--service", "books-convert")
                publish.assert_called_once_with(SHA, saved, name, "books-convert")
                with (
                    patch.dict(os.environ, {}, clear=True),
                    self.assertRaisesRegex(ValueError, "Missing Actions output file"),
                ):
                    self.cli("publish", SHA, saved, "--service", "platform", "--github-output")
                with redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):  # no service named
                    self.cli("publish", SHA, saved)

    def test_push_image_retries_transient_errors_with_exponential_backoff(self):
        target = "ghcr.io/fixture/example-platform:service-" + "a" * 40
        delays: list[float] = []
        stderr = io.StringIO()
        stdout = io.StringIO()
        side_effects = [
            subprocess.CalledProcessError(1, ["docker", "push", target], output="bc237119e87f: Pushed\nunknown blob\n"),
            subprocess.CalledProcessError(
                1, ["docker", "push", target], output="received unexpected HTTP status: 502 Bad Gateway\n"
            ),
            subprocess.CompletedProcess(["docker", "push", target], 0, stdout="latest: digest: sha256:abc\n"),
        ]
        with (
            patch.object(image_release.subprocess, "run", side_effect=side_effects) as run,
            redirect_stdout(stdout),
            redirect_stderr(stderr),
        ):
            image_release.push_image(target, max_attempts=4, initial_backoff=2.0, sleep=delays.append)
        self.assertEqual(run.call_count, 3)
        self.assertEqual(delays, [2.0, 4.0])
        self.assertIn("latest: digest: sha256:abc", stdout.getvalue())
        self.assertIn("unknown blob", stderr.getvalue())
        self.assertIn("retrying in 2.0s", stderr.getvalue())
        self.assertIn("retrying in 4.0s", stderr.getvalue())

    def test_push_image_fails_fast_on_non_transient_errors_and_exhausted_retries(self):
        target = "ghcr.io/fixture/example-platform:service"
        for output in ("denied: permission_denied\n", "unauthorized: authentication required\n", ""):
            delays: list[float] = []
            with (
                self.subTest(output=output),
                patch.object(
                    image_release.subprocess,
                    "run",
                    side_effect=subprocess.CalledProcessError(1, ["docker", "push", target], output=output),
                ) as run,
                redirect_stderr(io.StringIO()),
                self.assertRaises(subprocess.CalledProcessError),
            ):
                image_release.push_image(target, max_attempts=4, initial_backoff=2.0, sleep=delays.append)
            self.assertEqual(run.call_count, 1)
            self.assertEqual(delays, [])

        exhausted_delays: list[float] = []
        with (
            patch.object(
                image_release.subprocess,
                "run",
                side_effect=subprocess.CalledProcessError(1, ["docker", "push", target], stderr="BLOB_UPLOAD_UNKNOWN"),
            ) as run,
            redirect_stderr(io.StringIO()),
            self.assertRaises(subprocess.CalledProcessError),
        ):
            image_release.push_image(target, max_attempts=4, initial_backoff=2.0, sleep=exhausted_delays.append)
        self.assertEqual(run.call_count, 4)
        self.assertEqual(exhausted_delays, [2.0, 4.0, 8.0])

        with self.assertRaisesRegex(ValueError, "max_attempts"):
            image_release.push_image(target, max_attempts=0)
