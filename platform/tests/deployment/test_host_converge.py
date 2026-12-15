"""The release daemon's messenger for root's host agent (host_converge.py), against contracts/host-converge-v1's
fixtures and synthetic request and status directories; no host, cluster, registry or agent runs."""

import dataclasses
import hashlib
import json
import os
import re
import stat
import tempfile
import unittest
from collections.abc import Callable
from datetime import UTC, datetime
from pathlib import Path
from unittest.mock import patch

import httpx
from personal_cloud.deployment import host_converge, host_files, host_protocol
from personal_cloud.deployment.admission import AdmissionBusy, AdmissionConflict, AdmissionUnavailable
from personal_cloud.deployment.bundle_fetch import BundleUnavailable, Registry
from personal_cloud.deployment.host_converge import Messenger
from personal_cloud.deployment.host_store import Attempt, HostLedger
from personal_cloud.deployment.router import Router
from personal_cloud.deployment.store import Store
from ziyixi_proto.platform.runtime.v1 import runtime_pb as pb
from ziyixi_proto.platform.runtime.v1 import runtime_service_pb as api
from ziyixi_proto.rpc_status import RpcError
from ziyixi_proto.wire_json import to_wire

from .fixtures import IDENTITY, REQUEST, TARGETS, Fixture

ROOT = Path(__file__).resolve().parents[3]
CONTRACT = ROOT / "contracts/host-converge-v1/fixtures"
HELPER = ROOT / "contracts/connector-upgrade-v1/fixtures"
INTENT = (CONTRACT / "intent.json").read_text()
TOKEN = json.loads((CONTRACT / "request.json").read_text())["token"]
REQUEST_ID = "6f1c2a4e-8b3d-4c5e-9f70-1a2b3c4d5e6f"
OTHER_ID = "0b6d2c1e-5f4a-4b3c-8d2e-1f0a9b8c7d6e"
NEWSLETTER, PLATFORM = "sha256:" + "b" * 64, "sha256:" + "c" * 64
NONCE = "0123456789abcdef0123456789abcdef"
START = datetime(2026, 12, 15, tzinfo=UTC).timestamp()
GRACE = host_converge.HOLD_GRACE_SECONDS
UUID4 = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")


def agent_id(number: int) -> str:
    """The request ID root sees for the harness's `number`th accepted attempt."""
    return f"{number:08x}-aaaa-4aaa-8aaa-aaaaaaaaaaaa"


# Root's request ID for the first accepted attempt.
AGENT = agent_id(1)


def later_intent(sequence: int = 4243) -> str:
    value = json.loads(INTENT)
    value["sequence"] = sequence
    return json.dumps(value, sort_keys=True, separators=(",", ":"))


def stamp(at: float) -> str:
    return datetime.fromtimestamp(int(at), UTC).isoformat().replace("+00:00", "Z")


class Gate:
    """Newsletter's drain gate: every call recorded, any action made to fail."""

    def __init__(self) -> None:
        self.calls: list[tuple[str, str]] = []
        self.errors: dict[str, Exception] = {}

    def call(self, action: str, key: str, *, timeout: float = 10) -> dict:
        self.calls.append((action, key))
        if action in self.errors:
            raise self.errors[action]
        return {}

    def close(self) -> None:
        pass


class Bundles:
    """The registry: writes the bundle as bundle_fetch.Registry does, in one rename, or fails."""

    def __init__(self) -> None:
        self.calls: list[tuple[str, int, Path, float]] = []
        self.error: Exception | None = None
        self.during: Callable[[], None] = lambda: None
        self.closed = False

    def fetch(self, sha256: str, size: int, path: Path, *, seconds: float) -> None:
        self.calls.append((sha256, size, path, seconds))
        self.during()
        if self.error is not None:
            raise self.error
        host_files.write(path, b"synthetic-bundle")

    def close(self) -> None:
        self.closed = True


class Harness(unittest.TestCase):
    def setUp(self) -> None:
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.request_dir, self.status_dir = self.root / "request", self.root / "status"
        self.request_dir.mkdir(mode=0o700)
        self.status_dir.mkdir(mode=0o750)
        self.store = Store(self.root / "releases.sqlite3")
        self.ledger = HostLedger(self.store)
        self.gate, self.bundles = Gate(), Bundles()
        self.now, self.mono = START, 1000.0
        self.helper: dict | None = None
        self.refusal = ""
        self.issued = 0
        self.messenger = self.make()

    def next_agent_id(self) -> str:
        self.issued += 1
        return agent_id(self.issued)

    def make(self, *, enabled: bool = True) -> Messenger:
        return Messenger(
            self.ledger,
            self.gate,
            self.bundles,
            enabled=enabled,
            request_directory=self.request_dir,
            status_directory=self.status_dir,
            helper=lambda: self.helper,
            clock=lambda: datetime.fromtimestamp(self.now, UTC),
            monotonic=lambda: self.mono,
            request_ids=self.next_agent_id,
        )

    def arm(self) -> None:
        (self.status_dir / "protocol").write_bytes(host_protocol.MARKER)

    def status(self, state: str, *, request_id: str = "", code: str = "", nonce: str = "", **changes: object) -> None:
        value = {
            "code": code,
            "detail": "",
            "epoch": 0,
            "lockout": "",
            "protocol": host_protocol.PROTOCOL,
            "request_id": request_id,
            "retry_streak": 0,
            "root_nonce": nonce,
            "sequence": 0,
            "source_sha": "",
            "state": state,
            "target": "",
            "updated": stamp(self.now),
            **changes,
        }
        (self.status_dir / "status.json").write_bytes(host_protocol.encode(value))

    def set_intent(self, intent: str = INTENT, *, newsletter: str = NEWSLETTER) -> pb.HostIntent:
        return self.messenger.set_intent(
            api.SetHostIntentRequest(
                name="hostIntent",
                intent=intent,
                token=TOKEN,
                newsletter_image_digest=newsletter,
                platform_image_digest=PLATFORM,
            )
        )

    def start(self, request_id: str = REQUEST_ID, etag: str | None = None) -> pb.HostConverge:
        if etag is None:
            stored = self.ledger.intent()
            etag = stored.etag if stored is not None else "missing"
        return self.messenger.start(request_id, etag, lambda stored: self.refusal)

    def accepted(self) -> pb.HostConverge:
        self.arm()
        self.set_intent()
        answer = self.start()
        self.assertEqual((answer.phase, answer.code), ("draining", None))
        return answer

    def sent(self) -> None:
        """An accepted attempt that has written its request."""
        self.accepted()
        self.assertTrue(self.messenger.step())
        self.assertTrue(self.messenger.step())
        self.assertEqual(self.latest().phase, "sent")

    def latest(self) -> Attempt:
        attempt = self.ledger.latest()
        if attempt is None:
            self.fail("no attempt")
        return attempt

    def converge(self) -> pb.HostConverge:
        return self.messenger.converge(self.latest())

    def rpc_error(self, call: Callable[[], object]) -> RpcError:
        with self.assertRaises(RpcError) as caught:
            call()
        return caught.exception


