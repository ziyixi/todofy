"""Signed, whitelisted operations on the VPS applications (platform.ops.v1), beside the release API.

Isolated from release progress: its own bearer, its own two tables in the daemon's SQLite ledger and its
own worker thread. It never reads or changes a release, admission or Kubernetes object. Each operation
calls one fixed internal route of the application with that application's operations credential; the
application decides what to change and answers counts only.
"""

import base64
import binascii
import hashlib
import hmac
import json
import os
import re
import threading
from collections.abc import Callable, Mapping
from datetime import UTC, datetime, timedelta
from enum import Enum
from pathlib import Path
from typing import Any
from urllib.parse import parse_qsl, urlsplit

import httpx
from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from ziyixi_proto.common.errors.v1.errors_pb import CommonReason
from ziyixi_proto.http_routes import decode_json_body, decode_request, match_path
from ziyixi_proto.platform.ops.v1 import ops_command_service_pb as api
from ziyixi_proto.platform.ops.v1.errors_pb import ErrorReason
from ziyixi_proto.rpc_status import RpcError
from ziyixi_proto.wire_json import WireJsonError, format_matches, from_wire, to_wire

from .store import Store

PREFIX = "/api/ops/"
MAX_AHEAD = timedelta(minutes=10)
NONCE_RETENTION = timedelta(days=1)
RECEIPT_RETENTION = timedelta(days=90)
MAX_KEYS = 4
# The only operations and the application route each one calls; RunOperationRequest.op_id allows the same.
OPERATIONS = {
    "newsletter_notion_reconcile": "/internal/ops/notion/reconcile",
    "newsletter_notion_retry": "/internal/ops/notion/retry",
}


def _error(code: str, reason: Enum, message: str) -> RpcError:
    return RpcError(code, reason.name, message, domain="platform.ziyixi.science")


def _time(value: datetime) -> str:
    return value.astimezone(UTC).isoformat(timespec="seconds").replace("+00:00", "Z")


def canonical(request: api.RunOperationRequest) -> bytes:
    """The signed bytes: the request's wire JSON without its signature, sorted keys, no whitespace."""
    value = to_wire(request)
    del value["signature"]
    return json.dumps(
        value,
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
        allow_nan=False,
    ).encode("utf-8")


def public_keys(text: str) -> dict[str, Ed25519PublicKey]:
    """Parse {key_id: unpadded base64url raw Ed25519 public key}; anything else fails startup."""
    try:
        value = decode_json_body(text.encode("utf-8"), max_bytes=4096)
    except (WireJsonError, UnicodeError):
        raise ValueError("invalid_operations_keys") from None
    if not 1 <= len(value) <= MAX_KEYS:
        raise ValueError("invalid_operations_keys")
    keys = {}
    for key_id, encoded in value.items():
        if (
            not format_matches(api.FORMATS["Code"], key_id)
            or not isinstance(encoded, str)
            or not re.fullmatch(r"[A-Za-z0-9_-]{43}", encoded)
        ):
            raise ValueError("invalid_operations_keys")
        raw = base64.urlsafe_b64decode(encoded + "=")
        if base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=") != encoded:
            raise ValueError("invalid_operations_keys")
        keys[key_id] = Ed25519PublicKey.from_public_bytes(raw)
    return keys


class OperationFailed(RuntimeError):
    """A safe outcome code from the application call; never its body."""


class NewsletterOps:
    """httpx client for Newsletter's internal operations routes, with their own credential."""

    ORIGIN = "http://newsletter:8080"
    COUNTERS = (
        "checked",
        "confirmed",
        "absent",
        "retried",
        "conflict",
        "unavailable",
        "remaining",
    )

    def __init__(self, token: str, *, client: httpx.Client | None = None) -> None:
        self.token = token
        # Newsletter answers at the latest 150 s after a call arrives, its wait for its own Notion
        # consumer included (OPS_DEADLINE_SECONDS in newsletter/src/newsletter/notion_sync.py). This
        # timeout stays strictly above that, so the receipt carries Newsletter's counts instead of
        # newsletter_unavailable; change the two together.
        self.http = client or httpx.Client(trust_env=False, follow_redirects=False, timeout=180)

    def close(self) -> None:
        self.http.close()

    def call(self, path: str) -> dict:
        if path not in OPERATIONS.values() or not self.token:
            raise OperationFailed("newsletter_unavailable")
        try:
            with self.http.stream(
                "POST",
                self.ORIGIN + path,
                headers={
                    "Authorization": "Bearer " + self.token,
                    "Accept-Encoding": "identity",
                },
            ) as response:
                raw = bytearray()
                for chunk in response.iter_raw(chunk_size=1024):
                    if len(raw) + len(chunk) > 4096:
                        raise ValueError()
                    raw.extend(chunk)
                status = response.status_code
                json_identity = (
                    response.headers.get("content-type", "").split(";", 1)[0].strip().lower() == "application/json"
                    and response.headers.get("content-encoding", "identity").lower() == "identity"
                )
        except (httpx.HTTPError, OSError, ValueError):
            raise OperationFailed("newsletter_unavailable") from None
        if status == 401:
            raise OperationFailed("newsletter_unauthorized")
        try:
            if not json_identity:
                raise ValueError()
            value = decode_json_body(bytes(raw), max_bytes=4096)
        except ValueError:
            raise OperationFailed("newsletter_unavailable") from None
        if status != 200:
            error = value.get("error") if set(value) == {"error"} else None
            reasons: dict[tuple[int, object], str] = {
                (409, "notion_disabled"): "notion_disabled",
                (503, "deployment_draining"): "newsletter_draining",
            }
            raise OperationFailed(reasons.get((status, error), "newsletter_unavailable"))
        if (
            set(value) != {"version", *self.COUNTERS}
            or type(value["version"]) is not int
            or value["version"] != 1
            or any(type(value[name]) is not int or not 0 <= value[name] <= 100000 for name in self.COUNTERS)
        ):
            raise OperationFailed("newsletter_invalid_answer")
        return {name: value[name] for name in self.COUNTERS}


