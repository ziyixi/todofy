"""Request tracing for the Python services on the VPS, on the OpenTelemetry SDK (README.md).

The counterpart of packages/tracing for the Workers and packages/go-tracing for the Go services, with the same promises:
a span leaves the process as the few fields export.py names, and a store that is down, slow or not configured costs the
service nothing.

    stop = start("codex-gateway")                  # once, in main
    app = Traced(app, stop)                        # an ASGI application's requests, and the last spans on its way out
    with call("storage") as attempt: ...           # one attempt of a call to another service
    with step("backup.upload", [backup_id]): ...   # a step of a piece of work
    pool.map(inside(upload), parts)                # threads that go on in the step they were started in
"""

from __future__ import annotations

import asyncio
import logging
import os
import re
import threading
from collections.abc import Awaitable, Callable, Iterable, Iterator, Mapping, MutableMapping
from contextlib import contextmanager
from contextvars import copy_context
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from opentelemetry import context, trace
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor, SpanExporter
from opentelemetry.trace.propagation.tracecontext import TraceContextTextMapPropagator

from ziyixi_tracing.export import HTTP_STATUS, STEP, WORK, JsonExporter
from ziyixi_tracing.report_key import derive

__all__ = ["App", "Attempt", "Traced", "call", "inside", "start", "step"]

type Scope = MutableMapping[str, Any]
type Receive = Callable[[], Awaitable[MutableMapping[str, Any]]]
type Send = Callable[[MutableMapping[str, Any]], Awaitable[None]]
type App = Callable[[Scope, Receive, Send], Awaitable[None]]

# What a stopping process waits for its last spans.
STOP_GRACE_SECONDS = 3.0
SERVER_ERROR = 500
STEP_NAME = re.compile(r"[a-z][a-z0-9_.-]{0,63}")
# An opaque ID. Anything else, an address or a title above all, is left out.
WORK_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_:-]{7,79}")

_propagator = TraceContextTextMapPropagator()
_provider: TracerProvider | None = None


def _tracer() -> trace.Tracer:
    return trace.NoOpTracer() if _provider is None else _provider.get_tracer("ziyixi_tracing")


def _secret(name: str, environ: Mapping[str, str]) -> str | None:
    if environ.get(name):
        return environ[name]
    try:
        return Path(environ[f"{name}_FILE"]).read_text(encoding="utf-8").strip() or None
    except (KeyError, OSError):
        return None


def start(
    service: str,
    environ: Mapping[str, str] = os.environ,
    exporter: SpanExporter | None = None,
) -> Callable[[], None]:
    """Record the process's spans under the service's name; the returned function sends the last of them.

    The deployment names the store in TRACES_ORIGIN and the exporters' token in TRACES_TOKEN, or the file
    TRACES_TOKEN_FILE names (exporter_token.py); a service that holds the Fleet report key anyway makes the token
    itself. Without both nothing is recorded. `exporter` is a test's.
    """
    global _provider
    origin = environ.get("TRACES_ORIGIN")
    token = _secret("TRACES_TOKEN", environ) or derive(environ.get("FLEET_REPORT_HMAC_KEY", ""))
    if exporter is None:
        if not origin or not token:
            return lambda: None
        exporter = JsonExporter(f"{origin.rstrip('/')}/v1/traces", token)
    # The SDK logs each failed export with the store's address. A store that is down is no event of the service, and its
    # silence is a signal of its own (contracts/ops-v1, Traces).
    logging.getLogger("opentelemetry").setLevel(logging.CRITICAL)
    provider = TracerProvider(resource=Resource({"service.name": service}), shutdown_on_exit=False)
    provider.add_span_processor(BatchSpanProcessor(exporter))
    _provider = provider

    def stop() -> None:
        global _provider
        _provider = None
        # The SDK's own limits are longer than a stop may take, and its flush has none at all.
        last = threading.Thread(target=provider.shutdown, daemon=True)
        last.start()
        last.join(STOP_GRACE_SECONDS)

    return stop