class Acceptance(Harness):
    def test_an_unarmed_host_answers_unarmed_and_records_nothing(self):
        self.set_intent()
        answer = self.start()
        self.assertEqual((answer.phase, answer.code, answer.hold_expire_time), ("refused", "UNARMED", None))
        self.assertIsNone(self.ledger.latest())
        self.assertFalse(self.messenger.holding())
        view = self.messenger.view()
        self.assertFalse(view.armed)
        self.assertIsNone(view.converge)
        # A marker that is not the protocol's, or not a regular file, is no arm either.
        for marker in (b"host-converge-v2\n", b"host-converge-v1", b""):
            (self.status_dir / "protocol").write_bytes(marker)
            self.assertEqual(self.start().code, "UNARMED")
        (self.status_dir / "protocol").unlink()
        (self.root / "marker").write_bytes(host_protocol.MARKER)
        (self.status_dir / "protocol").symlink_to(self.root / "marker")
        self.assertEqual(self.start().code, "UNARMED")
        self.assertEqual(self.gate.calls, [])
        self.assertEqual(list(self.request_dir.iterdir()), [])

    def test_an_absent_status_directory_is_unarmed_too(self):
        self.status_dir.rmdir()
        self.set_intent()
        self.assertEqual(self.start().code, "UNARMED")
        self.assertEqual(to_wire(self.messenger.view()), {"armed": False, "intent": to_wire(self.set_intent())})

    def test_the_switch_the_intent_and_its_etag_are_checked_first(self):
        self.arm()
        error = self.rpc_error(self.start)
        self.assertEqual((error.code, error.reason), ("FAILED_PRECONDITION", "HOST_INTENT_MISSING"))
        stored = self.set_intent()
        error = self.rpc_error(lambda: self.start(etag="stale"))
        self.assertEqual((error.code, error.reason), ("ABORTED", "ETAG_MISMATCH"))
        self.messenger = self.make(enabled=False)
        error = self.rpc_error(lambda: self.start(etag=stored.etag))
        self.assertEqual((error.code, error.reason), ("FAILED_PRECONDITION", "HOST_CONVERGE_DISABLED"))
        self.assertIsNone(self.ledger.latest())

    def test_releases_refuse_in_their_own_words(self):
        self.arm()
        self.set_intent()
        for code in ("RELEASE_ACTIVE", "INTENT_NOT_CURRENT"):
            self.refusal = code
            self.assertEqual((self.start().phase, self.start().code), ("refused", code))
        self.assertIsNone(self.ledger.latest())

    def test_an_accepted_attempt_holds_releases_and_answers_retries_of_its_request(self):
        answer = self.accepted()
        self.assertEqual(answer.audience_sha256, host_protocol.audience_sha256(INTENT))
        self.assertEqual(answer.hold_expire_time, stamp(START + 60 + 300 + 120 + GRACE))
        self.assertEqual((answer.request_id, answer.agent_request_id), (REQUEST_ID, AGENT))
        self.assertTrue(self.messenger.holding())
        self.assertEqual(self.start(), answer)
        # Another intent under the same request ID is a conflict; another request ID waits for this attempt.
        stored = self.set_intent(later_intent())
        error = self.rpc_error(lambda: self.start(etag=stored.etag))
        self.assertEqual((error.code, error.reason), ("ALREADY_EXISTS", "HOST_CONVERGE_CONFLICT"))
        other = self.start(OTHER_ID)
        self.assertEqual((other.phase, other.code), ("refused", "HOST_CONVERGE_IN_PROGRESS"))
        self.assertEqual(self.ledger.latest().request_id, REQUEST_ID)

    def test_the_intent_is_stored_canonical_ordered_and_whole(self):
        stored = self.set_intent()
        self.assertEqual(stored.intent, INTENT)
        self.assertEqual(stored.audience_sha256, host_protocol.audience_sha256(INTENT))
        self.assertNotIn("token", to_wire(stored))
        # The same input keeps its etag and time; an equal point replaces; an earlier one is refused.
        self.now += 5
        self.assertEqual(self.set_intent(), stored)
        replaced = self.set_intent(newsletter="sha256:" + "d" * 64)
        self.assertNotEqual(replaced.etag, stored.etag)
        self.set_intent(later_intent())
        error = self.rpc_error(self.set_intent)
        self.assertEqual((error.code, error.reason), ("FAILED_PRECONDITION", "HOST_INTENT_STALE"))
        self.assertEqual(self.ledger.intent().intent, later_intent())
        for intent in (INTENT + " ", INTENT.replace(":1,", ":01,", 1), "{}", INTENT.replace("4242", "0")):
            error = self.rpc_error(lambda intent=intent: self.set_intent(intent))
            self.assertEqual(error.code, "INVALID_ARGUMENT")

    def test_the_intent_decoder_is_the_contract_s(self):
        cases = json.loads((CONTRACT / "intent-cases.json").read_text())["cases"]
        self.assertGreater(len(cases), 20)
        for case in cases:
            with self.subTest(case=case["name"]):
                decoded = host_protocol.decode_intent(case["intent"])
                self.assertEqual(decoded is None, case["want"] == "INTENT_INVALID")
                if decoded is not None:
                    self.assertEqual(host_protocol.AUDIENCE_PREFIX + decoded.audience, case["audience"])


