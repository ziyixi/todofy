"""Shared platform runtime wire types, HTTP metadata and safe protocol errors; synthetic only."""

import copy
import dataclasses
import json
import re
import unittest

from proto_test_support import PROTO, REPO
from ziyixi_proto.http_routes import HttpBinding, decode_json_body, decode_request, match_path
from ziyixi_proto.platform.runtime.v1 import runtime_pb as pb
from ziyixi_proto.platform.runtime.v1 import runtime_service_pb as service
from ziyixi_proto.prototest.v1 import prototest_pb as prototest
from ziyixi_proto.rpc_status import CODE, HTTP_STATUS, RpcError, status_body
from ziyixi_proto.wire_json import WireJsonError, from_wire, to_wire

FIXTURES = REPO / "contracts/platform-runtime-v1/fixtures"
REQUEST_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
RELEASE_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
# The request ID root sees for a host converge attempt, which the daemon makes (never the caller's).
AGENT_REQUEST_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"


def create_body():
    return {
        "targets": [
            {
                "workload_key": "newsletter",
                "source_sha": "a" * 40,
                "image_digest": "sha256:" + "b" * 64,
                "request_id": REQUEST_ID,
            }
        ]
    }


class RuntimeWire(unittest.TestCase):
    def test_synthetic_ready_unknown_and_missing_fixtures_round_trip(self):
        for path in sorted(FIXTURES.glob("*.json")):
            value = json.loads(path.read_text())
            with self.subTest(fixture=path.name):
                message = from_wire(pb.NodeStatus, value, strict=True).message
                self.assertEqual(to_wire(message), value)
        unknown = json.loads((FIXTURES / "node-unknown.json").read_text())
        self.assertIsNone(unknown["workloads"][0]["release"]["actual"])
        self.assertNotIn("observed_generation", unknown["workloads"][0]["release"])

    def test_strict_bounds_and_release_identities_reject_invalid_or_private_values(self):
        value = json.loads((FIXTURES / "node-ready.json").read_text())
        mutations = [
            lambda node: node.update(hostname="synthetic.private"),
            lambda node: node.update(workloads=node["workloads"] * 17),
            lambda node: node["workloads"][0].update(logs="not permitted"),
            lambda node: node["workloads"][0].update(process_state="invented"),
            lambda node: node["workloads"][0]["release"].update(observed_generation=0),
            lambda node: node["workloads"][0]["release"]["actual"].update(source_sha="a" * 39),
            lambda node: node["workloads"][0]["release"]["actual"].update(image_digest="latest"),
            lambda node: node["workloads"][0]["release"]["actual"].update(request_id="not-a-uuid"),
            lambda node: node["workloads"][0]["release"]["actual"].update(workload_key="../private"),
        ]
        for mutate in mutations:
            invalid = copy.deepcopy(value)
            mutate(invalid)
            with self.subTest(mutation=mutate), self.assertRaises(WireJsonError):
                from_wire(pb.NodeStatus, invalid, strict=True)

    def test_generated_schema_has_same_bounds_and_states(self):
        schema = json.loads((FIXTURES.parent / "platform-runtime-v1.schema.json").read_text())["$defs"]
        self.assertEqual(schema["NodeStatus"]["properties"]["workloads"]["maxItems"], 16)
        self.assertIn("missing", schema["ReleaseStatus"]["properties"]["state"]["enum"])
        self.assertEqual(schema["ReleaseStatus"]["properties"]["observed_generation"]["minimum"], 1)
        self.assertFalse(schema["WorkloadStatus"]["additionalProperties"])

    def test_operation_summary_is_lightweight_and_closed(self):
        value = json.loads((FIXTURES / "node-ready.json").read_text())
        summary = {
            "name": "releases/" + RELEASE_ID,
            "request_id": REQUEST_ID,
            "phase": "held",
            "etag": "revision-3",
            "update_time": value["observed_at"],
            "error_code": "DRAIN_UNKNOWN",
        }
        value["current_release"] = summary
        self.assertEqual(to_wire(from_wire(pb.NodeStatus, value, strict=True).message), value)
        for key, item in (
            ("targets", create_body()["targets"]),
            ("phase", "automatic_resume"),
            ("error_code", "/private/path"),
            ("update_time", None),
        ):
            invalid = {**summary, key: item}
            with self.subTest(field=key), self.assertRaises(WireJsonError):
                from_wire(pb.ReleaseSummary, invalid, strict=True)

    def test_reconciliation_plan_is_bounded_and_contains_no_provider_objects(self):
        value = {
            "name": "reconcilePlan",
            "base_release": "releases/" + RELEASE_ID,
            "base_etag": "revision-3",
            "fingerprint": "a" * 64,
            "state": "repairable",
            "observed_at": "2026-10-03T00:00:00Z",
            "changes": [
                {"resource_key": "platform-observer", "action": "update", "reason_code": "RUNTIME_FIELDS_CHANGED"}
            ],
        }
        self.assertEqual(to_wire(from_wire(pb.ReconcilePlan, value, strict=True).message), value)
        for key, item in (
            ("changes", value["changes"] * 21),
            ("fingerprint", "too-short"),
            ("state", "autoresume"),
            ("manifests", {}),
        ):
            with self.subTest(field=key), self.assertRaises(WireJsonError):
                from_wire(pb.ReconcilePlan, {**value, key: item}, strict=True)
        schema = json.loads((FIXTURES.parent / "platform-runtime-v1.schema.json").read_text())["$defs"]
        self.assertEqual(schema["ReconcilePlan"]["properties"]["changes"]["maxItems"], 20)