class Traced:
    """An ASGI application whose requests are recorded under their route, in the caller's trace when it sent one.

    The health page is left out: the cluster asks for it every few seconds. `stop` is what start() returned; it is
    called once the application has shut down, because uvicorn then ends the process by the signal it was sent.
    """

    def __init__(self, app: App, stop: Callable[[], None] | None = None) -> None:
        self._app = app
        self._stop = stop

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] == "lifespan" and self._stop is not None:
            await self._app(scope, receive, self._then_stop(send, self._stop))
            return
        if scope["type"] != "http" or scope["path"] == "/healthz":
            await self._app(scope, receive, send)
            return
        sent = {key.decode("latin-1").lower(): value.decode("latin-1") for key, value in scope["headers"]}
        parent = _propagator.extract({"traceparent": sent.get("traceparent", "")}, context=context.Context())
        with _span("request", trace.SpanKind.SERVER, parent) as span:

            async def answer(message: MutableMapping[str, Any]) -> None:
                if message["type"] == "http.response.start":
                    _record_status(span, message["status"])
                await send(message)

            try:
                await self._app(scope, receive, answer)
            finally:
                # The router names the route it chose: a constant of the code, never the path that was asked for.
                route = getattr(scope.get("route"), "path", None)
                if isinstance(route, str):
                    span.update_name(f"{scope['method']} {route}")

    @staticmethod
    def _then_stop(send: Send, stop: Callable[[], None]) -> Send:
        async def said(message: MutableMapping[str, Any]) -> None:
            if message["type"].startswith("lifespan.shutdown."):
                await asyncio.to_thread(stop)
            await send(message)

        return said


@contextmanager
def _span(name: str, kind: trace.SpanKind, parent: context.Context | None = None) -> Iterator[trace.Span]:
    """Open a span that ends failed, without the error's text, when its work raises."""
    with _tracer().start_as_current_span(
        name, context=parent, kind=kind, record_exception=False, set_status_on_exception=False
    ) as span:
        try:
            yield span
        except BaseException:
            span.set_status(trace.StatusCode.ERROR)
            raise


def _record_status(span: trace.Span, status: int) -> None:
    span.set_attribute(HTTP_STATUS, status)
    if status >= SERVER_ERROR:
        span.set_status(trace.StatusCode.ERROR)


@dataclass
class Attempt:
    """One attempt of a call: send `headers` with it, and say what was answered."""

    _span: trace.Span
    headers: dict[str, str] = field(default_factory=dict)

    def answered(self, status: int) -> None:
        """Record the answer's HTTP status."""
        _record_status(self._span, status)


@contextmanager
def call(name: str, *, alone: bool = True) -> Iterator[Attempt]:
    """Record one attempt of a call to the named service and give it the trace to go on with.

    Without `alone` only as part of a request or a step: a service that asks again and again whether there is work would
    fill the store with calls that found none.
    """
    if not alone and not trace.get_current_span().get_span_context().is_valid:
        yield Attempt(trace.INVALID_SPAN)
        return
    with _span(f"call.{name}", trace.SpanKind.CLIENT) as span:
        attempt = Attempt(span)
        _propagator.inject(attempt.headers)
        yield attempt


@contextmanager
def step(name: str, work: Iterable[str] = ()) -> Iterator[None]:
    """Run one step of the work the IDs stand for in a span of its own.

    Steps that share an ID belong together, whenever and wherever they ran.
    """
    with _span(name, trace.SpanKind.INTERNAL) as span:
        if STEP_NAME.fullmatch(name):
            span.set_attribute(STEP, name)
        ids = [value for value in work if WORK_ID.fullmatch(value)]
        if ids:
            span.set_attribute(WORK, ",".join(ids))
        yield


def inside[**P, R](work: Callable[P, R]) -> Callable[P, R]:
    """`work` as part of the caller's request or step, for the threads of a pool, which begin without one."""
    here = copy_context()

    def within(*args: P.args, **kwargs: P.kwargs) -> R:
        # A copy each: two threads cannot be in one context at once.
        return here.copy().run(work, *args, **kwargs)

    return within
