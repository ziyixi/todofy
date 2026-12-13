"""Comprehensive unit and ASGI integration tests for kv-store engine, auth, HTTP API, and backup/restore."""

from __future__ import annotations

import base64
import hashlib
import io
import json
import tempfile
import time
import unittest
import urllib.request
from collections.abc import MutableMapping
from pathlib import Path
from typing import Any
from unittest.mock import patch

import httpx
import jwt
from cryptography.hazmat.primitives.asymmetric import rsa
from jobkit import Response as JobResponse
from jobkit import StorageObjects
from ziyixi_access import AccessVerifier

from kv_store.auth import NamespaceGrant, TokenPolicy
from kv_store.engine import INLINE_LIMIT_BYTES, KvEngine, KvError, PutSpec, fts_literal_query
from kv_store.server import create_app
from kv_store.sync import (
    KV_MANIFEST_FORMAT,
    flush_delta,
    kv_storage_key,
    make_remote_blob_fetcher,
    restore_from_storage,
    snapshot_base,
)

TOKEN_ALPHA = "kv_alpha_secret_token_0123456789abcdef"
TOKEN_BETA = "kv_beta_secret_token_fedcba9876543210"


def _sha256_hex(raw: bytes | str) -> str:
    data = raw.encode("utf-8") if isinstance(raw, str) else raw
    return hashlib.sha256(data).hexdigest()


class FakeStorageServer:
    """In-memory create-only Storage server compatible with `jobkit.StorageObjects`."""

    def __init__(self, expected_key: str) -> None:
        self.expected_key = expected_key
        self.objects: dict[str, bytes] = {}
        self.calls: list[tuple[str, str]] = []

    def transport(
        self,
        req: urllib.request.Request,
        *,
        timeout: float,
        limit: int,
    ) -> JobResponse:
        del timeout, limit
        method = req.get_method()
        url = req.full_url
        headers = {k.lower(): v for k, v in req.header_items()}
        data = req.data if isinstance(req.data, bytes) else None
        self.calls.append((method, url))
        if headers.get("authorization") != f"Bearer {self.expected_key}":
            return JobResponse(status=401, body=b"unauthorized")
        if method == "POST" and url.endswith("/api/storage/v1/content"):
            batch = json.loads(headers["x-storage-batch"])
            offset = 0
            raw = data or b""
            for item in batch["objects"]:
                key = str(item["key"])
                size = int(item["size_bytes"])
                chunk = raw[offset : offset + size]
                offset += size
                if key in self.objects:
                    return JobResponse(status=409, body=b"exists")
                self.objects[key] = chunk
            return JobResponse(status=200, body=b"{}")
        if method == "POST" and url.endswith("/api/storage/v1/list"):
            req_body = json.loads((data or b"{}").decode("utf-8"))
            prefix = str(req_body.get("prefix", ""))
            matched = [{"key": key} for key in sorted(self.objects) if key.startswith(prefix)]
            return JobResponse(status=200, body=json.dumps({"objects": matched, "next_cursor": ""}).encode("utf-8"))
        if method == "GET" and "/api/storage/v1/content?key=" in url:
            key = url.split("key=", 1)[1].replace("%2F", "/")
            if key not in self.objects:
                return JobResponse(status=404, body=b"missing")
            return JobResponse(status=200, body=self.objects[key])
        return JobResponse(status=404, body=b"not_found")


class KvEngineAndSyncTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmpdir = tempfile.TemporaryDirectory()
        self.root = Path(self.tmpdir.name)
        self.now_ms = 1_797_000_000_000

    def tearDown(self) -> None:
        self.tmpdir.cleanup()

    def _tick(self) -> int:
        self.now_ms += 1000
        return self.now_ms

    def test_inline_blob_spill_lru_eviction_lazy_fetch_and_tamper_rejection(self) -> None:
        # Local blob cache budget allows only one 100 KiB blob locally at a time.
        engine = KvEngine(self.root / "data", max_local_blob_bytes=120_000, clock_ms=self._tick)
        try:
            blob_a = b"A" * (INLINE_LIMIT_BYTES + 35_000)
            blob_b = b"B" * (INLINE_LIMIT_BYTES + 35_000)
            sha_a = _sha256_hex(blob_a)
            sha_b = _sha256_hex(blob_b)

            written, seq1 = engine.batch_put(
                "ns_a",
                [
                    PutSpec(key="small", value=b"hello", fts_text="hello world"),
                    PutSpec(key="big-a", value=blob_a),
                ],
            )
            self.assertEqual(written, 2)
            self.assertGreater(seq1, 0)

            items, missing = engine.batch_get("ns_a", ["small", "big-a", "nope"])
            self.assertEqual(missing, ["nope"])
            self.assertEqual(items[0].value, b"hello")
            self.assertFalse(items[0].is_blob)
            self.assertTrue(items[1].is_blob)
            self.assertEqual(items[1].sha256, sha_a)

            # Before upload confirmation, blob_a is NOT evicted even when blob_b arrives.
            engine.batch_put("ns_a", [PutSpec(key="big-b", value=blob_b)])
            self.assertTrue(engine.stat_blobs([sha_a])[0].present_local)

            # Once marked uploaded, LRU evicts older blob_a to stay under 120 KiB local cap.
            engine.mark_blobs_uploaded([sha_a, sha_b])
            stat_a, stat_b = engine.stat_blobs([sha_a, sha_b])
            self.assertFalse(stat_a.present_local)
            self.assertTrue(stat_a.known)
            self.assertTrue(stat_b.present_local)

            # Lazy remote fetch transparently restores evicted blob_a and verifies SHA-256.
            fetched = engine.get_blob(sha_a, fetcher=lambda sha: blob_a if sha == sha_a else b"")
            self.assertEqual(fetched, blob_a)

            # Tampered remote bytes MUST be rejected with KV_REMOTE_BLOB_CORRUPT.
            engine.mark_blobs_uploaded([sha_a, sha_b])
            with self.assertRaises(KvError) as ctx:
                engine.get_blob(sha_b, fetcher=lambda _sha: b"tampered-bytes")
            self.assertEqual(ctx.exception.reason, "KV_REMOTE_BLOB_CORRUPT")
        finally:
            engine.close()

    def test_fts5_namespace_isolation_injection_defense_and_quotas(self) -> None:
        engine = KvEngine(
            self.root / "data",
            namespace_quotas={"tiny": 32},
            clock_ms=self._tick,
        )
        try:
            engine.batch_put(
                "alpha",
                [
                    PutSpec(key="doc/1", value=b"v1", fts_text="General relativity curves spacetime"),
                    PutSpec(key="doc/2", value=b"v2", fts_text="Quantum electrodynamics and photons"),
                ],
            )
            engine.batch_put(
                "beta",
                [PutSpec(key="doc/1", value=b"v3", fts_text="General relativity in another namespace")],
            )
            # Namespace isolation: alpha search sees only alpha's hit.
            hits = engine.search_text("alpha", "relativity")
            self.assertEqual([h.key for h in hits], ["doc/1"])

            # FTS5 operator injection payload is quoted literally and never throws syntax error.
            self.assertEqual(
                fts_literal_query('relativity OR "hack" NEAR/2 * ^key:'),
                '"relativity" "OR" """hack""" "NEAR/2" "*" "^key:"',
            )
            injected_hits = engine.search_text("alpha", 'relativity OR "unmatched ( ) * ^')
            self.assertEqual(injected_hits, [])

            # Per-namespace quota enforcement blocks oversized writes.
            with self.assertRaises(KvError) as ctx:
                engine.batch_put("tiny", [PutSpec(key="k1", value=b"x" * 64)])
            self.assertEqual(ctx.exception.code, "RESOURCE_EXHAUSTED")
        finally:
            engine.close()

    def test_create_only_dedup_backup_zero_req_clean_skip_and_empty_disk_restore(self) -> None:
        report_key = "ab" * 32
        derived_key = kv_storage_key(report_key)
        self.assertTrue(derived_key.startswith("sto_"))
        server = FakeStorageServer(derived_key)
        storage = StorageObjects("https://storage.example.com", derived_key, transport=server.transport)

        src_dir = self.root / "src"
        engine = KvEngine(src_dir, clock_ms=self._tick)
        try:
            # Clean DB -> flush_delta makes ZERO HTTP calls!
            clean = flush_delta(engine, storage, now=1_797_000_000)
            self.assertEqual(clean["status"], "clean")
            self.assertEqual(server.calls, [])

            blob_big = b"Z" * (INLINE_LIMIT_BYTES + 4096)
            sha_big = _sha256_hex(blob_big)
            engine.batch_put(
                "alpha",
                [
                    PutSpec(key="k1", value=b"one", fts_text="alpha first record"),
                    PutSpec(key="big1", value=blob_big, fts_text="large archive payload"),
                ],
            )
            # First flush with no prior base automatically writes base manifest.
            base_res = flush_delta(engine, storage, now=1_797_000_100)
            self.assertEqual(base_res["status"], "base_uploaded")
            base_manifest_key = base_res["manifest"]
            base_doc = json.loads(server.objects[base_manifest_key].decode("utf-8"))
            self.assertEqual(base_doc["format"], KV_MANIFEST_FORMAT)
            self.assertEqual(base_doc["kind"], "base")
            self.assertIn(f"objects/{sha_big}", server.objects)

            # Second flush with no new writes -> ZERO new HTTP calls!
            calls_after_base = len(server.calls)
            self.assertEqual(flush_delta(engine, storage, now=1_797_000_200)["status"], "clean")
            self.assertEqual(len(server.calls), calls_after_base)

            # Mutate + delete -> hourly delta manifest chains off base_manifest.
            engine.batch_put("alpha", [PutSpec(key="k2", value=b"two", fts_text="second delta record")])
            engine.batch_delete("alpha", ["k1"])
            delta_res = flush_delta(engine, storage, now=1_797_003_700)
            self.assertEqual(delta_res["status"], "delta_uploaded")
            self.assertEqual(delta_res["base_manifest"], base_manifest_key)

            # Daily base #2 deduplicates unchanged big blob (no 409 re-upload!).
            base2_res = snapshot_base(engine, storage, now=1_797_090_000)
            self.assertEqual(base2_res["status"], "base_uploaded")
            self.assertEqual(base2_res["referenced_blobs"], 1)
        finally:
            engine.close()

        # Empty-disk restore replays base + subsequent delta, checks integrity, rebuilds FTS5, and lazy-fetches blob!
        restored_dir = self.root / "restored"
        restore_res = restore_from_storage(restored_dir, storage)
        self.assertEqual(restore_res["status"], "restored")
        self.assertEqual(restore_res["integrity"], "ok")

        restored = KvEngine(restored_dir, clock_ms=self._tick)
        try:
            items, missing = restored.batch_get("alpha", ["k1", "k2", "big1"])
            self.assertEqual(missing, ["k1"])
            self.assertEqual({item.key: item.value for item in items if not item.is_blob}, {"k2": b"two"})
            # FTS5 was rebuilt from restored kv_entries.
            hits = restored.search_text("alpha", "second delta")
            self.assertEqual([h.key for h in hits], ["k2"])
            # Evicted/not-yet-downloaded blob lazy-fetches cleanly from Storage.
            self.assertFalse(restored.stat_blobs([sha_big])[0].present_local)
            self.assertEqual(restored.get_blob(sha_big, fetcher=make_remote_blob_fetcher(storage)), blob_big)
        finally:
            restored.close()


class KvHttpAndAuthTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self.tmpdir = tempfile.TemporaryDirectory()
        self.root = Path(self.tmpdir.name)
        self.policy = TokenPolicy(
            [
                NamespaceGrant("alpha", (_sha256_hex(TOKEN_ALPHA),)),
                NamespaceGrant("beta", (_sha256_hex(TOKEN_BETA),)),
            ]
        )
        self.engine = KvEngine(self.root / "data")
        self.key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        self.public_jwk = {
            **jwt.algorithms.RSAAlgorithm.to_jwk(self.key.public_key(), as_dict=True),
            "kid": "kv-test-key",
            "alg": "RS256",
            "use": "sig",
        }
        self.issuer = "https://team.cloudflareaccess.com"
        self.audience = "a" * 64
        self.verifier = AccessVerifier(self.issuer, self.audience, caller="service")

    async def asyncTearDown(self) -> None:
        self.engine.close()
        self.tmpdir.cleanup()

    def _mint_access_jwt(self) -> str:
        now = int(time.time())
        return jwt.encode(
            {
                "iss": self.issuer,
                "aud": [self.audience],
                "iat": now,
                "exp": now + 120,
                "type": "app",
                "common_name": "kv-client.access",
                "sub": "",
            },
            self.key,
            algorithm="RS256",
            headers={"kid": self.public_jwk["kid"]},
        )

    def _mock_jwks(self, _request: Any, **_kwargs: Any) -> io.BytesIO:
        return io.BytesIO(json.dumps({"keys": [self.public_jwk]}).encode("utf-8"))

    async def test_public_ingress_verifies_access_jwt_before_reading_body(self) -> None:
        app = create_app(self.engine, self.policy, require_access=True, access_verifier=self.verifier)
        body_read = False
        sent: list[MutableMapping[str, Any]] = []

        async def receive() -> dict[str, object]:
            nonlocal body_read
            body_read = True
            return {"type": "http.request", "body": b'{"keys":["k1"]}', "more_body": False}

        async def send(event: MutableMapping[str, Any]) -> None:
            sent.append(event)

        scope = {
            "type": "http",
            "asgi": {"version": "3.0", "spec_version": "2.3"},
            "http_version": "1.1",
            "method": "POST",
            "scheme": "http",
            "path": "/api/kv/v1/batch-get",
            "raw_path": b"/api/kv/v1/batch-get",
            "query_string": b"",
            "root_path": "",
            "headers": [
                (b"content-type", b"application/json"),
                (b"authorization", f"Bearer {TOKEN_ALPHA}".encode("ascii")),
            ],
            "server": ("127.0.0.1", 8080),
            "client": ("127.0.0.1", 12345),
        }
        await app(scope, receive, send)
        status = next(event["status"] for event in sent if event["type"] == "http.response.start")
        self.assertEqual(status, 401)
        self.assertFalse(body_read, "Public ingress must reject missing Access JWT BEFORE reading body")

    async def test_dual_ingress_roundtrip_namespace_isolation_and_blob_routes(self) -> None:
        pub_app = create_app(self.engine, self.policy, require_access=True, access_verifier=self.verifier)
        int_app = create_app(self.engine, self.policy, require_access=False)
        access_jwt = self._mint_access_jwt()

        with patch("jwt.jwks_client.urllib.request.OpenerDirector.open", side_effect=self._mock_jwks):
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=int_app), base_url="http://internal") as ic:
                # Internal /healthz has zero business data.
                h = await ic.get("/healthz")
                self.assertEqual(h.status_code, 200)
                self.assertEqual(h.json()["ingress"], "internal")

                # Missing or wrong Bearer rejected with 401.
                self.assertEqual((await ic.post("/api/kv/v1/batch-get", json={"keys": ["a"]})).status_code, 401)
                self.assertEqual(
                    (
                        await ic.post(
                            "/api/kv/v1/batch-get",
                            json={"keys": ["a"]},
                            headers={"Authorization": "Bearer kv_wrong_token_000000000000"},
                        )
                    ).status_code,
                    401,
                )

                # Put under alpha via internal ingress.
                val_b64 = base64.b64encode(b"secret-alpha-payload").decode("ascii")
                put_resp = await ic.post(
                    "/api/kv/v1/batch-put",
                    json={"entries": [{"key": "note/1", "value_base64": val_b64, "fts_text": "quantum gravity"}]},
                    headers={"Authorization": f"Bearer {TOKEN_ALPHA}"},
                )
                self.assertEqual(put_resp.status_code, 200)
                self.assertEqual(put_resp.json()["written"], 1)

                # Beta token cannot see alpha's key!
                beta_get = await ic.post(
                    "/api/kv/v1/batch-get",
                    json={"keys": ["note/1"]},
                    headers={"Authorization": f"Bearer {TOKEN_BETA}"},
                )
                self.assertEqual(beta_get.status_code, 200)
                self.assertEqual(beta_get.json()["missing_keys"], ["note/1"])
                self.assertEqual(beta_get.json()["items"], [])

                # Binary CAS blob PUT + GET + stat.
                blob_raw = b"binary-blob-content-123456"
                blob_sha = _sha256_hex(blob_raw)
                bp = await ic.put(
                    f"/api/kv/v1/blobs/{blob_sha}",
                    content=blob_raw,
                    headers={
                        "Authorization": f"Bearer {TOKEN_ALPHA}",
                        "Content-Type": "application/octet-stream",
                    },
                )
                self.assertEqual(bp.status_code, 200)
                bg = await ic.get(
                    f"/api/kv/v1/blobs/{blob_sha}",
                    headers={"Authorization": f"Bearer {TOKEN_ALPHA}"},
                )
                self.assertEqual(bg.status_code, 200)
                self.assertEqual(bg.content, blob_raw)

            # Public ingress succeeds with BOTH valid Access JWT AND Bearer token.
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=pub_app), base_url="http://public") as pc:
                pub_search = await pc.post(
                    "/api/kv/v1/search",
                    json={"query": "quantum", "limit": 10},
                    headers={
                        "Cf-Access-Jwt-Assertion": access_jwt,
                        "Authorization": f"Bearer {TOKEN_ALPHA}",
                    },
                )
                self.assertEqual(pub_search.status_code, 200)
                self.assertEqual([h["key"] for h in pub_search.json()["hits"]], ["note/1"])

    def test_derived_namespace_tokens_and_load_policy_fallback(self) -> None:
        from ziyixi_proto.rpc_status import RpcError

        from kv_store.__main__ import _load_policy
        from kv_store.auth import derive_namespace_token

        report_key = "a" * 64
        tok_archive = derive_namespace_token(report_key, "private-archive")
        tok_default = derive_namespace_token(report_key, "default")
        self.assertTrue(tok_archive.startswith("kv_"))
        self.assertEqual(len(tok_archive), 67)
        self.assertNotEqual(tok_archive, tok_default)
        # Distinct from Storage backup key domain separation.
        self.assertNotEqual(tok_archive, kv_storage_key(report_key))

        with patch.dict(
            "os.environ",
            {"FLEET_REPORT_HMAC_KEY": report_key, "KV_DERIVED_NAMESPACES": "private-archive, default"},
            clear=True,
        ):
            policy = _load_policy()
        self.assertEqual(policy.authenticate_bearer(f"Bearer {tok_archive}"), "private-archive")
        self.assertEqual(policy.authenticate_bearer(f"Bearer {tok_default}"), "default")
        with self.assertRaises(RpcError):
            policy.authenticate_bearer("Bearer kv_" + "0" * 64)

        # Explicit KV_TOKEN_POLICY_JSON overrides derived namespaces.
        explicit = json.dumps({"namespaces": {"custom": {"token_sha256": _sha256_hex(TOKEN_ALPHA)}}})
        with patch.dict(
            "os.environ",
            {
                "FLEET_REPORT_HMAC_KEY": report_key,
                "KV_DERIVED_NAMESPACES": "private-archive",
                "KV_TOKEN_POLICY_JSON": explicit,
            },
            clear=True,
        ):
            override = _load_policy()
        self.assertEqual(override.authenticate_bearer(f"Bearer {TOKEN_ALPHA}"), "custom")


if __name__ == "__main__":
    unittest.main()
