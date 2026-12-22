"""Finished spans as OTLP/HTTP JSON (opentelemetry-proto ExportTraceServiceRequest, IDs in hex), which the store reads.

Only the fields below leave the process: whatever else a library puts on a span stays in it.
"""

from __future__ import annotations

import json
import re
import urllib.request
from collections.abc import Callable, Sequence
from typing import TYPE_CHECKING, Any

from opentelemetry.sdk.trace.export import SpanExporter, SpanExportResult
from opentelemetry.trace import INVALID_SPAN_CONTEXT, SpanKind, StatusCode, format_span_id, format_trace_id

if TYPE_CHECKING:
    from opentelemetry.sdk.trace import ReadableSpan
    from opentelemetry.trace import SpanContext

STEP = "todofy.step"
WORK = "todofy.work"
HTTP_STATUS = "http.response.status_code"
SENT = (HTTP_STATUS, STEP, WORK)
TIMEOUT_SECONDS = 10
MAX_NAME = 64
# What the store accepts as a name: a route's "POST /v1/blobs/{digest}" becomes POST.v1.blobs.digest.
NOT_IN_NAME = re.compile(r"[^A-Za-z0-9_.:-]+")
# OTLP's numbers, which the SDK's own enumerations do not follow.
KINDS = {
    SpanKind.INTERNAL: 1,
    SpanKind.SERVER: 2,
    SpanKind.CLIENT: 3,
    SpanKind.PRODUCER: 4,
    SpanKind.CONSUMER: 5,
}
STATUS_ERROR = 2


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """The token goes to the store alone."""

    def redirect_request(self, *_: object, **__: object) -> None:
        return None


def post(url: str, token: str, body: bytes) -> bool:
    """Send one export, once; False unless the store took it."""
    headers = {
        "Authorization": f"Bearer {token}",
        "Content-Type": "application/json",
        "User-Agent": "personal-cloud-service/1",
    }
    # The deployment's own configuration names the store, over https.
    request = urllib.request.Request(url, body, headers)
    try:
        with urllib.request.build_opener(_NoRedirect).open(request, timeout=TIMEOUT_SECONDS) as answer:
            return bool(answer.status == 200)
    except OSError:
        return False


class JsonExporter(SpanExporter):
    """Sends each batch once: spans the store does not take are dropped, never kept for a retry."""

    def __init__(self, url: str, token: str, send: Callable[[str, str, bytes], bool] = post) -> None:
        self._url, self._token, self._send = url, token, send

    def export(self, spans: Sequence[ReadableSpan]) -> SpanExportResult:
        """Send one batch."""
        body = json.dumps(encode(spans)).encode()
        return SpanExportResult.SUCCESS if self._send(self._url, self._token, body) else SpanExportResult.FAILURE


def encode(spans: Sequence[ReadableSpan]) -> dict[str, Any]:
    """Write the spans of one process, which share its resource."""
    service = spans[0].resource.attributes.get("service.name", "") if spans else ""
    resource = {"attributes": [{"key": "service.name", "value": {"stringValue": service}}]}
    return {"resourceSpans": [{"resource": resource, "scopeSpans": [{"spans": [_span(span) for span in spans]}]}]}


def _ids(context: SpanContext) -> dict[str, str]:
    return {"traceId": format_trace_id(context.trace_id), "spanId": format_span_id(context.span_id)}


def _span(span: ReadableSpan) -> dict[str, Any]:
    encoded: dict[str, Any] = {**_ids(span.get_span_context() or INVALID_SPAN_CONTEXT)}
    if span.parent is not None:
        encoded["parentSpanId"] = format_span_id(span.parent.span_id)
    encoded |= {
        "name": NOT_IN_NAME.sub(".", span.name).strip(".")[:MAX_NAME],
        "kind": KINDS[span.kind],
        "startTimeUnixNano": str(span.start_time),
        "endTimeUnixNano": str(span.end_time),
    }
    found = span.attributes or {}
    attributes = [{"key": key, "value": _value(found[key])} for key in SENT if key in found]
    if attributes:
        encoded["attributes"] = attributes
    if span.links:
        encoded["links"] = [_ids(link.context) for link in span.links]
    if span.status.status_code is StatusCode.ERROR:
        encoded["status"] = {"code": STATUS_ERROR}
    return encoded


def _value(value: object) -> dict[str, str]:
    return {"intValue" if isinstance(value, int) else "stringValue": str(value)}
