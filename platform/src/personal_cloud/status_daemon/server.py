"""FastAPI transport for the generated runtime API and authenticated release controller."""

import asyncio
import base64
import os
import re
import sqlite3
import threading
import time
from collections.abc import AsyncIterator, Callable, Mapping
from contextlib import asynccontextmanager
from dataclasses import replace
from enum import Enum
from typing import TYPE_CHECKING, NoReturn
from urllib.parse import parse_qsl, urlsplit

import uvicorn
from fastapi import FastAPI, Request
from starlette.concurrency import run_in_threadpool
from starlette.requests import ClientDisconnect
from starlette.responses import JSONResponse
from ziyixi_proto.common.errors.v1.errors_pb import CommonReason
from ziyixi_proto.http_routes import decode_json_body, decode_request, match_path
from ziyixi_proto.platform.runtime.v1 import runtime_pb as pb
from ziyixi_proto.platform.runtime.v1 import runtime_service_pb as api
from ziyixi_proto.platform.runtime.v1.errors_pb import ErrorReason
from ziyixi_proto.rpc_status import RpcError, status_body
from ziyixi_proto.wire_json import WireJsonError, to_wire

from .config import Configuration, configuration
from .reader import CA_FILE, TOKEN_FILE, Reader, ReadError

if TYPE_CHECKING:
    from ..deployment.ops_commands import OpsCommands
    from ..deployment.router import Router

CACHE_SECONDS = 30
MAX_STALENESS_SECONDS = 60
MAX_BODY_BYTES = 16 * 1024


def _error(code: str, reason: Enum, message: str, **options: object) -> RpcError:
    return RpcError(code, reason.name, message, domain="platform.ziyixi.science", **options)


class Cache:
    def __init__(self, reader: Reader, *, clock: Callable[[], float] = time.monotonic) -> None:
        self.reader, self.clock = reader, clock
        # The cached snapshot and when it was read; observed is only read while a value is cached.
        self.value: pb.NodeStatus | None = None
        self.observed = 0.0
        self.lock = threading.Lock()

    def invalidate(self) -> None:
        with self.lock:
            self.value, self.observed = None, 0.0

    def get(self) -> pb.NodeStatus:
        with self.lock:
            if self.value is not None and self.clock() - self.observed < CACHE_SECONDS:
                return self.value
            try:
                value = self.reader.collect()
            except ReadError:
                if self.value is not None and self.clock() - self.observed <= MAX_STALENESS_SECONDS:
                    return self.value
                raise _error(
                    "UNAVAILABLE",
                    CommonReason.UNAVAILABLE,
                    "Runtime observation is unavailable.",
                ) from None
            self.value, self.observed = value, self.clock()
            return value


def _token(offset: int) -> str:
    return base64.urlsafe_b64encode(("v1:" + str(offset)).encode()).decode().rstrip("=")


def _offset(token: str, total: int) -> int:
    if not token:
        return 0
    try:
        raw = base64.urlsafe_b64decode(token + "=" * (-len(token) % 4)).decode("ascii")
        if not re.fullmatch(r"v1:[1-9][0-9]*", raw):
            raise ValueError()
        offset = int(raw[3:])
        if offset >= total or _token(offset) != token:
            raise ValueError()
        return offset
    except (ValueError, UnicodeError):
        raise _error("INVALID_ARGUMENT", CommonReason.BAD_REQUEST, "The page token is invalid.") from None


