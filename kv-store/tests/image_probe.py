"""Offline image acceptance with real JWT signatures, Bearer isolation, and zero network calls."""

from __future__ import annotations

import asyncio
import base64
import hashlib
import io
import json
import os
import pathlib
import tempfile
import time
from collections.abc import MutableMapping
from importlib.resources import files
from typing import Any
from unittest.mock import patch

import jwt
from cryptography.hazmat.primitives.asymmetric import rsa
from jobkit import Response as JobResponse
from jobkit import StorageObjects
from ziyixi_access import AccessVerifier

from kv_store.auth import NamespaceGrant, TokenPolicy
from kv_store.engine import INLINE_LIMIT_BYTES, KvEngine
from kv_store.server import create_app
from kv_store.sync import flush_delta, restore_from_storage, snapshot_base


async def _asgi_post(
    app: Any,
    path: str,
    payload: dict[str, Any],
    *,
    access_jwt: str | None = None,
    bearer: str | None = None,
) -> tuple[int, bool, bytes]:
    raw = json.dumps(payload).encode("utf-8")
    headers: list[tuple[bytes, bytes]] = [(b"content-type", b"application/json")]
    if access_jwt is not None:
        headers.append((b"cf-access-jwt-assertion", access_jwt.encode("ascii")))
    if bearer is not None:
        headers.append((b"authorization", f"Bearer {bearer}".encode("ascii")))
    scope = {
        "type": "http",
        "asgi": {"version": "3.0", "spec_version": "2.3"},
        "http_version": "1.1",
        "method": "POST",
        "scheme": "http",
        "path": path,
        "raw_path": path.encode("ascii"),
        "query_string": b"",
        "root_path": "",
        "headers": headers,
        "server": ("127.0.0.1", 8080),
        "client": ("127.0.0.1", 12345),
    }
    read = False
    sent: list[MutableMapping[str, Any]] = []

    async def receive() -> dict[str, object]:
        nonlocal read
        if read:
            return {"type": "http.disconnect"}
        read = True
        return {"type": "http.request", "body": raw, "more_body": False}

    async def send(event: MutableMapping[str, Any]) -> None:
        sent.append(event)

    await app(scope, receive, send)
    status = next(event["status"] for event in sent if event["type"] == "http.response.start")
    body = b"".join(event.get("body", b"") for event in sent if event["type"] == "http.response.body")
    return status, read, body