class Ledger:
    """ops_nonces and ops_receipts in the daemon's existing SQLite ledger, pruned by age on each write."""

    def __init__(self, store: Store, *, clock: Callable[[], datetime] = lambda: datetime.now(UTC)) -> None:
        self.store, self.clock = store, clock
        with store.transaction() as database:
            database.execute("""
                CREATE TABLE IF NOT EXISTS ops_nonces (
                    nonce TEXT PRIMARY KEY,
                    digest TEXT NOT NULL,
                    expires_epoch REAL NOT NULL
                )
            """)
            database.execute("""
                CREATE TABLE IF NOT EXISTS ops_receipts (
                    operation_id TEXT PRIMARY KEY,
                    op_id TEXT NOT NULL,
                    key_id TEXT NOT NULL,
                    state TEXT NOT NULL,
                    code TEXT NOT NULL,
                    counters TEXT NOT NULL,
                    started_at TEXT NOT NULL,
                    started_epoch REAL NOT NULL,
                    finished_at TEXT NOT NULL
                )
            """)

    def recover(self) -> None:
        """A restart never starts an accepted operation again; its outcome stays visible."""
        at = _time(self.clock())
        with self.store.transaction() as database:
            database.execute(
                "UPDATE ops_receipts SET state='refused', code='interrupted', finished_at=? WHERE state='queued'",
                (at,),
            )
            database.execute(
                "UPDATE ops_receipts SET state='failed', code='interrupted', finished_at=? WHERE state='running'",
                (at,),
            )

    def accept(self, nonce: str, op_id: str, key_id: str, digest: str, expires: datetime) -> dict[str, Any]:
        """Spend the nonce and record the operation in one transaction; a same-input retry reads it."""
        now = self.clock()
        with self.store.transaction() as database:
            database.execute(
                "DELETE FROM ops_nonces WHERE expires_epoch < ?",
                ((now - NONCE_RETENTION).timestamp(),),
            )
            database.execute(
                "DELETE FROM ops_receipts WHERE started_epoch < ? AND state IN ('succeeded','failed','refused')",
                ((now - RECEIPT_RETENTION).timestamp(),),
            )
            spent = database.execute("SELECT digest FROM ops_nonces WHERE nonce=?", (nonce,)).fetchone()
            receipt = database.execute("SELECT * FROM ops_receipts WHERE operation_id=?", (nonce,)).fetchone()
            if spent is not None or receipt is not None:
                if spent is None or spent["digest"] != digest or receipt is None:
                    raise _error(
                        "ALREADY_EXISTS",
                        ErrorReason.NONCE_REUSED,
                        "This nonce already belongs to another request.",
                    )
                return dict(receipt)
            database.execute(
                "INSERT INTO ops_nonces VALUES (?,?,?)",
                (nonce, digest, expires.timestamp()),
            )
            busy = database.execute("SELECT 1 FROM ops_receipts WHERE state IN ('queued','running') LIMIT 1").fetchone()
            at = _time(now)
            database.execute(
                "INSERT INTO ops_receipts VALUES (?,?,?,?,?,'{}',?,?,?)",
                (
                    nonce,
                    op_id,
                    key_id,
                    "refused" if busy else "queued",
                    "busy" if busy else "",
                    at,
                    now.timestamp(),
                    at if busy else "",
                ),
            )
            return dict(database.execute("SELECT * FROM ops_receipts WHERE operation_id=?", (nonce,)).fetchone())

    def claim(self) -> dict[str, Any] | None:
        with self.store.transaction() as database:
            row = database.execute(
                "SELECT * FROM ops_receipts WHERE state='queued' ORDER BY started_epoch, rowid LIMIT 1"
            ).fetchone()
            if row is None:
                return None
            database.execute(
                "UPDATE ops_receipts SET state='running' WHERE operation_id=?",
                (row["operation_id"],),
            )
            return {**dict(row), "state": "running"}

    def finish(self, operation_id: str, state: str, code: str, counters: Mapping[str, int]) -> None:
        with self.store.transaction() as database:
            database.execute(
                "UPDATE ops_receipts SET state=?, code=?, counters=?, finished_at=? "
                "WHERE operation_id=? AND state='running'",
                (
                    state,
                    code,
                    json.dumps(counters, separators=(",", ":")),
                    _time(self.clock()),
                    operation_id,
                ),
            )

    def get(self, operation_id: str) -> dict[str, Any]:
        with self.store.transaction() as database:
            row = database.execute("SELECT * FROM ops_receipts WHERE operation_id=?", (operation_id,)).fetchone()
        if row is None:
            raise _error(
                "NOT_FOUND",
                ErrorReason.OPERATION_NOT_FOUND,
                "The operation was not found.",
            )
        return dict(row)


