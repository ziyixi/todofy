"""Authenticated, bounded HTTP transport for the generated inference contract."""

import asyncio
import json
import os
import pathlib
import re
from collections.abc import AsyncIterator
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
from typing import Any

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse
from ziyixi_access import (
    AccessKeysUnavailableError,
    AccessVerifier,
    InvalidAccessTokenError,
    policy_verifier,
)
from ziyixi_proto.rpc_status import RpcError, status_body

MAX_BODY_BYTES = 3 * 1024 * 1024
# The SDK holds a thread for as long as a turn runs. asyncio's own pool has a few more threads than the machine has
# processors; that many turns would keep out everything else that needs one: the login check, and closing a context.
MAX_THREADS = 256
BUILD_INFO_FILE = pathlib.Path(__file__).with_name("build-info.json")
PRIVATE_HEADERS = {"cache-control": "no-store", "x-content-type-options": "nosniff"}


def _object(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    value: dict[str, Any] = {}
    for key, item in pairs:
        if key in value:
            raise ValueError("duplicate JSON field")
        value[key] = item
    return value


def _constant(_: str) -> None:
    raise ValueError("invalid JSON number")


def _json(raw: str | bytes) -> Any:
    return json.loads(raw, object_pairs_hook=_object, parse_constant=_constant)


def _baked_source_sha() -> str | None:
    try:
        value = json.loads(BUILD_INFO_FILE.read_text())
    except (OSError, ValueError):
        return None
    sha = value.get("source_sha") if isinstance(value, dict) else None
    return sha if isinstance(sha, str) and re.fullmatch(r"[a-f0-9]{40}", sha) else None


def _baked_access_verifier() -> AccessVerifier:
    # Only an Access service token's assertion (packages/py-access, caller "service").
    verifier = policy_verifier(BUILD_INFO_FILE, caller="service")
    if verifier is None:
        raise RpcError("UNAVAILABLE", "GATEWAY_NOT_CONFIGURED", "Inference is not configured")
    return verifier


async def authorized_home(request: Request) -> pathlib.Path:
    headers = request.headers.getlist("cf-access-jwt-assertion")
    if len(headers) != 1 or not headers[0]:
        raise RpcError(
            "UNAUTHENTICATED",
            "INFERENCE_NOT_AUTHORIZED",
            "Inference authorization required",
        )
    verifier = request.app.state.access_verifier
    if verifier is None:
        verifier = _baked_access_verifier()
        request.app.state.access_verifier = verifier
    try:
        await asyncio.to_thread(verifier.verify, headers[0])
    except InvalidAccessTokenError:
        raise RpcError(
            "UNAUTHENTICATED",
            "INFERENCE_NOT_AUTHORIZED",
            "Inference authorization required",
        ) from None
    except AccessKeysUnavailableError:
        raise RpcError("UNAVAILABLE", "ACCESS_KEYS_UNAVAILABLE", "Access signing keys unavailable") from None
    # __main__ checked the login and set this private CLI home before serving.
    return pathlib.Path(os.environ["CODEX_HOME"])


async def request_bytes(
    request: Request,
    *,
    reason: str = "INVALID_MODEL_REQUEST",
    max_bytes: int = MAX_BODY_BYTES,
) -> bytes:
    if request.headers.get("content-type", "").split(";", 1)[0].strip().lower() != "application/json":
        raise RpcError("INVALID_ARGUMENT", reason, "Use application/json")
    raw = bytearray()
    async for chunk in request.stream():
        if len(raw) + len(chunk) > max_bytes:
            raise RpcError(
                "INVALID_ARGUMENT",
                reason,
                "Inference request exceeds limit",
            )
        raw.extend(chunk)
    return bytes(raw)


def create_app(
    *,
    model_executor: Any = None,
    access_verifier: AccessVerifier | None = None,
) -> FastAPI:
    from codex_gateway.model_api import install_model_routes
    from codex_gateway.modelrouter import ModelExecutor

    executor = model_executor or ModelExecutor()

    @asynccontextmanager
    async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
        asyncio.get_running_loop().set_default_executor(ThreadPoolExecutor(MAX_THREADS))
        try:
            yield
        finally:
            await executor.shutdown()

    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None, lifespan=lifespan)
    app.state.access_verifier = access_verifier
    source_sha = _baked_source_sha()
    login_state = getattr(executor, "login_state", lambda: "unknown")

    @app.exception_handler(RpcError)
    async def rpc_error(_request: Request, error: RpcError) -> JSONResponse:
        return JSONResponse(status_body(error), status_code=error.http_status, headers=PRIVATE_HEADERS)

    @app.get("/healthz")
    async def health() -> JSONResponse:
        return JSONResponse(
            {
                "service": "codex-gateway",
                "status": "ok",
                "source_sha": source_sha,
                "release_request_id": os.getenv("CODEX_GATEWAY_RELEASE_REQUEST_ID", ""),
                # From this process's own recent calls (modelrouter.LoginRecord); the status daemon reads it.
                "login_state": login_state(),
            },
            headers=PRIVATE_HEADERS,
        )

    install_model_routes(app, executor)
    return app
