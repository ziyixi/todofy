"""The release daemon's side of the host connector's upgrade bridge, against contracts/connector-upgrade-v1's fixtures
and a synthetic host directory; no host, cluster or helper runs."""

import json
import os
import tempfile
import unittest
import uuid
from datetime import timedelta
from pathlib import Path
from unittest.mock import Mock, patch

from personal_cloud.deployment import connector
from personal_cloud.deployment.connector import Bridge
from personal_cloud.deployment.router import Router
from ziyixi_proto.platform.runtime.v1.errors_pb import ErrorReason
from ziyixi_proto.rpc_status import RpcError

from .fixtures import IDENTITY, Fixture

ROOT = Path(__file__).resolve().parents[3]
CONTRACT = ROOT / "contracts/connector-upgrade-v1/fixtures"
VERSION, SHA = "2026.9.1", "60d6e528e19e048709148495b122d61939dbdbba27e1a4c2bdad83688de5b58b"
NONCE, ROOT_NONCE = "0f1e2d3c4b5a69788796a5b4c3d2e1f0", "a1b2c3d4e5f60718293a4b5c6d7e8f90"


def fixture(name: str) -> bytes:
    return (CONTRACT / name).read_bytes()


class Clock:
    def __init__(self) -> None:
        self.now = 100.0

    def __call__(self) -> float:
        return self.now


class ContractFixtures(unittest.TestCase):
    def test_requests_read_and_write_as_the_contract_s_bytes(self):
        for name in ("request.json", "request-confirm.json"):
            with self.subTest(name):
                value = connector.parse_request(fixture(name))
                self.assertIsNotNone(value)
                self.assertEqual(connector.encode(value), fixture(name))
        self.assertEqual(json.loads(fixture("request-confirm.json"))["confirm"], ROOT_NONCE)

    def test_every_status_the_helper_writes_reads_back_byte_for_byte(self):
        names = sorted(path.name for path in CONTRACT.glob("status-*.json"))
        self.assertEqual(len(names), 6)
        for name in names:
            with self.subTest(name):
                value = connector.parse_status(fixture(name))
                self.assertIsNotNone(value)
                self.assertEqual(connector.encode(value), fixture(name))
                self.assertIn(value["state"], {"pending", *connector.TERMINAL})

    def test_the_marker_is_the_contract_s(self):
        self.assertEqual(fixture("protocol"), (connector.PROTOCOL + "\n").encode())

    def test_requests_and_statuses_of_another_shape_are_not_read(self):
        request = json.loads(fixture("request.json"))
        status = json.loads(fixture("status-confirming.json"))
        for value in (
            {**request, "extra": ""},
            {key: item for key, item in request.items() if key != "confirm"},
            {**request, "protocol": "connector-upgrade-v2"},
            {**request, "nonce": "short"},
            {**request, "version": 2026},
        ):
            self.assertIsNone(connector.parse_request(json.dumps(value).encode()))
        for value in (
            {**status, "attempts": "1"},
            {**status, "protocol": "other"},
            {key: item for key, item in status.items() if key != "root_nonce"},
        ):
            self.assertIsNone(connector.parse_status(json.dumps(value).encode()))
        self.assertIsNone(connector.parse_status(b"{"))
        self.assertIsNone(connector.parse_request(None))

    def test_the_pins_are_the_image_s_versions_file(self):
        versions = ROOT / "platform/versions.json"
        value = json.loads(versions.read_text())["cloudflared"]
        with patch.object(connector, "files", return_value=Mock(joinpath=lambda name: versions)):
            self.assertEqual(connector.pinned(), (value["version"], value["linux_amd64_sha256"]))
        with tempfile.TemporaryDirectory() as directory:
            broken = Path(directory) / "versions.json"
            for content in ("{", '{"cloudflared":{"version":"latest","linux_amd64_sha256":"x"}}'):
                broken.write_text(content)
                with patch.object(connector, "files", return_value=Mock(joinpath=lambda name: broken)):
                    self.assertIsNone(connector.pinned())


