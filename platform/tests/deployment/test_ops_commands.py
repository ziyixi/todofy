"""Signed operations: signature, expiry, nonce replay, whitelist, receipts and separate authority.

Keys are generated per test run; Newsletter answers through httpx.MockTransport. Synthetic only.
"""

import base64
import json
import os
import sqlite3
import tempfile
import unittest
from datetime import UTC, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

import httpx
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
from fastapi.testclient import TestClient
from personal_cloud.deployment.ops_commands import (
    OPERATIONS,
    Ledger,
    NewsletterOps,
    OpsCommands,
    canonical,
    create_ops,
    public_keys,
)
from personal_cloud.deployment.router import Router
from personal_cloud.deployment.store import Store
from personal_cloud.status_daemon.server import Cache, Service, create_app
from ziyixi_proto.platform.ops.v1 import ops_command_service_pb as api
from ziyixi_proto.rpc_status import RpcError
from ziyixi_proto.wire_json import field_rules, from_wire

NOW = datetime(2026, 11, 28, 12, tzinfo=UTC)
NONCE = "0f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f0"
OTHER = "1a2b3c4d-5e6f-4a1b-9c2d-3e4f5a6b7c8d"
OPS_TOKEN = "synthetic-operations-token-0003"
RELEASE_TOKEN = "synthetic-release-token-0001"
COUNTS = {
    "checked": 2,
    "confirmed": 1,
    "absent": 1,
    "retried": 0,
    "conflict": 0,
    "unavailable": 0,
    "remaining": 1,
}


def encode(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def public(key) -> str:
    return encode(key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw))


def signed(key, *, key_id="home_1", nonce=NONCE, expires=NOW + timedelta(minutes=5), **wire):
    value = {
        "op_id": "newsletter_notion_reconcile",
        "params": {},
        "nonce": nonce,
        "expires_at": expires.isoformat().replace("+00:00", "Z"),
        "key_id": key_id,
        "signature": "A" * 86,
        **wire,
    }
    request = from_wire(api.RunOperationRequest, value, strict=True).message
    return {**value, "signature": encode(key.sign(canonical(request)))}


def answering(status=200, body=None, *, content_type="application/json"):
    seen = []

    def handler(request):
        seen.append(request)
        raw = json.dumps({"version": 1, **COUNTS} if body is None else body).encode()
        return httpx.Response(status, stream=httpx.ByteStream(raw), headers={"content-type": content_type})

    return NewsletterOps(
        "synthetic-newsletter-ops-0004",
        client=httpx.Client(transport=httpx.MockTransport(handler), trust_env=False),
    ), seen


