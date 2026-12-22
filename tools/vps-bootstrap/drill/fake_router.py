"""Model Router's catalog route for the clean-host drill: the one call Newsletter makes before it starts.

Newsletter's startup preflight (newsletter/src/newsletter/preflight.py) lists the Router's models and refuses to start
unless the models its content configuration names are configured text models; nothing bypasses it. The drill answers
that one route, GET /api/model/v1/models (modelrouter.inference.v1.ModelService.ListModels), with the bearer token of
the synthetic settings, over HTTPS (the settings accept only an https:// Router), and nothing else: no inference.

Its certificate comes from a CA made for the run (`certificates`, the host's openssl); Newsletter's pod trusts only
that CA's file through SSL_CERT_FILE (clean_host.py patches it in). Standard library only, as fake_storage.py. It
never logs a token or a body.
"""

import json
import ssl
import subprocess
import threading
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

PATH = "/api/model/v1/models"
OPENSSL_CONFIG = """[req]
distinguished_name = name
prompt = no
[name]
CN = Clean host drill
[ca]
basicConstraints = critical,CA:TRUE
keyUsage = critical,keyCertSign,cRLSign
subjectKeyIdentifier = hash
[server]
basicConstraints = critical,CA:FALSE
keyUsage = critical,digitalSignature
extendedKeyUsage = serverAuth
subjectAltName = IP:{address}
subjectKeyIdentifier = hash
authorityKeyIdentifier = keyid:always
"""


def certificates(directory: Path, address: str) -> dict[str, Path]:
    """A CA for this run and a server certificate for `address` signed by it (P-256, two days).

    Answers {"ca", "certificate", "key"}; only "ca" is meant to leave the directory.
    """
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    config = directory / "openssl.cnf"
    config.write_text(OPENSSL_CONFIG.format(address=address))
    paths = {name: directory / name for name in ("ca.pem", "ca.key", "server.csr", "server.pem", "server.key")}
    # A named curve and SHA-256 signatures throughout: the Mac's LibreSSL would otherwise write explicit curve
    # parameters and sign the server certificate with SHA-1, both of which Python's ssl refuses.
    new_key = [
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:prime256v1",
        "-pkeyopt",
        "ec_param_enc:named_curve",
        "-nodes",
        "-sha256",
    ]
    for argv in (
        [
            "req",
            "-x509",
            "-config",
            config,
            *new_key,
            "-keyout",
            paths["ca.key"],
            "-out",
            paths["ca.pem"],
            "-days",
            "2",
            "-extensions",
            "ca",
            "-subj",
            "/CN=Clean host drill CA",
        ],
        [
            "req",
            "-new",
            "-config",
            config,
            *new_key,
            "-keyout",
            paths["server.key"],
            "-out",
            paths["server.csr"],
            "-subj",
            "/CN=Clean host drill Router",
        ],
        [
            "x509",
            "-req",
            "-sha256",
            "-in",
            paths["server.csr"],
            "-CA",
            paths["ca.pem"],
            "-CAkey",
            paths["ca.key"],
            "-set_serial",
            "2",
            "-days",
            "2",
            "-extfile",
            config,
            "-extensions",
            "server",
            "-out",
            paths["server.pem"],
        ],
    ):
        subprocess.run(["openssl", *map(str, argv)], capture_output=True, timeout=60, check=True)
    for path in (paths["ca.key"], paths["server.key"]):
        path.chmod(0o600)
    return {"ca": paths["ca.pem"], "certificate": paths["server.pem"], "key": paths["server.key"]}


def catalog(models: list[str]) -> bytes:
    """ListModelsResponse in the wire JSON profile (proto field names): each model a configured text model."""
    return json.dumps(
        {
            "models": [
                {"id": model, "display_name": model, "provider": "anthropic", "kind": "text", "configured": True}
                for model in models
            ]
        },
        separators=(",", ":"),
    ).encode()


class Router:
    """The answer and its bearer token, with request counts."""

    def __init__(self, token: str, models: list[str]) -> None:
        self.token = token
        self.body = catalog(models)
        self.lock = threading.Lock()
        self.counts = {"lists": 0, "refused": 0}

    def count(self, name: str) -> None:
        with self.lock:
            self.counts[name] += 1


def handler(router: Router) -> type[BaseHTTPRequestHandler]:
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, format: str, *args: object) -> None:
            return

        def answer(self, status: HTTPStatus, body: bytes) -> None:
            router.count("lists" if status == HTTPStatus.OK else "refused")
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def refuse(self, status: HTTPStatus, code: str) -> None:
            self.answer(status, json.dumps({"error": {"code": status.value, "status": code}}).encode())

        def do_GET(self) -> None:
            if self.headers.get("Authorization", "") != "Bearer " + router.token:
                return self.refuse(HTTPStatus.UNAUTHORIZED, "UNAUTHENTICATED")
            if self.path != PATH:
                return self.refuse(HTTPStatus.NOT_FOUND, "NOT_FOUND")
            return self.answer(HTTPStatus.OK, router.body)

        def do_POST(self) -> None:
            return self.refuse(HTTPStatus.NOT_FOUND, "NOT_FOUND")

    return Handler


def serve(router: Router, host: str, port: int, certificate: Path, key: Path) -> ThreadingHTTPServer:
    """Serves HTTPS on `host`:`port` from a daemon thread until the server is shut down."""
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.minimum_version = ssl.TLSVersion.TLSv1_2
    context.load_cert_chain(certificate, key)
    server = ThreadingHTTPServer((host, port), handler(router))
    server.daemon_threads = True
    server.socket = context.wrap_socket(server.socket, server_side=True)
    threading.Thread(target=server.serve_forever, args=(0.05,), daemon=True).start()
    return server
