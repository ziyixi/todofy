"""Runtime-test harness: real workerd (D1, Durable Object, alarms, cron, assets)
started with `wrangler dev` against loopback fakes.

A test server is one process running two Workers (docs/gateway-contract.md §7): the
TypeScript gateway (primary: port, cron, assets, `--var`) and todofy-core, whose vars
go into a generated config because `--var` reaches only the primary.

Safe to run in several pytest processes at once (pytest-xdist, or concurrent shards):
each process takes its ports from its own range, persist directories come from
pytest's per-process ``tmp_path_factory``, and the two things every process shares in
the checkout (pywrangler's vendored ``python_modules/`` and the Pyodide disk cache) are
prepared under a file lock. See docs/dev-notes.md §1.
"""

import base64
import contextlib
import fcntl
import functools
import hashlib
import json
import os
import re
import shlex
import shutil
import signal
import socket
import subprocess
import sys
import time
import tomllib
import uuid
from collections.abc import Callable, Collection, Generator, Iterator
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import httpx
import pytest
import ziyixi_proto
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import padding, rsa
from ziyixi_proto.todofy.ui.v1 import mail_event_pb, status_pb
from ziyixi_proto.wire_json import from_wire

from tests.fakes.server import FakeServer, Reply

ROOT = Path(__file__).resolve().parents[2]
WRANGLER = Path(os.environ.get("BAZEL_WRANGLER", ROOT / "node_modules" / ".bin" / "wrangler"))
PROTO_ENSURE = ROOT.parent / "proto" / "tools" / "ensure.mjs"
PYODIDE_CACHE = ROOT / ".wrangler" / "pyodide-cache"
STARTUP_TIMEOUT_S = 120
GATEWAY_CONFIG = "gateway/wrangler.test.toml"
GATEWAY_AUTH_CONFIG = "gateway/wrangler.test-auth.toml"
CORE_CONFIG = ROOT / "wrangler.test.toml"
# Vars only the gateway reads; SHARED_VARS go to both Workers, everything else to the core.
GATEWAY_VARS = re.compile(
    r"TODOFY_HOOKS_HOSTS|ACCESS_\w+|CSRF_SIGNING_KEY|MAIL_WEBHOOK_TOKEN_SHA256\w*|REPORT_BASIC_AUTH_SHA256"
    r"|DEV_\w+|JWKS_REFRESH_COOLDOWN_MS"
)
SHARED_VARS = {"MAINTENANCE_MODE", "BUILD_SHA", "TODOFY_PUBLIC_HOST"}
PUBLIC_HOST = "todofy.localhost"
HOOKS_HOST = "todofy-hooks.localhost"
ORIGIN = f"http://{PUBLIC_HOST}"
OWNER = "owner@example.com"
AUDIENCE = "test-audience"
WEBHOOK_TOKEN = "runtime-test-token"
PREVIOUS_WEBHOOK_TOKEN = "runtime-test-token-previous"
AUTH = {"authorization": f"Bearer {WEBHOOK_TOKEN}", "content-type": "application/json"}
REPORT_USER = "newsletter"
REPORT_PASSWORD = "runtime-report-password"
CSRF_SIGNING_KEY = "3d" * 32


def sha256_hex(data: str | bytes) -> str:
    return hashlib.sha256(data.encode() if isinstance(data, str) else data).hexdigest()


# Each pytest process owns PORTS_PER_PROCESS ports from PORT_BASE up, below the Linux (32768-60999) and
# macOS (49152-65535) ephemeral ranges, where the fakes' and every client's OS-assigned ports live. A port
# taken from the OS with bind(0) and released would race: another process's workerd could take it first.
PORT_BASE = 20000
PORTS_PER_PROCESS = 500
_next_port = [0]


def _port_slot() -> int:
    """This process's range: the pytest-xdist worker number (gw0, gw1, ...), plus
    TODOFY_TEST_PORT_SLOT for separate pytest runs at once (e.g. several shards)."""
    worker = os.environ.get("PYTEST_XDIST_WORKER", "gw0").removeprefix("gw")
    slot = int(worker or 0) + int(os.environ.get("TODOFY_TEST_PORT_SLOT", "0"))
    if not 0 <= slot < (32768 - PORT_BASE) // PORTS_PER_PROCESS:
        raise RuntimeError(f"port slot {slot} is outside {PORT_BASE}-32767")
    return slot


