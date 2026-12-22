"""The pinned K3s binary uses synthetic downloads and isolated paths, never real services."""

import hashlib
import io
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).absolute().parents[3] / "tools/vps-bootstrap"))

import binaries
import cluster
import host
import install

import config

CONTENT = b"synthetic official K3s executable"
EXPECTED = hashlib.sha256(CONTENT).hexdigest()
URL = "https://github.example/k3s"


class Response(io.BytesIO):
    def geturl(self):
        return "https://release-assets.githubusercontent.com/synthetic-public-asset"


class BinaryTests(unittest.TestCase):
    def setUp(self):
        self.base = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.binary = self.base / "k3s"
        self.enterContext(patch.object(os, "fchown"))

    def fetch(self, opener):
        with patch.object(binaries.urllib.request, "build_opener", return_value=opener):
            binaries.pinned_binary(self.binary, URL, EXPECTED, "FOREIGN_K3S_INSTALLATION")

    def download(self, content=CONTENT):
        opener = Mock()
        opener.open.return_value = Response(content)
        return opener

    def nothing_left(self):
        self.assertFalse(list(self.base.glob(".personal-cloud-*")))

    def test_the_pinned_binary_is_downloaded_once_and_reused(self):
        opener = self.download()
        self.fetch(opener)
        self.assertEqual(self.binary.read_bytes(), CONTENT)
        self.assertEqual(self.binary.stat().st_mode & 0o777, 0o755)
        with patch.object(host, "write_file", side_effect=AssertionError("rewrite")):
            self.fetch(opener)
        opener.open.assert_called_once_with(URL, timeout=30)
        self.nothing_left()

    def test_a_foreign_binary_is_refused_before_any_download(self):
        self.binary.write_bytes(b"foreign installation")
        opener = self.download()
        with self.assertRaisesRegex(config.BootstrapError, "FOREIGN_K3S_INSTALLATION"):
            self.fetch(opener)
        opener.open.assert_not_called()
        self.assertEqual(self.binary.read_bytes(), b"foreign installation")

    def test_a_symlinked_binary_is_refused(self):
        self.binary.symlink_to(self.base / "missing")
        with self.assertRaisesRegex(config.BootstrapError, "HOST_SYMLINK_REFUSED"):
            self.fetch(self.download())

    def test_a_bad_download_leaves_nothing(self):
        class OversizedChunk:
            def __len__(self):
                return 200 * 1024 * 1024 + 1

        interrupted, oversized, insecure = self.download(), self.download(), self.download()
        interrupted.open.return_value.read = Mock(side_effect=TimeoutError("synthetic"))
        oversized.open.return_value.read = Mock(return_value=OversizedChunk())
        insecure.open.return_value.geturl = Mock(return_value="http://insecure.example")
        for opener, error, message in (
            (self.download(b"bad"), config.BootstrapError, "BINARY_CHECKSUM_MISMATCH"),
            (interrupted, TimeoutError, "synthetic"),
            (oversized, config.BootstrapError, "BINARY_DOWNLOAD_TOO_LARGE"),
            (insecure, config.BootstrapError, "BINARY_SOURCE_INVALID"),
        ):
            with self.subTest(message=message), self.assertRaisesRegex(error, message):
                self.fetch(opener)
            self.assertFalse(self.binary.exists())
            self.nothing_left()
        with (
            patch.object(binaries.time, "monotonic", side_effect=[0, 601]),
            self.assertRaisesRegex(config.BootstrapError, "BINARY_DOWNLOAD_TOO_LARGE"),
        ):
            self.fetch(self.download())
        with patch.object(os, "replace", side_effect=OSError("synthetic")), self.assertRaises(OSError):
            self.fetch(self.download())
        self.assertFalse(self.binary.exists())
        self.nothing_left()

    def test_a_file_that_appears_during_the_download_is_kept(self):
        opener = self.download()

        def opening(*args, **kwargs):
            self.binary.write_bytes(b"preserve concurrent file")
            return Response(CONTENT)

        opener.open.side_effect = opening
        with self.assertRaisesRegex(config.BootstrapError, "MANAGED_FILE_CONFLICT"):
            self.fetch(opener)
        self.assertEqual(self.binary.read_bytes(), b"preserve concurrent file")
        self.nothing_left()

    def test_k3s_comes_from_its_own_release_at_the_pin(self):
        versions = {"k3s": {"version": "v1.37.1+k3s1", "linux_amd64_sha256": "a" * 64}}
        with patch.object(binaries, "pinned_binary") as downloader:
            cluster.pinned_binary(versions)
        downloader.assert_called_once_with(
            cluster.BINARY,
            "https://github.com/k3s-io/k3s/releases/download/v1.37.1%2Bk3s1/k3s",
            "a" * 64,
            "FOREIGN_K3S_INSTALLATION",
        )

    def test_preflight_refuses_a_foreign_unit_or_configuration(self):
        bundle = self.base / "bundle"
        (bundle / "units").mkdir(parents=True)
        for name in ("k3s.service", "k3s-config.yaml"):
            (bundle / "units" / name).write_text("synthetic\n")
        mapped = self.base / "host"
        mapped.mkdir()
        with (
            patch.object(os, "geteuid", return_value=0),
            patch.object(install.platform, "system", return_value="Linux"),
            patch.object(install.platform, "machine", return_value="x86_64"),
            patch.object(
                install.platform,
                "freedesktop_os_release",
                return_value={"ID": "ubuntu", "VERSION_ID": "24.04"},
            ),
            patch.object(install.shutil, "which", side_effect=lambda name: "/usr/bin/" + name),
            patch.object(install.observer_policy, "preflight"),
            patch.object(install.node_address, "preflight"),
            patch.object(host, "real_path", side_effect=lambda path: mapped / Path(path).name),
        ):
            install.preflight(bundle)
            for name, code in (("k3s.service", "SYSTEM_UNIT_CONFLICT"), ("config.yaml", "K3S_CONFIGURATION_CONFLICT")):
                (mapped / name).write_text("foreign")
                with self.subTest(name=name), self.assertRaisesRegex(config.BootstrapError, code):
                    install.preflight(bundle)
                (mapped / name).unlink()


if __name__ == "__main__":
    unittest.main()
