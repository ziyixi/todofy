"""The signed operations method's wire types, HTTP metadata and signed bytes; synthetic only."""

import json
import unittest

import proto_test_support  # noqa: F401  (puts the generated package on the path)
from ziyixi_proto.http_routes import decode_request
from ziyixi_proto.platform.ops.v1 import errors_pb as errors
from ziyixi_proto.platform.ops.v1 import ops_command_service_pb as pb
from ziyixi_proto.wire_json import WireJsonError, field_rules, from_wire, to_wire

NONCE = "0f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f0"
REQUEST = {
    "op_id": "newsletter_notion_retry",
    "params": {},
    "nonce": NONCE,
    "expires_at": "2026-11-28T12:05:00.000Z",
    "key_id": "home_1",
    "signature": "A" * 86,
}
# The bytes a signer signs; test/platform-ops.test.ts holds the same constant for the TypeScript codec.
SIGNED = (
    '{"expires_at":"2026-11-28T12:05:00Z","key_id":"home_1","nonce":"'
    + NONCE
    + '","op_id":"newsletter_notion_retry","params":{}}'
)
OPERATION = {
    "name": "operations/" + NONCE,
    "operation_id": NONCE,
    "op_id": "newsletter_notion_reconcile",
    "state": "succeeded",
    "started_at": "2026-11-28T12:00:00Z",
    "finished_at": "2026-11-28T12:00:04Z",
    "counters": {"checked": 2, "confirmed": 2, "remaining": 0},
}


def signed_bytes(message) -> str:
    value = to_wire(message)
    del value["signature"]
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


class OpsWire(unittest.TestCase):
    def test_request_reads_strictly_and_writes_the_canonical_timestamp(self):
        message = from_wire(pb.RunOperationRequest, REQUEST, strict=True).message
        self.assertEqual(to_wire(message), {**REQUEST, "expires_at": "2026-11-28T12:05:00Z"})
        self.assertEqual(signed_bytes(message), SIGNED)

    def test_only_whitelisted_operations_and_bounded_scalar_parameters_are_accepted(self):
        self.assertEqual(
            field_rules(pb.RunOperationRequest, "op_id").allowed,
            {"newsletter_notion_reconcile", "newsletter_notion_retry"},
        )
        self.assertEqual(
            to_wire(
                from_wire(pb.RunOperationRequest, {**REQUEST, "params": {"target": "editions"}}, strict=True).message
            )["params"],
            {"target": "editions"},
        )
        for key, item in (
            ("op_id", "newsletter_send"),
            ("op_id", "shell"),
            ("params", None),
            ("params", {"command": "rm"}),
            ("params", {"target": "../private"}),
            ("nonce", "not-a-uuid"),
            ("nonce", "0f1e2d3c-4b5a-1968-8776-a5b4c3d2e1f0"),
            ("expires_at", None),
            ("expires_at", "2026-11-28T12:05:00+01:00"),
            ("key_id", "Home key"),
            ("signature", "A" * 85),
            ("signature", "A" * 85 + "="),
        ):
            with self.subTest(field=key, value=item), self.assertRaises(WireJsonError):
                from_wire(pb.RunOperationRequest, {**REQUEST, key: item}, strict=True)
        for missing in REQUEST:
            with self.subTest(missing=missing), self.assertRaises(WireJsonError):
                from_wire(pb.RunOperationRequest, {k: v for k, v in REQUEST.items() if k != missing}, strict=True)
        with self.assertRaises(WireJsonError):
            from_wire(pb.RunOperationRequest, {**REQUEST, "argv": ["sh"]}, strict=True)

    def test_operation_round_trips_and_readers_keep_newer_states_and_operations(self):
        self.assertEqual(to_wire(from_wire(pb.Operation, OPERATION, strict=True).message), OPERATION)
        newer = {**OPERATION, "state": "cancelled", "op_id": "newsletter_notion_backup"}
        read = from_wire(pb.Operation, newer)
        self.assertEqual((read.message.state, read.message.op_id), ("cancelled", "newsletter_notion_backup"))
        for key, item in (
            ("code", "Private Text"),
            ("counters", {f"c{index}": 1 for index in range(9)}),
            ("counters", {"Bad Key": 1}),
            ("operation_id", "operations/" + NONCE),
            ("name", "operations/../private"),
        ):
            with self.subTest(field=key), self.assertRaises(WireJsonError):
                from_wire(pb.Operation, {**OPERATION, key: item})

    def test_bindings_route_only_the_two_methods_under_the_operations_prefix(self):
        routes = {binding.rpc: binding for binding in pb.HTTP_BINDINGS}
        self.assertEqual(set(routes), {"RunOperation", "GetOperation"})
        self.assertEqual(
            (routes["RunOperation"].method, routes["RunOperation"].path_template, routes["RunOperation"].body),
            ("POST", "/api/ops/v1/operations:run", "*"),
        )
        self.assertTrue(all(binding.path_template.startswith("/api/ops/v1/") for binding in pb.HTTP_BINDINGS))
        request = decode_request(routes["GetOperation"], "/api/ops/v1/operations/" + NONCE, [])
        self.assertEqual(request.name, "operations/" + NONCE)
        request = decode_request(routes["RunOperation"], "/api/ops/v1/operations:run", [], REQUEST)
        self.assertEqual(request.op_id, "newsletter_notion_retry")
        for path, query, body in (
            ("/api/ops/v1/operations:run", [("op_id", "shell")], REQUEST),
            ("/api/ops/v1/operations:run", [], None),
            ("/api/ops/v1/operations/not-a-uuid", [], None),
        ):
            with self.subTest(path=path, query=query), self.assertRaises(WireJsonError):
                binding = routes["GetOperation" if body is None and "operations/" in path else "RunOperation"]
                decode_request(binding, path, query, body)

    def test_error_reasons_are_the_documented_safe_set(self):
        self.assertEqual(
            {member.name for member in errors.ErrorReason if member},
            {"SIGNATURE_INVALID", "REQUEST_EXPIRED", "NONCE_REUSED", "OPERATION_NOT_FOUND"},
        )


if __name__ == "__main__":
    unittest.main()