def _free_port() -> int:
    """The next port of this process's range that nothing is bound to (a stopped server's port is
    skipped while it lingers). Only this process hands out ports from its range."""
    base = PORT_BASE + _port_slot() * PORTS_PER_PROCESS
    for _ in range(PORTS_PER_PROCESS):
        port = base + _next_port[0] % PORTS_PER_PROCESS
        _next_port[0] += 1
        with socket.socket() as sock:
            try:
                sock.bind(("127.0.0.1", port))
            except OSError:
                continue
            return port
    raise RuntimeError(f"no free port in {base}-{base + PORTS_PER_PROCESS - 1}")


@contextlib.contextmanager
def _checkout_lock(name: str) -> Iterator[None]:
    """An exclusive lock shared by every pytest process in this checkout."""
    path = ROOT / ".wrangler" / f"{name}.lock"
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a") as handle:
        fcntl.flock(handle, fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(handle, fcntl.LOCK_UN)


def _vendored_proto_is_current() -> bool:
    """Whether ``python_modules/ziyixi_proto`` holds the same files as the ``ziyixi_proto`` uv installed.

    pywrangler re-syncs only when pyproject.toml or pylock.toml change, but the generated package changes
    with proto/ (uv rebuilds the installed copy then: proto/python/pyproject.toml's cache keys), so a
    stale vendored copy would test the Worker against yesterday's IDL.
    """

    def files(root: Path) -> dict[Path, bytes] | None:
        return {path.relative_to(root): path.read_bytes() for path in root.rglob("*.py")} if root.is_dir() else None

    return files(Path(ziyixi_proto.__file__).parent) == files(ROOT / "python_modules" / "ziyixi_proto")


@functools.cache
def _ensure_synced() -> None:
    """`pywrangler sync` once per process, before the first server; `pywrangler dev` would run it
    before every start (and rebuild ``python_modules/`` whenever pyproject.toml or pylock.toml is
    newer), then run this same `wrangler dev`. A no-op once synced, unless the vendored proto package
    is stale (then forced); the lock keeps concurrent processes from rebuilding it under each other's
    servers.

    pywrangler builds ziyixi-proto inside Pyodide, which cannot run the generator, from proto/'s source
    tree, so that tree's generated code is made current first (a no-op in ~0.1 s when it is): uv may have
    installed the package from its wheel cache without touching the tree (proto/README.md)."""
    if os.environ.get("BAZEL_WRANGLER"):
        if not _vendored_proto_is_current() or not (ROOT / "python_modules/workers").is_dir():
            raise RuntimeError("The declared Worker vendor must match the generated host proto package")
        if not _pyodide_cached():
            raise RuntimeError("The fixed Pyodide bundle must be declared before a Bazel runtime test starts")
        return
    with _checkout_lock("pywrangler-sync"):
        subprocess.run(
            ["node", str(PROTO_ENSURE)],
            env=os.environ | {"PROTO_PYTHON": sys.executable},
            capture_output=True,
            text=True,
            check=True,
        )
        force = [] if _vendored_proto_is_current() else ["--force"]
        subprocess.run(
            [sys.executable, "-m", "pywrangler", "sync", *force],
            cwd=ROOT,
            env=os.environ | {"CI": "true", "WRANGLER_SEND_METRICS": "false"},
            capture_output=True,
            text=True,
            check=True,
        )


def _pyodide_cached() -> bool:
    return any(PYODIDE_CACHE.glob("pyodide_*.capnp.bin"))


@contextlib.contextmanager
def _pyodide_download_guard() -> Iterator[None]:
    """Until the Pyodide bundle is in the disk cache, one server at a time starts (and downloads it),
    so concurrent processes never write or read a half-written bundle."""
    if _pyodide_cached():
        yield
        return
    with _checkout_lock("pyodide-cache"):
        yield


def _b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def _ensure_assets() -> None:
    """wrangler needs the assets directory; CI builds web/ first, otherwise use a placeholder
    with one hashed-style asset (the cache-header scenarios need a file under /assets/)."""
    dist = ROOT / "uiassets" / "dist"
    if not (dist / "index.html").exists():
        (dist / "assets").mkdir(parents=True, exist_ok=True)
        (dist / "assets" / "placeholder-0000test.js").write_text("export {};\n")
        (dist / "index.html").write_text("<!doctype html><title>Todofy test placeholder</title>\n")


@functools.cache
def _cached_workerd() -> Path:
    """A workerd launcher with a Pyodide disk cache.

    Without one, every workerd start downloads the ~14 MB Pyodide bundle from
    pyodide-capnp-bin.edgeworker.net (wrangler passes no cache flag), and a
    slow or dropped download stalls or kills the dev server. Miniflare runs the
    binary named by MINIFLARE_WORKERD_PATH. workerd 1.20261207 has only the bundle
    cache flag (it dropped --pyodide-package-disk-cache-dir and refuses it).
    """
    # The same platform binary miniflare would pick.
    workerd = os.environ.get("BAZEL_WORKERD")
    if not workerd:
        workerd = subprocess.run(
            ["node", "-p", "require('workerd').default"], cwd=ROOT, capture_output=True, text=True, check=True
        ).stdout.strip()
    PYODIDE_CACHE.mkdir(parents=True, exist_ok=True)
    cache = shlex.quote(str(PYODIDE_CACHE))
    script = f'#!/bin/sh\nexec {shlex.quote(workerd)} "$@" --pyodide-bundle-disk-cache-dir={cache}\n'
    launcher = PYODIDE_CACHE.parent / "workerd-with-pyodide-cache"
    if not launcher.exists() or launcher.read_text() != script:
        staged = launcher.with_suffix(f".{os.getpid()}")
        staged.write_text(script)
        staged.chmod(0o755)
        staged.replace(launcher)
    return launcher


def _wrangler(*args: str) -> subprocess.CompletedProcess[str]:
    try:
        return subprocess.run(
            [str(WRANGLER), *args],
            cwd=ROOT,
            env=os.environ | {"CI": "true", "WRANGLER_SEND_METRICS": "false"},
            capture_output=True,
            text=True,
            check=True,
        )
    except subprocess.CalledProcessError as error:
        print((error.stdout + error.stderr)[-4000:], file=sys.stderr)
        raise


# wrangler dev answers through its own proxy, which forwards each request to the Worker's workerd over a pooled
# keep-alive connection. Both ends drop an idle connection after exactly 5 s (kj's client idleTimeout and server
# pipelineTimeout), so a request sent about 5 s after the server's last answer can be written into a connection workerd
# is closing. The proxy then resends a GET or HEAD, but answers any other method with a 500 "Error: Network connection
# lost." (workers-sdk #14641, #16348; docs/dev-notes.md). So a test client trusts no connection idle for PROXY_IDLE_S:
# it closes its own (the hop to the proxy has the same 5 s race), and before a request the proxy would not resend it
# sends GET /health, which the proxy resends if needed; the request then reuses the connection that GET left.
PROXY_IDLE_S = 1.0


class _DevProxyTransport(httpx.HTTPTransport):
    """A Worker's client transport (PROXY_IDLE_S). It never sends a request twice."""

    def __init__(self, worker: "Worker") -> None:
        super().__init__(limits=httpx.Limits(keepalive_expiry=PROXY_IDLE_S))
        self._worker = worker

    def handle_request(self, request: httpx.Request) -> httpx.Response:
        if request.method not in ("GET", "HEAD"):
            self._worker.refresh_proxy()
        try:
            return super().handle_request(request)
        finally:
            self._worker.answered_at = time.monotonic()


def wait_until[T](probe: Callable[[], T | None], timeout_s: float, what: str) -> T:
    deadline = time.monotonic() + timeout_s
    while True:
        if (result := probe()) is not None:
            return result
        if time.monotonic() > deadline:
            raise TimeoutError(what)
        time.sleep(0.1)


class Worker:
    """One `wrangler dev` process on its own port and persist directory.

    ``configs`` are passed in order (the first is the primary, which owns the port, the cron
    trigger, the assets and every ``--var``); ``d1_config`` names the config whose D1
    binding the Worker writes. ``stop(kill=True)`` then ``start()`` models an evicted
    isolate: workerd dies mid-call, D1 and the Durable Object's storage survive on disk.
    """

    def __init__(
        self,
        configs: list[str],
        d1_config: str,
        persist_to: Path,
        variables: dict[str, str],
    ) -> None:
        self.configs = configs
        self.d1_config = d1_config
        self.persist_to = persist_to
        self.variables = variables
        self.base_url = ""
        self._process: subprocess.Popen[bytes] | None = None
        self.hooks = self.owner = httpx.Client()  # host-bound clients replace it in start()
        self.answered_at = 0.0  # monotonic time of the server's last answer to this harness; 0: none yet

    def client(self, host: str) -> httpx.Client:
        return httpx.Client(
            base_url=self.base_url, headers={"host": host}, timeout=30, transport=_DevProxyTransport(self)
        )

    def refresh_proxy(self) -> None:
        """Before a request wrangler's proxy would not resend: GET /health if the server idled PROXY_IDLE_S."""
        if time.monotonic() - self.answered_at > PROXY_IDLE_S:
            httpx.get(f"{self.base_url}/health", headers={"host": HOOKS_HOST}, timeout=30)
            self.answered_at = time.monotonic()

    def start(self) -> None:
        _ensure_synced()
        with _pyodide_download_guard():
            self._start()

    def _start(self) -> None:
        port = _free_port()
        # The wrangler `pywrangler dev` would run (`npx wrangler` resolves to it), without pywrangler's
        # per-start `sync` check and `wrangler --version` call: ~1 s less per server.
        command = [str(WRANGLER), "dev"]
        for config in self.configs:
            command += ["--config", config]
        command += [
            "--ip",
            "127.0.0.1",
            "--port",
            str(port),
            # Explicit, from this process's range: wrangler's own pick (9229, else a random port) races
            # with other processes.
            "--inspector-port",
            str(_free_port()),
            "--persist-to",
            str(self.persist_to),
            "--show-interactive-dev-session=false",
        ]
        for name, value in self.variables.items():
            command += ["--var", f"{name}:{value}"]
        log_path = self.persist_to / "dev.log"
        with log_path.open("a") as log:
            self._process = subprocess.Popen(
                command,
                cwd=ROOT,
                stdout=log,
                stderr=subprocess.STDOUT,
                start_new_session=True,
                env=os.environ
                | {
                    "CI": "true",
                    "WRANGLER_SEND_METRICS": "false",
                    "MINIFLARE_WORKERD_PATH": str(_cached_workerd()),
                    # A private dev registry: the gateway's todofy-core binding must never reach
                    # another test server's core (or a missing core must stay missing).
                    "WRANGLER_REGISTRY_PATH": str(self.persist_to / "registry"),
                    # The Local Explorer that Worker.d1 queries through: on by default, stated so it stays on.
                    "X_LOCAL_EXPLORER": "true",
                },
            )
        self.base_url = f"http://127.0.0.1:{port}"
        self.hooks, self.owner = self.client(HOOKS_HOST), self.client(PUBLIC_HOST)
        deadline = time.monotonic() + STARTUP_TIMEOUT_S
        while True:
            if self._process.poll() is not None or time.monotonic() > deadline:
                self.stop(kill=True)
                pytest.fail(f"{self.configs} did not start:\n{log_path.read_text()[-4000:]}")
            try:
                if self.hooks.get("/health").status_code == 200:
                    return
            except httpx.TransportError:
                pass
            time.sleep(0.25)

    def stop(self, kill: bool = False) -> None:
        self.hooks.close()
        self.owner.close()
        if self._process is None:
            return
        try:
            os.killpg(self._process.pid, signal.SIGKILL if kill else signal.SIGTERM)
            self._process.wait(timeout=15)
        except subprocess.TimeoutExpired:
            os.killpg(self._process.pid, signal.SIGKILL)
            self._process.wait(timeout=15)
        except ProcessLookupError:
            pass  # it already exited, e.g. workerd failed to start; keep that failure visible
        except PermissionError:
            # macOS answers EPERM, not ESRCH, for a group whose processes all exited but are not reaped yet.
            if self._process.poll() is None:
                raise
        self._process = None

    def crash_and_restart(self, lose_object_storage: bool = False) -> None:
        """Kill workerd mid-flight; optionally also lose the Durable Object's storage."""
        self.stop(kill=True)
        if lose_object_storage:
            files = [path for path in (self.persist_to / "v3" / "do").rglob("*") if path.is_file()]
            assert files, "no Durable Object storage found to delete"
            for path in files:
                path.unlink()
        self.start()

    def headers_only_status(self, host: str, method: str, path: str, headers: dict[str, str]) -> int:
        """Send a request head without its body and return the response status."""
        port = int(self.base_url.rsplit(":", 1)[1])
        lines = [f"{method} {path} HTTP/1.1", f"Host: {host}", "Connection: close"]
        lines += [f"{name}: {value}" for name, value in headers.items()]
        self.refresh_proxy()
        with socket.create_connection(("127.0.0.1", port), timeout=30) as sock:
            sock.sendall(("\r\n".join(lines) + "\r\n\r\n").encode())
            status = int(sock.recv(64).split(b" ")[1])
        self.answered_at = time.monotonic()
        return status

    def trigger_cron(self, cron: str = "*/10 * * * *") -> httpx.Response:
        return httpx.get(f"{self.base_url}/cdn-cgi/local/scheduled", params={"cron": cron}, timeout=30)

    def d1(self, sql: str) -> list[dict[str, Any]]:
        """The rows of the last statement in ``sql``, run by this server's own D1 (wrangler dev's Local Explorer),
        in turn with the Worker's queries.

        Never through a second process on the same SQLite file (`wrangler d1 execute --local`): local D1 writes
        a session bookmark after every query, a SELECT too, and workerd sets no busy timeout, so whichever process
        wants the write lock while the other holds it fails at once (SQLITE_BUSY, which a Worker's D1 call sees
        as "internal error"). docs/dev-notes.md §3.
        """
        database, _ = _d1_database(self.d1_config)
        self.refresh_proxy()  # a POST wrangler's proxy would not resend (PROXY_IDLE_S)
        # Not self.hooks or self.owner: miniflare answers /cdn-cgi/ requests for their Host headers with 403.
        response = httpx.post(
            f"{self.base_url}/cdn-cgi/local/explorer/api/d1/database/{database['database_id']}/raw",
            json={"sql": sql},
            timeout=30,
        )
        self.answered_at = time.monotonic()
        assert response.status_code == 200, f"D1 query failed: {response.text[-2000:]}"
        [result] = response.json()["result"]
        columns = result["results"]["columns"]
        return [dict(zip(columns, row, strict=True)) for row in result["results"]["rows"]]

    # Mail Hero side.

    def post_event(
        self,
        body: bytes,
        event_id: str | None = None,
        *,
        token: str = WEBHOOK_TOKEN,
        headers: dict[str, str] | None = None,
    ) -> httpx.Response:
        """POST /hooks/mail the way Mail Hero sends it: Bearer, JSON and Idempotency-Key."""
        key = event_id if event_id is not None else json.loads(body)["event_id"]
        sent = {"authorization": f"Bearer {token}", "content-type": "application/json", "idempotency-key": key}
        return self.hooks.post("/hooks/mail", content=body, headers=sent | (headers or {}))

    # Owner side (DEV_AUTH_BYPASS, or an Access JWT in `headers`).

    def event(self, event_id: str) -> dict[str, Any] | None:
        """GetMailEvent (todofy.ui.v1) as ``filled`` wire JSON, or None when there is no such event."""
        response = self.owner.get(f"/api/v1/mailEvents/{event_id}")
        if response.status_code == 404:
            return None
        assert response.status_code == 200, response.text
        return filled(mail_event_pb.MailEvent, response.json())

    def wait_event(
        self,
        event_id: str,
        until: Collection[str] | Callable[[dict[str, Any]], bool],
        timeout_s: float = 30,
    ) -> dict[str, Any]:
        """Poll the event until its state is in ``until`` (or ``until(event)`` holds)."""
        accept = until if callable(until) else (lambda event: event["state"] in until)
        last: list[dict[str, Any] | None] = [None]

        def probe() -> dict[str, Any] | None:
            last[0] = self.event(event_id)
            return last[0] if last[0] is not None and accept(last[0]) else None

        try:
            return wait_until(probe, timeout_s, event_id)
        except TimeoutError as timeout:
            raise pytest.fail.Exception(f"event {event_id} never reached {until}: {last[0]}") from timeout

    def csrf_headers(self) -> dict[str, str]:
        """What a same-origin browser POST carries."""
        return {"origin": ORIGIN, "x-csrf-token": "1"}

    def post_owner(self, path: str, body: dict[str, Any], headers: dict[str, str] | None = None) -> httpx.Response:
        return self.owner.post(path, json=body, headers=self.csrf_headers() | (headers or {}))

    def reconcile(
        self,
        event_id: str,
        action: str,
        *,
        etag: str | None = None,
        task_id: str | None = None,
        request_id: str | None = None,
    ) -> httpx.Response:
        """ReconcileMailEvent with the event's current etag unless one is given."""
        if etag is None:
            etag = (self.event(event_id) or {}).get("etag", "1")
        body: dict[str, Any] = {"action": action, "etag": etag, "request_id": request_id or str(uuid.uuid4())}
        if task_id is not None:
            body["task_id"] = task_id
        return self.post_owner(f"/api/v1/mailEvents/{event_id}:reconcile", body)

    def overview(self) -> dict[str, Any]:
        """GetServiceStatus as ``filled`` wire JSON."""
        response = self.owner.get("/api/v1/serviceStatus")
        assert response.status_code == 200, response.text
        return filled(status_pb.ServiceStatus, response.json())

    # Newsletter side.

    def report(
        self, path: str, params: dict[str, str] | None = None, auth: tuple[str, str] | None = None
    ) -> httpx.Response:
        return self.hooks.get(path, params=params, auth=auth or (REPORT_USER, REPORT_PASSWORD))


def _d1_database(config: str) -> tuple[dict[str, Any], Path]:
    """The DB binding's entry and its resolved migrations directory in a wrangler config (TOML or JSON)."""
    path = Path(config) if Path(config).is_absolute() else ROOT / config
    text = path.read_text()
    parsed = json.loads(text) if path.suffix == ".json" else tomllib.loads(text)
    [database] = [entry for entry in parsed["d1_databases"] if entry["binding"] == "DB"]
    return database, (path.parent / database.get("migrations_dir", "migrations")).resolve()


def _migrated_template(config: str, parent: Path) -> Path:
    """A persist directory holding exactly what `wrangler d1 migrations apply --local` writes into an
    empty one for ``config``, made once per pytest process and database (the binding's entry, its
    migrations directory and every migration file) next to the workers' own directories (``parent``)."""
    database, migrations = _d1_database(config)
    key = hashlib.sha256(json.dumps(database | {"migrations_dir": str(migrations)}, sort_keys=True).encode())
    for sql in sorted(migrations.glob("*.sql")):
        key.update(sql.name.encode() + b"\0" + sql.read_bytes() + b"\0")
    template = parent / f"d1-template-{key.hexdigest()[:16]}"
    if not template.exists():
        staged = template.with_name(f"{template.name}.{os.getpid()}.{uuid.uuid4().hex}")
        _wrangler("d1", "migrations", "apply", "DB", "--local", "--persist-to", str(staged), "--config", config)
        try:
            staged.rename(template)
        except OSError:
            shutil.rmtree(staged)  # another process made it first
    return template


def _run(worker: Worker) -> Iterator[Worker]:
    _ensure_assets()
    # Migrating an empty directory gives the same files every time, so copy them from a template migrated
    # once instead of running wrangler (~1.4 s) per server. A directory that already has state is migrated in
    # place, as before.
    if any((ROOT / "migrations").glob("*.sql")):
        config = worker.d1_config
        if not (worker.persist_to / "v3").exists():
            shutil.copytree(_migrated_template(config, worker.persist_to.parent), worker.persist_to, dirs_exist_ok=True)
        else:
            state = str(worker.persist_to)
            _wrangler("d1", "migrations", "apply", "DB", "--local", "--persist-to", state, "--config", config)
    try:
        worker.start()
        yield worker
    finally:
        worker.stop()


def start_worker(config: str, state: Path, variables: dict[str, str]) -> Iterator[Worker]:
    """A single Worker (the test-only probes); every var goes to it."""
    source = Path(config)
    document = tomllib.loads(source.read_text())
    bridge = attach_model_router(document, state, variables)
    generated = source.with_name("wrangler-model-test.json")
    generated.write_text(json.dumps(document))
    yield from _run(Worker([str(generated), str(bridge)], str(generated), state, variables))


def attach_model_router(document: dict[str, Any], state: Path, variables: dict[str, str]) -> Path:
    """Bind a test-only Worker bridge to the loopback synthetic Router."""
    state.mkdir(parents=True, exist_ok=True)
    script = state / "model-router-bridge.js"
    script.write_text(
        "export default { async fetch(request, env) { "
        "const url = new URL(request.url); "
        "return fetch(new Request(env.TEST_ROUTER_ORIGIN + url.pathname + url.search, request)); "
        "} };\n"
    )
    bridge = state / "model-router-bridge.json"
    bridge.write_text(
        json.dumps(
            {
                "name": "todofy-model-router-test-bridge",
                "main": str(script),
                "compatibility_date": "2026-09-08",
                "vars": {"TEST_ROUTER_ORIGIN": variables.get("MODEL_ROUTER_FAKE_ORIGIN", "http://127.0.0.1:9")},
            }
        )
    )
    document["services"] = [{"binding": "MODEL_ROUTER", "service": "todofy-model-router-test-bridge"}]
    return bridge


def start_gateway(
    state: Path,
    variables: dict[str, str],
    config: str = GATEWAY_CONFIG,
    core: bool = True,
    front: str | None = None,
) -> Generator[Worker]:
    """The gateway (``config``, the primary) with todofy-core in one process; ``core=False`` starts the gateway
    alone, so every Durable Object call fails. ``front`` is a test-only Worker config started as the primary
    before the gateway (it binds the gateway's entrypoints by the gateway config's name); then ``--var`` reaches
    only it, and the gateway runs on its config's own vars.

    Gateway vars stay ``--var``; core vars are written with the core test config into a
    ``wrangler.test-run-<uuid>.json`` at the repo root (a Python config must sit next to
    ``python_modules/``), removed when the Worker stops for good.
    """
    shared = {name: value for name, value in variables.items() if name in SHARED_VARS}
    gateway = {name: value for name, value in variables.items() if GATEWAY_VARS.fullmatch(name)} | shared
    if not core:
        yield from _run(Worker([config], str(CORE_CONFIG), state, gateway))
        return
    core_config = tomllib.loads(CORE_CONFIG.read_text())
    bridge = attach_model_router(core_config, state, variables)
    core_config["vars"] |= {name: value for name, value in variables.items() if name not in gateway} | shared
    generated = ROOT / f"wrangler.test-run-{uuid.uuid4().hex}.json"
    generated.write_text(json.dumps(core_config))
    try:
        configs = [*([front] if front else []), config, generated.name, str(bridge)]
        yield from _run(Worker(configs, generated.name, state, gateway))
    finally:
        generated.unlink(missing_ok=True)


def utc_now() -> str:
    """Mail Hero's timestamp form: ``Date.prototype.toISOString`` (milliseconds, ``Z``)."""
    return datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def mail_event(
    event_id: str | None = None,
    *,
    subject: str = "合成测试邮件",
    text: str | None = None,
    size: int | None = None,
    **message: Any,
) -> tuple[str, bytes]:
    """A valid synthetic mail.received.v1 event. The default body carries the event ID,
    so fake upstream calls can be matched to it; ``size`` pads the exact byte length
    with a field the contract ignores."""
    event_id = event_id or str(uuid.uuid4())
    document = {
        "type": "mail.received.v1",
        "event_id": event_id,
        "received_at": utc_now(),
        "message": {
            "id": str(uuid.uuid4()),
            "from": [{"address": "sender@example.org", "name": "Sender"}],
            "to": [{"address": "owner@example.org", "name": ""}],
            "subject": subject,
            "sent_at": None,
            "rfc_message_id": None,
            "text": f"合成正文 marker {event_id}" if text is None else text,
            "attachments": [],
        }
        | message,
    }
    body = json.dumps(document, ensure_ascii=False, separators=(",", ":")).encode()
    if size is not None:
        padded = document | {"x_padding": ""}
        body = json.dumps(padded, ensure_ascii=False, separators=(",", ":")).encode()
        body = body[:-2] + b"x" * (size - len(body)) + b'"}'
    return event_id, body


def transitions(event: dict[str, Any]) -> list[tuple[str | None, str, str | None, str]]:
    """An event's state changes as (prior state, state, error code, actor), None for what the wire omits."""
    return [(t.get("prior_state"), t["state"], t.get("error_code"), t["actor"]) for t in event.get("transitions", [])]


_UNSET = {"string": None, "enum": None, "timestamp": None, "fieldmask": None, "message": None, "bool": False}


def filled(cls: type, wire: dict[str, Any]) -> dict[str, Any]:
    """An answer of the owner API read strictly as ``cls`` (todofy.ui.v1), with every field the wire profile omits
    when unset written out: None for a string, enum, time, message or optional number, 0, False, [] or {} otherwise.
    A nested message is filled too. Tests then read every field by name, as they did before the wire omitted them.
    """
    from_wire(cls, wire, strict=True)
    out: dict[str, Any] = {}
    for field in sys.modules[cls.__module__].FIELDS[cls]:
        value = wire.get(field.name)
        if field.kind == "map":
            out[field.name] = value or {}
        elif field.repeated:
            items = value or []
            out[field.name] = [filled(field.ref, item) for item in items] if field.kind == "message" else items
        elif value is not None and field.kind == "message":
            out[field.name] = filled(field.ref, value)
        elif value is not None or field.optional:
            out[field.name] = value
        else:
            out[field.name] = _UNSET.get(field.kind, 0)
    return out


class AccessIssuer:
    """Loopback stand-in for <team>.cloudflareaccess.com: serves JWKS and signs tokens."""

    def __init__(self) -> None:
        self.server = FakeServer()
        self.key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        self.jwks = [self._jwk(self.key, "test-key")]
        self.server.default("GET", "/cdn-cgi/access/certs", Reply(200, {"keys": self.jwks}))

    @staticmethod
    def _jwk(key: rsa.RSAPrivateKey, kid: str) -> dict[str, str]:
        numbers = key.public_key().public_numbers()
        return {
            "kty": "RSA",
            "kid": kid,
            "alg": "RS256",
            "use": "sig",
            "n": _b64url(numbers.n.to_bytes((numbers.n.bit_length() + 7) // 8, "big")),
            "e": _b64url(numbers.e.to_bytes(3, "big")),
        }

    def rotate(self, kid: str) -> rsa.RSAPrivateKey:
        """Publish a new current key ahead of the old one, as Access does on rotation; returns it."""
        key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        self.jwks = [self._jwk(key, kid), *self.jwks]
        self.server.default("GET", "/cdn-cgi/access/certs", Reply(200, {"keys": self.jwks}))
        return key

    @property
    def url(self) -> str:
        return self.server.url

    def token(
        self, key: rsa.RSAPrivateKey | None = None, alg: str = "RS256", kid: str = "test-key", **overrides: Any
    ) -> str:
        now = int(time.time())
        claims = {
            "iss": self.url,
            "aud": [AUDIENCE],
            "email": OWNER,
            "sub": "owner-id",
            "iat": now,
            "exp": now + 600,
        } | overrides
        header = _b64url(json.dumps({"alg": alg, "kid": kid, "typ": "JWT"}).encode())
        payload = _b64url(json.dumps({k: v for k, v in claims.items() if v is not None}).encode())
        signing_input = f"{header}.{payload}".encode()
        signature = (key or self.key).sign(signing_input, padding.PKCS1v15(), hashes.SHA256())
        return f"{header}.{payload}.{_b64url(signature)}"


def error_code(response: httpx.Response) -> str:
    """The code of the hooks hosts' error envelope (and of the owner API's routes before todofy.ui.v1)."""
    return response.json()["error"]["code"]


def reason(response: httpx.Response) -> str:
    """The ErrorInfo reason of the owner API's google.rpc.Status body (todofy.ui.v1)."""
    details = response.json()["error"]["details"]
    [info] = [detail for detail in details if detail["@type"] == "type.googleapis.com/google.rpc.ErrorInfo"]
    assert info["domain"] == "todofy.ziyixi.science", info
    return info["reason"]