class Run(Harness):
    def test_a_converge_drains_sends_echoes_and_ends_with_root_s_answer(self):
        self.accepted()
        self.assertTrue(self.messenger.step())
        self.assertEqual(self.gate.calls, [("begin", "host-" + REQUEST_ID), ("freeze", "host-" + REQUEST_ID)])
        self.assertEqual(self.converge().phase, "fetching")
        self.status("converged", request_id=OTHER_ID, code="CONVERGED")
        self.assertTrue(self.messenger.step())
        sha256, size = json.loads(INTENT)["bundle_sha256"], json.loads(INTENT)["bundle_bytes"]
        self.assertEqual(self.bundles.calls, [(sha256, size, self.request_dir / "bundle.tar", 300)])
        request = self.request_dir / "request.json"
        self.assertEqual(request.read_bytes(), host_protocol.request(INTENT, AGENT, TOKEN))
        for path in (request, self.request_dir / "bundle.tar"):
            metadata = path.lstat()
            self.assertEqual((stat.S_IMODE(metadata.st_mode), metadata.st_uid), (0o600, os.getuid()))
        self.assertEqual(sorted(path.name for path in self.request_dir.iterdir()), ["bundle.tar", "request.json"])
        attempt = self.ledger.latest()
        self.assertEqual((attempt.phase, attempt.sent_at, attempt.hold_until), ("sent", START, START + 120 + GRACE))
        # A status from before the request is not its answer; root's `received` names no request yet.
        self.assertFalse(self.messenger.step())
        self.now += 3
        self.status("received")
        self.assertTrue(self.messenger.step())
        self.assertEqual((self.converge().phase, self.ledger.latest().hold_until), ("running", START + 3000 + GRACE))
        self.status("echoing", request_id=AGENT, nonce=NONCE)
        self.assertFalse(self.messenger.step())
        self.assertFalse((self.request_dir / "echo.json").exists())
        # Only a machine request after the daemon saw root wait proves the transport.
        self.mono += 1
        self.messenger.authenticated()
        self.messenger.step()
        self.assertEqual((self.request_dir / "echo.json").read_bytes(), host_protocol.echo(NONCE, AGENT))
        self.assertTrue(self.messenger.holding())
        self.status("converged", request_id=AGENT, code="CONVERGED", detail="synthetic_detail")
        self.assertTrue(self.messenger.step())
        answer = self.converge()
        self.assertEqual((answer.phase, answer.code, answer.detail), ("finished", "CONVERGED", "synthetic_detail"))
        self.assertEqual(self.gate.calls[-1], ("resume", "host-" + REQUEST_ID))
        self.assertFalse(self.messenger.holding())
        self.assertIsNone(answer.hold_expire_time)
        self.assertFalse(self.messenger.step())
        # The daemon never deletes the request: root watches it.
        self.assertTrue((self.request_dir / "request.json").exists())

    def test_an_answer_naming_no_request_counts_only_when_new_since_the_write(self):
        self.status("refused", code="HOST_BUSY")
        self.sent()
        self.assertFalse(self.messenger.step())
        self.status("refused", code="HOST_BUSY", updated=stamp(START - 1))
        self.assertFalse(self.messenger.step())
        self.status("refused", code="HOST_BUSY", detail="x")
        self.assertTrue(self.messenger.step())
        self.assertEqual((self.converge().phase, self.converge().code), ("finished", "HOST_BUSY"))

    def test_echo_waits_for_a_request_after_the_nonce_and_is_written_once(self):
        self.sent()
        self.mono += 1
        self.messenger.authenticated()
        self.mono += 1
        self.status("confirming", request_id=AGENT, nonce=NONCE)
        self.messenger.step()
        self.assertFalse((self.request_dir / "echo.json").exists())
        self.mono += 1
        self.messenger.authenticated()
        self.messenger.step()
        echo = self.request_dir / "echo.json"
        first = echo.stat().st_ino
        self.messenger.step()
        self.assertEqual(echo.stat().st_ino, first)
        # Another request's nonce, or a waiting state of none, is never echoed.
        echo.unlink()
        self.status("echoing", request_id=OTHER_ID, nonce=NONCE)
        self.messenger.step()
        self.status("converging", request_id=AGENT, nonce=NONCE)
        self.messenger.step()
        # Nor is the caller's request ID root's: a status naming it answers nothing.
        self.status("echoing", request_id=REQUEST_ID, nonce=NONCE)
        self.messenger.step()
        self.assertFalse(echo.exists())

    def test_no_received_in_120_seconds_is_unresponsive_and_stalls_the_same_intent(self):
        self.sent()
        self.now += 119
        self.assertFalse(self.messenger.step())
        self.assertTrue(self.messenger.holding())
        self.now += 1
        self.assertTrue(self.messenger.step())
        self.assertEqual(self.converge().code, "HOST_AGENT_UNRESPONSIVE")
        self.assertEqual(self.gate.calls[-1][0], "resume")
        self.assertFalse(self.messenger.holding())
        # Nothing new from root: the same intent is not sent again.
        self.assertEqual(self.start(OTHER_ID).code, "HOST_AGENT_UNRESPONSIVE")
        self.assertEqual(self.ledger.latest().request_id, REQUEST_ID)
        # A new sign of life from root (its arm report) lets it through.
        (self.status_dir / "arm.json").write_bytes(b"{}\n")
        self.assertEqual(self.start(OTHER_ID).phase, "draining")

    def test_a_new_intent_passes_the_stalled_rule(self):
        self.sent()
        self.now += 120
        self.messenger.step()
        stored = self.set_intent(later_intent())
        self.assertEqual(self.start(OTHER_ID, stored.etag).phase, "draining")

    def test_a_received_request_without_a_final_answer_in_3000_seconds_stalls(self):
        self.sent()
        self.now += 10
        self.status("received")
        self.messenger.step()
        self.status("converging", request_id=AGENT)
        self.now = START + 2999
        self.assertFalse(self.messenger.step())
        self.assertTrue(self.messenger.holding())
        self.now = START + 3000
        self.assertTrue(self.messenger.step())
        self.assertEqual(self.converge().code, "HOST_CONVERGE_STALLED")
        self.assertEqual(self.start(OTHER_ID).code, "HOST_CONVERGE_STALLED")
        self.status("failed", request_id=AGENT, code="CONVERGE_UNIT_FAILED")
        self.assertEqual(self.start(OTHER_ID).phase, "draining")

    def test_a_received_after_its_deadline_neither_moves_the_attempt_on_nor_extends_the_hold(self):
        self.sent()
        # Past the deadline the hold lasts until the step that applies it, never past its grace.
        self.now = START + 121
        self.assertTrue(self.messenger.holding())
        self.now = START + 120 + GRACE
        self.assertFalse(self.messenger.holding())
        self.now = START + 121
        self.status("received", updated=stamp(START + 120))
        self.assertTrue(self.messenger.step())
        answer = self.converge()
        self.assertEqual(
            (answer.phase, answer.code, answer.hold_expire_time), ("finished", "HOST_AGENT_UNRESPONSIVE", None)
        )
        self.assertFalse(self.messenger.holding())
        # Root waits for its echo in vain, so it changes nothing.
        self.status("echoing", request_id=AGENT, nonce=NONCE)
        for _ in range(2):
            self.mono += 1
            self.messenger.authenticated()
            self.messenger.step()
        self.assertFalse((self.request_dir / "echo.json").exists())

    def test_no_nonce_is_echoed_once_the_final_deadline_passed(self):
        self.sent()
        self.now += 3
        self.status("received")
        self.messenger.step()
        self.status("echoing", request_id=AGENT, nonce=NONCE)
        self.assertFalse(self.messenger.step())
        self.now = START + 3000
        self.assertTrue(self.messenger.holding())
        self.mono += 1
        self.messenger.authenticated()
        self.assertTrue(self.messenger.step())
        self.assertEqual(self.converge().code, "HOST_CONVERGE_STALLED")
        self.assertFalse((self.request_dir / "echo.json").exists())

    def test_root_sees_a_fresh_request_id_for_every_attempt(self):
        # Root's answer to an earlier request that carried this caller's ID is not this attempt's.
        self.status("converged", request_id=REQUEST_ID, code="CONVERGED")
        self.sent()
        self.assertFalse(self.messenger.step())
        self.assertEqual(self.converge().phase, "sent")
        self.assertEqual(json.loads((self.request_dir / "request.json").read_bytes())["request_id"], AGENT)
        # The daemon's own maker: a UUID4 for each accepted attempt, never the caller's.
        self.messenger = Messenger(
            self.ledger,
            self.gate,
            self.bundles,
            enabled=True,
            request_directory=self.request_dir,
            status_directory=self.status_dir,
            helper=lambda: None,
            clock=lambda: datetime.fromtimestamp(self.now, UTC),
        )
        made = []
        for request_id in (OTHER_ID, "1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f"):
            self.ledger.update(self.ledger.latest().request_id, phase="finished", gate="resumed")
            self.assertEqual(self.start(request_id).phase, "draining")
            made.append(self.ledger.latest().agent_request_id)
        self.assertTrue(all(UUID4.fullmatch(value) for value in made))
        self.assertEqual(len({*made, OTHER_ID, AGENT}), 4)
        self.assertIsNone(self.start("2d3e4f5a-6b7c-4d8e-9f0a-1b2c3d4e5f6a").agent_request_id)

    def test_root_s_lockout_and_refusals_end_the_attempt_with_their_code(self):
        self.sent()
        self.status("refused", request_id=AGENT, code="HOST_REVIEW_REQUIRED", lockout="HOST_REVIEW_REQUIRED")
        self.messenger.step()
        self.assertEqual(self.converge().code, "HOST_REVIEW_REQUIRED")
        self.assertEqual(self.converge().error_code, None)