class Service:
    def __init__(self, cache: Cache, keys: tuple[str, ...]) -> None:
        self.cache, self.keys = cache, keys
        self.summary: Callable[[], pb.ReleaseSummary | None] | None = None
        self.plan: Callable[[], pb.ReconcilePlan] | None = None
        # GetNodeStatus's host view (Router.host): it authorizes the headers itself.
        self.host: Callable[[Mapping[str, str]], pb.HostStatus] | None = None
        # NodeStatus.ops_channel: "invalid" when the operations settings were refused at startup.
        self.ops_channel: str | None = None

    def snapshot(self) -> pb.NodeStatus:
        return self.cache.get()

    def _host(self, headers: Mapping[str, str]) -> pb.HostStatus:
        if self.host is None:
            raise _error(
                "UNIMPLEMENTED",
                CommonReason.METHOD_NOT_ALLOWED,
                "The host view is not served here.",
            )
        return self.host(headers)

    def handles(self, target: str) -> bool:
        path = urlsplit(target).path
        return any(
            match_path(binding, path) is not None
            for binding in api.HTTP_BINDINGS
            if binding.method == "GET" and binding.rpc in {"GetNodeStatus", "GetWorkload", "ListWorkloads"}
        )

    def get(
        self, target: str, headers: Mapping[str, str] | None = None
    ) -> pb.WorkloadStatus | pb.NodeStatus | api.ListWorkloadsResponse:
        parsed = urlsplit(target)
        if parsed.fragment or len(parsed.query) > 2048:
            raise _error(
                "INVALID_ARGUMENT",
                CommonReason.BAD_REQUEST,
                "The request query is invalid.",
            )
        for binding in api.HTTP_BINDINGS:
            if binding.method != "GET" or binding.rpc not in {
                "GetNodeStatus",
                "GetWorkload",
                "ListWorkloads",
            }:
                continue
            try:
                match = match_path(binding, parsed.path)
                if match is None:
                    continue
                request = decode_request(
                    binding,
                    parsed.path,
                    parse_qsl(
                        parsed.query,
                        keep_blank_values=True,
                        errors="strict",
                        max_num_fields=8,
                    ),
                )
            except (WireJsonError, ValueError):
                raise _error(
                    "INVALID_ARGUMENT",
                    CommonReason.BAD_REQUEST,
                    "The request query is invalid.",
                ) from None
            if binding.rpc == "GetWorkload":
                # Unknown aliases cannot initiate Kubernetes discovery or any provider read.
                key = request.name.split("/", 1)[1]
                if key not in self.keys:
                    raise _error(
                        "NOT_FOUND",
                        ErrorReason.WORKLOAD_NOT_FOUND,
                        "The configured workload was not found.",
                    )
                return next(value for value in self.cache.get().workloads if value.workload_key == key)
            if binding.rpc == "GetNodeStatus":
                # The host view authorizes before any read; without one only the snapshot is answered, unchanged.
                host = self._host(headers or {}) if request.view == "host" else None
                value = self.snapshot()
                if host is not None:
                    value = replace(value, host=host)
                if self.summary is not None:
                    value = replace(value, current_release=self.summary())
                if self.ops_channel is not None:
                    value = replace(value, ops_channel=self.ops_channel)
                return replace(value, reconcile_plan=self.plan()) if self.plan is not None else value
            if binding.rpc == "ListWorkloads":
                offset = _offset(request.page_token, len(self.keys))
                size = request.page_size or 16
                values = self.cache.get().workloads
                end = min(offset + size, len(values))
                return api.ListWorkloadsResponse(
                    workloads=values[offset:end],
                    next_page_token=_token(end) if end < len(values) else "",
                )
            raise _error(
                "UNIMPLEMENTED",
                CommonReason.METHOD_NOT_ALLOWED,
                "The read method is not implemented.",
            )
        raise _error("NOT_FOUND", CommonReason.NOT_FOUND, "The requested resource was not found.")


async def _read_body(request: Request) -> bytes:
    """Read only after machine authorization, with a bounded stream and deadline."""
    lengths = request.headers.getlist("content-length")
    if (
        len(lengths) > 1
        or (lengths and not re.fullmatch(r"[0-9]{1,6}", lengths[0]))
        or (lengths and not 0 < int(lengths[0]) <= MAX_BODY_BYTES)
        or request.headers.get("content-type", "").split(";", 1)[0].strip().lower() != "application/json"
    ):
        raise _error(
            "INVALID_ARGUMENT",
            CommonReason.BAD_REQUEST,
            "The release request body is invalid.",
        )
    raw = bytearray()
    try:
        async with asyncio.timeout(5):
            async for chunk in request.stream():
                if len(raw) + len(chunk) > MAX_BODY_BYTES:
                    raise ValueError()
                raw.extend(chunk)
        if lengths and len(raw) != int(lengths[0]):
            raise ValueError()
    except (ValueError, TimeoutError, ClientDisconnect):
        raise _error(
            "INVALID_ARGUMENT",
            CommonReason.BAD_REQUEST,
            "The release request body is invalid.",
        ) from None
    return bytes(raw)


def _body_parser(raw: bytes) -> Callable[[], object]:
    def read_body() -> object:
        try:
            return decode_json_body(raw, max_bytes=MAX_BODY_BYTES)
        except ValueError:
            raise _error(
                "INVALID_ARGUMENT",
                CommonReason.BAD_REQUEST,
                "The release request body is invalid.",
            ) from None

    return read_body


def _target(request: Request) -> str:
    try:
        # Generated routing sees the original escaping, not an ASGI-decoded path that might turn
        # a percent-encoded separator into a different resource name.
        path = request.scope["raw_path"].decode("ascii")
        query = request.scope["query_string"].decode("ascii")
        if len(path) > 2048 or len(query) > 2048:
            raise ValueError()
        return path + ("?" + query if query else "")
    except (UnicodeError, ValueError):
        raise _error(
            "INVALID_ARGUMENT",
            CommonReason.BAD_REQUEST,
            "The request target is invalid.",
        ) from None