class Rig(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / "releases.sqlite3"
        self.now = [NOW]
        self.key = Ed25519PrivateKey.generate()
        self.store = Store(self.path)
        self.newsletter, self.seen = answering()
        self.ops = self.commands()

    def commands(self, newsletter=None):
        def clock():
            return self.now[0]

        return OpsCommands(
            Ledger(self.store, clock=clock),
            {"home_1": self.key.public_key()},
            OPS_TOKEN,
            newsletter or self.newsletter,
            clock=clock,
        )

    def post(self, body):
        return self.ops.handle(
            "POST",
            "/api/ops/v1/operations:run",
            {"Authorization": "Bearer " + OPS_TOKEN},
            lambda: body,
        )

    def get(self, operation_id):
        return self.ops.handle(
            "GET",
            "/api/ops/v1/operations/" + operation_id,
            {"Authorization": "Bearer " + OPS_TOKEN},
            lambda: None,
        )

    def refused(self, body, code, reason):
        with self.assertRaises(RpcError) as raised:
            self.post(body)
        self.assertEqual((raised.exception.code, raised.exception.reason), (code, reason))

    def receipts(self):
        with sqlite3.connect(self.path) as database:
            return database.execute("SELECT COUNT(*) FROM ops_receipts").fetchone()[0]


class Contract(unittest.TestCase):
    def test_whitelist_is_the_proto_allowed_list(self):
        allowed = field_rules(api.RunOperationRequest, "op_id").allowed
        self.assertEqual(allowed, frozenset(OPERATIONS))
        self.assertFalse(field_rules(api.RunOperationRequest, "op_id").open)
        self.assertEqual(field_rules(api.Operation, "op_id").allowed, frozenset(OPERATIONS))
        self.assertEqual(
            set(OPERATIONS.values()),
            {"/internal/ops/notion/reconcile", "/internal/ops/notion/retry"},
        )

    def test_canonical_bytes_are_sorted_compact_wire_json_without_the_signature(self):
        request = from_wire(
            api.RunOperationRequest,
            {
                "op_id": "newsletter_notion_retry",
                "params": {},
                "nonce": NONCE,
                "expires_at": "2026-11-28T12:05:00.000Z",
                "key_id": "home_1",
                "signature": "A" * 86,
            },
            strict=True,
        ).message
        self.assertEqual(
            canonical(request),
            b'{"expires_at":"2026-11-28T12:05:00Z","key_id":"home_1","nonce":"'
            + NONCE.encode()
            + b'","op_id":"newsletter_notion_retry","params":{}}',
        )

    def test_public_keys_accept_only_bounded_raw_ed25519_keys(self):
        key = Ed25519PrivateKey.generate()
        self.assertEqual(set(public_keys(json.dumps({"home_1": public(key)}))), {"home_1"})
        for text in (
            "",
            "{}",
            "[]",
            json.dumps({"Home": public(key)}),
            json.dumps({"home_1": public(key) + "A"}),
            json.dumps({"home_1": encode(b"\x00" * 31)}),
            json.dumps({"home_1": 1}),
            json.dumps({f"home_{index}": public(key) for index in range(5)}),
            f'{{"home_1":"{public(key)}","home_1":"{public(key)}"}}',
        ):
            with self.subTest(text=text[:40]), self.assertRaises(ValueError):
                public_keys(text)


class Signature(Rig):
    def test_signed_request_is_recorded_queued_with_its_nonce_as_id(self):
        code, value = self.post(signed(self.key))
        self.assertEqual(code, 200)
        self.assertEqual(
            value,
            {
                "name": "operations/" + NONCE,
                "operation_id": NONCE,
                "op_id": "newsletter_notion_reconcile",
                "state": "queued",
                "started_at": "2026-11-28T12:00:00Z",
            },
        )
        self.assertEqual(self.get(NONCE), (200, value))
        self.assertEqual(self.seen, [])

    def test_wrong_key_unknown_key_tampered_fields_and_loose_encoding_are_refused(self):
        body = signed(self.key)
        stranger = Ed25519PrivateKey.generate()
        flipped = base64.urlsafe_b64decode(body["signature"] + "==")
        last = body["signature"][-1]
        loose = body["signature"][:-1] + ("B" if last == "A" else "A")
        cases = (
            signed(stranger),
            signed(self.key, key_id="home_2"),
            {**body, "op_id": "newsletter_notion_retry"},
            {**body, "expires_at": "2026-11-28T12:06:00Z"},
            {**body, "nonce": OTHER},
            {**body, "signature": encode(bytes([flipped[0] ^ 1]) + flipped[1:])},
            {**body, "signature": loose},
        )
        for case in cases:
            with self.subTest(case=case):
                self.refused(case, "UNAUTHENTICATED", "SIGNATURE_INVALID")
        self.assertEqual(self.receipts(), 0)

    def test_a_body_the_codec_would_rewrite_is_invalid_not_a_bad_signature(self):
        body = signed(self.key)
        zero_fraction = {**body, "expires_at": "2026-11-28T12:05:00.000Z"}
        # Signed over the canonical bytes, then sent in a form the codec rewrites.
        self.refused(zero_fraction, "INVALID_ARGUMENT", "BAD_REQUEST")
        # Signed over the bytes as sent.
        unsigned = {key: value for key, value in zero_fraction.items() if key != "signature"}
        as_sent = json.dumps(unsigned, sort_keys=True, separators=(",", ":")).encode()
        self.refused(
            {**zero_fraction, "signature": encode(self.key.sign(as_sent))},
            "INVALID_ARGUMENT",
            "BAD_REQUEST",
        )
        self.assertEqual(self.receipts(), 0)
        self.assertEqual(self.post(body)[0], 200)

    def test_expired_and_too_far_ahead_requests_are_refused(self):
        for expires in (
            NOW,
            NOW - timedelta(seconds=1),
            NOW + timedelta(minutes=10, seconds=1),
        ):
            with self.subTest(expires=expires):
                self.refused(
                    signed(self.key, expires=expires),
                    "UNAUTHENTICATED",
                    "REQUEST_EXPIRED",
                )
        self.assertEqual(self.post(signed(self.key, expires=NOW + timedelta(minutes=10)))[0], 200)

    def test_operations_outside_the_whitelist_and_parameters_are_invalid(self):
        body = signed(self.key)
        for case in (
            {**body, "op_id": "newsletter_send"},
            {**body, "op_id": "shell"},
            {**body, "params": {"command": "anything"}},
            {**body, "extra": True},
            {key: value for key, value in body.items() if key != "nonce"},
        ):
            with self.subTest(case=case):
                self.refused(case, "INVALID_ARGUMENT", "BAD_REQUEST")
        self.refused(
            signed(self.key, params={"target": "editions"}),
            "INVALID_ARGUMENT",
            "BAD_REQUEST",
        )
        self.assertEqual(self.receipts(), 0)


class Replay(Rig):
    def test_same_nonce_and_fields_answer_the_same_operation_once(self):
        body = signed(self.key)
        first = self.post(body)
        self.now[0] += timedelta(minutes=1)
        self.assertEqual(self.post(body), first)
        self.assertEqual(self.receipts(), 1)

    def test_a_nonce_is_never_spent_twice_with_other_fields(self):
        self.post(signed(self.key))
        self.refused(
            signed(self.key, op_id="newsletter_notion_retry"),
            "ALREADY_EXISTS",
            "NONCE_REUSED",
        )
        self.refused(
            signed(self.key, expires=NOW + timedelta(minutes=6)),
            "ALREADY_EXISTS",
            "NONCE_REUSED",
        )

    def test_retention_prunes_spent_nonces_but_a_kept_receipt_still_blocks_its_nonce(
        self,
    ):
        self.post(signed(self.key))
        self.assertTrue(self.ops.step())
        self.now[0] += timedelta(days=2)
        self.post(signed(self.key, nonce=OTHER, expires=self.now[0] + timedelta(minutes=5)))
        with sqlite3.connect(self.path) as database:
            nonces = [row[0] for row in database.execute("SELECT nonce FROM ops_nonces")]
        self.assertEqual(nonces, [OTHER])
        self.refused(
            signed(self.key, expires=self.now[0] + timedelta(minutes=5)),
            "ALREADY_EXISTS",
            "NONCE_REUSED",
        )
        self.now[0] += timedelta(days=91)
        self.ops.ledger.recover()
        self.post(
            signed(
                self.key,
                nonce="2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e",
                expires=self.now[0] + timedelta(minutes=5),
            )
        )
        with self.assertRaises(RpcError) as raised:
            self.get(NONCE)
        self.assertEqual(raised.exception.reason, "OPERATION_NOT_FOUND")


class Receipts(Rig):
    def test_worker_calls_only_the_whitelisted_route_and_records_counts(self):
        self.post(signed(self.key, op_id="newsletter_notion_retry"))
        self.assertTrue(self.ops.step())
        self.assertFalse(self.ops.step())
        (request,) = self.seen
        self.assertEqual(
            (request.method, str(request.url)),
            ("POST", "http://newsletter:8080/internal/ops/notion/retry"),
        )
        self.assertEqual(request.headers["Authorization"], "Bearer synthetic-newsletter-ops-0004")
        self.assertEqual(request.content, b"")
        _, value = self.get(NONCE)
        self.assertEqual(
            (
                value["state"],
                value.get("code"),
                value["counters"],
                value["finished_at"],
            ),
            ("succeeded", None, COUNTS, "2026-11-28T12:00:00Z"),
        )

    def test_a_second_operation_while_one_is_open_is_refused_busy(self):
        self.post(signed(self.key))
        _, value = self.post(signed(self.key, nonce=OTHER))
        self.assertEqual((value["state"], value["code"]), ("refused", "busy"))
        self.assertTrue(self.ops.step())
        self.assertFalse(self.ops.step())
        self.assertEqual(len(self.seen), 1)

    def test_application_failures_are_safe_codes(self):
        cases = (
            (answering(401, {"detail": "private detail"}), "newsletter_unauthorized"),
            (answering(409, {"error": "notion_disabled"}), "notion_disabled"),
            (answering(503, {"error": "deployment_draining"}), "newsletter_draining"),
            (answering(500, {"error": "private"}), "newsletter_unavailable"),
            (answering(200, {"version": 1}), "newsletter_invalid_answer"),
            (answering(200, {"version": 2, **COUNTS}), "newsletter_invalid_answer"),
            (
                answering(200, {"version": 1, **COUNTS, "checked": -1}),
                "newsletter_invalid_answer",
            ),
            (answering(200, content_type="text/html"), "newsletter_unavailable"),
            (
                answering(200, {"version": 1, **COUNTS, "unavailable": 1}),
                "notion_unavailable",
            ),
        )
        for index, ((newsletter, _), code) in enumerate(cases):
            with self.subTest(code=code):
                self.ops = self.commands(newsletter)
                nonce = f"{index:08x}-0000-4000-8000-000000000000"
                self.post(signed(self.key, nonce=nonce))
                self.assertTrue(self.ops.step())
                _, value = self.get(nonce)
                self.assertEqual((value["state"], value["code"]), ("failed", code))
                self.assertNotIn("private", json.dumps(value))

    def test_transport_errors_and_oversized_answers_are_unavailable(self):
        def broken(request):
            raise httpx.ConnectError("synthetic")

        def large(request):
            return httpx.Response(
                200,
                stream=httpx.ByteStream(b"x" * 5000),
                headers={"content-type": "application/json"},
            )

        for index, handler in enumerate((broken, large)):
            client = httpx.Client(transport=httpx.MockTransport(handler), trust_env=False)
            self.ops = self.commands(NewsletterOps("synthetic-newsletter-ops-0004", client=client))
            nonce = f"{index:08x}-1111-4111-8111-111111111111"
            self.post(signed(self.key, nonce=nonce))
            self.assertTrue(self.ops.step())
            self.assertEqual(self.get(nonce)[1]["code"], "newsletter_unavailable")

    def test_a_receipt_that_could_not_be_written_is_written_before_the_next_claim(self):
        finish = self.ops.ledger.finish
        failures = [sqlite3.OperationalError("synthetic busy ledger")]

        def flaky(*args):
            if failures:
                raise failures.pop()
            finish(*args)

        self.ops.ledger.finish = flaky
        self.post(signed(self.key))
        with self.assertRaises(sqlite3.OperationalError):
            self.ops.step()
        self.assertEqual(self.get(NONCE)[1]["state"], "running")
        self.assertTrue(self.ops.step())
        self.assertFalse(self.ops.step())
        self.assertEqual(len(self.seen), 1)
        _, value = self.get(NONCE)
        self.assertEqual((value["state"], value["counters"]), ("succeeded", COUNTS))
        self.assertEqual(self.post(signed(self.key, nonce=OTHER))[1]["state"], "queued")

    def test_restart_marks_interrupted_operations_and_never_starts_them_again(self):
        self.post(signed(self.key))
        self.ops.ledger.claim()
        self.store = Store(self.path)
        self.ops = self.commands()
        self.ops.ledger.recover()
        _, value = self.get(NONCE)
        self.assertEqual((value["state"], value["code"]), ("failed", "interrupted"))
        self.post(signed(self.key, nonce=OTHER))
        self.ops.ledger.recover()
        _, value = self.get(OTHER)
        self.assertEqual((value["state"], value["code"]), ("refused", "interrupted"))
        self.assertFalse(self.ops.step())
        self.assertEqual(self.seen, [])

    def test_unknown_operation_is_not_found(self):
        with self.assertRaises(RpcError) as raised:
            self.get(NONCE)
        self.assertEqual(
            (raised.exception.code, raised.exception.reason),
            ("NOT_FOUND", "OPERATION_NOT_FOUND"),
        )


class Authority(Rig):
    def test_operations_and_release_bearers_never_cross(self):
        router = Router(Mock(), RELEASE_TOKEN)
        for headers in (
            {},
            {"Authorization": "Bearer " + RELEASE_TOKEN},
            {"Authorization": OPS_TOKEN},
        ):
            with self.subTest(headers=headers), self.assertRaises(RpcError) as raised:
                self.ops.authorize(headers)
            self.assertEqual(raised.exception.code, "UNAUTHENTICATED")
        with self.assertRaises(RpcError):
            router.authorize({"Authorization": "Bearer " + OPS_TOKEN})
        self.assertTrue(self.ops.handles("/api/ops/v1/operations:run"))
        self.assertFalse(self.ops.handles("/api/v1/releases"))

    def test_transport_routes_the_prefix_to_operations_before_reading_any_body(self):
        router = Router(Mock(close=Mock()), RELEASE_TOKEN)
        service = Service(Cache(Mock()), ("newsletter",))
        self.ops.close = Mock()
        with TestClient(create_app(service, router, self.ops)) as client:
            release = {"Authorization": "Bearer " + RELEASE_TOKEN}
            ops = {"Authorization": "Bearer " + OPS_TOKEN}
            response = client.post("/api/ops/v1/operations:run", json=signed(self.key), headers=release)
            self.assertEqual(response.status_code, 401)
            response = client.post("/api/v1/releases", json={"targets": []}, headers=ops)
            self.assertEqual(response.status_code, 401)
            response = client.post("/api/ops/v1/operations:run", json=signed(self.key), headers=ops)
            self.assertEqual((response.status_code, response.json()["state"]), (200, "queued"))
            response = client.get("/api/ops/v1/operations/" + NONCE, headers=release)
            self.assertEqual(response.status_code, 401)
            response = client.get("/api/ops/v1/unknown", headers=ops)
            self.assertEqual(response.json()["error"]["status"], "NOT_FOUND")
            response = client.delete("/api/ops/v1/operations/" + NONCE, headers=ops)
            self.assertEqual(response.status_code, 405)
        self.ops.close.assert_called_once_with()

    def test_shutdown_closes_the_release_controller_before_the_operations_worker(self):
        closed = []
        controller = Mock(close=Mock(side_effect=lambda: closed.append(("release", self.ops.stop.is_set()))))
        self.ops.close = Mock(side_effect=lambda: closed.append(("operations", True)))
        service = Service(Cache(Mock()), ("newsletter",))
        with TestClient(create_app(service, Router(controller, RELEASE_TOKEN), self.ops)):
            pass
        # The operations worker stops claiming before the release controller closes.
        self.assertEqual(closed, [("release", True), ("operations", True)])


class Startup(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.state = Path(directory.name) / "platform"
        self.environment = {
            "PLATFORM_DEPLOY_TOKEN": RELEASE_TOKEN,
            "NEWSLETTER_SEND_TOKEN": "synthetic-newsletter-send-0002",
            "NEWSLETTER_MONITOR_TOKEN": "synthetic-newsletter-monitor-05",
            "PLATFORM_OPS_TOKEN": OPS_TOKEN,
            "NEWSLETTER_OPS_TOKEN": "synthetic-newsletter-ops-0004",
            "PLATFORM_OPS_PUBLIC_KEYS": json.dumps({"home_1": public(Ed25519PrivateKey.generate())}),
            "PLATFORM_STATE_DIR": str(self.state),
        }

    def test_disabled_without_its_own_token(self):
        self.assertIsNone(create_ops({**self.environment, "PLATFORM_OPS_TOKEN": ""}))
        self.assertFalse(self.state.exists())

    def test_enabled_channel_shares_the_ledger_file_and_starts_its_worker(self):
        ops = create_ops(self.environment)
        try:
            self.assertTrue(ops.thread.is_alive())
            with sqlite3.connect(self.state / "releases.sqlite3") as database:
                tables = {row[0] for row in database.execute("SELECT name FROM sqlite_master")}
            self.assertLessEqual({"releases", "ops_nonces", "ops_receipts"}, tables)
        finally:
            ops.close()
        self.assertFalse(ops.thread.is_alive())

    def test_invalid_or_shared_credentials_and_keys_fail_startup(self):
        for change in (
            {"NEWSLETTER_OPS_TOKEN": ""},
            {"PLATFORM_OPS_TOKEN": "short"},
            {"PLATFORM_OPS_TOKEN": "synthetic operations token with spaces"},
            {"PLATFORM_OPS_TOKEN": RELEASE_TOKEN},
            {"NEWSLETTER_OPS_TOKEN": "synthetic-newsletter-send-0002"},
            {"NEWSLETTER_OPS_TOKEN": "synthetic-newsletter-monitor-05"},
            {"NEWSLETTER_OPS_TOKEN": OPS_TOKEN},
            {"PLATFORM_OPS_PUBLIC_KEYS": ""},
            {"PLATFORM_OPS_PUBLIC_KEYS": "{not json"},
            {"PLATFORM_STATE_DIR": "relative/state"},
        ):
            with self.subTest(change=change), self.assertRaises(ValueError):
                create_ops({**self.environment, **change})

    def test_refused_operations_settings_turn_the_channel_off_and_the_daemon_still_serves(self):
        """With PLATFORM_OPS_TOKEN set, refused operations settings stop only that channel: the release and status APIs
        start as before, without the operations handler, and the node status reports the channel `invalid`."""
        from personal_cloud.status_daemon import server as daemon_server

        router = Mock(summary=Mock(), plan=Mock())
        config = SimpleNamespace(workloads=())
        services = []

        def factory(_config, service):
            services.append(service)
            return router

        with (
            patch("builtins.open", unittest.mock.mock_open(read_data="{}")),
            patch.object(daemon_server, "configuration", return_value=config),
            patch.object(daemon_server, "Reader") as reader_cls,
            patch.object(daemon_server, "create_app", return_value="app") as create_app,
            patch.object(daemon_server.uvicorn, "run") as run,
            patch.dict(os.environ, {**self.environment, "PLATFORM_OPS_PUBLIC_KEYS": "[]"}),
        ):
            self.assertEqual(daemon_server.main(factory), 0)
        create_app.assert_called_once_with(services[0], router, None)
        run.assert_called_once()
        self.assertEqual(services[0].ops_channel, "invalid")
        router.close.assert_not_called()
        reader_cls.return_value.close.assert_not_called()
        self.assertFalse((self.state / "releases.sqlite3").exists())

    def test_the_node_status_carries_the_refused_channel(self):
        from ziyixi_proto.platform.runtime.v1 import runtime_pb
        from ziyixi_proto.wire_json import to_wire

        snapshot = runtime_pb.NodeStatus(
            name="nodeStatus", node_key="vps", state="ready", observed_at="2026-12-11T12:00:00Z", workloads=()
        )
        service = Service(Mock(get=Mock(return_value=snapshot)), ())
        self.assertNotIn("ops_channel", to_wire(service.get("/api/v1/nodeStatus")))
        service.ops_channel = "invalid"
        value = service.get("/api/v1/nodeStatus")
        self.assertEqual(to_wire(value)["ops_channel"], "invalid")
        # The observer reads it with the contract's strict rules.
        self.assertEqual(from_wire(runtime_pb.NodeStatus, to_wire(value), strict=True).message.ops_channel, "invalid")


if __name__ == "__main__":
    unittest.main()