class Drain(Harness):
    def test_tracked_work_is_waited_for_up_to_60_seconds_then_newsletter_active(self):
        self.accepted()
        self.gate.errors["freeze"] = AdmissionBusy("RELEASE_HELD")
        self.assertFalse(self.messenger.step())
        self.now += 59
        self.assertFalse(self.messenger.step())
        self.assertEqual([action for action, _ in self.gate.calls], ["begin", "freeze", "freeze"])
        self.now += 1
        self.assertTrue(self.messenger.step())
        self.assertEqual(self.converge().code, "NEWSLETTER_ACTIVE")
        self.assertEqual(self.gate.calls[-1], ("resume", "host-" + REQUEST_ID))
        self.assertEqual(self.bundles.calls, [])
        self.assertFalse(self.messenger.holding())

    def test_another_deployment_s_gate_is_newsletter_active_and_never_reopened(self):
        self.accepted()
        self.gate.errors["begin"] = AdmissionConflict("RELEASE_CONFLICT")
        self.gate.errors["resume"] = AdmissionConflict("RELEASE_CONFLICT")
        self.assertTrue(self.messenger.step())
        self.assertEqual(self.converge().code, "NEWSLETTER_ACTIVE")
        # Only this attempt's own key is ever resumed, which Newsletter refuses while another key holds the gate.
        self.assertEqual(self.gate.calls, [("begin", "host-" + REQUEST_ID), ("resume", "host-" + REQUEST_ID)])
        self.assertEqual(self.ledger.latest().gate, "resumed")
        self.assertFalse(self.messenger.holding())

    def test_a_gate_that_cannot_reopen_yet_holds_until_it_does_or_the_hold_ends(self):
        self.accepted()
        self.bundles.error = BundleUnavailable("UNAVAILABLE")
        self.gate.errors["resume"] = AdmissionUnavailable("UNAVAILABLE")
        self.messenger.step()
        self.assertTrue(self.messenger.step())
        answer = self.converge()
        self.assertEqual((answer.phase, answer.code, answer.error_code), ("finished", None, "UNAVAILABLE"))
        self.assertTrue(self.messenger.holding())
        self.assertEqual(self.start(OTHER_ID).code, "HOST_CONVERGE_IN_PROGRESS")
        del self.gate.errors["resume"]
        self.assertTrue(self.messenger.step())
        self.assertEqual(self.ledger.latest().gate, "resumed")
        self.assertFalse(self.messenger.holding())
        self.assertFalse(self.messenger.step())
        # A conflict on resume means another key holds the gate: this attempt's part is over.
        self.gate.errors["resume"] = AdmissionConflict("RELEASE_CONFLICT")
        self.ledger.update(REQUEST_ID, gate="frozen")
        self.assertTrue(self.messenger.step())
        self.assertEqual(self.ledger.latest().gate, "resumed")
        # The hold never outlasts its time, even with the gate still closed.
        self.ledger.update(REQUEST_ID, gate="frozen")
        self.now = self.ledger.latest().hold_until
        self.assertFalse(self.messenger.holding())

    def test_a_begin_whose_answer_was_lost_is_still_resumed(self):
        # Newsletter may have committed the begin before its answer was lost: the gate is recorded before the call.
        self.accepted()
        self.gate.errors["begin"] = AdmissionUnavailable("UNAVAILABLE")
        self.assertTrue(self.messenger.step())
        self.assertEqual(self.converge().error_code, "UNAVAILABLE")
        self.assertEqual(self.gate.calls, [("begin", "host-" + REQUEST_ID), ("resume", "host-" + REQUEST_ID)])
        self.assertEqual(self.ledger.latest().gate, "resumed")
        self.assertFalse(self.messenger.holding())

    def test_a_begin_newsletter_never_saw_ends_when_its_resume_is_refused(self):
        self.accepted()
        self.gate.errors["begin"] = AdmissionUnavailable("UNAVAILABLE")
        self.gate.errors["resume"] = AdmissionConflict("RELEASE_CONFLICT")
        self.assertTrue(self.messenger.step())
        self.assertEqual(self.ledger.latest().gate, "resumed")
        self.assertEqual(self.start(OTHER_ID).phase, "draining")

    def test_a_failure_after_the_begin_in_the_same_step_still_reopens_the_gate(self):
        # The step ends the attempt with the gate it recorded, not the one it read before the begin.
        for error, error_code in (
            (AdmissionUnavailable("UNAVAILABLE"), "UNAVAILABLE"),
            (RuntimeError("synthetic"), "INTERNAL"),
        ):
            with self.subTest(error=error_code):
                self.setUp()
                self.accepted()
                self.gate.errors["freeze"] = error
                self.assertTrue(self.messenger.step())
                answer = self.converge()
                self.assertEqual((answer.phase, answer.code, answer.error_code), ("finished", None, error_code))
                key = "host-" + REQUEST_ID
                self.assertEqual(self.gate.calls, [("begin", key), ("freeze", key), ("resume", key)])
                self.assertEqual(self.ledger.latest().gate, "resumed")
                self.assertFalse(self.messenger.holding())

    def test_a_daemon_stopped_around_the_begin_begins_the_same_key_again(self):
        self.accepted()
        begin = self.gate.call

        def stop_after_the_begin(action: str, key: str, *, timeout: float = 10) -> dict:
            begin(action, key, timeout=timeout)
            raise SystemExit("synthetic-stop")

        with patch.object(self.gate, "call", side_effect=stop_after_the_begin), self.assertRaises(SystemExit):
            self.messenger.step()
        self.assertEqual(self.ledger.latest().gate, "beginning")
        self.messenger = self.make()
        self.assertTrue(self.messenger.step())
        key = "host-" + REQUEST_ID
        self.assertEqual(self.gate.calls, [("begin", key), ("begin", key), ("freeze", key)])
        self.assertEqual((self.ledger.latest().gate, self.converge().phase), ("frozen", "fetching"))

    def test_an_unexpected_failure_before_the_write_is_internal_and_writes_nothing(self):
        self.accepted()
        self.messenger.step()
        self.bundles.error = RuntimeError("private provider text")
        self.assertTrue(self.messenger.step())
        answer = self.converge()
        self.assertEqual((answer.code, answer.error_code), (None, "INTERNAL"))
        self.assertNotIn("private", json.dumps(to_wire(answer)))
        self.assertEqual(list(self.request_dir.iterdir()), [])

    def test_the_fetch_gets_only_the_time_left_and_none_after_it(self):
        self.accepted()
        self.messenger.step()
        self.now += 100
        self.messenger.step()
        self.assertEqual(self.bundles.calls[-1][3], 260)
        self.bundles.calls.clear()
        self.ledger.update(REQUEST_ID, phase="fetching", sent_at=0.0)
        self.now = START + 360
        self.assertTrue(self.messenger.step())
        self.assertEqual((self.bundles.calls, self.converge().error_code), ([], "UNAVAILABLE"))

    def test_a_fetch_that_outlasts_the_start_hold_writes_no_request(self):
        for finished_at, sent in ((START + 479, True), (START + 480, False)):
            with self.subTest(finished_at=finished_at - START):
                self.setUp()
                self.accepted()
                self.messenger.step()
                self.bundles.during = lambda at=finished_at: setattr(self, "now", at)
                self.assertTrue(self.messenger.step())
                answer = self.converge()
                request = self.request_dir / "request.json"
                if sent:
                    self.assertEqual((answer.phase, answer.error_code), ("sent", None))
                    self.assertTrue(request.exists())
                    continue
                self.assertEqual((answer.phase, answer.error_code), ("finished", "UNAVAILABLE"))
                self.assertFalse(request.exists() or host_files.staged(request))
                self.assertEqual(self.gate.calls[-1], ("resume", "host-" + REQUEST_ID))
                self.assertFalse(self.messenger.holding())