def create_app(service: Service, router: "Router | None" = None, ops: "OpsCommands | None" = None) -> FastAPI:
    """The proto bindings own schema/routing; FastAPI supplies transport and lifecycle only.

    `ops` (deployment/ops_commands.py) answers its own path prefix with its own credential; the
    release router never sees those requests and the operations credential never reaches it.
    """

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        try:
            yield
        finally:
            try:
                # The release controller closes first, as before the operations channel existed; the
                # operations worker only stops claiming meanwhile (a restart records what it interrupts).
                if ops is not None:
                    ops.stop.set()
                if router is not None:
                    await run_in_threadpool(router.close)
            finally:
                try:
                    if ops is not None:
                        await run_in_threadpool(ops.close)
                finally:
                    close = getattr(service.cache.reader, "close", None)
                    if close is not None:
                        await run_in_threadpool(close)

    app = FastAPI(openapi_url=None, docs_url=None, redoc_url=None, lifespan=lifespan)

    @app.api_route(
        "/{path:path}",
        methods=[
            "GET",
            "POST",
            "HEAD",
            "PUT",
            "PATCH",
            "DELETE",
            "OPTIONS",
            "TRACE",
            "CONNECT",
        ],
        include_in_schema=False,
    )
    async def dispatch(request: Request) -> JSONResponse:
        try:
            target = _target(request)
            handler = ops if ops is not None and ops.handles(target) else router
            if request.method == "GET" and service.handles(target):
                code, value = 200, to_wire(await run_in_threadpool(service.get, target, request.headers))
            elif handler is not None and request.method in {"GET", "POST"}:

                def no_body() -> NoReturn:
                    raise _error(
                        "INVALID_ARGUMENT",
                        CommonReason.BAD_REQUEST,
                        "The request does not have a body.",
                    )

                read_body: Callable[[], object] = no_body
                if request.method == "POST":
                    # Authorize before asking ASGI for any bytes. The controller also checks its
                    # credentials before decoding the preloaded body; no unauthenticated parser.
                    await run_in_threadpool(handler.authorize, request.headers)
                    read_body = _body_parser(await _read_body(request))
                code, value = await run_in_threadpool(
                    handler.handle, request.method, target, request.headers, read_body
                )
            elif request.method == "GET":
                raise _error(
                    "NOT_FOUND",
                    CommonReason.NOT_FOUND,
                    "The requested resource was not found.",
                )
            else:
                raise _error(
                    "UNIMPLEMENTED",
                    CommonReason.METHOD_NOT_ALLOWED,
                    "The request method is not supported.",
                    http_status=405,
                )
        except RpcError as error:
            code, value = error.http_status, status_body(error)
        except Exception:  # noqa: BLE001 — sanitize the API boundary; never log provider exception text.
            # Do not let default tracebacks or raw provider exceptions reach responses or logs.
            failure = _error("INTERNAL", CommonReason.INTERNAL, "Runtime status failed.")
            code, value = failure.http_status, status_body(failure)
        return JSONResponse(
            value,
            status_code=code,
            headers={"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"},
        )

    return app


def main(
    controller_factory: "Callable[[Configuration, Service], Router] | None" = None,
    ops_factory: "Callable[[], OpsCommands | None] | None" = None,
) -> int:
    try:
        with open(
            os.environ.get("PLATFORM_RUNTIME_CONFIG", "/etc/personal-cloud/runtime.json"),
            encoding="utf-8",
        ) as source:
            config = configuration(source.read(16 * 1024 + 1))
    except (OSError, ValueError):
        return 1
    reader = Reader(
        config,
        os.environ.get("NEWSLETTER_MONITOR_TOKEN", ""),
        os.environ.get("PLATFORM_RELEASE_REQUEST_ID", ""),
        token_file=os.environ.get("KUBERNETES_TOKEN_FILE", TOKEN_FILE),
        ca_file=os.environ.get("KUBERNETES_CA_FILE", CA_FILE),
    )
    service = Service(Cache(reader), tuple(item.key for item in config.workloads))
    if controller_factory is None:
        from ..deployment.router import create_router

        controller_factory = create_router
    try:
        router = controller_factory(config, service)
    except (OSError, ValueError, sqlite3.Error):
        reader.close()
        return 1
    if ops_factory is None:
        from ..deployment.ops_commands import create_ops

        ops_factory = create_ops
    try:
        ops = ops_factory()
    except (OSError, ValueError, sqlite3.Error):
        # Refused operations settings stop only that channel: the release and status APIs keep serving, and the node
        # status says so (Fleet's ops_channel_invalid) until the settings are fixed and the daemon restarts.
        ops = None
        service.ops_channel = "invalid"
    service.summary = router.summary
    service.plan = router.plan
    service.host = router.host
    uvicorn.run(
        create_app(service, router, ops),
        host="0.0.0.0",
        port=8080,
        access_log=False,
        log_level="warning",
    )
    return 0
