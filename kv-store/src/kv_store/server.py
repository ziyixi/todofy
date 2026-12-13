"""FastAPI dual-ingress HTTP server for `kvstore.v1` and raw CAS blob transport."""

from __future__ import annotations

import asyncio
import base64
import json
import os
from collections.abc import Callable
from typing import Any

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse, Response
from ziyixi_access import AccessVerifier
from ziyixi_proto.kvstore.v1.kvstore_pb import (
    BatchDeleteRequest,
    BatchDeleteResponse,
    BatchGetRequest,
    BatchGetResponse,
    BatchPutRequest,
    BatchPutResponse,
    BlobStat,
    KvItem,
    ScanRequest,
    ScanResponse,
    SearchHit,
    SearchTextRequest,
    SearchTextResponse,
    StatBlobsRequest,
    StatBlobsResponse,
)
from ziyixi_proto.rpc_status import RpcError, status_body
from ziyixi_proto.wire_json import WireJsonError, from_wire, to_wire

from kv_store.auth import TokenPolicy, baked_source_sha, verify_access_header
from kv_store.engine import (
    MAX_BLOB_BYTES,
    EntryRecord,
    KvEngine,
    KvError,
    PutSpec,
    validate_sha256,
)

MAX_JSON_BODY_BYTES = 8 * 1024 * 1024
PRIVATE_HEADERS = {"cache-control": "no-store", "x-content-type-options": "nosniff"}