class Restart(Harness):
    def test_a_daemon_stopped_before_the_rename_renames_on_its_next_step(self):
        self.accepted()
        self.messenger.step()
        commit = host_files.commit

        def stop_at_the_request(path: Path) -> None:
            if path.name == "request.json":
                raise SystemExit("synthetic-stop")
            commit(path)

        with patch.object(host_files, "commit", side_effect=stop_at_the_request), self.assertRaises(SystemExit):
            self.messenger.step()
        self.assertEqual(self.ledger.latest().phase, "sent")
        self.assertFalse((self.request_dir / "request.json").exists())
        # A new process (a new messenger over the same ledger) finishes the rename and waits for root.
        self.messenger = self.make()
        self.assertFalse(self.messenger.step())
        self.assertEqual((self.request_dir / "request.json").read_bytes(), host_protocol.request(INTENT, AGENT, TOKEN))
        self.assertFalse(host_files.staged(self.request_dir / "request.json"))
        self.assertTrue(self.messenger.holding())

    def test_a_request_never_renamed_in_before_its_deadline_is_dropped(self):
        self.accepted()
        self.messenger.step()
        commit = host_files.commit

        def stop_at_the_request(path: Path) -> None:
            if path.name == "request.json":
                raise SystemExit("synthetic-stop")
            commit(path)

        with patch.object(host_files, "commit", side_effect=stop_at_the_request), self.assertRaises(SystemExit):
            self.messenger.step()
        # The daemon comes back after root's deadline for `received`: root never saw the request and never will.
        self.now += 200
        self.messenger = self.make()
        self.assertTrue(self.messenger.step())
        self.assertEqual(sorted(path.name for path in self.request_dir.iterdir()), ["bundle.tar"])
        answer = self.converge()
        self.assertEqual((answer.phase, answer.code, answer.error_code), ("finished", None, "UNAVAILABLE"))
        self.assertEqual(self.gate.calls[-1], ("resume", "host-" + REQUEST_ID))
        self.assertFalse(self.messenger.holding())
        # No stalled rule: the same intent may go again at once.
        self.assertEqual(self.start(OTHER_ID).phase, "draining")

    def test_a_rename_that_fails_ends_the_attempt_or_after_a_restart_is_tried_again(self):
        self.accepted()
        self.messenger.step()
        commit = host_files.commit

        def fail_at_the_request(error: BaseException):
            def fail(path: Path) -> None:
                if path.name == "request.json":
                    raise error
                commit(path)

            return fail

        with patch.object(host_files, "commit", side_effect=fail_at_the_request(OSError("synthetic"))):
            self.assertTrue(self.messenger.step())
        answer = self.converge()
        self.assertEqual((answer.phase, answer.error_code), ("finished", "UNAVAILABLE"))
        self.assertFalse((self.request_dir / "request.json").exists())
        # A daemon stopped before the rename, whose next rename fails too, keeps trying while root may still answer.
        self.setUp()
        self.accepted()
        self.messenger.step()
        with patch.object(host_files, "commit", side_effect=fail_at_the_request(SystemExit("synthetic-stop"))):
            with self.assertRaises(SystemExit):
                self.messenger.step()
            self.messenger = self.make()
        with patch.object(host_files, "commit", side_effect=fail_at_the_request(OSError("synthetic"))):
            self.assertFalse(self.messenger.step())
        self.assertEqual(self.ledger.latest().phase, "sent")
        self.assertFalse(self.messenger.step())
        self.assertEqual((self.request_dir / "request.json").read_bytes(), host_protocol.request(INTENT, AGENT, TOKEN))

    def test_a_restarted_daemon_echoes_after_a_new_machine_request(self):
        self.sent()
        self.status("echoing", request_id=AGENT, nonce=NONCE)
        self.messenger.step()
        self.messenger = self.make()
        self.mono += 1
        self.messenger.authenticated()
        self.messenger.step()
        self.assertFalse((self.request_dir / "echo.json").exists())
        self.mono += 1
        self.messenger.authenticated()
        self.messenger.step()
        self.assertTrue((self.request_dir / "echo.json").exists())

    def test_failures_after_the_write_wait_for_root_or_the_deadline(self):
        self.sent()
        (self.status_dir / "status.json").mkdir()
        self.assertFalse(self.messenger.step())
        with patch.object(host_protocol, "parse_status", side_effect=RuntimeError("synthetic")):
            self.assertFalse(self.messenger.step())
            self.assertEqual(self.ledger.latest().phase, "sent")
            # An unreadable status never keeps the deadline from ending the attempt.
            self.now += 120
            self.assertTrue(self.messenger.step())
        self.assertEqual(self.converge().code, "HOST_AGENT_UNRESPONSIVE")
        self.assertFalse(self.messenger.holding())

    def test_an_attempt_written_from_an_older_copy_keeps_the_newer_columns(self):
        self.accepted()
        stale = self.ledger.latest()
        self.ledger.update(REQUEST_ID, gate="frozen")
        self.assertEqual(self.ledger.update(stale.request_id, phase="finished").gate, "frozen")
        for changes in ({}, {"request_id": OTHER_ID}, {"agent_request_id": AGENT}, {"other": ""}):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                self.ledger.update(REQUEST_ID, **changes)
        with self.assertRaises(LookupError):
            self.ledger.update(OTHER_ID, phase="finished")

    def test_only_the_newest_32_attempts_are_kept(self):
        self.arm()
        self.set_intent()
        for number in range(40):
            self.ledger.insert(
                dataclasses.replace(
                    self.ledger.latest() or _attempt(self), request_id=f"{number:08x}-0000-4000-8000-000000000000"
                )
            )
        with self.store.transaction() as database:
            self.assertEqual(database.execute("SELECT COUNT(*) FROM host_attempts").fetchone()[0], 32)


