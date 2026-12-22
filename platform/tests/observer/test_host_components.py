"""The pinned host components against the image's versions: states only, from synthetic inputs."""

from __future__ import annotations

import json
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

    def versions(self, value):
        resource = patch.object(host_components, "files")
        files = resource.start()
        self.addCleanup(resource.stop)
        files.return_value.joinpath.return_value.read_text.return_value = (
            value if isinstance(value, str) else json.dumps(value)
        )

    def test_the_report_carries_the_state_from_the_baked_pin_or_nothing(self):
        self.versions({"k3s": {"version": PIN}})
        self.assertEqual(host_components.host_components(["v1.36.0+k3s1"]), [{"component": "k3s", "state": "outdated"}])
        for invalid in ("not json", {}, {"k3s": {"version": "1.37"}}, {"k3s": {"version": 137}}, " " * 20_000):
            with self.subTest(invalid=str(invalid)[:40]):
                self.versions(invalid)
                self.assertIsNone(host_components.k3s_pin())
                self.assertIsNone(host_components.host_components(["v1.37.1+k3s1"]))

    def test_the_repository_pin_is_readable_by_the_observer(self):
        """platform/versions.json, which the image bakes beside the package, holds the shape the observer reads."""
        self.versions((Path(__file__).absolute().parents[2] / "versions.json").read_text())
        self.assertIsNotNone(host_components.k3s_pin())


if __name__ == "__main__":
    unittest.main()
