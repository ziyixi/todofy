"""Unit tests for the host control-plane cloudflared A/B slot upgrade helper."""

from __future__ import annotations

import hashlib
import http.server
import json
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).absolute().parents[3] / "tools/vps-bootstrap"))
import connector_upgrade


class ConnectorUpgradeTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root = Path(self.tmp.name).resolve()
        self.base_dir = root / "libexec"
        self.control_dir = root / "control"
        (self.base_dir / "slots/a").mkdir(parents=True)
        (self.base_dir / "slots/b").mkdir(parents=True)
        self.control_dir.mkdir(parents=True)
        self.initial_bytes = b"initial-cloudflared-v1"
        self.initial_sha = hashlib.sha256(self.initial_bytes).hexdigest()
        (self.base_dir / "slots/a/cloudflared").write_bytes(self.initial_bytes)
        (self.base_dir / "cloudflared").write_bytes(self.initial_bytes)
        (self.base_dir / "active-slot").write_text("a\n", encoding="utf-8")

    def _serve_payloads(self, payloads: dict[str, bytes]) -> str:
        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self) -> None:
                body = payloads.get(self.path)
                if body is None:
                    self.send_response(404)
                    self.end_headers()
                    return
                self.send_response(200)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *_args: object) -> None:
                pass

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        return f"http://127.0.0.1:{server.server_address[1]}"

    def test_good_upgrade_switches_slot_a_to_b_and_updates_compat_copy(self) -> None:
        new_bytes = b"upgraded-cloudflared-v2"
        new_sha = hashlib.sha256(new_bytes).hexdigest()
        origin = self._serve_payloads({"/cloudflared/2026.9.1/cloudflared-linux-amd64": new_bytes})
        (self.control_dir / "request.json").write_text(
            json.dumps({"version": "2026.9.1", "sha256": new_sha}), encoding="utf-8"
        )
        calls: list[tuple[str, ...]] = []

        def fake_systemctl(*args: str, check: bool = True) -> subprocess.CompletedProcess[bytes]:
            calls.append(args)
            return subprocess.CompletedProcess(["systemctl", *args], 0, b"", b"")

        def fake_http(url: str) -> tuple[int, str]:
            if url == "http://127.0.0.1:2002/ready":
                return 200, "ok"
            if url == "http://127.0.0.1:2002/metrics":
                return 200, "cloudflared_tunnel_ha_connections 4\n"
            return 404, ""

        result = connector_upgrade.run_upgrade(
            base_dir=self.base_dir,
            control_dir=self.control_dir,
            source_origin=origin,
            ready_timeout=2.0,
            poll_interval=0.01,
            systemctl_fn=fake_systemctl,
            is_active_fn=lambda _u: True,
            http_get_fn=fake_http,
            sleep_fn=lambda _s: None,
        )
        self.assertEqual(result["outcome"], "switched")
        self.assertEqual(result["active_slot"], "b")
        self.assertEqual((self.base_dir / "active-slot").read_text(encoding="utf-8").strip(), "b")
        self.assertEqual((self.base_dir / "slots/b/cloudflared").read_bytes(), new_bytes)
        self.assertEqual((self.base_dir / "cloudflared").read_bytes(), new_bytes)
        self.assertIn(("start", "cloudflared-platform@b.service"), calls)
        self.assertIn(("enable", "cloudflared-platform@b.service"), calls)
        self.assertIn(("disable", "--now", "cloudflared-platform@a.service"), calls)
        status = json.loads((self.control_dir / "status.json").read_text(encoding="utf-8"))
        self.assertEqual(status["outcome"], "switched")

        # Repeating the same request is an idempotent noop.
        noop = connector_upgrade.run_upgrade(
            base_dir=self.base_dir,
            control_dir=self.control_dir,
            source_origin=origin,
            systemctl_fn=fake_systemctl,
            is_active_fn=lambda _u: True,
            http_get_fn=fake_http,
        )
        self.assertEqual(noop["outcome"], "noop")

    def test_unhealthy_candidate_rolls_back_leaving_active_slot_untouched(self) -> None:
        bad_bytes = b"broken-cloudflared-v3"
        bad_sha = hashlib.sha256(bad_bytes).hexdigest()
        origin = self._serve_payloads({"/cloudflared/2026.9.2/cloudflared-linux-amd64": bad_bytes})
        (self.control_dir / "request.json").write_text(
            json.dumps({"version": "2026.9.2", "sha256": bad_sha}), encoding="utf-8"
        )
        calls: list[tuple[str, ...]] = []

        def fake_systemctl(*args: str, check: bool = True) -> subprocess.CompletedProcess[bytes]:
            calls.append(args)
            return subprocess.CompletedProcess(["systemctl", *args], 0, b"", b"")

        clock_ticks = iter([0.0, 0.5, 1.5, 2.5])

        # /ready is 200 but HA connections stays at 1 (< min 2) -> must roll back!
        def fake_http(url: str) -> tuple[int, str]:
            if url == "http://127.0.0.1:2002/ready":
                return 200, "ok"
            if url == "http://127.0.0.1:2002/metrics":
                return 200, "cloudflared_tunnel_ha_connections 1\n"
            return 404, ""

        result = connector_upgrade.run_upgrade(
            base_dir=self.base_dir,
            control_dir=self.control_dir,
            source_origin=origin,
            ready_timeout=2.0,
            poll_interval=0.01,
            systemctl_fn=fake_systemctl,
            is_active_fn=lambda _u: True,
            http_get_fn=fake_http,
            sleep_fn=lambda _s: None,
            clock_fn=lambda: next(clock_ticks, 10.0),
        )
        self.assertEqual(result["outcome"], "rolled_back")
        self.assertEqual(result["active_slot"], "a")
        self.assertEqual(result["failed_slot"], "b")
        self.assertEqual(result["reason"], "INSUFFICIENT_CONNECTIONS")
        self.assertEqual((self.base_dir / "active-slot").read_text(encoding="utf-8").strip(), "a")
        self.assertFalse((self.base_dir / "slots/b/cloudflared").exists())
        self.assertEqual((self.base_dir / "cloudflared").read_bytes(), self.initial_bytes)
        self.assertIn(("disable", "--now", "cloudflared-platform@b.service"), calls)
        self.assertNotIn(("disable", "--now", "cloudflared-platform@a.service"), calls)

    def test_checksum_mismatch_and_malformed_requests_fail_closed(self) -> None:
        origin = self._serve_payloads({"/cloudflared/2026.9.1/cloudflared-linux-amd64": b"tampered"})
        (self.control_dir / "request.json").write_text(
            json.dumps({"version": "2026.9.1", "sha256": "f" * 64}), encoding="utf-8"
        )
        with self.assertRaisesRegex(connector_upgrade.UpgradeError, "^UPGRADE_CHECKSUM_MISMATCH$"):
            connector_upgrade.run_upgrade(
                base_dir=self.base_dir,
                control_dir=self.control_dir,
                source_origin=origin,
            )
        (self.control_dir / "request.json").write_text(
            json.dumps({"version": "../evil", "sha256": "a" * 64}), encoding="utf-8"
        )
        with self.assertRaisesRegex(connector_upgrade.UpgradeError, "^UPGRADE_VERSION_INVALID$"):
            connector_upgrade.run_upgrade(base_dir=self.base_dir, control_dir=self.control_dir, source_origin=origin)
        (self.control_dir / "request.json").write_text(
            json.dumps({"version": "2026.9.1", "sha256": "a" * 64, "url": "https://evil.invalid"}), encoding="utf-8"
        )
        with self.assertRaisesRegex(connector_upgrade.UpgradeError, "^UPGRADE_REQUEST_INVALID$"):
            connector_upgrade.run_upgrade(base_dir=self.base_dir, control_dir=self.control_dir, source_origin=origin)


if __name__ == "__main__":
    unittest.main()