def _attempt(harness: Harness) -> object:
    harness.start()
    attempt = harness.ledger.latest()
    harness.assertIsNotNone(attempt)
    return attempt


class Files(Harness):
    def test_writes_never_follow_a_planted_link_and_reads_refuse_one(self):
        outside = self.root / "outside"
        outside.write_bytes(b"keep")
        target = self.request_dir / "request.json"
        host_files.temporary(target).symlink_to(outside)
        target.symlink_to(outside)
        host_files.write(target, b"{}\n")
        self.assertEqual(outside.read_bytes(), b"keep")
        metadata = target.lstat()
        self.assertTrue(stat.S_ISREG(metadata.st_mode))
        self.assertEqual((stat.S_IMODE(metadata.st_mode), metadata.st_nlink), (0o600, 1))
        self.assertFalse(host_files.temporary(target).exists())
        link = self.status_dir / "status.json"
        link.symlink_to(outside)
        self.assertIsNone(host_files.read(link, 64))
        os.mkfifo(self.status_dir / "fifo")
        self.assertIsNone(host_files.read(self.status_dir / "fifo", 64))
        self.assertIsNone(host_files.read(outside, 3))
        self.assertEqual(host_files.read(outside, 4), b"keep")
        self.assertIsNone(host_files.read(self.root / "absent", 4))

    def test_a_failed_write_leaves_neither_a_partial_file_nor_its_temporary(self):
        target = self.request_dir / "bundle.tar"

        def chunks():
            yield b"partial"
            raise ValueError("bundle_digest")

        with self.assertRaises(ValueError):
            host_files.stage(target, chunks())
        self.assertEqual(list(self.request_dir.iterdir()), [])

    def test_request_and_echo_bytes_are_the_contract_s(self):
        self.assertEqual(host_protocol.request(INTENT, REQUEST_ID, TOKEN), (CONTRACT / "request.json").read_bytes())
        self.assertEqual(host_protocol.echo(NONCE, REQUEST_ID), (CONTRACT / "echo.json").read_bytes())
        self.assertLessEqual(len((CONTRACT / "request.json").read_bytes()), host_protocol.REQUEST_LIMIT)
        with self.assertRaises(ValueError):
            host_protocol.request(INTENT, REQUEST_ID, "a" * host_protocol.REQUEST_LIMIT)
        with self.assertRaises(ValueError):
            host_protocol.echo("x" * 32, REQUEST_ID)

    def test_every_status_fixture_parses_and_anything_else_is_none(self):
        paths = sorted(CONTRACT.glob("status-*.json"))
        self.assertGreater(len(paths), 8)
        for path in paths:
            with self.subTest(fixture=path.name):
                raw = path.read_bytes()
                status = host_protocol.parse_status(raw)
                self.assertIsNotNone(status)
                value = json.loads(raw)
                self.assertEqual(
                    (status.state, status.code, status.request_id), (value["state"], value["code"], value["request_id"])
                )
                self.assertEqual(stamp(status.updated.timestamp()), value["updated"])
                view = host_converge.agent_status(status)
                self.assertEqual(view.state, value["state"])
        value = json.loads((CONTRACT / "status-converged.json").read_text())
        for change in (
            {"protocol": "host-converge-v2"},
            {"state": "pending"},
            {"epoch": -1},
            {"epoch": True},
            {"sequence": 2**53},
            {"root_nonce": "A" * 32},
            {"updated": "2026-12-15 00:00:00Z"},
            {"updated": "2026-02-30T00:00:00Z"},
            {"detail": "a b"},
            {"extra": ""},
        ):
            with self.subTest(change=change):
                self.assertIsNone(host_protocol.parse_status(json.dumps({**value, **change}).encode()))
        self.assertIsNone(host_protocol.parse_status(b"not json"))
        self.assertIsNone(host_protocol.parse_status(None))

    def test_the_daemon_s_codes_are_the_contract_s(self):
        codes = json.loads((CONTRACT / "codes.json").read_text())["codes"]
        daemon = {item["code"]: item["class"] for item in codes if item["side"] == "daemon"}
        self.assertEqual(
            set(daemon),
            {
                "HOST_AGENT_UNRESPONSIVE",
                "HOST_CONVERGE_IN_PROGRESS",
                "HOST_CONVERGE_STALLED",
                "INTENT_NOT_CURRENT",
                "NEWSLETTER_ACTIVE",
                "RELEASE_ACTIVE",
                "UNARMED",
            },
        )
        self.assertEqual(host_converge.STALLED, {code for code, kind in daemon.items() if kind == "stalled"})
        self.assertEqual(
            set(json.loads((CONTRACT / "codes.json").read_text())["states"]),
            host_protocol.INTERMEDIATE | host_protocol.FINAL,
        )
        # Every code root answers fits the answer the host view carries.
        for item in codes:
            if item["side"] == "root":
                answer = dataclasses.replace(self._finished(), code=item["code"])
                self.assertEqual(self.messenger.converge(answer).code, item["code"])

    def _finished(self):
        self.arm()
        self.set_intent()
        if self.ledger.latest() is None:
            self.start()
        return dataclasses.replace(self.ledger.latest(), phase="finished", gate="resumed")


class Stream(httpx.SyncByteStream):
    """A body that arrives as a network one does, unread until the client streams it."""

    def __init__(self, data: bytes) -> None:
        self.data = data

    def __iter__(self):
        for start in range(0, len(self.data), 256):
            yield self.data[start : start + 256]