class HttpMetadata(unittest.TestCase):
    def test_bindings_use_generated_request_and_response_classes(self):
        routes = {binding.rpc: binding for binding in service.HTTP_BINDINGS}
        self.assertEqual(
            set(routes),
            {
                "GetNodeStatus",
                "ListWorkloads",
                "GetWorkload",
                "CreateRelease",
                "GetRelease",
                "ResumeRelease",
                "GetReconcilePlan",
                "ReconcileRelease",
                "SetHostIntent",
                "StartHostConverge",
            },
        )
        for binding in (
            routes[name] for name in ("GetNodeStatus", "ListWorkloads", "GetWorkload", "GetRelease", "GetReconcilePlan")
        ):
            self.assertEqual(binding.method, "GET")
            self.assertEqual(binding.body, "")
        self.assertEqual(routes["GetNodeStatus"].response, pb.NodeStatus)
        self.assertEqual(routes["GetWorkload"].response, pb.WorkloadStatus)
        request = decode_request(routes["GetWorkload"], "/api/v1/workloads/newsletter", [])
        self.assertIsInstance(request, service.GetWorkloadRequest)
        self.assertEqual(request.name, "workloads/newsletter")
        request = decode_request(routes["ListWorkloads"], "/api/v1/workloads", [("page_size", "8")])
        self.assertEqual(request.page_size, 8)

    def test_host_routes_and_the_host_view_use_the_generated_requests(self):
        routes = {binding.rpc: binding for binding in service.HTTP_BINDINGS}
        request = decode_request(routes["GetNodeStatus"], "/api/v1/nodeStatus", [("view", "host")])
        self.assertEqual(request.view, "host")
        self.assertIsNone(decode_request(routes["GetNodeStatus"], "/api/v1/nodeStatus", []).view)
        for query in ([("view", "full")], [("view", "host"), ("view", "host")], [("view", "")]):
            with self.subTest(query=query), self.assertRaises(WireJsonError):
                decode_request(routes["GetNodeStatus"], "/api/v1/nodeStatus", query)
        intent = (REPO / "contracts/host-converge-v1/fixtures/intent.json").read_text()
        body = {
            "intent": intent,
            "token": "a.b-c_d",
            "newsletter_image_digest": "sha256:" + "b" * 64,
            "platform_image_digest": "sha256:" + "c" * 64,
        }
        request = decode_request(routes["SetHostIntent"], "/api/v1/hostIntent:set", [], body)
        self.assertIsInstance(request, service.SetHostIntentRequest)
        self.assertEqual(to_wire(request), {"name": "hostIntent", **body})
        self.assertEqual(routes["SetHostIntent"].response, pb.HostIntent)
        for invalid in (
            {**body, "token": "a b"},
            {**body, "token": "a" * 8193},
            {**body, "intent": "x" * 1025},
            {**body, "intent": "{ }"},
            {**body, "platform_image_digest": "c" * 64},
            {**body, "etag": "x"},
            {key: value for key, value in body.items() if key != "token"},
        ):
            with self.subTest(body=invalid), self.assertRaises(WireJsonError):
                decode_request(routes["SetHostIntent"], "/api/v1/hostIntent:set", [], invalid)
        start = {"intent_etag": "e" * 32, "request_id": REQUEST_ID}
        request = decode_request(routes["StartHostConverge"], "/api/v1/hostConverge:start", [], start)
        self.assertEqual(to_wire(request), {"name": "hostConverge", **start})
        self.assertEqual(routes["StartHostConverge"].response, pb.HostConverge)
        for invalid in ({**start, "request_id": REQUEST_ID.upper()}, {"request_id": REQUEST_ID}):
            with self.subTest(body=invalid), self.assertRaises(WireJsonError):
                decode_request(routes["StartHostConverge"], "/api/v1/hostConverge:start", [], invalid)
        for path in ("/api/v1/hostIntent:start", "/api/v1/hostConverge:set", "/api/v1/hostIntents:set"):
            with self.subTest(path=path):
                self.assertIsNone(match_path(routes["SetHostIntent"], path))

    def test_the_host_view_is_optional_and_closed(self):
        value = json.loads((FIXTURES / "node-ready.json").read_text())
        self.assertNotIn("host", value)
        host = {
            "armed": True,
            "converge": {
                "name": "hostConverge",
                "request_id": REQUEST_ID,
                "phase": "finished",
                "code": "ALREADY_CONVERGED",
                "audience_sha256": "a" * 64,
                "create_time": "2026-12-15T00:00:00Z",
                "update_time": "2026-12-15T00:01:00Z",
                "agent_request_id": AGENT_REQUEST_ID,
            },
            "agent": {
                "state": "already_converged",
                "code": "ALREADY_CONVERGED",
                "request_id": AGENT_REQUEST_ID,
                "epoch": 1,
                "sequence": 4242,
                "retry_streak": 0,
                "update_time": "2026-12-15T00:01:00Z",
            },
        }
        message = from_wire(pb.NodeStatus, {**value, "host": host}, strict=True).message
        self.assertEqual(to_wire(message)["host"], host)
        for mutate in (
            lambda item: item["converge"].update(phase="unknown"),
            lambda item: item["converge"].update(error_code="DEADLINE_EXCEEDED"),
            lambda item: item["converge"].update(agent_request_id=AGENT_REQUEST_ID.upper()),
            lambda item: item["agent"].update(state="pending"),
            lambda item: item["agent"].update(root_nonce="0" * 32),
            lambda item: item["agent"].update(epoch=0),
            lambda item: item.update(armed=None),
            lambda item: item.update(token="a.b.c"),
        ):
            invalid = copy.deepcopy(host)
            mutate(invalid)
            with self.subTest(mutation=mutate), self.assertRaises(WireJsonError):
                from_wire(pb.NodeStatus, {**value, "host": invalid}, strict=True)
        # The token is an input only: the stored intent never answers it.
        self.assertNotIn("token", {field.name for field in dataclasses.fields(pb.HostIntent)})

    def test_reconcile_singleton_and_cas_request_use_generated_routes(self):
        routes = {binding.rpc: binding for binding in service.HTTP_BINDINGS}
        request = decode_request(routes["GetReconcilePlan"], "/api/v1/reconcilePlan", [])
        self.assertIsInstance(request, service.GetReconcilePlanRequest)
        body = {"request_id": REQUEST_ID, "etag": "revision-3", "fingerprint": "f" * 64}
        path = "/api/v1/releases/" + RELEASE_ID + ":reconcile"
        request = decode_request(routes["ReconcileRelease"], path, [], body)
        self.assertEqual(to_wire(request), {"name": "releases/" + RELEASE_ID, **body})
        self.assertEqual(routes["ReconcileRelease"].response, pb.Release)
        for invalid in (
            {**body, "targets": []},
            {**body, "name": "releases/" + RELEASE_ID},
            {**body, "fingerprint": "f" * 63},
            {"request_id": REQUEST_ID},
        ):
            with self.subTest(body=invalid), self.assertRaises(WireJsonError):
                decode_request(routes["ReconcileRelease"], path, [], invalid)

    def test_named_body_and_whole_body_use_the_generated_requests(self):
        routes = {binding.rpc: binding for binding in service.HTTP_BINDINGS}
        request = decode_request(
            routes["CreateRelease"],
            "/api/v1/releases",
            [("release_id", RELEASE_ID), ("request_id", REQUEST_ID)],
            create_body(),
        )
        self.assertIsInstance(request, service.CreateReleaseRequest)
        self.assertEqual(
            to_wire(request), {"release_id": RELEASE_ID, "request_id": REQUEST_ID, "release": create_body()}
        )
        path = "/api/v1/releases/" + RELEASE_ID + ":resume"
        request = decode_request(routes["ResumeRelease"], path, [], {"request_id": REQUEST_ID, "etag": "revision-3"})
        self.assertIsInstance(request, service.ResumeReleaseRequest)
        self.assertEqual(request.name, "releases/" + RELEASE_ID)
        self.assertEqual(request.etag, "revision-3")

    def test_mutations_reject_missing_body_unknown_fields_and_overrides(self):
        routes = {binding.rpc: binding for binding in service.HTTP_BINDINGS}
        query = [("release_id", RELEASE_ID), ("request_id", REQUEST_ID)]
        for body in (None, {**create_body(), "commands": ["unsafe"]}, {"targets": create_body()["targets"] * 17}):
            with self.subTest(body=body), self.assertRaises(WireJsonError):
                decode_request(routes["CreateRelease"], "/api/v1/releases", query, body)
        for bad_query in (
            [*query, ("request_id", REQUEST_ID)],
            [*query, ("release", "override")],
            [("release_id", "not-a-uuid"), ("request_id", REQUEST_ID)],
        ):
            with self.subTest(query=bad_query), self.assertRaises(WireJsonError):
                decode_request(routes["CreateRelease"], "/api/v1/releases", bad_query, create_body())
        path = "/api/v1/releases/" + RELEASE_ID + ":resume"
        for query, body in (
            ([], {"name": "releases/" + RELEASE_ID, "request_id": REQUEST_ID, "etag": "x"}),
            ([("etag", "x")], {"request_id": REQUEST_ID, "etag": "x"}),
            ([], {"request_id": REQUEST_ID}),
            ([], {"request_id": REQUEST_ID, "etag": "x", "targets": []}),
        ):
            with self.subTest(query=query, body=body), self.assertRaises(WireJsonError):
                decode_request(routes["ResumeRelease"], path, query, body)
        with self.assertRaises(WireJsonError):
            decode_request(routes["GetNodeStatus"], "/api/v1/nodeStatus", [], {})

    def test_bounded_json_parser_rejects_duplicate_keys_before_information_is_lost(self):
        self.assertEqual(decode_json_body(b'{"targets":[]}'), {"targets": []})
        for raw in (
            b'{"etag":"old","etag":"new"}',
            b'{"release":{"phase":"held","phase":"ready"}}',
            b'{"value":NaN}',
            b"[]",
            b"null",
            b"\xff",
            b'{"etag":"' + b"x" * 16384 + b'"}',
        ):
            with self.subTest(raw=raw[:60]), self.assertRaises(WireJsonError):
                decode_json_body(raw)

    def test_duplicate_unknown_out_of_range_query_and_path_overrides_fail(self):
        routes = {binding.rpc: binding for binding in service.HTTP_BINDINGS}
        for query in (
            [("page_size", "1"), ("page_size", "2")],
            [("page_size", "17")],
            [("page_size", "1.0")],
            [("page_size", "true")],
            [("logs", "private")],
            [("page_token", "a" * 129)],
        ):
            with self.subTest(query=query), self.assertRaises(WireJsonError):
                decode_request(routes["ListWorkloads"], "/api/v1/workloads", query)
        with self.assertRaises(WireJsonError):
            decode_request(routes["GetWorkload"], "/api/v1/workloads/newsletter", [("name", "workloads/other")])
        for path in ("/api/v1/workloads/a%2fb", "/api/v1/workloads/%ff", "/api/v1/workloads/a\\b"):
            self.assertIsNone(match_path(routes["GetWorkload"], path))

    def test_explicit_one_mib_json_bound_accepts_small_and_large_valid_requests(self):
        maximum = 1024 * 1024
        self.assertEqual(decode_json_body(b'{"targets":[]}', max_bytes=maximum), {"targets": []})
        large = b'{"value":"' + b"x" * 70000 + b'"}'
        self.assertEqual(len(decode_json_body(large, max_bytes=maximum)["value"]), 70000)
        for raw, bound in (
            (b"{}", maximum + 1),
            (b"{}", 0),
            (b'{"value":"' + b"x" * maximum + b'"}', maximum),
            (large, 65536),
        ):
            with self.subTest(size=len(raw), bound=bound), self.assertRaises(WireJsonError):
                decode_json_body(raw, max_bytes=bound)

    def test_scalar_boolean_queries_require_exact_true_or_false(self):
        binding = next(item for item in prototest.HTTP_BINDINGS if item.rpc == "GetBook")
        path = "/v1/shelves/s1/books/b1"
        for text, expected in (("true", True), ("false", False)):
            with self.subTest(text=text):
                value = decode_request(binding, path, [("include_labels", text)])
                self.assertIs(value.include_labels, expected)
        for query in (
            [("include_labels", "1")],
            [("include_labels", "True")],
            [("include_labels", "")],
            [("include_labels", "false"), ("include_labels", "true")],
        ):
            with self.subTest(query=query), self.assertRaises(WireJsonError):
                decode_request(binding, path, query)

    def test_http_route_bounds_templates_methods_and_query_kinds(self):
        routes = {binding.rpc: binding for binding in service.HTTP_BINDINGS}
        workload_binding = routes["GetWorkload"]
        for bad_path in (
            "/" + "a" * 2048,
            "api/v1/workloads/newsletter",
            "/api/v1/workloads/newsletter?page_size=1",
            "/api/v1/workloads/newsletter#section",
            "/api/v1/workloads/news%00letter",
            "/api/v1/workloads/news%5cletter",
            "/api/v1/workloads/news\x1fletter",
            "/api/v1/workloads/news\x7fletter",
        ):
            with self.subTest(bad_path=bad_path[:48]):
                self.assertIsNone(match_path(workload_binding, bad_path))
                with self.assertRaises(WireJsonError):
                    decode_request(workload_binding, bad_path, [])

        for bad_template in (
            "/api/v1/{name=workloads/**}",
            "/api/v1/{name=*}/items/{name=*}",
        ):
            bad_binding = HttpBinding(
                "PlatformRuntime",
                "BadRoute",
                "GET",
                bad_template,
                service.GetWorkloadRequest,
                pb.WorkloadStatus,
                "",
            )
            with self.subTest(template=bad_template), self.assertRaises(ValueError):
                match_path(bad_binding, "/api/v1/workloads/newsletter")

        with self.assertRaises(ValueError):
            decode_request(
                HttpBinding(
                    "PlatformRuntime",
                    "HeadNode",
                    "HEAD",
                    "/api/v1/nodeStatus",
                    service.GetNodeStatusRequest,
                    pb.NodeStatus,
                    "",
                ),
                "/api/v1/nodeStatus",
                [],
            )

        with self.assertRaises(WireJsonError):
            decode_request(
                HttpBinding(
                    "PlatformRuntime",
                    "GetWithBody",
                    "GET",
                    "/api/v1/releases",
                    service.CreateReleaseRequest,
                    pb.Release,
                    "release",
                ),
                "/api/v1/releases",
                [],
                create_body(),
            )

        for bad_body_field in ("missing_field", "release.targets"):
            with self.subTest(body_field=bad_body_field), self.assertRaises(ValueError):
                decode_request(
                    HttpBinding(
                        "PlatformRuntime",
                        "BadBody",
                        "POST",
                        "/api/v1/releases",
                        service.CreateReleaseRequest,
                        pb.Release,
                        bad_body_field,
                    ),
                    "/api/v1/releases",
                    [],
                    create_body(),
                )

        with self.assertRaises(WireJsonError):
            decode_request(
                HttpBinding(
                    "PlatformRuntime",
                    "OverrideNamedBody",
                    "POST",
                    "/api/v1/releases/{release=*}",
                    service.CreateReleaseRequest,
                    pb.Release,
                    "release",
                ),
                "/api/v1/releases/override",
                [],
                create_body(),
            )

        with self.assertRaises(WireJsonError):
            decode_request(routes["ListWorkloads"], "/api/v1/workloads", [("page_size", "1")] * 9)

        with self.assertRaises(WireJsonError):
            decode_request(
                HttpBinding(
                    "PlatformRuntime",
                    "QueryMessageField",
                    "GET",
                    "/api/v1/releases",
                    service.CreateReleaseRequest,
                    pb.Release,
                    "",
                ),
                "/api/v1/releases",
                [("release", "unsupported")],
            )


