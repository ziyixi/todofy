"""ziyixi_tracing against a store in memory: what a trace holds, what leaves the process, what a dead store costs."""

import asyncio
import json
import os
import tempfile
import threading
import time
import unittest
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any
from unittest import mock

import ziyixi_tracing
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import ReadableSpan
from opentelemetry.trace import Link, SpanContext, SpanKind, Status, StatusCode, TraceFlags
from ziyixi_tracing import Traced, call, exporter_token, inside, start, step
from ziyixi_tracing.export import JsonExporter, encode

CALLER_TRACE = "0af7651916cd43dd8448eb211c80319c"
CALLER_SPAN = "b7ad6b7169203331"
URL = "https://traces.example.test/v1/traces"


def found(body: bytes) -> list[dict[str, Any]]:
    """The spans of one export."""
    spans: list[dict[str, Any]] = json.loads(body)["resourceSpans"][0]["scopeSpans"][0]["spans"]
    return spans


class Store:
    """Keeps the exports it is sent."""

    def __init__(self) -> None:
        self.sent: list[tuple[str, str, bytes]] = []

    def send(self, url: str, token: str, body: bytes) -> bool:
        self.sent.append((url, token, body))
        return True

    def text(self) -> str:
        return "".join(body.decode() for _, _, body in self.sent)

    def spans(self) -> dict[str, dict[str, Any]]:
        return {span["name"]: span for _, _, body in self.sent for span in found(body)}


class Route:
    path = "/v1/items/{id}"


def service(status: int, passed_on: dict[str, str]) -> ziyixi_tracing.App:
    """POST /v1/items/{id}: one step and one call to another service."""

    async def app(scope: ziyixi_tracing.Scope, _: ziyixi_tracing.Receive, send: ziyixi_tracing.Send) -> None:
        if scope["path"] == "/healthz":
            return
        scope["route"] = Route()
        with step("item.store", ["item_12345678", "who@example.test"]), call("storage") as attempt:
            passed_on.update(attempt.headers)
            attempt.answered(status)
            if status == 0:
                raise RuntimeError("a message with who@example.test")
        await send({"type": "http.response.start", "status": status, "headers": []})

    return app


def post(app: ziyixi_tracing.App, path: str = "/v1/items/private-item") -> list[int]:
    answered: list[int] = []

    async def send(message: Any) -> None:
        answered.append(message["status"])

    async def receive() -> dict[str, Any]:
        return {"type": "http.request", "body": b"a private body"}

    headers = [
        (b"traceparent", f"00-{CALLER_TRACE}-{CALLER_SPAN}-01".encode()),
        (b"user-agent", b"a private agent"),
    ]
    scope = {"type": "http", "method": "POST", "path": path, "query_string": b"q=secret", "headers": headers}
    asyncio.run(app(scope, receive, send))
    return answered


