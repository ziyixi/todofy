"""Host converge status reader tests against contracts/host-converge-v1 fixtures."""

from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

from personal_cloud.observer import host_converge
from ziyixi_proto.fleet.telemetry.v1.host_report_pb import HostConvergeObservation
from ziyixi_proto.wire_json import from_wire, to_wire

ROOT = Path(__file__).resolve().parents[3]
CONTRACT = ROOT / "contracts/host-converge-v1/fixtures"


class HostConvergeObserverTests(unittest.TestCase):
    def test_missing_mount_returns_none_and_empty_mount_is_unarmed(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            self.assertIsNone(host_converge.host_converge_status(root / "missing"))
            mount = root / "host-converge"
            mount.mkdir()
            value = host_converge.host_converge_status(mount)
            self.assertEqual(value, {"armed": False})
            decoded = from_wire(HostConvergeObservation, value, strict=True).message
            self.assertEqual(to_wire(decoded), {"armed": False})

    def test_reads_contract_fixtures_and_never_exposes_root_nonce(self):
        for fixture in sorted(CONTRACT.glob("status-*.json")):
            with self.subTest(fixture=fixture.name), tempfile.TemporaryDirectory() as directory:
                status_dir = Path(directory) / "status"
                status_dir.mkdir()
                (status_dir / "protocol").write_bytes((CONTRACT / "protocol").read_bytes())
                (status_dir / "status.json").write_bytes(fixture.read_bytes())
                (status_dir / "arm.json").write_bytes((CONTRACT / "arm.json").read_bytes())
                (status_dir / "arm-refusal.json").write_bytes((CONTRACT / "arm-refusal.json").read_bytes())
                value = host_converge.host_converge_status(Path(directory))
                self.assertIsNotNone(value)
                assert value is not None
                self.assertTrue(value["armed"])
                self.assertIn("agent", value)
                self.assertNotIn("root_nonce", value["agent"])
                self.assertIn("arm", value)
                self.assertIn("arm_refusal", value)
                decoded = from_wire(HostConvergeObservation, value, strict=True).message
                wire = to_wire(decoded)
                self.assertEqual(wire["agent"]["state"], json.loads(fixture.read_text())["state"])
                self.assertEqual(wire["arm"]["mode"], "first")
                self.assertEqual(wire["arm_refusal"]["code"], "ARM_BASELINE_UNKNOWN")

    def test_ignores_symlinks_wrong_marker_and_malformed_files(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            status_dir = root / "status"
            status_dir.mkdir()
            secret = root / "secret"
            secret.write_bytes((CONTRACT / "protocol").read_bytes())
            (status_dir / "protocol").symlink_to(secret)
            (status_dir / "status.json").write_text('{"protocol":"host-converge-v2"}\n', encoding="utf-8")
            (status_dir / "arm.json").write_text('{"mode":"invalid"}\n', encoding="utf-8")
            (status_dir / "arm-refusal.json").write_text("not json", encoding="utf-8")
            value = host_converge.host_converge_status(root)
            self.assertEqual(value, {"armed": False})

    def test_empty_refusal_sha256_is_omitted_for_private_files(self):
        with tempfile.TemporaryDirectory() as directory:
            status_dir = Path(directory) / "status"
            status_dir.mkdir()
            raw = json.loads((CONTRACT / "arm-refusal.json").read_text())
            raw["refused"] = [{"category": "k3s_config", "sha256": ""}]
            (status_dir / "arm-refusal.json").write_text(json.dumps(raw) + "\n", encoding="utf-8")
            value = host_converge.host_converge_status(Path(directory))
            assert value is not None
            self.assertEqual(value["arm_refusal"]["refused"], [{"category": "k3s_config"}])
            from_wire(HostConvergeObservation, value, strict=True)


if __name__ == "__main__":
    unittest.main()
