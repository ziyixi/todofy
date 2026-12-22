"""A read-only OCI registry for the clean-host drill: Bazel's image layouts, served by digest on 127.0.0.1.

K3s's containerd reaches it as a mirror of the images' registry (registries.yaml), so the bundle keeps its real
`<repository>@sha256:<digest>` references and nothing is pushed anywhere. Only the distribution API's reads a pull
makes: GET or HEAD of /v2/, of a listed repository's manifest by digest, and of its blobs.

Standard library only: the drill's root process serves it with the host's own Python.
"""

import json
import re
import shutil
import threading
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

DIGEST = re.compile(r"sha256:[0-9a-f]{64}")
ROUTE = re.compile(r"/v2/(?P<name>[a-z0-9._/-]+)/(?P<kind>manifests|blobs)/(?P<reference>[^/?]+)")
OCI_MANIFEST = "application/vnd.oci.image.manifest.v1+json"


def layout_digest(layout: Path) -> str:
    """The digest of an OCI layout's one manifest (its index.json entry)."""
    manifests = json.loads((layout / "index.json").read_text()).get("manifests", [])
    if len(manifests) != 1 or DIGEST.fullmatch(str(manifests[0].get("digest", ""))) is None:
        raise ValueError("layout_index_invalid")
    return manifests[0]["digest"]


class Layouts:
    """Each repository's layouts (one may keep the images of two services); a blob is served only from those of its own
    repository."""

    def __init__(self, layouts: dict[str, list[Path]]) -> None:
        self.layouts = layouts

    def blob(self, name: str, digest: str) -> Path | None:
        if DIGEST.fullmatch(digest) is None:
            return None
        held = Path("blobs") / "sha256" / digest.removeprefix("sha256:")
        return next((layout / held for layout in self.layouts.get(name, []) if (layout / held).is_file()), None)


def media_type(path: Path) -> str:
    try:
        value = json.loads(path.read_bytes()).get("mediaType")
    except (ValueError, AttributeError):
        return OCI_MANIFEST
    return value if isinstance(value, str) else OCI_MANIFEST


def handler(layouts: Layouts, pulls: dict[str, int]) -> type[BaseHTTPRequestHandler]:
    lock = threading.Lock()

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, format: str, *args: object) -> None:
            return

        def headers_for(self, status: HTTPStatus, length: int, kind: str, digest: str = "") -> None:
            self.send_response(status)
            self.send_header("Docker-Distribution-API-Version", "registry/2.0")
            self.send_header("Content-Type", kind)
            self.send_header("Content-Length", str(length))
            if digest:
                self.send_header("Docker-Content-Digest", digest)
            self.end_headers()

        def serve(self, body: bool) -> None:
            path = self.path.split("?", 1)[0]
            if path in ("/v2", "/v2/"):
                self.headers_for(HTTPStatus.OK, 2, "application/json")
                if body:
                    self.wfile.write(b"{}")
                return
            match = ROUTE.fullmatch(path)
            blob = layouts.blob(match["name"], match["reference"]) if match else None
            if match is None or not blob:
                missing = b'{"errors":[{"code":"NAME_UNKNOWN"}]}'
                self.headers_for(HTTPStatus.NOT_FOUND, len(missing), "application/json")
                if body:
                    self.wfile.write(missing)
                return
            kind = media_type(blob) if match["kind"] == "manifests" else "application/octet-stream"
            self.headers_for(HTTPStatus.OK, blob.stat().st_size, kind, match["reference"])
            if body:
                with blob.open("rb") as source:
                    shutil.copyfileobj(source, self.wfile, 1 << 20)
                if match["kind"] == "manifests":
                    with lock:
                        pulls[match["name"]] = pulls.get(match["name"], 0) + 1

        def do_GET(self) -> None:
            self.serve(True)

        def do_HEAD(self) -> None:
            self.serve(False)

    return Handler


def serve(layouts: Layouts, port: int, pulls: dict[str, int]) -> ThreadingHTTPServer:
    """Serves on 127.0.0.1:`port` from a daemon thread; `pulls` counts manifest reads per repository."""
    server = ThreadingHTTPServer(("127.0.0.1", port), handler(layouts, pulls))
    server.daemon_threads = True
    threading.Thread(target=server.serve_forever, args=(0.05,), daemon=True).start()
    return server
