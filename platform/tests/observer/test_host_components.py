"""The pinned host components against the image's versions: states only, from synthetic inputs."""

from __future__ import annotations

import hashlib
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from personal_cloud.observer import host_components

PIN = "v1.37.1+k3s1"


class HostComponentTests(unittest.TestCase):
    def test_k3s_is_outdated_only_below_the_pin_and_unknown_when_unreadable(self):
        state = host_components.k3s_state
        self.assertEqual(state(["v1.37.1+k3s1"], PIN), "current")
        self.assertEqual(state(["v1.38.0+k3s1", "v1.37.1+k3s2"], PIN), "current")
        for older in ("v1.37.1+k3s0", "v1.37.0+k3s9", "v1.36.9+k3s1", "v0.99.99+k3s9"):
            with self.subTest(older=older):
                self.assertEqual(state([older], PIN), "outdated")
                self.assertEqual(state(["v1.38.0+k3s1", older], PIN), "outdated")
        for unreadable in ([], None, [None], ["1.37.1"], ["v1.37.1"], ["v1.37.1+k3s1 extra"], [7]):
            with self.subTest(versions=unreadable):
                self.assertEqual(state(unreadable, PIN), "unknown")
        self.assertEqual(state(["v1.37.1+k3s1"], "not-a-version"), "unknown")

    def test_the_connector_is_current_only_as_the_pinned_build(self):
        with tempfile.TemporaryDirectory() as directory:
            binary = Path(directory) / "cloudflared"
            binary.write_bytes(b"synthetic connector build")
            pinned = hashlib.sha256(b"synthetic connector build").hexdigest()
            self.assertEqual(host_components.connector_state(pinned, binary), "current")
            self.assertEqual(host_components.connector_state("0" * 64, binary), "outdated")
            binary.write_bytes(b"")
            self.assertEqual(host_components.connector_state(pinned, binary), "unknown")
            self.assertEqual(host_components.connector_state(pinned, Path(directory) / "missing"), "unknown")
            binary.write_bytes(b"x" * 16)
            with patch.object(host_components, "CONNECTOR_MAX_BYTES", 8):
                self.assertEqual(host_components.connector_state(pinned, binary), "unknown")

    def test_the_connector_directory_resolves_active_ab_slot_and_falls_back_to_legacy_binary(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            old_bytes = b"old connector build"
            new_bytes = b"new connector build"
            old_sha = hashlib.sha256(old_bytes).hexdigest()
            new_sha = hashlib.sha256(new_bytes).hexdigest()
            # Pre-A/B host: no active-slot file, only legacy cloudflared binary.
            (root / "cloudflared").write_bytes(old_bytes)
            self.assertEqual(host_components.connector_state(old_sha, root), "current")
            self.assertEqual(host_components.connector_state(new_sha, root), "outdated")
            # A/B host: active-slot points to slot b while slot a holds the previous build.
            (root / "slots/a").mkdir(parents=True)
            (root / "slots/b").mkdir(parents=True)
            (root / "slots/a/cloudflared").write_bytes(old_bytes)
            (root / "slots/b/cloudflared").write_bytes(new_bytes)
            (root / "active-slot").write_text("b\n", encoding="utf-8")
            self.assertEqual(host_components.connector_state(new_sha, root), "current")
            self.assertEqual(host_components.connector_state(old_sha, root), "outdated")
            # Invalid active-slot name fails closed as unknown.
            (root / "active-slot").write_text("../etc\n", encoding="utf-8")
            self.assertEqual(host_components.connector_state(new_sha, root), "unknown")

    def versions(self, value):
        resource = patch.object(host_components, "files")
        files = resource.start()
        self.addCleanup(resource.stop)
        files.return_value.joinpath.return_value.read_text.return_value = (
            value if isinstance(value, str) else json.dumps(value)
        )

    def test_the_report_carries_states_from_the_baked_pins_or_nothing(self):
        connector = hashlib.sha256(b"synthetic connector build").hexdigest()
        self.versions({"k3s": {"version": PIN}, "cloudflared": {"linux_amd64_sha256": connector}})
        with patch.object(host_components, "connector_state", return_value="current") as read:
            self.assertEqual(
                host_components.host_components(["v1.36.0+k3s1"], connector=True),
                [{"component": "k3s", "state": "outdated"}, {"component": "cloudflared", "state": "current"}],
            )
            read.assert_called_once_with(connector)
            self.assertEqual(
                host_components.host_components(["v1.37.1+k3s1"], connector=False),
                [{"component": "k3s", "state": "current"}],
            )
        for invalid in (
            "not json",
            {},
            {"k3s": {"version": "1.37"}, "cloudflared": {"linux_amd64_sha256": connector}},
            {"k3s": {"version": PIN}, "cloudflared": {"linux_amd64_sha256": "ABC"}},
            " " * 20_000,
        ):
            with self.subTest(invalid=str(invalid)[:40]):
                self.versions(invalid)
                self.assertIsNone(host_components.pins())
                self.assertIsNone(host_components.host_components(["v1.37.1+k3s1"], connector=True))

    def test_the_repository_pins_are_readable_by_the_observer(self):
        """platform/versions.json, which the image bakes beside the package, holds the shapes the observer reads."""
        self.versions((Path(__file__).absolute().parents[2] / "versions.json").read_text())
        self.assertIsNotNone(host_components.pins())


if __name__ == "__main__":
    unittest.main()
