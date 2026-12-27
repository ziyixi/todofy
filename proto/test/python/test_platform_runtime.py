"""Shared platform runtime wire types, HTTP metadata and safe protocol errors; synthetic only."""

import copy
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
BOOK_PATH = "/v1/shelves/s1/books/b1"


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


class HttpMetadata(unittest.TestCase):
    def test_bindings_use_generated_request_and_response_classes(self):
        routes = {binding.rpc: binding for binding in service.HTTP_BINDINGS}
        self.assertEqual(set(routes), {"GetNodeStatus", "ListWorkloads", "GetWorkload", "GetDelivery"})
        for binding in routes.values():
            self.assertEqual(binding.method, "GET")
            self.assertEqual(binding.body, "")
        self.assertEqual(routes["GetNodeStatus"].response, pb.NodeStatus)
        self.assertEqual(routes["GetWorkload"].response, pb.WorkloadStatus)
        self.assertEqual(routes["GetDelivery"].response, pb.Delivery)
        query = decode_request(routes["GetDelivery"], "/api/v1/deliveries/stage-a", [])
        self.assertEqual(query.name, "deliveries/stage-a")
        with self.assertRaises(WireJsonError):
            decode_request(routes["GetDelivery"], "/api/v1/deliveries/stage-a", [("namespace", "foreign")])
        request = decode_request(routes["GetWorkload"], "/api/v1/workloads/newsletter", [])
        self.assertIsInstance(request, service.GetWorkloadRequest)
        self.assertEqual(request.name, "workloads/newsletter")
        request = decode_request(routes["ListWorkloads"], "/api/v1/workloads", [("page_size", "8")])
        self.assertEqual(request.page_size, 8)

    def test_named_body_and_whole_body_use_the_generated_requests(self):
        routes = {binding.rpc: binding for binding in prototest.HTTP_BINDINGS}
        request = decode_request(
            routes["CreateBook"], "/v1/shelves/s1/books", [("book_id", "b1")], {"title": "Synthetic"}
        )
        self.assertIsInstance(request, prototest.CreateBookRequest)
        self.assertEqual((request.parent, request.book_id, request.book.title), ("shelves/s1", "b1", "Synthetic"))
        request = decode_request(routes["ArchiveBook"], BOOK_PATH + ":archive", [], {"request_id": REQUEST_ID})
        self.assertIsInstance(request, prototest.ArchiveBookRequest)
        self.assertEqual((request.name, request.request_id), ("shelves/s1/books/b1", REQUEST_ID))

    def test_mutations_reject_missing_body_unknown_fields_and_overrides(self):
        routes = {binding.rpc: binding for binding in prototest.HTTP_BINDINGS}
        for query, body in (
            ([], None),
            ([], {"title": "Synthetic", "commands": ["unsafe"]}),
            ([("book_id", "b1"), ("book_id", "b1")], {"title": "Synthetic"}),
            ([("book", "override")], {"title": "Synthetic"}),
        ):
            with self.subTest(query=query, body=body), self.assertRaises(WireJsonError):
                decode_request(routes["CreateBook"], "/v1/shelves/s1/books", query, body)
        for query, body in (
            ([], {"name": "shelves/s1/books/b1", "request_id": REQUEST_ID}),
            ([("force", "true")], {"request_id": REQUEST_ID}),
            ([], {"force": True}),
            ([], {"request_id": REQUEST_ID, "targets": []}),
        ):
            with self.subTest(query=query, body=body), self.assertRaises(WireJsonError):
                decode_request(routes["ArchiveBook"], BOOK_PATH + ":archive", query, body)
        node = next(binding for binding in service.HTTP_BINDINGS if binding.rpc == "GetNodeStatus")
        with self.assertRaises(WireJsonError):
            decode_request(node, "/api/v1/nodeStatus", [], {})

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
        for text, expected in (("true", True), ("false", False)):
            with self.subTest(text=text):
                value = decode_request(binding, BOOK_PATH, [("include_labels", text)])
                self.assertIs(value.include_labels, expected)
        for query in (
            [("include_labels", "1")],
            [("include_labels", "True")],
            [("include_labels", "")],
            [("include_labels", "false"), ("include_labels", "true")],
        ):
            with self.subTest(query=query), self.assertRaises(WireJsonError):
                decode_request(binding, BOOK_PATH, query)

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
            decode_request(routes["ListWorkloads"], "/api/v1/workloads", [("page_size", "1")] * 9)

        def book(method: str, path: str, body: str) -> HttpBinding:
            return HttpBinding("Library", "Synthetic", method, path, prototest.CreateBookRequest, prototest.Book, body)

        value = {"title": "Synthetic"}
        with self.assertRaises(WireJsonError):
            decode_request(book("GET", "/v1/books", "book"), "/v1/books", [], value)
        for bad_body_field in ("missing_field", "book.title"):
            with self.subTest(body_field=bad_body_field), self.assertRaises(ValueError):
                decode_request(book("POST", "/v1/books", bad_body_field), "/v1/books", [], value)
        with self.assertRaises(WireJsonError):
            decode_request(book("POST", "/v1/books/{book=*}", "book"), "/v1/books/override", [], value)
        with self.assertRaises(WireJsonError):
            decode_request(book("GET", "/v1/books", ""), "/v1/books", [("book", "unsupported")])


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
