"""Language-agnostic black-box HTTP/CLI parity and cross-compatibility tests for Python and Go kv-store."""

from __future__ import annotations

import base64
import hashlib
import http.server
import json
import os
import re
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

from jobkit import content_hash

from kv_store.auth import derive_namespace_token
from kv_store.engine import INLINE_LIMIT_BYTES
from kv_store.sync import kv_storage_key

REPORT_KEY = "a" * 64
PREV_REPORT_KEY = "b" * 64
KV_BASE_MANIFEST_RE = re.compile(r"^manifests/\d{4}-\d{2}-\d{2}T\d{6}Z-base\.json$")
KV_DELTA_MANIFEST_RE = re.compile(r"^manifests/\d{4}-\d{2}-\d{2}T\d{6}Z-delta\.json$")
KV_OBJECT_KEY_RE = re.compile(r"^objects/[0-9a-f]{64}$")
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")


def _sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def _go_binary() -> Path:
    raw = os.environ.get("GO_KV_STORE_BIN", "")
    if not raw:
        raise RuntimeError("GO_KV_STORE_BIN environment variable is required")
    path = Path(raw)
    if not path.is_absolute() and "TEST_SRCDIR" in os.environ:
        path = Path(os.environ["TEST_SRCDIR"]) / os.environ["TEST_WORKSPACE"] / path
    if not path.is_file():
        raise FileNotFoundError(f"Go kv-store binary not found: {path}")
    return path.resolve()


def _python_cmd() -> list[str]:
    return [sys.executable, "-m", "kv_store"]


def _http_call(
    method: str,
    url: str,
    *,
    body: bytes | None = None,
    headers: dict[str, str] | None = None,
    timeout: float = 5.0,
) -> tuple[int, dict[str, str], bytes]:
    req = urllib.request.Request(url, data=body, headers=headers or {}, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, {k.lower(): v for k, v in resp.headers.items()}, resp.read()
    except urllib.error.HTTPError as err:
        return err.code, {k.lower(): v for k, v in err.headers.items()}, err.read()


class _LoopbackStorage:
    """Thread-safe loopback HTTP fake implementing StorageObjects routes (create-only)."""

    def __init__(self, expected_key: str) -> None:
        self.expected_key = expected_key
        self.objects: dict[str, bytes] = {}
        self.revisions: dict[str, str] = {}
        self._seq = 0
        self._lock = threading.Lock()
        self.delay_blob_key: str | None = None
        self.delay_entered = threading.Event()
        self.delay_release = threading.Event()
        self._server = self._build_server()
        self.origin = f"http://127.0.0.1:{self._server.server_address[1]}"
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()

    def _build_server(self) -> http.server.ThreadingHTTPServer:
        parent = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: object) -> None:
                del format, args

            def _check_auth(self) -> bool:
                if self.headers.get("Authorization") != f"Bearer {parent.expected_key}":
                    self.send_response(401)
                    self.end_headers()
                    self.wfile.write(b"unauthorized")
                    return False
                return True

            def do_POST(self) -> None:
                if not self._check_auth():
                    return
                length = int(self.headers.get("Content-Length", "0"))
                raw = self.rfile.read(length) if length > 0 else b""
                if self.path == "/api/storage/v1/content":
                    batch = json.loads(self.headers["X-Storage-Batch"])
                    with parent._lock:
                        offset = 0
                        for item in batch["objects"]:
                            key = str(item["key"])
                            size = int(item["size_bytes"])
                            chunk = raw[offset : offset + size]
                            offset += size
                            if key in parent.objects:
                                self.send_response(409)
                                self.end_headers()
                                self.wfile.write(b"exists")
                                return
                            parent._seq += 1
                            parent.objects[key] = chunk
                            parent.revisions[key] = f"rev{parent._seq}"
                    self.send_response(200)
                    self.end_headers()
                    self.wfile.write(b"{}")
                    return
                if self.path == "/api/storage/v1/list":
                    prefix = str(json.loads(raw.decode("utf-8") or "{}").get("prefix", ""))
                    with parent._lock:
                        matched = [
                            {
                                "key": k,
                                "revision": parent.revisions[k],
                                "size_bytes": len(parent.objects[k]),
                                "content_hash": content_hash(parent.objects[k]),
                            }
                            for k in sorted(parent.objects)
                            if k.startswith(prefix)
                        ]
                    payload = json.dumps({"objects": matched, "next_cursor": ""}).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(payload)
                    return
                self.send_response(404)
                self.end_headers()

            def do_GET(self) -> None:
                if not self._check_auth():
                    return
                parsed = urllib.parse.urlparse(self.path)
                if parsed.path != "/api/storage/v1/content":
                    self.send_response(404)
                    self.end_headers()
                    return
                key = urllib.parse.parse_qs(parsed.query).get("key", [""])[0]
                if parent.delay_blob_key == key:
                    parent.delay_entered.set()
                    parent.delay_release.wait(timeout=5.0)
                with parent._lock:
                    data = parent.objects.get(key)
                if data is None:
                    self.send_response(404)
                    self.end_headers()
                    self.wfile.write(b"missing")
                    return
                self.send_response(200)
                self.end_headers()
                self.wfile.write(data)

        return http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)

    def close(self) -> None:
        self._server.shutdown()
        self._server.server_close()


