"""Storage's VPS machine routes for the clean-host drill, over a local directory (storage/docs/vps-backup.md).

The three routes the VPS's backup job and its restore use (platform/go/backup), with the
same bearer key, on 127.0.0.1 or, over HTTPS with the run's certificate, on the node address:

- POST /api/storage/v1/list {prefix, cursor, page_size}: {objects: [{key}], next_cursor} in key order;
- GET /api/storage/v1/content?key=: one object's bytes;
- POST /api/storage/v1/content with X-Storage-Batch: create-only objects, each checked by size and Dropbox content
  hash; the same bytes again are accepted, other bytes under a held key are refused.

Standard library only: the drill's root process serves it with the host's own Python. It never logs a key or a body.
"""

import hashlib
import json
import re
import socket
import ssl
import threading
import urllib.parse
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

KEY = re.compile(r"[A-Za-z0-9_][A-Za-z0-9_./-]{0,899}")
BLOCK = 4 << 20
MAX_BODY = 32 << 20


def content_hash(data: bytes) -> str:
    """Dropbox's content hash: SHA-256 over the SHA-256 of each 4 MiB block."""
    blocks = b"".join(hashlib.sha256(data[start : start + BLOCK]).digest() for start in range(0, len(data), BLOCK))
    return hashlib.sha256(blocks).hexdigest()


def valid_key(key: object) -> bool:
    return isinstance(key, str) and KEY.fullmatch(key) is not None and ".." not in key.split("/")


class Storage:
    """The namespace's objects as files under `root`, with request counts."""

    def __init__(self, root: Path, key: str) -> None:
        self.root = root
        self.key = key
        self.lock = threading.Lock()
        self.counts = {"lists": 0, "reads": 0, "writes": 0, "refused": 0}

    def count(self, name: str) -> None:
        with self.lock:
            self.counts[name] += 1

    def object_keys(self) -> list[str]:
        return sorted(path.relative_to(self.root).as_posix() for path in self.root.rglob("*") if path.is_file())

    def page(self, prefix: str, cursor: str, size: int) -> dict:
        found = [key for key in self.object_keys() if key.startswith(prefix) and key > cursor]
        chosen = found[:size]
        return {
            "objects": [{"key": key} for key in chosen],
            "next_cursor": chosen[-1] if len(found) > size else "",
        }

    def read(self, key: str) -> bytes | None:
        path = self.root / key
        return path.read_bytes() if valid_key(key) and path.is_file() else None

    def write(self, header: dict, body: bytes) -> HTTPStatus:
        """One create-only batch: every object checked before any is written."""
        objects = header.get("objects")
        if not isinstance(objects, list) or not objects or header.get("content_hash") != content_hash(body):
            return HTTPStatus.BAD_REQUEST
        items, offset = [], 0
        for entry in objects:
            size = entry.get("size_bytes") if isinstance(entry, dict) else None
            if not valid_key(entry.get("key")) or not isinstance(size, int) or size <= 0:
                return HTTPStatus.BAD_REQUEST
            data = body[offset : offset + size]
            offset += size
            if len(data) != size or entry.get("content_hash") != content_hash(data):
                return HTTPStatus.BAD_REQUEST
            items.append((self.root / entry["key"], data))
        if offset != len(body):
            return HTTPStatus.BAD_REQUEST
        with self.lock:
            if any(path.exists() and path.read_bytes() != data for path, data in items):
                return HTTPStatus.CONFLICT
            for path, data in items:
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(data)
        return HTTPStatus.OK


def handler(storage: Storage) -> type[BaseHTTPRequestHandler]:
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, format: str, *args: object) -> None:
            return

        def answer(self, status: HTTPStatus, body: bytes = b"", kind: str = "application/json") -> None:
            if status != HTTPStatus.OK:
                storage.count("refused")
            self.send_response(status)
            self.send_header("Content-Type", kind)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def authorized(self) -> bool:
            return self.headers.get("Authorization", "") == "Bearer " + storage.key

        def body(self) -> bytes | None:
            length = self.headers.get("Content-Length", "")
            if not length.isdigit() or int(length) > MAX_BODY:
                return None
            return self.rfile.read(int(length))

        def do_GET(self) -> None:
            url = urllib.parse.urlsplit(self.path)
            if not self.authorized():
                return self.answer(HTTPStatus.UNAUTHORIZED)
            if url.path != "/api/storage/v1/content":
                return self.answer(HTTPStatus.NOT_FOUND)
            keys = urllib.parse.parse_qs(url.query).get("key", [])
            data = storage.read(keys[0]) if len(keys) == 1 else None
            if data is None:
                return self.answer(HTTPStatus.NOT_FOUND)
            storage.count("reads")
            return self.answer(HTTPStatus.OK, data, "application/octet-stream")

        def do_POST(self) -> None:
            if not self.authorized():
                return self.answer(HTTPStatus.UNAUTHORIZED)
            body = self.body()
            if body is None:
                return self.answer(HTTPStatus.REQUEST_ENTITY_TOO_LARGE)
            if self.path == "/api/storage/v1/list":
                try:
                    request = json.loads(body)
                    prefix, cursor, size = request["prefix"], request["cursor"], request["page_size"]
                except (ValueError, KeyError, TypeError):
                    return self.answer(HTTPStatus.BAD_REQUEST)
                if (
                    not isinstance(prefix, str)
                    or not isinstance(cursor, str)
                    or not isinstance(size, int)
                    or not 1 <= size <= 1000
                ):
                    return self.answer(HTTPStatus.BAD_REQUEST)
                storage.count("lists")
                return self.answer(HTTPStatus.OK, json.dumps(storage.page(prefix, cursor, size)).encode())
            if self.path == "/api/storage/v1/content":
                try:
                    header = json.loads(self.headers.get("X-Storage-Batch", ""))
                except ValueError:
                    return self.answer(HTTPStatus.BAD_REQUEST)
                status = storage.write(header, body) if isinstance(header, dict) else HTTPStatus.BAD_REQUEST
                if status == HTTPStatus.OK:
                    storage.count("writes")
                return self.answer(status, b"{}")
            return self.answer(HTTPStatus.NOT_FOUND)

    return Handler


# Linux's <netinet/in.h>; Python's socket module does not name it.
IP_FREEBIND = 15


class OneAddressServer(ThreadingHTTPServer):
    """Listens on one address that this machine may get later: the installer creates the node address."""

    daemon_threads = True

    def server_bind(self) -> None:
        self.socket.setsockopt(socket.IPPROTO_IP, IP_FREEBIND, 1)
        super().server_bind()


def serve(
    storage: Storage, port: int, tls: tuple[Path, Path] | None = None, address: str = "127.0.0.1"
) -> ThreadingHTTPServer:
    """Serves from a daemon thread until the server is shut down, on `address` alone: plain HTTP, or HTTPS with `tls`
    (certificate, key). Not on every address: some hosted runners have a program of their own on port 443, and one that
    listens on another address is no hindrance."""
    server = OneAddressServer((address, port), handler(storage))
    if tls:
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.minimum_version = ssl.TLSVersion.TLSv1_2
        context.load_cert_chain(*tls)
        server.socket = context.wrap_socket(server.socket, server_side=True)
    threading.Thread(target=server.serve_forever, args=(0.05,), daemon=True).start()
    return server