class RpcStatus(unittest.TestCase):
    def test_google_code_and_http_tables_match_the_shared_typescript_runtime(self):
        source = (PROTO / "ts/rpc-status.ts").read_text()
        for name, expected in (("Code", CODE), ("HTTP_STATUS", HTTP_STATUS)):
            block = re.search(r"export const " + name + r"[^=]*= \{(.*?)\}", source, re.DOTALL).group(1)
            actual = {key: int(value) for key, value in re.findall(r"(\w+): (\d+)", block)}
            self.assertEqual(actual, expected)
        body = status_body(RpcError("NOT_FOUND", "WORKLOAD_NOT_FOUND", "Configured workload was not found."))
        self.assertEqual(body["error"]["code"], 404)
        self.assertEqual(body["error"]["status"], "NOT_FOUND")
        self.assertEqual(body["error"]["details"][0]["@type"], "type.googleapis.com/google.rpc.ErrorInfo")
        self.assertNotIn("metadata", body["error"]["details"][0])

    def test_protocol_errors_have_fixed_safe_identity_and_method_override(self):
        error = RpcError("UNIMPLEMENTED", "METHOD_NOT_ALLOWED", "Only GET is supported.", http_status=405)
        self.assertEqual(status_body(error)["error"]["code"], 405)
        reload = status_body(
            RpcError("FAILED_PRECONDITION", "RELOAD_REQUIRED", "Reload the workbench.", http_status=410)
        )
        self.assertEqual(reload["error"]["code"], 410)
        self.assertEqual(reload["error"]["status"], "FAILED_PRECONDITION")
        self.assertEqual(reload["error"]["details"][0]["reason"], "RELOAD_REQUIRED")
        for kwargs in (
            {"code": "invented"},
            {"reason": "private path"},
            {"message": "line\nbreak"},
            {"domain": "not a domain"},
            {"http_status": 301},
        ):
            values = {
                "code": "UNAVAILABLE",
                "reason": "STATUS_UNAVAILABLE",
                "message": "Runtime status is unavailable.",
            }
            values.update(kwargs)
            with self.subTest(kwargs=kwargs), self.assertRaises(ValueError):
                RpcError(**values)