class HostBridge(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        base = Path(directory.name)
        self.requests, self.statuses = base / "request", base / "status"
        self.requests.mkdir()
        self.statuses.mkdir()
        (self.statuses / "protocol").write_bytes(fixture("protocol"))
        self.clock = Clock()
        self.nonces = iter([NONCE, "1" * 32, "2" * 32])
        self.bridge = self.make()
        self.request_id = str(uuid.uuid5(connector.REQUESTS, f"{IDENTITY}:{VERSION}:{SHA}"))

    def make(self) -> Bridge:
        return Bridge(
            self.requests,
            self.statuses,
            pins=lambda: (VERSION, SHA),
            clock=self.clock,
            nonce=lambda: next(self.nonces),
        )

    def request(self) -> dict:
        return json.loads((self.requests / "request.json").read_bytes())

    def helper(self, state: str, *, phase: str = "", request_id: str | None = None, nonce: str = NONCE) -> None:
        """The helper's status for the daemon's request (or another), as the contract's confirming fixture has it."""
        value = json.loads(fixture("status-confirming.json"))
        value.update(
            request_id=self.request_id if request_id is None else request_id,
            nonce=nonce,
            state=state,
            phase=phase,
            root_nonce=ROOT_NONCE if phase == "confirming" else "",
        )
        (self.statuses / "status.json").write_bytes(connector.encode(value))

    def test_a_host_without_the_marker_or_an_image_without_pins_is_left_alone(self):
        (self.statuses / "protocol").write_text("connector-upgrade-v2\n")
        self.assertTrue(self.bridge.step(IDENTITY))
        (self.statuses / "protocol").unlink()
        self.assertTrue(self.bridge.step(IDENTITY))
        (self.statuses / "protocol").symlink_to(CONTRACT / "protocol")
        self.assertTrue(self.bridge.step(IDENTITY))
        (self.statuses / "protocol").unlink()
        (self.statuses / "protocol").write_bytes(fixture("protocol"))
        self.bridge.pins = lambda: None
        self.assertTrue(self.bridge.step(IDENTITY))
        self.assertEqual(list(self.requests.iterdir()), [])

    def test_the_request_names_the_release_s_pinned_build_once(self):
        self.assertFalse(self.bridge.step(IDENTITY))
        path = self.requests / "request.json"
        self.assertEqual(
            self.request(),
            {
                "confirm": "",
                "nonce": NONCE,
                "protocol": connector.PROTOCOL,
                "request_id": self.request_id,
                "sha256": SHA,
                "version": VERSION,
            },
        )
        details = path.stat()
        self.assertEqual((details.st_mode & 0o777, details.st_nlink), (0o600, 1))
        self.assertEqual(sorted(item.name for item in self.requests.iterdir()), ["request.json"])
        # Unchanged while the helper works: the file is not written again (each write starts the watch).
        self.clock.now += 120
        self.helper("pending", phase="gating")
        self.assertFalse(self.bridge.step(IDENTITY))
        self.assertEqual(path.stat().st_ino, details.st_ino)
        # A restarted daemon asks the same: the same request identity and nonce.
        self.assertFalse(self.make().step(IDENTITY))
        self.assertEqual((path.stat().st_ino, self.request()["nonce"]), (details.st_ino, NONCE))

    def test_confirmation_waits_for_a_machine_request_after_the_helper_waits(self):
        self.bridge.step(IDENTITY)
        self.bridge.authenticated()  # before the new connector alone ran: proves nothing
        self.clock.now += 1
        self.helper("pending", phase="confirming")
        self.assertFalse(self.bridge.step(IDENTITY))
        self.assertEqual(self.request()["confirm"], "")
        self.clock.now += 5
        self.assertFalse(self.bridge.step(IDENTITY))
        self.assertEqual(self.request()["confirm"], "")
        self.bridge.authenticated()
        self.assertFalse(self.bridge.step(IDENTITY))
        confirmed = (self.requests / "request.json").read_bytes()
        self.assertEqual(json.loads(confirmed)["confirm"], ROOT_NONCE)
        # The request is the contract's shape with this release's identity.
        expected = json.loads(fixture("request-confirm.json"))
        expected["request_id"] = self.request_id
        self.assertEqual(confirmed, connector.encode(expected))
        # The confirmation stays while the helper commits, and the release moves on once it answered.
        self.helper("pending", phase="committing")
        self.assertFalse(self.bridge.step(IDENTITY))
        self.assertEqual((self.requests / "request.json").read_bytes(), confirmed)
        for state in sorted(connector.TERMINAL):
            self.helper(state)
            self.assertTrue(self.bridge.step(IDENTITY))

    def test_a_status_for_another_request_or_nonce_is_never_confirmed(self):
        self.bridge.step(IDENTITY)
        for request_id, nonce in ((str(uuid.uuid4()), NONCE), (self.request_id, "f" * 32)):
            self.helper("pending", phase="confirming", request_id=request_id, nonce=nonce)
            self.bridge.step(IDENTITY)
            self.clock.now += 5
            self.bridge.authenticated()
            self.assertFalse(self.bridge.step(IDENTITY))
            self.assertEqual(self.request()["confirm"], "")

    def test_a_request_the_idle_helper_did_not_answer_is_written_again(self):
        self.bridge.step(IDENTITY)
        first = (self.requests / "request.json").stat().st_ino
        # The helper answered an earlier release's request and is idle; this one's path event was missed.
        self.helper("committed", request_id=str(uuid.uuid4()))
        self.clock.now += connector.NUDGE_SECONDS - 1
        self.bridge.step(IDENTITY)
        self.assertEqual((self.requests / "request.json").stat().st_ino, first)
        self.clock.now += 1
        self.bridge.step(IDENTITY)
        self.assertNotEqual((self.requests / "request.json").stat().st_ino, first)
        self.assertEqual(self.request()["nonce"], NONCE)
        # Never while the helper runs another request (its watch would miss the event again).
        second = (self.requests / "request.json").stat().st_ino
        self.helper("pending", phase="gating", request_id=str(uuid.uuid4()))
        self.clock.now += 120
        self.bridge.step(IDENTITY)
        self.assertEqual((self.requests / "request.json").stat().st_ino, second)

    def written(self, bridge: Bridge, rounds: int) -> int:
        """How many times `bridge` writes the request over `rounds` steps NUDGE_SECONDS apart."""
        with patch.object(bridge, "_write", wraps=bridge._write) as write:
            for _ in range(rounds):
                self.clock.now += connector.NUDGE_SECONDS
                bridge.step(IDENTITY)
        return write.call_count

    def test_a_request_is_written_again_at_most_twice_and_never_after_an_unreadable_answer(self):
        # Each write an idle helper hears starts it; its unit allows six starts in ten minutes before its watch stops.
        self.assertLessEqual(1 + connector.MAX_NUDGES, 3)
        self.bridge.step(IDENTITY)
        self.helper("committed", request_id=str(uuid.uuid4()))
        self.assertEqual(self.written(self.bridge, 6), connector.MAX_NUDGES)
        # The helper could not read the daemon's file, or its own state: the same bytes again change nothing.
        for state in ("refused", "failed"):
            with self.subTest(state=state):
                (self.requests / "request.json").unlink()
                bridge = self.make()
                bridge.step(IDENTITY)
                self.assertTrue((self.requests / "request.json").exists())
                self.helper(state, request_id="")
                self.assertEqual(self.written(bridge, 4), 0)
        # A restarted daemon never writes the same request again: it cannot know how often it was written before.
        bridge = self.make()
        self.helper("rolled_back", request_id=str(uuid.uuid4()))
        self.assertEqual(self.written(bridge, 4), 0)

    def test_a_busy_host_s_answer_is_retried_within_the_nudges(self):
        # Another party held the host (a converge): the helper read nothing and named no request (the contract's
        # status-busy.json). Unlike an unreadable request, the same request again may be answered.
        busy = connector.parse_status(fixture("status-busy.json"))
        self.assertEqual((busy["state"], busy["code"], busy["request_id"]), ("refused", "HOST_BUSY", ""))
        self.assertIn(busy["code"], connector.RETRYABLE)
        self.assertFalse(self.bridge.step(IDENTITY))
        (self.statuses / "status.json").write_bytes(fixture("status-busy.json"))
        with patch.object(self.bridge, "_write", wraps=self.bridge._write) as write:
            for _ in range(connector.MAX_NUDGES):
                self.clock.now += connector.NUDGE_SECONDS
                self.assertFalse(self.bridge.step(IDENTITY))
            # Still busy once the nudges are spent: the release moves on, its connector unchanged.
            self.clock.now += connector.NUDGE_SECONDS
            self.assertTrue(self.bridge.step(IDENTITY))
        self.assertEqual(write.call_count, connector.MAX_NUDGES)
        # A nudge the free host answers ends the wait as any answer does.
        (self.requests / "request.json").unlink()
        bridge = self.make()
        self.assertFalse(bridge.step(IDENTITY))
        (self.statuses / "status.json").write_bytes(fixture("status-busy.json"))
        self.clock.now += connector.NUDGE_SECONDS
        self.assertFalse(bridge.step(IDENTITY))
        self.assertEqual(bridge.nudged, {self.request_id: 1})
        self.helper("committed")
        self.assertTrue(bridge.step(IDENTITY))

    def test_a_missing_or_foreign_host_lock_is_final_not_retried(self):
        # The lock file is gone or not root's (only a deletion or tampering does that; the next install, converge or
        # recovery makes it again, never the helper): the helper failed without reading the request. Retrying would
        # only spend its start limit, so the release moves on 30 s after its write, as after an unreadable request.
        self.assertNotIn("HOST_LOCK_INVALID", connector.RETRYABLE)
        self.assertFalse(self.bridge.step(IDENTITY))
        value = json.loads(fixture("status-busy.json"))
        value.update(state="failed", code="HOST_LOCK_INVALID")
        (self.statuses / "status.json").write_bytes(connector.encode(value))
        with patch.object(self.bridge, "_write", wraps=self.bridge._write) as write:
            self.clock.now += connector.NUDGE_SECONDS
            self.assertTrue(self.bridge.step(IDENTITY))
        self.assertEqual(write.call_count, 0)

    def test_a_helper_that_never_answers_lets_the_release_move_on_early(self):
        # The watch hit its start limit: nothing answers the request, the first write's or a nudge's.
        self.helper("committed", request_id=str(uuid.uuid4()))
        with patch.object(self.bridge, "_write", wraps=self.bridge._write) as write:
            self.assertFalse(self.bridge.step(IDENTITY))
            for _ in range(connector.MAX_NUDGES):
                self.clock.now += connector.NUDGE_SECONDS
                self.assertFalse(self.bridge.step(IDENTITY))
            self.clock.now += connector.NUDGE_SECONDS - 1
            self.assertFalse(self.bridge.step(IDENTITY))
            self.clock.now += 1
            self.assertTrue(self.bridge.step(IDENTITY))
        self.assertEqual(write.call_count, 1 + connector.MAX_NUDGES)
        # About 90 s after the first write, far inside the checkpoint's own wait.
        self.assertLess((1 + connector.MAX_NUDGES) * connector.NUDGE_SECONDS, connector.WAIT_SECONDS)
        # An answer that it could not read the file moves the release on without another write.
        (self.requests / "request.json").unlink()
        bridge = self.make()
        self.assertFalse(bridge.step(IDENTITY))
        self.helper("refused", request_id="")
        self.clock.now += connector.NUDGE_SECONDS
        self.assertTrue(bridge.step(IDENTITY))
        # Never while the helper runs, and never from a restarted daemon, which cannot know when the request was
        # written: both wait for the answer or the checkpoint's wait.
        self.helper("pending", phase="staging", request_id=str(uuid.uuid4()))
        self.clock.now += 300
        self.assertFalse(bridge.step(IDENTITY))
        self.helper("committed", request_id=str(uuid.uuid4()))
        self.assertFalse(self.make().step(IDENTITY))

    def test_the_confirmation_echo_is_no_nudge_and_a_republished_answer_moves_on(self):
        with patch.object(self.bridge, "_write", wraps=self.bridge._write) as write:
            self.bridge.step(IDENTITY)
            self.helper("pending", phase="confirming")
            self.bridge.step(IDENTITY)
            self.clock.now += 1
            self.bridge.authenticated()
            self.assertFalse(self.bridge.step(IDENTITY))
            self.assertEqual(self.request()["confirm"], ROOT_NONCE)
            # The helper's confirmation wait ended just before the echo: the echo starts it again, and that run only
            # republishes its answer for the request (contract rule 5), which moves the release on.
            self.clock.now += connector.NUDGE_SECONDS
            self.helper("rolled_back")
            self.assertTrue(self.bridge.step(IDENTITY))
        self.assertEqual((write.call_count, self.bridge.nudged), (2, {}))

    def test_a_request_of_another_release_is_replaced_and_unsafe_files_are_not_read(self):
        (self.requests / "request.json").write_bytes(fixture("request.json"))
        self.bridge.step(IDENTITY)
        self.assertEqual((self.request()["request_id"], self.request()["nonce"]), (self.request_id, NONCE))
        status = self.statuses / "status.json"
        status.symlink_to(CONTRACT / "status-committed.json")
        self.assertIsNone(self.bridge.status())
        status.unlink()
        os.mkfifo(status)
        self.assertIsNone(self.bridge.status())
        status.unlink()
        status.write_bytes(b" " * (connector.FILE_LIMIT + 1))
        self.assertIsNone(self.bridge.status())


class ControllerCheckpoint(Fixture, unittest.TestCase):
    def setUp(self):
        self.clock = patch("personal_cloud.deployment.store.now", side_effect=lambda: self.stamp())
        self.clock.start()
        self.addCleanup(self.clock.stop)
        self.initialize()
        self.bridge = Mock(step=Mock(return_value=False))
        self.controller = self.make_controller(connector=self.bridge)

    def stamp(self) -> str:
        return self.at.isoformat().replace("+00:00", "Z")

    def test_the_bridge_runs_after_admission_and_cron_reopen_and_before_ready(self):
        self.create()
        self.until("connector")
        self.assertIn(("admission", "resume"), self.events)
        self.assertEqual(self.events[-1], ("patch", "CronJob", "newsletter-daily", {"spec": {"suspend": False}}))
        for _ in range(3):
            self.assertFalse(self.controller.step())
        self.assertEqual(self.store.get(IDENTITY).checkpoint, "connector")
        self.assertEqual(self.bridge.step.call_args.args, (IDENTITY,))
        self.bridge.step.return_value = True
        self.until("done")
        self.assertEqual(self.store.get(IDENTITY).phase, "ready")

    def test_the_bridge_never_holds_the_release(self):
        self.create()
        self.until("connector")
        self.bridge.step.side_effect = OSError("synthetic")
        self.assertFalse(self.controller.step())
        self.assertEqual(self.store.get(IDENTITY).phase, "verifying")
        # The wait is over: the release moves on without asking again, whatever the helper does.
        self.bridge.step.reset_mock()
        self.at += timedelta(seconds=connector.WAIT_SECONDS + 1)
        self.until("done")
        self.bridge.step.assert_not_called()
        self.assertEqual(self.store.get(IDENTITY).phase, "ready")

    def test_a_release_without_a_bridge_moves_through(self):
        self.controller = self.make_controller()
        self.create()
        self.until("connector")
        self.until("done")

    def test_a_hold_at_the_bridge_keeps_new_cron_triggers_suspended(self):
        self.create()
        self.until("connector")
        self.kube.fail = False
        record = self.store.get(IDENTITY)
        self.controller._hold(record, ErrorReason.RELEASE_HELD)
        self.assertEqual(self.events[-1], ("patch", "CronJob", "newsletter-daily", {"spec": {"suspend": True}}))
        self.assertEqual(self.store.get(IDENTITY).checkpoint, "connector")

    def test_authenticated_machine_requests_reach_the_bridge(self):
        router = Router(self.controller, "synthetic-platform-token-0001")
        with self.assertRaisesRegex(RpcError, "authentication"):
            router.handle("GET", "/v1/releases/x", {"Authorization": "Bearer wrong"}, lambda: None)
        self.bridge.authenticated.assert_not_called()
        # The resource is missing, but the caller authenticated.
        with self.assertRaisesRegex(RpcError, "not found"):
            router.handle("GET", "/v1/unknown", {"Authorization": "Bearer synthetic-platform-token-0001"}, lambda: None)
        self.bridge.authenticated.assert_called_once_with()


if __name__ == "__main__":
    unittest.main()