class _RunningServer:
    """Starts either the Python or Go kv-store `serve` subprocess and waits for /healthz."""

    def __init__(self, base_cmd: list[str], data_dir: Path, env: dict[str, str]) -> None:
        self.pub_port = _free_port()
        self.int_port = _free_port()
        self.pub_url = f"http://127.0.0.1:{self.pub_port}"
        self.int_url = f"http://127.0.0.1:{self.int_port}"
        cmd = [
            *base_cmd,
            "serve",
            "--data-dir",
            str(data_dir),
            "--public-port",
            str(self.pub_port),
            "--internal-port",
            str(self.int_port),
        ]
        self._proc = subprocess.Popen(cmd, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self._wait_ready()

    def _wait_ready(self) -> None:
        deadline = time.monotonic() + 15.0
        while time.monotonic() < deadline:
            if self._proc.poll() is not None:
                out, err = self._proc.communicate(timeout=2)
                raise RuntimeError(f"kv-store exited early ({self._proc.returncode}): {out!r} {err!r}")
            try:
                status, _, _ = _http_call("GET", f"{self.int_url}/healthz", timeout=0.5)
                if status == 200:
                    return
            except OSError:
                pass
            time.sleep(0.05)
        self.stop()
        raise TimeoutError("kv-store did not become ready on /healthz")

    def stop(self) -> None:
        if self._proc.poll() is None:
            self._proc.terminate()
            try:
                self._proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self._proc.kill()
                self._proc.wait(timeout=5)
        if self._proc.stdout is not None:
            self._proc.stdout.close()
        if self._proc.stderr is not None:
            self._proc.stderr.close()


def _base_env(storage_origin: str, *, extra: dict[str, str] | None = None) -> dict[str, str]:
    env = dict(os.environ)
    env.pop("KV_TOKEN_POLICY_FILE", None)
    env.pop("KV_TOKEN_POLICY_JSON", None)
    env.pop("KV_BACKUP_KEY", None)
    env["PYTHONPATH"] = os.pathsep.join(sys.path)
    env["KV_STORAGE_ORIGIN"] = storage_origin
    env["FLEET_REPORT_HMAC_KEY"] = REPORT_KEY
    env["FLEET_REPORT_HMAC_KEY_PREVIOUS"] = PREV_REPORT_KEY
    env["KV_DERIVED_NAMESPACES"] = "alpha,beta"
    env["KV_STORE_RELEASE_REQUEST_ID"] = "req-blackbox-test"
    if extra:
        env.update(extra)
    return env


def _run_cli(base_cmd: list[str], args: list[str], env: dict[str, str]) -> dict[str, Any]:
    proc = subprocess.run([*base_cmd, *args], env=env, capture_output=True, text=True, check=False, timeout=30)
    if proc.returncode != 0:
        raise AssertionError(f"CLI {base_cmd + args} failed ({proc.returncode}): {proc.stdout}\n{proc.stderr}")
    return dict(json.loads(proc.stdout.strip()))


def _assert_valid_storage_manifest(test: unittest.TestCase, raw: bytes, expected_kind: str) -> None:
    doc = json.loads(raw.decode("utf-8"))
    test.assertEqual(doc["format"], "kv-backup-v1")
    test.assertEqual(doc["kind"], expected_kind)
    test.assertIsInstance(doc["created_at"], str)
    base_ref = doc["base_manifest"]
    if expected_kind == "base":
        test.assertIsNone(base_ref)
    else:
        test.assertRegex(str(base_ref), KV_BASE_MANIFEST_RE)
    test.assertIsInstance(doc["objects"], list)
    for item in doc["objects"]:
        test.assertRegex(item["sha256"], SHA256_RE)
        test.assertRegex(item["key"], KV_OBJECT_KEY_RE)
        test.assertEqual(item["key"], f"objects/{item['sha256']}")
        test.assertGreaterEqual(item["bytes"], 0)


class KvStoreBlackboxParityTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmpdir = tempfile.TemporaryDirectory()
        self.root = Path(self.tmpdir.name)
        self.go_cmd = [str(_go_binary())]
        self.py_cmd = _python_cmd()
        self.storage_key = kv_storage_key(REPORT_KEY)
        self.alpha_token = derive_namespace_token(REPORT_KEY, "alpha")
        self.alpha_prev_token = derive_namespace_token(PREV_REPORT_KEY, "alpha")
        self.beta_token = derive_namespace_token(REPORT_KEY, "beta")

    def tearDown(self) -> None:
        self.tmpdir.cleanup()

    def _exercise_http_contract(self, label: str, base_cmd: list[str]) -> None:
        storage = _LoopbackStorage(self.storage_key)
        env = _base_env(storage.origin)
        data_dir = self.root / f"http-{label}"
        srv = _RunningServer(base_cmd, data_dir, env)
        try:
            self._check_healthz_and_auth(srv)
            self._check_kv_blob_search_and_nonblocking_healthz(srv, storage, data_dir)
        finally:
            srv.stop()
            storage.close()

    def _check_healthz_and_auth(self, srv: _RunningServer) -> None:
        st, hdrs, body = _http_call("GET", f"{srv.int_url}/healthz")
        self.assertEqual(st, 200)
        self.assertEqual(hdrs.get("cache-control"), "no-store")
        self.assertEqual(hdrs.get("x-content-type-options"), "nosniff")
        health = json.loads(body)
        self.assertEqual(health["service"], "kv-store")
        self.assertEqual(health["ingress"], "internal")
        self.assertEqual(health["release_request_id"], "req-blackbox-test")

        # Public ingress denies missing Access JWT with 401 KV_ACCESS_REQUIRED.
        st_pub, _, body_pub = _http_call(
            "POST",
            f"{srv.pub_url}/api/kv/v1/batch-get",
            body=b'{"keys":["k1"]}',
            headers={"Content-Type": "application/json", "Authorization": f"Bearer {self.alpha_token}"},
        )
        self.assertEqual(st_pub, 401)
        self.assertEqual(json.loads(body_pub)["error"]["details"][0]["reason"], "KV_ACCESS_REQUIRED")

        # Missing Bearer rejected with KV_AUTH_REQUIRED; bad Bearer with KV_AUTH_INVALID.
        st_no, _, b_no = _http_call(
            "POST",
            f"{srv.int_url}/api/kv/v1/batch-get",
            body=b'{"keys":["a"]}',
            headers={"Content-Type": "application/json"},
        )
        self.assertEqual(st_no, 401)
        self.assertEqual(json.loads(b_no)["error"]["details"][0]["reason"], "KV_AUTH_REQUIRED")

        st_bad, _, b_bad = _http_call(
            "POST",
            f"{srv.int_url}/api/kv/v1/batch-get",
            body=b'{"keys":["a"]}',
            headers={"Content-Type": "application/json", "Authorization": "Bearer kv_" + "0" * 64},
        )
        self.assertEqual(st_bad, 401)
        self.assertEqual(json.loads(b_bad)["error"]["details"][0]["reason"], "KV_AUTH_INVALID")

    def _check_kv_blob_search_and_nonblocking_healthz(
        self, srv: _RunningServer, storage: _LoopbackStorage, data_dir: Path
    ) -> None:
        alpha_hdrs = {"Content-Type": "application/json", "Authorization": f"Bearer {self.alpha_token}"}
        prev_hdrs = {"Content-Type": "application/json", "Authorization": f"Bearer {self.alpha_prev_token}"}
        beta_hdrs = {"Content-Type": "application/json", "Authorization": f"Bearer {self.beta_token}"}

        # Invalid wire key format rejected with 400 KV_INVALID_REQUEST on both Python and Go.
        st_bad_key, _, b_bad_key = _http_call(
            "POST",
            f"{srv.int_url}/api/kv/v1/batch-get",
            body=b'{"keys":["bad key with space"]}',
            headers=alpha_hdrs,
        )
        self.assertEqual(st_bad_key, 400)
        self.assertEqual(json.loads(b_bad_key)["error"]["details"][0]["reason"], "KV_INVALID_REQUEST")

        # Put inline + spilled blob (>64 KiB) using current derived token.
        big_raw = b"M" * (INLINE_LIMIT_BYTES + 2048)
        big_sha = _sha256_hex(big_raw)
        put_payload = json.dumps(
            {
                "entries": [
                    {
                        "key": "doc/1",
                        "value_base64": base64.b64encode(b"alpha-one").decode(),
                        "fts_text": "general relativity",
                    },
                    {"key": "doc/big", "value_base64": base64.b64encode(big_raw).decode(), "fts_text": "heavy payload"},
                ]
            }
        ).encode()
        st_put, _, b_put = _http_call(
            "POST", f"{srv.int_url}/api/kv/v1/batch-put", body=put_payload, headers=alpha_hdrs
        )
        self.assertEqual(st_put, 200)
        self.assertEqual(json.loads(b_put)["written"], 2)

        # Previous rotation token reads alpha; beta token sees nothing.
        st_prev, _, b_prev = _http_call(
            "POST", f"{srv.int_url}/api/kv/v1/batch-get", body=b'{"keys":["doc/1","doc/big"]}', headers=prev_hdrs
        )
        self.assertEqual(st_prev, 200)
        self.assertEqual(len(json.loads(b_prev)["items"]), 2)
        st_beta, _, b_beta = _http_call(
            "POST", f"{srv.int_url}/api/kv/v1/batch-get", body=b'{"keys":["doc/1"]}', headers=beta_hdrs
        )
        self.assertEqual(st_beta, 200)
        self.assertEqual(json.loads(b_beta)["missing_keys"], ["doc/1"])

        # Scan with prefix + cursor pagination.
        st_scan, _, b_scan = _http_call(
            "POST",
            f"{srv.int_url}/api/kv/v1/scan",
            body=b'{"prefix":"doc/","limit":1,"include_values":true}',
            headers=alpha_hdrs,
        )
        self.assertEqual(st_scan, 200)
        scan_doc = json.loads(b_scan)
        self.assertEqual(scan_doc["items"][0]["key"], "doc/1")
        self.assertEqual(scan_doc["next_cursor"], "doc/1")

        # FTS5 search + operator injection defense.
        st_s1, _, b_s1 = _http_call(
            "POST", f"{srv.int_url}/api/kv/v1/search", body=b'{"query":"relativity","limit":5}', headers=alpha_hdrs
        )
        self.assertEqual(st_s1, 200)
        self.assertEqual([h["key"] for h in json.loads(b_s1)["hits"]], ["doc/1"])
        st_inj, _, b_inj = _http_call(
            "POST",
            f"{srv.int_url}/api/kv/v1/search",
            body=b'{"query":"relativity OR \\"unmatched ( ) *","limit":5}',
            headers=alpha_hdrs,
        )
        self.assertEqual(st_inj, 200)
        self.assertEqual(json.loads(b_inj)["hits"], [])

        # CAS blob PUT/GET + cross-namespace denial + slow remote blob fetch does not block /healthz.
        blob_raw = b"binary-blob-parity-987654"
        blob_sha = _sha256_hex(blob_raw)
        st_bp, _, _ = _http_call(
            "PUT",
            f"{srv.int_url}/api/kv/v1/blobs/{blob_sha}",
            body=blob_raw,
            headers={"Content-Type": "application/octet-stream", "Authorization": f"Bearer {self.alpha_token}"},
        )
        self.assertEqual(st_bp, 200)
        st_bg, hdr_bg, raw_bg = _http_call(
            "GET", f"{srv.int_url}/api/kv/v1/blobs/{blob_sha}", headers={"Authorization": f"Bearer {self.alpha_token}"}
        )
        self.assertEqual(st_bg, 200)
        self.assertEqual(raw_bg, blob_raw)
        self.assertEqual(hdr_bg.get("x-content-sha256"), blob_sha)
        st_bb, _, _ = _http_call(
            "GET", f"{srv.int_url}/api/kv/v1/blobs/{blob_sha}", headers={"Authorization": f"Bearer {self.beta_token}"}
        )
        self.assertEqual(st_bb, 404)

        # Evict big_sha locally and seed it in loopback Storage with a gate to verify /healthz stays non-blocking.
        storage.objects[f"objects/{big_sha}"] = big_raw
        storage.revisions[f"objects/{big_sha}"] = "rev-seeded"
        for p in (data_dir / "blobs").rglob(big_sha):
            p.unlink()
        storage.delay_blob_key = f"objects/{big_sha}"
        result: list[tuple[int, bytes]] = []

        def _fetch_bg() -> None:
            code, _, payload = _http_call(
                "GET",
                f"{srv.int_url}/api/kv/v1/blobs/{big_sha}",
                headers={"Authorization": f"Bearer {self.alpha_token}"},
            )
            result.append((code, payload))

        worker = threading.Thread(target=_fetch_bg)
        worker.start()
        self.assertTrue(storage.delay_entered.wait(timeout=3.0))
        st_h, _, _ = _http_call("GET", f"{srv.int_url}/healthz", timeout=0.8)
        self.assertEqual(st_h, 200)
        storage.delay_release.set()
        worker.join(timeout=5.0)
        self.assertEqual(result, [(200, big_raw)])

    def test_http_contract_parity_python_and_go(self) -> None:
        self._exercise_http_contract("python", self.py_cmd)
        self._exercise_http_contract("go", self.go_cmd)

    def test_cross_disk_sqlite_and_blobs_compatibility(self) -> None:
        storage = _LoopbackStorage(self.storage_key)
        env = _base_env(storage.origin)
        shared_dir = self.root / "shared-disk"
        alpha_hdrs = {"Content-Type": "application/json", "Authorization": f"Bearer {self.alpha_token}"}
        py_blob = b"P" * (INLINE_LIMIT_BYTES + 1024)
        go_blob = b"G" * (INLINE_LIMIT_BYTES + 1024)
        py_sha, go_sha = _sha256_hex(py_blob), _sha256_hex(go_blob)

        try:
            # 1. Python writes inline + FTS5 + spilled blob to disk.
            py_srv = _RunningServer(self.py_cmd, shared_dir, env)
            try:
                body = json.dumps(
                    {
                        "entries": [
                            {
                                "key": "from/python",
                                "value_base64": base64.b64encode(b"py-val").decode(),
                                "fts_text": "python wrote this",
                            },
                            {"key": "from/py-blob", "value_base64": base64.b64encode(py_blob).decode()},
                        ]
                    }
                ).encode()
                st, _, _ = _http_call("POST", f"{py_srv.int_url}/api/kv/v1/batch-put", body=body, headers=alpha_hdrs)
                self.assertEqual(st, 200)
            finally:
                py_srv.stop()

            # 2. Go opens the SAME data_dir, reads Python's rows/FTS5/blob, and writes Go's rows/FTS5/blob.
            go_srv = _RunningServer(self.go_cmd, shared_dir, env)
            try:
                st, _, raw = _http_call(
                    "POST",
                    f"{go_srv.int_url}/api/kv/v1/batch-get",
                    body=b'{"keys":["from/python","from/py-blob"]}',
                    headers=alpha_hdrs,
                )
                self.assertEqual(st, 200)
                items = json.loads(raw)["items"]
                self.assertEqual(base64.b64decode(items[0]["value_base64"]), b"py-val")
                self.assertTrue(items[1]["is_blob"])
                st_b, _, raw_b = _http_call(
                    "GET",
                    f"{go_srv.int_url}/api/kv/v1/blobs/{py_sha}",
                    headers={"Authorization": f"Bearer {self.alpha_token}"},
                )
                self.assertEqual((st_b, raw_b), (200, py_blob))
                st_s, _, raw_s = _http_call(
                    "POST",
                    f"{go_srv.int_url}/api/kv/v1/search",
                    body=b'{"query":"python wrote","limit":5}',
                    headers=alpha_hdrs,
                )
                self.assertEqual((st_s, [h["key"] for h in json.loads(raw_s)["hits"]]), (200, ["from/python"]))

                go_body = json.dumps(
                    {
                        "entries": [
                            {
                                "key": "from/go",
                                "value_base64": base64.b64encode(b"go-val").decode(),
                                "fts_text": "golang wrote this",
                            },
                            {"key": "from/go-blob", "value_base64": base64.b64encode(go_blob).decode()},
                        ]
                    }
                ).encode()
                st_put, _, _ = _http_call(
                    "POST", f"{go_srv.int_url}/api/kv/v1/batch-put", body=go_body, headers=alpha_hdrs
                )
                self.assertEqual(st_put, 200)
            finally:
                go_srv.stop()

            # 3. Python re-opens the SAME data_dir and reads Go's rows/FTS5/blob cleanly.
            py_srv2 = _RunningServer(self.py_cmd, shared_dir, env)
            try:
                st, _, raw = _http_call(
                    "POST",
                    f"{py_srv2.int_url}/api/kv/v1/batch-get",
                    body=b'{"keys":["from/go","from/go-blob"]}',
                    headers=alpha_hdrs,
                )
                self.assertEqual(st, 200)
                items = json.loads(raw)["items"]
                self.assertEqual(base64.b64decode(items[0]["value_base64"]), b"go-val")
                st_b, _, raw_b = _http_call(
                    "GET",
                    f"{py_srv2.int_url}/api/kv/v1/blobs/{go_sha}",
                    headers={"Authorization": f"Bearer {self.alpha_token}"},
                )
                self.assertEqual((st_b, raw_b), (200, go_blob))
                st_s, _, raw_s = _http_call(
                    "POST",
                    f"{py_srv2.int_url}/api/kv/v1/search",
                    body=b'{"query":"golang wrote","limit":5}',
                    headers=alpha_hdrs,
                )
                self.assertEqual((st_s, [h["key"] for h in json.loads(raw_s)["hits"]]), (200, ["from/go"]))
            finally:
                py_srv2.stop()
        finally:
            storage.close()

    def _run_cross_backup_direction(self, writer_name: str, writer_cmd: list[str], reader_cmd: list[str]) -> None:
        storage = _LoopbackStorage(self.storage_key)
        env = _base_env(storage.origin)
        src_dir = self.root / f"backup-src-{writer_name}"
        dst_dir = self.root / f"backup-dst-{writer_name}"
        alpha_hdrs = {"Content-Type": "application/json", "Authorization": f"Bearer {self.alpha_token}"}
        big_blob = (writer_name.encode() * 16000)[: INLINE_LIMIT_BYTES + 2048]
        big_sha = _sha256_hex(big_blob)

        try:
            writer_srv = _RunningServer(writer_cmd, src_dir, env)
            try:
                base_put = json.dumps(
                    {
                        "entries": [
                            {
                                "key": "k/base",
                                "value_base64": base64.b64encode(b"base-v1").decode(),
                                "fts_text": "base document",
                            },
                            {
                                "key": "k/drop",
                                "value_base64": base64.b64encode(b"gone").decode(),
                                "fts_text": "will delete",
                            },
                            {"key": "k/blob", "value_base64": base64.b64encode(big_blob).decode()},
                        ]
                    }
                ).encode()
                self.assertEqual(
                    _http_call("POST", f"{writer_srv.int_url}/api/kv/v1/batch-put", body=base_put, headers=alpha_hdrs)[
                        0
                    ],
                    200,
                )
            finally:
                writer_srv.stop()

            base_res = _run_cli(writer_cmd, ["snapshot-base", "--data-dir", str(src_dir)], env)
            self.assertEqual(base_res["status"], "base_uploaded")
            _assert_valid_storage_manifest(self, storage.objects[base_res["manifest"]], "base")

            # Add delta mutation + delete and flush delta.
            writer_srv2 = _RunningServer(writer_cmd, src_dir, env)
            try:
                delta_put = json.dumps(
                    {
                        "entries": [
                            {
                                "key": "k/delta",
                                "value_base64": base64.b64encode(b"delta-v2").decode(),
                                "fts_text": "delta record",
                            }
                        ]
                    }
                ).encode()
                self.assertEqual(
                    _http_call(
                        "POST", f"{writer_srv2.int_url}/api/kv/v1/batch-put", body=delta_put, headers=alpha_hdrs
                    )[0],
                    200,
                )
                self.assertEqual(
                    _http_call(
                        "POST",
                        f"{writer_srv2.int_url}/api/kv/v1/batch-delete",
                        body=b'{"keys":["k/drop"]}',
                        headers=alpha_hdrs,
                    )[0],
                    200,
                )
            finally:
                writer_srv2.stop()

            # Ensure delta manifest timestamp strictly follows base manifest timestamp (1-second resolution).
            time.sleep(1.1)
            delta_res = _run_cli(writer_cmd, ["flush-delta", "--data-dir", str(src_dir)], env)
            self.assertEqual(delta_res["status"], "delta_uploaded")
            _assert_valid_storage_manifest(self, storage.objects[delta_res["manifest"]], "delta")

            # Restore via the OTHER implementation and verify everything including FTS5 and lazy blob fetch!
            restore_res = _run_cli(reader_cmd, ["restore", "--data-dir", str(dst_dir)], env)
            self.assertEqual(restore_res["status"], "restored")
            self.assertEqual(restore_res["integrity"], "ok")
            self.assertEqual(restore_res["deltas_applied"], 1)

            reader_srv = _RunningServer(reader_cmd, dst_dir, env)
            try:
                st, _, raw = _http_call(
                    "POST",
                    f"{reader_srv.int_url}/api/kv/v1/batch-get",
                    body=b'{"keys":["k/base","k/drop","k/delta","k/blob"]}',
                    headers=alpha_hdrs,
                )
                self.assertEqual(st, 200)
                doc = json.loads(raw)
                self.assertEqual(doc["missing_keys"], ["k/drop"])
                by_key = {item["key"]: item for item in doc["items"]}
                self.assertEqual(base64.b64decode(by_key["k/base"]["value_base64"]), b"base-v1")
                self.assertEqual(base64.b64decode(by_key["k/delta"]["value_base64"]), b"delta-v2")
                self.assertTrue(by_key["k/blob"]["is_blob"])

                st_s, _, raw_s = _http_call(
                    "POST",
                    f"{reader_srv.int_url}/api/kv/v1/search",
                    body=b'{"query":"delta record","limit":5}',
                    headers=alpha_hdrs,
                )
                self.assertEqual((st_s, [h["key"] for h in json.loads(raw_s)["hits"]]), (200, ["k/delta"]))

                st_b, _, raw_b = _http_call(
                    "GET",
                    f"{reader_srv.int_url}/api/kv/v1/blobs/{big_sha}",
                    headers={"Authorization": f"Bearer {self.alpha_token}"},
                )
                self.assertEqual((st_b, raw_b), (200, big_blob))
            finally:
                reader_srv.stop()
        finally:
            storage.close()

    def test_cross_backup_restore_both_directions(self) -> None:
        self._run_cross_backup_direction("py-to-go", self.py_cmd, self.go_cmd)
        self._run_cross_backup_direction("go-to-py", self.go_cmd, self.py_cmd)

    def test_go_identity_and_offline_probe_subcommands(self) -> None:
        sha = "1" * 40
        info_file = self.root / "build-info.json"
        info_file.write_text(
            json.dumps(
                {
                    "source_sha": sha,
                    "access_issuer": "https://synthetic.cloudflareaccess.com",
                    "access_audience": "a" * 64,
                }
            )
            + "\n",
            encoding="utf-8",
        )
        env = dict(os.environ, KV_BUILD_INFO_FILE=str(info_file), EXPECTED_SHA=sha)
        ident = _run_cli(self.go_cmd, ["identity"], env)
        self.assertEqual(ident["source_sha"], sha)

        proc = subprocess.run([*self.go_cmd, "probe"], env=env, capture_output=True, text=True, check=False, timeout=30)
        self.assertEqual(proc.returncode, 0, f"probe failed: {proc.stdout}\n{proc.stderr}")
        self.assertIn("KV image acceptance passed", proc.stdout)


if __name__ == "__main__":
    unittest.main()