class OpsCommands:
    """Authorize, verify and record operation requests; one worker runs them in order."""

    def __init__(
        self,
        ledger: Ledger,
        keys: Mapping[str, Ed25519PublicKey],
        token: str,
        newsletter: NewsletterOps,
        *,
        clock: Callable[[], datetime] = lambda: datetime.now(UTC),
    ) -> None:
        self.ledger, self.keys, self.token = ledger, keys, token
        self.newsletter, self.clock = newsletter, clock
        self.stop = threading.Event()
        self.wake = threading.Event()
        self.thread: threading.Thread | None = None
        self.worker_error: str | None = None
        # (operation_id, state, code, counters) of an outcome whose receipt is not written yet.
        self.unfinished: tuple[str, str, str, dict[str, int]] | None = None

    @staticmethod
    def handles(target: str) -> bool:
        return urlsplit(target).path.startswith(PREFIX)

    def authorize(self, headers: Mapping[str, str]) -> None:
        value = headers.get("Authorization", "")
        duplicates = hasattr(headers, "getlist") and len(headers.getlist("Authorization")) != 1
        if (
            not self.token
            or duplicates
            or not isinstance(value, str)
            or not hmac.compare_digest(value.encode("utf-8"), ("Bearer " + self.token).encode("utf-8"))
        ):
            raise _error(
                "UNAUTHENTICATED",
                CommonReason.UNAUTHORIZED,
                "Operations machine authentication is required.",
            )

    def handle(
        self, method: str, target: str, headers: Mapping[str, str], read_body: Callable[[], object]
    ) -> tuple[int, dict]:
        self.authorize(headers)
        parsed = urlsplit(target)
        if parsed.fragment or len(parsed.query) > 2048:
            raise _error(
                "INVALID_ARGUMENT",
                CommonReason.BAD_REQUEST,
                "The operations query is invalid.",
            )
        for binding in api.HTTP_BINDINGS:
            if binding.method != method or match_path(binding, parsed.path) is None:
                continue
            body = read_body() if binding.method == "POST" else None
            try:
                request = decode_request(
                    binding,
                    parsed.path,
                    parse_qsl(
                        parsed.query,
                        keep_blank_values=True,
                        errors="strict",
                        max_num_fields=8,
                    ),
                    body,
                )
            except (WireJsonError, ValueError):
                raise _error(
                    "INVALID_ARGUMENT",
                    CommonReason.BAD_REQUEST,
                    "The operations request is invalid.",
                ) from None
            if binding.rpc == "RunOperation" and to_wire(request) != body:
                # The signature covers the decoded request's canonical form, so a body the codec would rewrite
                # (a timestamp with a zero fraction, for example) is refused here, not as a bad signature.
                raise _error(
                    "INVALID_ARGUMENT",
                    CommonReason.BAD_REQUEST,
                    "The operations request is not in canonical wire form.",
                )
            operation = {"RunOperation": self.run, "GetOperation": self.get}[binding.rpc]
            return 200, to_wire(operation(request))
        raise _error(
            "NOT_FOUND",
            CommonReason.NOT_FOUND,
            "The requested operations resource was not found.",
        )

    def run(self, request: api.RunOperationRequest) -> api.Operation:
        payload = canonical(request)
        key = self.keys.get(request.key_id)
        try:
            signature = base64.urlsafe_b64decode(request.signature + "==")
            if key is None or base64.urlsafe_b64encode(signature).decode("ascii").rstrip("=") != request.signature:
                raise InvalidSignature()
            key.verify(signature, payload)
        except (InvalidSignature, binascii.Error, ValueError):
            raise _error(
                "UNAUTHENTICATED",
                ErrorReason.SIGNATURE_INVALID,
                "The operation signature is invalid.",
            ) from None
        now, expires = self.clock(), datetime.fromisoformat(request.expires_at)
        if not now < expires <= now + MAX_AHEAD:
            raise _error(
                "UNAUTHENTICATED",
                ErrorReason.REQUEST_EXPIRED,
                "The operation request has expired or is too far ahead.",
            )
        if request.params.target is not None:
            raise _error(
                "INVALID_ARGUMENT",
                CommonReason.BAD_REQUEST,
                "This operation takes no target.",
            )
        row = self.ledger.accept(
            request.nonce,
            request.op_id,
            request.key_id,
            hashlib.sha256(payload).hexdigest(),
            expires,
        )
        self.wake.set()
        return self.operation(row)

    def get(self, request: api.GetOperationRequest) -> api.Operation:
        return self.operation(self.ledger.get(request.name.split("/", 1)[1]))

    @staticmethod
    def operation(row: Mapping[str, Any]) -> api.Operation:
        result = api.Operation(
            name="operations/" + row["operation_id"],
            operation_id=row["operation_id"],
            op_id=row["op_id"],
            state=row["state"],
            code=row["code"] or None,
            started_at=row["started_at"],
            finished_at=row["finished_at"] or None,
            counters=json.loads(row["counters"]),
        )
        return from_wire(api.Operation, to_wire(result), strict=True).message

    def step(self) -> bool:
        if self.stop.is_set():
            return False
        if self.unfinished is None:
            row = self.ledger.claim()
            if row is None:
                return False
            self.unfinished = (row["operation_id"], *self.outcome(row["op_id"]))
        # A receipt that could not be written is written before another operation is claimed; the application
        # is not called again for it.
        self.ledger.finish(*self.unfinished)
        self.unfinished = None
        return True

    def outcome(self, op_id: str) -> tuple[str, str, dict[str, int]]:
        """(state, code, counters) of one application call."""
        try:
            counters = self.newsletter.call(OPERATIONS[op_id])
        except OperationFailed as failure:
            return "failed", str(failure), {}
        except Exception:  # noqa: BLE001 — record a safe code; never log provider exceptions.
            return "failed", "internal", {}
        if counters.get("unavailable", 0) > 0:
            return "failed", "notion_unavailable", counters
        return "succeeded", "", counters

    def start(self) -> None:
        if self.thread is not None:
            raise RuntimeError("already_started")
        self.ledger.recover()
        self.thread = threading.Thread(target=self._run, name="ops-commands", daemon=True)
        self.thread.start()

    def close(self) -> None:
        self.stop.set()
        self.wake.set()
        if self.thread is not None:
            self.thread.join(timeout=30)
        self.newsletter.close()

    def _run(self) -> None:
        while not self.stop.is_set():
            try:
                progressed = self.step()
                self.worker_error = None
                if progressed:
                    continue
            except Exception:  # noqa: BLE001 — a failed ledger read is retried; no raw tracebacks.
                self.worker_error = CommonReason.INTERNAL.name
            self.wake.wait(2)
            self.wake.clear()