def _no_duplicate_keys(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for key, val in pairs:
        if key in out:
            raise ValueError("duplicate JSON field")
        out[key] = val
    return out


def _reject_constant(_: str) -> None:
    raise ValueError("invalid JSON number")


def _parse_json(raw: bytes) -> Any:
    return json.loads(raw.decode("utf-8"), object_pairs_hook=_no_duplicate_keys, parse_constant=_reject_constant)


async def _read_bounded_body(request: Request, *, max_bytes: int, content_type: str) -> bytes:
    ct = request.headers.get("content-type", "").split(";", 1)[0].strip().lower()
    if ct != content_type:
        raise RpcError("INVALID_ARGUMENT", "KV_INVALID_CONTENT_TYPE", f"Use {content_type}")
    raw = bytearray()
    async for chunk in request.stream():
        if len(raw) + len(chunk) > max_bytes:
            raise RpcError("INVALID_ARGUMENT", "KV_BODY_TOO_LARGE", "Request body exceeds limit")
        raw.extend(chunk)
    return bytes(raw)


def _decode_proto(raw: bytes, message_type: type[Any]) -> Any:
    try:
        return from_wire(message_type, _parse_json(raw)).message
    except (UnicodeError, ValueError, WireJsonError, RecursionError):
        raise RpcError("INVALID_ARGUMENT", "KV_INVALID_REQUEST", "Invalid KV wire JSON request") from None


def _item_to_proto(record: EntryRecord) -> KvItem:
    return KvItem(
        key=record.key,
        value_base64=base64.b64encode(record.value).decode("ascii") if record.value is not None else "",
        sha256=record.sha256,
        size_bytes=record.size_bytes,
        is_blob=record.is_blob,
        updated_ms=record.updated_ms,
    )


def create_app(
    engine: KvEngine,
    policy: TokenPolicy,
    *,
    require_access: bool,
    access_verifier: AccessVerifier | None = None,
    blob_fetcher: Callable[[str], bytes] | None = None,
) -> FastAPI:
    """Builds either the public (Access JWT + Bearer) or internal (Bearer only) FastAPI application."""
    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
    app.state.access_verifier = access_verifier
    source_sha = baked_source_sha()
    ingress_kind = "public" if require_access else "internal"

    @app.exception_handler(RpcError)
    async def handle_rpc_error(_request: Request, error: RpcError) -> JSONResponse:
        return JSONResponse(status_body(error), status_code=error.http_status, headers=PRIVATE_HEADERS)

    @app.exception_handler(KvError)
    async def handle_kv_error(_request: Request, error: KvError) -> JSONResponse:
        rpc = RpcError(error.code, error.reason, error.message)
        return JSONResponse(status_body(rpc), status_code=rpc.http_status, headers=PRIVATE_HEADERS)

    async def authorize(request: Request) -> str:
        # Public ingress MUST verify Cloudflare Access JWT BEFORE reading any request body byte.
        if require_access:
            await verify_access_header(request)
        return policy.authenticate_bearer(request.headers.get("authorization"))

    @app.get("/healthz")
    async def healthz() -> JSONResponse:
        dirty, flushed = await asyncio.to_thread(lambda: (engine.dirty_seq(), engine.flushed_seq()))
        return JSONResponse(
            {
                "service": "kv-store",
                "status": "ok",
                "ingress": ingress_kind,
                "source_sha": source_sha,
                "release_request_id": os.getenv("KV_STORE_RELEASE_REQUEST_ID", ""),
                "dirty_seq": dirty,
                "flushed_seq": flushed,
            },
            headers=PRIVATE_HEADERS,
        )

    @app.post("/api/kv/v1/batch-get")
    async def batch_get(request: Request) -> JSONResponse:
        namespace = await authorize(request)
        raw = await _read_bounded_body(request, max_bytes=MAX_JSON_BODY_BYTES, content_type="application/json")
        msg: BatchGetRequest = _decode_proto(raw, BatchGetRequest)
        items, missing = await asyncio.to_thread(engine.batch_get, namespace, list(msg.keys))
        reply = BatchGetResponse(items=[_item_to_proto(rec) for rec in items], missing_keys=missing)
        return JSONResponse(to_wire(reply), headers=PRIVATE_HEADERS)

    @app.post("/api/kv/v1/batch-put")
    async def batch_put(request: Request) -> JSONResponse:
        namespace = await authorize(request)
        raw = await _read_bounded_body(request, max_bytes=MAX_JSON_BODY_BYTES, content_type="application/json")
        msg: BatchPutRequest = _decode_proto(raw, BatchPutRequest)
        specs: list[PutSpec] = []
        for entry in msg.entries:
            if entry.blob_sha256:
                specs.append(PutSpec(key=entry.key, blob_sha256=entry.blob_sha256, fts_text=entry.fts_text))
                continue
            try:
                decoded = base64.b64decode(entry.value_base64.encode("ascii"), validate=True)
            except (ValueError, UnicodeError):
                raise RpcError("INVALID_ARGUMENT", "KV_INVALID_BASE64", "Invalid base64 payload") from None
            specs.append(PutSpec(key=entry.key, value=decoded, fts_text=entry.fts_text))
        written, dirty_seq = await asyncio.to_thread(engine.batch_put, namespace, specs)
        reply = BatchPutResponse(written=written, dirty_seq=dirty_seq)
        return JSONResponse(to_wire(reply), headers=PRIVATE_HEADERS)

    @app.post("/api/kv/v1/batch-delete")
    async def batch_delete(request: Request) -> JSONResponse:
        namespace = await authorize(request)
        raw = await _read_bounded_body(request, max_bytes=MAX_JSON_BODY_BYTES, content_type="application/json")
        msg: BatchDeleteRequest = _decode_proto(raw, BatchDeleteRequest)
        deleted, dirty_seq = await asyncio.to_thread(engine.batch_delete, namespace, list(msg.keys))
        reply = BatchDeleteResponse(deleted=deleted, dirty_seq=dirty_seq)
        return JSONResponse(to_wire(reply), headers=PRIVATE_HEADERS)

    @app.post("/api/kv/v1/scan")
    async def scan(request: Request) -> JSONResponse:
        namespace = await authorize(request)
        raw = await _read_bounded_body(request, max_bytes=MAX_JSON_BODY_BYTES, content_type="application/json")
        msg: ScanRequest = _decode_proto(raw, ScanRequest)
        items, next_cursor = await asyncio.to_thread(
            engine.scan,
            namespace,
            prefix=msg.prefix,
            cursor=msg.cursor,
            limit=msg.limit,
            include_values=msg.include_values,
        )
        reply = ScanResponse(items=[_item_to_proto(rec) for rec in items], next_cursor=next_cursor)
        return JSONResponse(to_wire(reply), headers=PRIVATE_HEADERS)

    @app.post("/api/kv/v1/blobs/stat")
    async def stat_blobs(request: Request) -> JSONResponse:
        namespace = await authorize(request)
        raw = await _read_bounded_body(request, max_bytes=MAX_JSON_BODY_BYTES, content_type="application/json")
        msg: StatBlobsRequest = _decode_proto(raw, StatBlobsRequest)
        statuses = await asyncio.to_thread(engine.stat_blobs, list(msg.sha256s), namespace=namespace)
        reply = StatBlobsResponse(
            stats=[
                BlobStat(
                    sha256=st.sha256,
                    present_local=st.present_local,
                    known=st.known,
                    size_bytes=st.size_bytes,
                )
                for st in statuses
            ]
        )
        return JSONResponse(to_wire(reply), headers=PRIVATE_HEADERS)

    @app.post("/api/kv/v1/search")
    async def search_text(request: Request) -> JSONResponse:
        namespace = await authorize(request)
        raw = await _read_bounded_body(request, max_bytes=MAX_JSON_BODY_BYTES, content_type="application/json")
        msg: SearchTextRequest = _decode_proto(raw, SearchTextRequest)
        results = await asyncio.to_thread(engine.search_text, namespace, msg.query, prefix=msg.prefix, limit=msg.limit)
        reply = SearchTextResponse(hits=[SearchHit(key=hit.key, snippet=hit.snippet, rank=hit.rank) for hit in results])
        return JSONResponse(to_wire(reply), headers=PRIVATE_HEADERS)

    @app.put("/api/kv/v1/blobs/{sha256}")
    async def put_blob(sha256: str, request: Request) -> JSONResponse:
        namespace = await authorize(request)
        validate_sha256(sha256)
        data = await _read_bounded_body(request, max_bytes=MAX_BLOB_BYTES, content_type="application/octet-stream")
        size_bytes = await asyncio.to_thread(engine.put_blob, sha256, data, namespace=namespace)
        return JSONResponse({"sha256": sha256, "size_bytes": size_bytes}, headers=PRIVATE_HEADERS)

    @app.get("/api/kv/v1/blobs/{sha256}")
    async def get_blob(sha256: str, request: Request) -> Response:
        namespace = await authorize(request)
        validate_sha256(sha256)
        data = await asyncio.to_thread(engine.get_blob, sha256, namespace=namespace, fetcher=blob_fetcher)
        if data is None:
            raise RpcError("NOT_FOUND", "KV_BLOB_NOT_FOUND", "Blob not found")
        return Response(
            content=data,
            media_type="application/octet-stream",
            headers={**PRIVATE_HEADERS, "x-content-sha256": sha256},
        )

    return app
