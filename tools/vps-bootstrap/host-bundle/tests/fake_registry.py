"""An in-process stand-in for GHCR and its package CDN, for the bundle image's tests and the converge job's."""

import base64
import http.server
import json
import threading
import urllib.parse
from collections.abc import Callable

import bundle_image

NAME = "example-owner/example-repo-platform"
USER, PASSWORD = "example-actor", "synthetic-job-token"
# A request as the handler records it, and an answer: status, headers, body.
Request = dict
Reply = tuple[int, dict[str, str], bytes]


class Server:
    """A ThreadingHTTPServer on 127.0.0.1 with one handler function; records every request."""

    def __init__(self, handle: Callable[[Request], Reply]) -> None:
        self.requests: list[dict] = []
        server = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args: object) -> None:
                pass

            def respond(self) -> None:
                length = int(self.headers.get("Content-Length") or 0)
                body = self.rfile.read(length) if length else b""
                record = {"method": self.command, "path": self.path, "headers": dict(self.headers), "body": body}
                server.requests.append(record)
                status, headers, answer = handle(record)
                self.send_response(status)
                for key, value in headers.items():
                    self.send_header(key, value)
                self.send_header("Content-Length", str(len(answer)))
                self.end_headers()
                if self.command != "HEAD":
                    self.wfile.write(answer)

            do_GET = do_HEAD = do_POST = do_PUT = respond

        self.httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.base = f"http://127.0.0.1:{self.httpd.server_address[1]}"
        threading.Thread(target=self.httpd.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True).start()

    def close(self) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()


class FakeRegistry:
    """Enough of GHCR: a token service, blob HEAD/upload, manifests by tag, and blob reads redirected to a CDN."""

    def __init__(self) -> None:
        self.blobs: dict[str, bytes] = {}
        self.manifests: dict[str, bytes] = {}
        self.failures: dict[tuple[str, str], int] = {}
        self.served: dict[str, bytes] = {}
        self.confirm: str | None = None
        self.cdn = Server(self.cdn_handle)
        self.registry = Server(self.handle)

    def close(self) -> None:
        self.registry.close()
        self.cdn.close()

    def fail(self, method: str, prefix: str, times: int) -> None:
        self.failures[(method, prefix)] = times

    def handle(self, request: Request) -> Reply:
        method, url = request["method"], urllib.parse.urlsplit(request["path"])
        path, query = url.path, dict(urllib.parse.parse_qsl(url.query))
        for (failing, prefix), times in self.failures.items():
            if failing == method and path.startswith(prefix) and times:
                self.failures[(failing, prefix)] = times - 1
                return 503, {}, b""
        if path == "/token":
            return self.token(request, query)
        if request["headers"].get("Authorization", "").split(" ")[0] != "Bearer":
            return 401, {}, b""
        prefix = f"/v2/{NAME}/"
        if not path.startswith(prefix):
            return 404, {}, b""
        rest = path[len(prefix) :]
        if rest == "blobs/uploads/" and method == "POST":
            return 202, {"Location": f"{prefix}blobs/uploads/session-1?state=opaque"}, b""
        if rest.startswith("blobs/uploads/") and method == "PUT":
            digest = query["digest"]
            if bundle_image.sha256(request["body"]) != digest:
                return 400, {}, b""
            self.blobs[digest] = request["body"]
            return 201, {"Docker-Content-Digest": digest}, b""
        if rest.startswith("blobs/"):
            digest = rest[len("blobs/") :]
            if digest not in self.blobs:
                return 404, {}, b""
            return 307, {"Location": f"{self.cdn.base}/blob/{digest}?signature=synthetic"}, b""
        if rest.startswith("manifests/"):
            reference = rest[len("manifests/") :]
            if method == "PUT":
                self.manifests[reference] = request["body"]
                return 201, {"Docker-Content-Digest": self.confirm or bundle_image.sha256(request["body"])}, b""
            if reference not in self.manifests:
                return 404, {}, b""
            body = self.manifests[reference]
            return (
                200,
                {"Content-Type": bundle_image.MANIFEST_TYPE, "Docker-Content-Digest": bundle_image.sha256(body)},
                body,
            )
        return 404, {}, b""

    def token(self, request: Request, query: dict[str, str]) -> Reply:
        actions = query["scope"].rsplit(":", 1)[1]
        authorization = request["headers"].get("Authorization", "")
        if actions == "push,pull":
            expected = "Basic " + base64.b64encode(f"{USER}:{PASSWORD}".encode()).decode()
            if authorization != expected:
                return 401, {}, b""
            return 200, {}, json.dumps({"token": "push-token"}).encode()
        return 200, {}, json.dumps({"token": "anonymous-token"}).encode()

    def cdn_handle(self, request: Request) -> Reply:
        digest = urllib.parse.urlsplit(request["path"]).path.rsplit("/", 1)[1]
        body = self.served.get(digest, self.blobs.get(digest))
        return (404, {}, b"") if body is None else (200, {}, body)