def create_ops(environ: Mapping[str, str] = os.environ) -> OpsCommands | None:
    """Enabled only when PLATFORM_OPS_TOKEN is set; then every operations setting must be valid."""
    token = environ.get("PLATFORM_OPS_TOKEN", "")
    if not token:
        return None
    newsletter_token = environ.get("NEWSLETTER_OPS_TOKEN", "")
    others = {
        environ.get(name, "")
        for name in (
            "PLATFORM_DEPLOY_TOKEN",
            "NEWSLETTER_SEND_TOKEN",
            "NEWSLETTER_MONITOR_TOKEN",
        )
    } - {""}
    if (
        any(
            not 24 <= len(value) <= 512 or any(character.isspace() for character in value)
            for value in (token, newsletter_token)
        )
        or token == newsletter_token
        or {token, newsletter_token} & others
    ):
        raise ValueError("invalid_operations_credentials")
    keys = public_keys(environ.get("PLATFORM_OPS_PUBLIC_KEYS", ""))
    state_dir = Path(environ.get("PLATFORM_STATE_DIR", "/var/lib/personal-cloud"))
    if not state_dir.is_absolute():
        raise ValueError("invalid_state_directory")
    ops = OpsCommands(
        Ledger(Store(state_dir / "releases.sqlite3")),
        keys,
        token,
        NewsletterOps(newsletter_token),
    )
    ops.start()
    return ops
