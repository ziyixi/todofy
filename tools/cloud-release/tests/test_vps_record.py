import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).absolute().parents[1]))
from api import ReleaseError
from vps_record import receipt

SHA = "a" * 40
UUID = "6b1c2d3e-4f5a-4b6c-8d7e-9f0a1b2c3d4e"


class EvidenceTests(unittest.TestCase):
    def read(self, value):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "evidence.json"
            path.write_text(json.dumps(value))
            with patch.dict(os.environ, {"GITHUB_REPOSITORY": "example/cloud"}):
                return receipt(path)

    def value(self, workload="platform-runtime", **target):
        return {
            "source_sha": SHA,
            "release": "releases/" + UUID,
            "etag": "sha256:" + "e" * 64,
            "phase": "ready",
            "targets": [
                {
                    "workload_key": workload,
                    "image_digest": "sha256:" + "b" * 64,
                    "source_sha": SHA,
                    "request_id": UUID,
                    **target,
                }
            ],
        }

    def test_each_workloads_receipt_names_its_own_deployment(self):
        for workload, app in (
            ("platform-runtime", "platform"),
            ("newsletter", "newsletter"),
            ("codex-gateway", "codex-gateway"),
            ("books-convert", "books-convert"),
        ):
            value = self.value(workload)
            self.assertEqual(self.read(value), (app, value))

    def test_held_partial_or_private_receipts_are_not_recorded(self):
        both = self.value()["targets"] + self.value("newsletter")["targets"]
        for change in ({"phase": "held"}, {"targets": []}, {"targets": both}, {"token": "synthetic"}, {"etag": "3"}):
            with self.subTest(change=change), self.assertRaises(ReleaseError):
                self.read({**self.value(), **change})

    def test_another_source_request_workload_or_a_mutable_tag_is_refused(self):
        for change in (
            {"source_sha": "c" * 40},
            {"image_digest": "latest"},
            {"request_id": "unknown"},
            {"request_id": UUID.replace("6b1c", "7b1c")},
            {"workload_key": "website"},
        ):
            with self.subTest(change=change), self.assertRaises(ValueError):
                self.read(self.value(**change))


if __name__ == "__main__":
    unittest.main()