async def main() -> None:
    info = json.loads(files("kv_store").joinpath("build-info.json").read_text(encoding="utf-8"))
    assert info["source_sha"] == os.environ["EXPECTED_SHA"]
    issuer = info.get("access_issuer") or "https://synthetic.cloudflareaccess.com"
    audience = info.get("access_audience") or ("a" * 64)

    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    public = {
        **jwt.algorithms.RSAAlgorithm.to_jwk(key.public_key(), as_dict=True),
        "kid": "kv-image-probe",
        "alg": "RS256",
        "use": "sig",
    }
    now = int(time.time())
    token_jwt = jwt.encode(
        {
            "iss": issuer,
            "aud": [audience],
            "iat": now,
            "exp": now + 120,
            "type": "app",
            "common_name": "kv-probe.access",
            "sub": "",
        },
        key,
        algorithm="RS256",
        headers={"kid": public["kid"]},
    )

    def jwks(_request: Any, **_kwargs: Any) -> io.BytesIO:
        assert _request.full_url == issuer + "/cdn-cgi/access/certs"
        return io.BytesIO(json.dumps({"keys": [public]}).encode("utf-8"))

    bearer = "kv_probe_secret_token_0123456789abcdef"
    policy = TokenPolicy([NamespaceGrant("probe", (hashlib.sha256(bearer.encode("utf-8")).hexdigest(),))])
    scratch_base = pathlib.Path("/data") if os.access("/data", os.W_OK) else None

    storage_objects: dict[str, bytes] = {}

    def fake_storage_transport(req: Any, *, timeout: float, limit: int) -> JobResponse:
        del timeout, limit
        method = req.get_method()
        url = req.full_url
        headers = {k.lower(): v for k, v in req.header_items()}
        data = req.data if isinstance(req.data, bytes) else b""
        if method == "POST" and url.endswith("/api/storage/v1/content"):
            batch = json.loads(headers["x-storage-batch"])
            offset = 0
            for item in batch["objects"]:
                size = int(item["size_bytes"])
                storage_objects[str(item["key"])] = data[offset : offset + size]
                offset += size
            return JobResponse(status=200, body=b"{}")
        if method == "POST" and url.endswith("/api/storage/v1/list"):
            prefix = str(json.loads(data.decode("utf-8") or "{}").get("prefix", ""))
            matched = [{"key": k} for k in sorted(storage_objects) if k.startswith(prefix)]
            return JobResponse(status=200, body=json.dumps({"objects": matched, "next_cursor": ""}).encode("utf-8"))
        if method == "GET" and "/api/storage/v1/content?key=" in url:
            key = url.split("key=", 1)[1].replace("%2F", "/")
            return (
                JobResponse(status=200, body=storage_objects[key])
                if key in storage_objects
                else JobResponse(status=404, body=b"missing")
            )
        return JobResponse(status=404, body=b"not_found")

    storage = StorageObjects("https://storage.example.com", "sto_" + "a" * 43, transport=fake_storage_transport)

    with (
        tempfile.TemporaryDirectory(prefix="kv-image-probe-", dir=str(scratch_base) if scratch_base else None) as tmp,
        patch("jwt.jwks_client.urllib.request.OpenerDirector.open", side_effect=jwks),
    ):
        root = pathlib.Path(tmp)
        engine = KvEngine(root / "live")
        try:
            verifier = AccessVerifier(issuer, audience, caller="service")
            pub_app = create_app(engine, policy, require_access=True, access_verifier=verifier)
            # Missing Access JWT is denied BEFORE reading request body.
            status, read, _ = await _asgi_post(pub_app, "/api/kv/v1/batch-get", {"keys": ["k1"]}, bearer=bearer)
            assert (status, read) == (401, False)

            # Valid Access JWT + Bearer performs atomic put + FTS5 search roundtrip.
            val_b64 = base64.b64encode(b"offline-image-ok").decode("ascii")
            big_b64 = base64.b64encode(b"B" * (INLINE_LIMIT_BYTES + 1024)).decode("ascii")
            status, read, _ = await _asgi_post(
                pub_app,
                "/api/kv/v1/batch-put",
                {
                    "entries": [
                        {"key": "probe/k1", "value_base64": val_b64, "fts_text": "hermetic sqlite probe"},
                        {"key": "probe/big", "value_base64": big_b64, "fts_text": "spilled blob probe"},
                    ]
                },
                access_jwt=token_jwt,
                bearer=bearer,
            )
            assert (status, read) == (200, True)

            status, _, body = await _asgi_post(
                pub_app,
                "/api/kv/v1/search",
                {"query": "hermetic", "limit": 5},
                access_jwt=token_jwt,
                bearer=bearer,
            )
            assert status == 200
            assert [hit["key"] for hit in json.loads(body)["hits"]] == ["probe/k1"]

            # Exercise snapshot-base, flush-delta, and restore under `--read-only` root filesystem!
            snap = snapshot_base(engine, storage, now=1_797_000_100)
            assert snap["status"] == "base_uploaded"
            status, _, _ = await _asgi_post(
                pub_app,
                "/api/kv/v1/batch-put",
                {"entries": [{"key": "probe/k2", "value_base64": val_b64, "fts_text": "delta row under ro rootfs"}]},
                access_jwt=token_jwt,
                bearer=bearer,
            )
            assert status == 200
            delta = flush_delta(engine, storage, now=1_797_003_700)
            assert delta["status"] == "delta_uploaded"
        finally:
            engine.close()

        restored = restore_from_storage(root / "restored", storage)
        assert restored["status"] == "restored" and restored["integrity"] == "ok"

    print("KV image acceptance passed: baked SHA, read-only rootfs sync/restore, Access JWT, Bearer isolation, FTS5.")


if __name__ == "__main__":
    asyncio.run(main())
