"""In-process loopback HTTP fake for upstream APIs (Gemini, Access JWKS).

Tests queue replies per (method, path), read back what the Worker sent, and can
make a reply hang until the client gives up, which is how outbound timeouts are
proven to really close the connection. Subclasses add routes that behave like the
real upstream; a queued reply always wins over a route.
"""

import email.utils
import json
import re
import select
import threading
import time
from collections import defaultdict, deque
from collections.abc import Callable
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any
from urllib.parse import parse_qs, urlsplit

MAX_HANG_S = 120


@dataclass(frozen=True)
class Reply:
    """``cut`` sends the headers and only the first half of the body, then closes the connection: a response lost
    mid-body."""

    status: int = 200
    body: bytes | str | dict | list = b""
    headers: dict[str, str] = field(default_factory=dict)
    hang: bool = False
    cut: bool = False

    def encoded(self) -> tuple[bytes, dict[str, str]]:
        headers = dict(self.headers)
        body = self.body
        if isinstance(body, dict | list):
            body = json.dumps(body, ensure_ascii=False).encode()
            headers.setdefault("content-type", "application/json")
        elif isinstance(body, str):
            body = body.encode()
        return body, headers


def retry_after_seconds(seconds: int) -> dict[str, str]:
    return {"retry-after": str(seconds)}


def retry_after_http_date(seconds: float) -> dict[str, str]:
    """The HTTP-date form, ``seconds`` from now (whole seconds, so round up in asserts)."""
    return {"retry-after": email.utils.formatdate(time.time() + seconds, usegmt=True)}


@dataclass(frozen=True)
class Recorded:
    method: str
    path: str
    query: dict[str, list[str]]
    headers: dict[str, str]
    body: bytes
    at: float = 0.0

    def json(self) -> Any:
        return json.loads(self.body)

    def param(self, name: str) -> str | None:
        values = self.query.get(name)
        return values[0] if values else None


Route = Callable[[Recorded, re.Match[str]], Reply]


class FakeServer:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._queues: dict[tuple[str, str], deque[Reply]] = defaultdict(deque)
        self._defaults: dict[tuple[str, str], Reply] = {}
        self._routes: list[tuple[str, re.Pattern[str], Route]] = []
        self._stop = threading.Event()
        self.requests: list[Recorded] = []
        self.disconnects: list[str] = []
        self._httpd = ThreadingHTTPServer(("127.0.0.1", 0), self._handler_class())
        self._httpd.daemon_threads = True
        self._thread = threading.Thread(target=self._httpd.serve_forever, args=(0.05,), daemon=True)
        self._thread.start()

    @property
    def url(self) -> str:
        host, port = self._httpd.server_address[:2]
        if not isinstance(host, str):
            raise TypeError("the fake listens on a numeric IPv4 address")
        return f"http://{host}:{port}"

    def queue(self, method: str, path: str, reply: Reply) -> None:
        """Replies for the same method and path are served first in, first out."""
        with self._lock:
            self._queues[method, path].append(reply)

    def default(self, method: str, path: str, reply: Reply) -> None:
        """Served whenever the queue for method and path is empty and no route matches."""
        with self._lock:
            self._defaults[method, path] = reply

    def route(self, method: str, pattern: str, handler: Route) -> None:
        """Upstream behaviour for paths fully matching ``pattern``."""
        self._routes.append((method, re.compile(pattern), handler))

    def reset(self) -> None:
        with self._lock:
            self._queues.clear()
            self._defaults.clear()
            self.requests.clear()
            self.disconnects.clear()

    def received(self, method: str | None = None, path: str | None = None) -> list[Recorded]:
        with self._lock:
            return [
                r for r in self.requests if (method is None or r.method == method) and (path is None or r.path == path)
            ]

    def wait_for(self, condition: Callable[[], Any], timeout_s: float = 10) -> Any:
        deadline = time.monotonic() + timeout_s
        while time.monotonic() < deadline:
            if result := condition():
                return result
            time.sleep(0.05)
        raise TimeoutError("fake server condition not met in time")

    def close(self) -> None:
        self._stop.set()
        self._httpd.shutdown()
        self._httpd.server_close()

    def queue_keys(self, request: Recorded) -> list[tuple[str, str]]:
        """Queues consulted for a request, most specific first."""
        return [(request.method, request.path)]

    def _next_reply(self, request: Recorded) -> Reply:
        with self._lock:
            queued = next((self._queues[key].popleft() for key in self.queue_keys(request) if self._queues[key]), None)
            fallback = self._defaults.get((request.method, request.path), Reply(404, {"error": "no reply queued"}))
        if queued is not None:
            return queued
        if route := self._match(request):
            handler, match = route
            return handler(request, match)
        return fallback

    def _match(self, request: Recorded) -> tuple[Route, re.Match[str]] | None:
        for method, pattern, handler in self._routes:
            if method == request.method and (match := pattern.fullmatch(request.path)):
                return handler, match
        return None

    def _record(self, request: Recorded) -> None:
        with self._lock:
            self.requests.append(request)

    def _record_disconnect(self, path: str) -> None:
        with self._lock:
            self.disconnects.append(path)

    def _handler_class(self) -> type[BaseHTTPRequestHandler]:
        fake = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def _read_body(self) -> bytes:
                if "chunked" in (self.headers.get("transfer-encoding") or "").lower():
                    chunks = []
                    while size := int(self.rfile.readline().split(b";")[0], 16):
                        chunks.append(self.rfile.read(size))
                        self.rfile.readline()
                    self.rfile.readline()
                    return b"".join(chunks)
                length = int(self.headers.get("content-length") or 0)
                return self.rfile.read(length) if length else b""

            def _serve(self) -> None:
                url = urlsplit(self.path)
                body = self._read_body()
                request = Recorded(
                    self.command,
                    url.path,
                    parse_qs(url.query),
                    {k.lower(): v for k, v in self.headers.items()},
                    body,
                    time.time(),
                )
                fake._record(request)
                reply = fake._next_reply(request)
                if reply.hang:
                    self._hang(url.path)
                    return
                self._send(reply)

            def _send(self, reply: Reply) -> None:
                payload, headers = reply.encoded()
                self.send_response(reply.status)
                for name, value in headers.items():
                    self.send_header(name, value)
                self.send_header("content-length", str(len(payload)))
                self.end_headers()
                if reply.cut:
                    self.close_connection = True
                    payload = payload[: len(payload) // 2]
                self.wfile.write(payload)

            def _hang(self, path: str) -> None:
                self.close_connection = True
                deadline = time.monotonic() + MAX_HANG_S
                while not fake._stop.is_set() and time.monotonic() < deadline:
                    readable, _, _ = select.select([self.connection], [], [], 0.05)
                    if readable and not self.connection.recv(1):
                        fake._record_disconnect(path)
                        return

            do_GET = do_POST = do_PUT = do_PATCH = do_DELETE = _serve

            def log_message(self, format: str, *args: Any) -> None:
                pass

        return Handler