class TracingTests(unittest.TestCase):
    def record(self, send: Callable[[str, str, bytes], bool]) -> Callable[[], None]:
        stop = start("codex-gateway", {}, JsonExporter(URL, "trc_synthetic", send))
        self.addCleanup(stop)
        return stop

    def test_a_request_its_step_and_its_call_are_one_trace(self) -> None:
        store, passed_on = Store(), dict[str, str]()
        stop = self.record(store.send)
        app = Traced(service(200, passed_on))
        self.assertEqual(post(app), [200])
        post(app, "/healthz")
        stop()

        spans = store.spans()
        request, item, storage = (spans[name] for name in ("POST.v1.items.id", "item.store", "call.storage"))
        self.assertEqual({span["traceId"] for span in spans.values()}, {CALLER_TRACE})
        self.assertEqual(
            [request["parentSpanId"], item["parentSpanId"], storage["parentSpanId"]],
            [CALLER_SPAN, request["spanId"], item["spanId"]],
        )
        self.assertEqual(passed_on, {"traceparent": f"00-{CALLER_TRACE}-{storage['spanId']}-01"})
        self.assertEqual(sum(len(json.loads(body)["resourceSpans"]) for _, _, body in store.sent), 1)
        self.assertEqual(store.text().count('"spanId"'), 3)
        for private in ("private", "secret", "who@example.test"):
            self.assertNotIn(private, store.text())

    def test_the_calls_of_a_pool_belong_to_the_step_that_started_them(self) -> None:
        store = Store()
        stop = self.record(store.send)

        def upload(status: int) -> str:
            with call("storage", alone=False) as attempt:
                attempt.answered(status)
                return attempt.headers["traceparent"].split("-")[1]

        with step("backup.upload"), ThreadPoolExecutor(2) as pool:
            traces = list(pool.map(inside(upload), [200, 200, 503]))
        stop()
        spans = [span for _, _, body in store.sent for span in found(body)]
        (upload_step,) = (span for span in spans if span["name"] == "backup.upload")
        calls = [span for span in spans if span["name"] == "call.storage"]
        self.assertEqual([span["parentSpanId"] for span in calls], [upload_step["spanId"]] * 3)
        self.assertEqual(traces, [upload_step["traceId"]] * 3)

    def test_a_failure_is_marked_without_its_message(self) -> None:
        store = Store()
        stop = self.record(store.send)
        with self.assertRaises(RuntimeError):
            post(Traced(service(0, {})))
        self.assertEqual(post(Traced(service(503, {}))), [503])
        stop()
        self.assertEqual({span["status"]["code"] for span in store.spans().values() if "status" in span}, {2})
        self.assertNotIn("a message", store.text())
        self.assertNotIn("Error", store.text())

    def test_a_store_that_never_answers_costs_nothing(self) -> None:
        release = threading.Event()
        self.addCleanup(release.set)
        with mock.patch.object(ziyixi_tracing, "STOP_GRACE_SECONDS", 0.2):
            stop = self.record(lambda *_: release.wait(30))
            began = time.monotonic()
            for _ in range(1_000):
                self.assertEqual(post(Traced(service(200, {}))), [200])
            stop()
            self.assertLess(time.monotonic() - began, 5)

    def test_the_last_spans_leave_before_the_application_has_shut_down(self) -> None:
        """uvicorn passes the stop signal on as soon as the application says so, and that ends the process."""
        store, seen = Store(), list[tuple[str, int]]()

        async def app(_: ziyixi_tracing.Scope, __: ziyixi_tracing.Receive, send: ziyixi_tracing.Send) -> None:
            for said in ("startup", "shutdown"):
                with step(f"service.{said}"):
                    pass
                await send({"type": f"lifespan.{said}.complete"})

        async def send(message: Any) -> None:
            seen.append((message["type"], store.text().count('"spanId"')))

        async def receive() -> dict[str, Any]:
            return {}

        asyncio.run(Traced(app, self.record(store.send))({"type": "lifespan"}, receive, send))
        self.assertEqual(seen, [("lifespan.startup.complete", 0), ("lifespan.shutdown.complete", 2)])

    def test_without_a_store_nothing_is_recorded(self) -> None:
        for environ in ({}, {"TRACES_ORIGIN": "https://traces.example.test"}, {"TRACES_TOKEN": "trc_synthetic"}):
            stop = start("codex-gateway", environ)
            passed_on: dict[str, str] = {}
            self.assertEqual(post(Traced(service(200, passed_on))), [200])
            # The caller's trace still goes on to the next service, which may record its part.
            self.assertEqual(passed_on, {"traceparent": f"00-{CALLER_TRACE}-{CALLER_SPAN}-01"})
            stop()

    def test_the_token_is_written_for_the_service_and_never_stops_its_start(self) -> None:
        key, token = "ab" * 32, "trc_OZGzUAXV3uEAKesR3DNEtHN7e44pcPU1QE3K1VSldsg"
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory, "token")
            for environ in (
                {"TRACES_TOKEN_FILE": str(path)},
                {"TRACES_TOKEN_FILE": str(path), "FLEET_REPORT_HMAC_KEY": "not a key"},
                {"TRACES_TOKEN_FILE": f"{directory}/none/token", "FLEET_REPORT_HMAC_KEY": key},
                {"FLEET_REPORT_HMAC_KEY": key},
            ):
                self.assertFalse(exporter_token.write(environ))
            self.assertFalse(path.exists())
            self.assertTrue(exporter_token.write({"TRACES_TOKEN_FILE": str(path), "FLEET_REPORT_HMAC_KEY": key}))
            # The one tools/cloud-config/trace-export.mjs and packages/go-tracing derive from this key.
            self.assertEqual(path.read_text(encoding="utf-8"), token)

    def test_the_export_is_the_document_the_store_reads(self) -> None:
        """The same bytes the Go services send (packages/go-tracing), which the store's own test reads."""

        def context(span: int) -> SpanContext:
            return SpanContext(0xAB << 120 | 1, span, is_remote=False, trace_flags=TraceFlags(1))

        began, resource = 1_797_000_000_123_456_789, Resource({"service.name": "newsletter"})
        spans = [
            ReadableSpan(
                "POST /v1/blobs/{digest}",
                context(1),
                resource=resource,
                kind=SpanKind.SERVER,
                start_time=began,
                end_time=began + 42_000_000,
                attributes={"http.response.status_code": 503, "url.path": "/v1/blobs/private"},
                links=[Link(context(9))],
                status=Status(StatusCode.ERROR, "private"),
            ),
            ReadableSpan(
                "backup.upload",
                context(2),
                parent=context(1),
                resource=resource,
                kind=SpanKind.INTERNAL,
                start_time=began,
                end_time=began + 1_000_000,
                attributes={"todofy.step": "backup.upload", "todofy.work": "backup-20261222"},
            ),
        ]
        shared = Path(os.environ["TRACE_EXPORT"]).read_text(encoding="utf-8")
        self.assertEqual(json.dumps(encode(spans), indent=2) + "\n", shared)


if __name__ == "__main__":
    unittest.main()