class Trickle(httpx.SyncByteStream):
    """A body that arrives one small piece a second, counting what was read."""

    def __init__(self, data: bytes, tick: Callable[[], None]) -> None:
        self.data, self.tick, self.read = data, tick, 0

    def __iter__(self):
        for start in range(0, len(self.data), 256):
            self.tick()
            self.read += 1
            yield self.data[start : start + 256]


class Fetch(unittest.TestCase):
    """bundle_fetch.Registry against a synthetic registry and package CDN."""

    BLOB = b"synthetic-bundle-bytes" * 100

    def setUp(self) -> None:
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / "bundle.tar"
        self.sha256 = hashlib.sha256(self.BLOB).hexdigest()
        self.requests: list[httpx.Request] = []
        self.served, self.location, self.token_status = self.BLOB, "https://cdn.test/blob", 200
        self.clock = 0.0
        self.token_body: Trickle | None = None

    def handle(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        self.clock += 1
        if request.url.path == "/token":
            if self.token_body is not None:
                return httpx.Response(200, stream=self.token_body)
            return httpx.Response(self.token_status, json={"token": "synthetic-pull"})
        if request.url.path == f"/v2/example/project-platform/blobs/sha256:{self.sha256}":
            return httpx.Response(307, headers={"location": self.location})
        if request.url.host == "cdn.test":
            return httpx.Response(200, stream=Stream(self.served))
        return httpx.Response(404)

    def fetch(self, *, seconds: float = 300) -> None:
        client = httpx.Client(transport=httpx.MockTransport(self.handle), follow_redirects=False)
        registry = Registry(
            "example/project-platform", base="https://registry.test", client=client, clock=lambda: self.clock
        )
        try:
            registry.fetch(self.sha256, len(self.BLOB), self.path, seconds=seconds)
        finally:
            registry.close()

    def test_the_blob_is_pulled_anonymously_and_the_token_stays_with_the_registry(self):
        self.fetch()
        self.assertEqual(self.path.read_bytes(), self.BLOB)
        self.assertEqual(stat.S_IMODE(self.path.lstat().st_mode), 0o600)
        token, blob, cdn = self.requests
        self.assertEqual(
            dict(token.url.params), {"service": "ghcr.io", "scope": "repository:example/project-platform:pull"}
        )
        self.assertNotIn("authorization", token.headers)
        self.assertEqual(blob.headers["authorization"], "Bearer synthetic-pull")
        self.assertNotIn("authorization", cdn.headers)
        self.assertEqual(cdn.headers["accept-encoding"], "identity")

    def test_anything_but_the_named_bytes_in_time_is_unavailable_and_leaves_no_file(self):
        def other_bytes():
            self.served = self.BLOB[:-1] + b"x"

        def short():
            self.served = self.BLOB[:-1]

        def long():
            self.served = self.BLOB + b"x"

        def downgrade():
            self.location = "http://cdn.test/blob"

        def loop():
            self.location = f"https://registry.test/v2/example/project-platform/blobs/sha256:{self.sha256}"

        def refused():
            self.token_status = 401

        for change in (other_bytes, short, long, downgrade, loop, refused):
            with self.subTest(change=change.__name__):
                self.setUp()
                change()
                with self.assertRaises(BundleUnavailable):
                    self.fetch()
                self.assertEqual(list(self.path.parent.iterdir()), [])
        self.setUp()
        with self.assertRaises(BundleUnavailable):
            self.fetch(seconds=2)
        self.assertEqual(list(self.path.parent.iterdir()), [])

    def test_a_token_that_trickles_in_stops_at_the_deadline(self):
        body = json.dumps({"token": "synthetic-pull", "padding": "x" * 20_000}).encode()

        def tick() -> None:
            self.clock += 1

        self.token_body = Trickle(body, tick)
        with self.assertRaises(BundleUnavailable):
            self.fetch(seconds=10)
        self.assertLessEqual(self.token_body.read, 10)
        self.assertEqual([request.url.path for request in self.requests], ["/token"])
        self.assertEqual(list(self.path.parent.iterdir()), [])


class Releases(Fixture, unittest.TestCase):
    """The controller around the messenger: what the releases answer a start, and what a hold stops."""

    def setUp(self) -> None:
        self.initialize()
        root = Path(self.directory.name)
        (root / "request").mkdir()
        (root / "status").mkdir()
        (root / "status" / "protocol").write_bytes(host_protocol.MARKER)
        self.host = Messenger(
            HostLedger(self.store),
            self.admission,
            Bundles(),
            enabled=True,
            request_directory=root / "request",
            status_directory=root / "status",
            helper=lambda: None,
            clock=lambda: self.at,
        )
        self.controller = self.make_controller(host=self.host)

    def start(self, request_id: str = REQUEST_ID, *, newsletter: str = TARGETS[0].image_digest) -> pb.HostConverge:
        stored = self.controller.set_host_intent(
            api.SetHostIntentRequest(
                name="hostIntent",
                intent=INTENT,
                token=TOKEN,
                newsletter_image_digest=newsletter,
                platform_image_digest=TARGETS[1].image_digest,
            )
        )
        return self.controller.start_host_converge(
            api.StartHostConvergeRequest(name="hostConverge", intent_etag=stored.etag, request_id=request_id)
        )

    def held(self, call: Callable[[], object]) -> None:
        with self.assertRaises(RpcError) as caught:
            call()
        self.assertEqual(
            (caught.exception.code, caught.exception.reason), ("FAILED_PRECONDITION", "HOST_CONVERGE_IN_PROGRESS")
        )

    def test_only_a_ready_release_of_the_intent_s_images_lets_a_converge_start(self):
        self.assertEqual(self.start().code, "INTENT_NOT_CURRENT")
        self.create()
        self.assertEqual(self.start().code, "RELEASE_ACTIVE")
        self.until("done")
        self.assertEqual(self.start(newsletter="sha256:" + "d" * 64).code, "INTENT_NOT_CURRENT")
        answer = self.start()
        self.assertEqual((answer.phase, answer.code), ("draining", None))
        self.assertEqual(self.controller.host_status().converge, answer)

    def test_a_hold_refuses_new_releases_and_their_continuations_but_answers_retries(self):
        created = self.create()
        self.until("done")
        self.start()
        self.held(lambda: self.create(release_id="0b6d2c1e-5f4a-4b3c-8d2e-1f0a9b8c7d6e"))
        self.assertEqual(self.create().name, created.name)
        record = self.store.get(IDENTITY)
        self.held(
            lambda: self.controller.resume(
                api.ResumeReleaseRequest(name="releases/" + IDENTITY, request_id=REQUEST, etag=record.etag)
            )
        )
        self.held(
            lambda: self.controller.reconcile(
                api.ReconcileReleaseRequest(
                    name="releases/" + IDENTITY, request_id=OTHER_ID, etag=record.etag, fingerprint="f" * 64
                )
            )
        )
        with patch.object(self.controller, "_continue_stopped", return_value=False) as continued:
            self.assertTrue(self.controller.step())
            continued.assert_not_called()
        self.assertEqual(self.admission.state, "frozen")
        self.assertEqual(self.controller.host_status().converge.phase, "fetching")

    def test_a_hold_answers_the_retry_of_a_continuation_accepted_before_it(self):
        self.create()
        self.kube.fail = True
        self.controller.step()
        held = self.store.get(IDENTITY)
        self.assertEqual(held.phase, "held")
        request = api.ResumeReleaseRequest(name="releases/" + IDENTITY, request_id=OTHER_ID, etag=held.etag)
        accepted = self.controller.resume(request)
        self.kube.fail = False
        self.until("done")
        self.assertEqual(self.start().phase, "draining")
        # The lost answer's retry gets the release; another etag under the same ID is still a conflict.
        self.assertEqual(self.controller.resume(request).name, accepted.name)
        with self.assertRaises(RpcError) as caught:
            self.controller.resume(dataclasses.replace(request, etag="0" * 32))
        self.assertEqual((caught.exception.code, caught.exception.reason), ("ALREADY_EXISTS", "RESUME_CONFLICT"))
        self.held(lambda: self.controller.resume(dataclasses.replace(request, request_id=REQUEST)))

    def test_the_messenger_s_failures_never_stop_the_release_step(self):
        with patch.object(self.host, "step", side_effect=RuntimeError("synthetic")):
            self.assertFalse(self.controller.step())

    def test_a_daemon_without_a_messenger_does_not_implement_the_host_methods(self):
        controller = self.make_controller()
        for call in (
            controller.host_status,
            lambda: controller.set_host_intent(api.SetHostIntentRequest()),
            lambda: controller.start_host_converge(api.StartHostConvergeRequest()),
        ):
            with self.assertRaises(RpcError) as caught:
                call()
            self.assertEqual(caught.exception.code, "UNIMPLEMENTED")
        # Releases do not wait for host converges it cannot start.
        self.create()

    def test_the_router_serves_the_host_methods_and_view_only_to_the_release_credential(self):
        self.create()
        self.until("done")
        router = Router(self.controller, "synthetic-platform-token-0001")
        headers = {"Authorization": "Bearer synthetic-platform-token-0001"}
        body = {
            "intent": INTENT,
            "token": TOKEN,
            "newsletter_image_digest": TARGETS[0].image_digest,
            "platform_image_digest": TARGETS[1].image_digest,
        }
        code, stored = router.handle("POST", "/api/v1/hostIntent:set", headers, lambda: body)
        self.assertEqual((code, stored["intent"]), (200, INTENT))
        self.assertNotIn("token", stored)
        for extra in ({**body, "etag": stored["etag"]}, {**body, "name": "hostIntent"}, {"intent": INTENT}):
            with self.assertRaises(RpcError) as caught:
                router.handle("POST", "/api/v1/hostIntent:set", headers, lambda extra=extra: extra)
            self.assertEqual(caught.exception.code, "INVALID_ARGUMENT")
        start = {"intent_etag": stored["etag"], "request_id": REQUEST_ID}
        code, answer = router.handle("POST", "/api/v1/hostConverge:start", headers, lambda: start)
        self.assertEqual((code, answer["phase"]), (200, "draining"))
        self.assertEqual(router.host(headers).converge.request_id, REQUEST_ID)
        for call in (
            lambda: router.host({"Authorization": "Bearer wrong"}),
            lambda: router.handle("POST", "/api/v1/hostConverge:start", {}, lambda: start),
        ):
            with self.assertRaises(RpcError) as caught:
                call()
            self.assertEqual(caught.exception.code, "UNAUTHENTICATED")

    def test_a_daemon_from_before_the_host_methods_answers_not_found(self):
        router = Router(self.controller, "synthetic-platform-token-0001")
        headers = {"Authorization": "Bearer synthetic-platform-token-0001"}
        old = frozenset({"CreateRelease", "GetRelease", "ResumeRelease", "GetReconcilePlan", "ReconcileRelease"})
        with patch("personal_cloud.deployment.router.RPCS", old):
            for path in ("/api/v1/hostIntent:set", "/api/v1/hostConverge:start"):
                with self.assertRaises(RpcError) as caught:
                    router.handle("POST", path, headers, dict)
                self.assertEqual(caught.exception.code, "NOT_FOUND")


class View(Harness):
    def test_the_host_view_carries_the_intent_the_attempt_root_and_the_helper(self):
        self.sent()
        (self.status_dir / "status.json").write_bytes((CONTRACT / "status-converged.json").read_bytes())
        from personal_cloud.deployment import connector

        self.helper = connector.parse_status((HELPER / "status-committed.json").read_bytes())
        view = self.messenger.view()
        self.assertTrue(view.armed)
        self.assertEqual(view.intent.intent, INTENT)
        self.assertEqual((view.converge.request_id, view.converge.agent_request_id), (REQUEST_ID, AGENT))
        self.assertEqual(view.agent.state, "converged")
        self.assertEqual(view.upgrade_helper.state, "committed")
        wire = json.dumps(to_wire(view))
        for secret in (TOKEN, NONCE):
            self.assertNotIn(secret, wire)
        self.assertNotIn("root_nonce", wire)
        self.assertNotIn("nonce", json.dumps(to_wire(view.upgrade_helper)))

    def test_numbers_beyond_the_wire_s_range_drop_only_the_agent(self):
        self.arm()
        self.status("converged", request_id=REQUEST_ID, code="CONVERGED", epoch=2**31, sequence=1)
        view = self.messenger.view()
        self.assertTrue(view.armed)
        self.assertIsNone(view.agent)
        self.status("converged", request_id=REQUEST_ID, code="CONVERGED", epoch=2**31 - 1, sequence=1)
        self.assertEqual(self.messenger.view().agent.epoch, 2**31 - 1)

    def test_the_helper_s_status_is_checked_before_it_is_shown(self):
        self.helper = {
            "state": "pending",
            "phase": "",
            "code": "",
            "version": "",
            "committed_version": "",
            "active_slot": "",
            "attempts": 0,
        }
        self.assertEqual(to_wire(self.messenger.view().upgrade_helper), {"state": "pending", "attempts": 0})
        for change in ({"state": "other"}, {"attempts": -1}, {"attempts": True}, {"active_slot": "c"}):
            self.helper = {**self.helper, **change}
            with self.subTest(change=change):
                self.assertIsNone(self.messenger.view().upgrade_helper)
            self.helper = {**self.helper, **{key: "" for key in change if key != "attempts"}, "state": "pending"}
            self.helper["attempts"] = 0

    def test_close_closes_the_registry(self):
        self.messenger.close()
        self.assertTrue(self.bundles.closed)


if __name__ == "__main__":
    unittest.main()
