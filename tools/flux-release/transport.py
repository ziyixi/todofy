"""The status API's node read over one fixed HTTPS origin; no redirects, proxies or unbounded bodies."""

import asyncio
import re

import httpx
from ziyixi_proto.common.errors.v1.errors_pb import CommonReason
from ziyixi_proto.http_routes import decode_json_body
from ziyixi_proto.platform.runtime.v1 import runtime_pb as pb
from ziyixi_proto.platform.runtime.v1.errors_pb import ErrorReason
from ziyixi_proto.wire_json import WireJsonError, from_wire

CREDENTIALS = ("PLATFORM_ACCESS_CLIENT_ID", "PLATFORM_ACCESS_CLIENT_SECRET")
PATH = "/api/v1/nodeStatus"
MAX_BYTES = 32768


class ReleaseFailure(RuntimeError):
    """Only a safe diagnostic code may leave the client; never upstream content or credentials."""


class TransientFailure(ReleaseFailure):
    """The same read may be tried again after a transport or dependency failure."""


class Transport:
    def __init__(
        self, host: str, credentials: dict[str, str], *, transport: httpx.AsyncBaseTransport | None = None
    ) -> None:
        if not isinstance(host, str) or not re.fullmatch(r"[a-z0-9-]+(?:\.[a-z0-9-]+)+", host):
            raise ReleaseFailure("INVALID_DEPLOYMENT_HOST")
        if set(credentials) != set(CREDENTIALS) or any(
            not isinstance(value, str) or not 1 <= len(value) <= 512 or any(char.isspace() for char in value)
            for value in credentials.values()
        ):
            raise ReleaseFailure("DEPLOYMENT_CREDENTIALS_MISSING_OR_INVALID")
        self.options = {
            "base_url": "https://" + host,
            "trust_env": False,
            "follow_redirects": False,
            "timeout": httpx.Timeout(connect=10, read=15, write=10, pool=10),
            "transport": transport,
            "headers": {
                "CF-Access-Client-Id": credentials["PLATFORM_ACCESS_CLIENT_ID"],
                "CF-Access-Client-Secret": credentials["PLATFORM_ACCESS_CLIENT_SECRET"],
            },
        }

    def node(self, timeout: float = 30) -> pb.NodeStatus:
        if not 0 < timeout <= 30:
            raise ReleaseFailure("INVALID_DEPLOYMENT_TIMEOUT")
        try:
            return asyncio.run(self._node(timeout))
        except (httpx.RequestError, TimeoutError):
            raise TransientFailure("DEPLOYMENT_TRANSPORT_UNAVAILABLE") from None

    async def _node(self, timeout: float) -> pb.NodeStatus:
        # httpx's per-stage/read timeout cannot bound a complete response. asyncio adds
        # a total wall-clock budget, including connection, response streaming and cleanup.
        async with asyncio.timeout(timeout):
            async with httpx.AsyncClient(**self.options) as client, client.stream("GET", PATH) as response:
                raw = bytearray()
                async for chunk in response.aiter_bytes():
                    raw.extend(chunk)
                    if len(raw) > MAX_BYTES:
                        raise ReleaseFailure("UPSTREAM_RESPONSE_TOO_LARGE")
                status = response.status_code
            return self._response(status, bytes(raw))

    @staticmethod
    def _response(status: int, raw: bytes) -> pb.NodeStatus:
        if status == 429 or status >= 500:
            raise TransientFailure("DEPLOYMENT_DEPENDENCY_UNAVAILABLE")
        if 300 <= status < 400:
            raise ReleaseFailure("UPSTREAM_REDIRECT_REFUSED")
        if not 200 <= status < 300:
            reason = "DEPLOYMENT_API_REJECTED"
            try:
                envelope = decode_json_body(raw, max_bytes=MAX_BYTES)
                details = envelope["error"]["details"]
                allowed = {value.name for cls in (CommonReason, ErrorReason) for value in cls if value.value}
                if isinstance(details, list) and len(details) == 1:
                    info = details[0]
                    if (
                        info.get("@type") == "type.googleapis.com/google.rpc.ErrorInfo"
                        and info.get("domain") == "platform.ziyixi.science"
                        and info.get("reason") in allowed
                    ):
                        reason = info["reason"]
            except (WireJsonError, KeyError, TypeError, AttributeError):
                pass
            raise ReleaseFailure(reason)
        try:
            return from_wire(pb.NodeStatus, decode_json_body(raw, max_bytes=MAX_BYTES), strict=True).message
        except WireJsonError:
            raise ReleaseFailure("DEPLOYMENT_RESPONSE_INVALID") from None
