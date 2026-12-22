"""Standard-library helpers for the VPS's batch jobs (CronJobs, one-shot Jobs and their tools).

- Fixed failure codes: `FAILURE_CODES` (code → one line of meaning) holds jobkit's own; a job declares its own with
  `declare_codes` when its module loads, and `JobError` refuses any code nobody declared. A code is safe to log.
- One JSON line per event (`emit`), and `run`, which wraps a job's main: `started`, then `done` with its counts or
  `failed` with a code, each with the job's name and `duration_ms`. SIGTERM (Kubernetes at activeDeadlineSeconds) is
  the code `deadline`; any unexpected exception is `internal` (never its text, which could hold a value).
- `secret`: a credential from an environment variable or the file `<NAME>_FILE` names, never from the command line.
- `request`: HTTP with a User-Agent (Cloudflare answers Python's default agent with error 1010 before a Worker sees
  the request), a timeout on every attempt, a bounded body, and a bounded number of repeats of a retryable answer.
- `StorageObjects`: one Storage namespace through its machine routes (contracts/storage-objects-v1): create-only
  batches, list pages and bounded reads.

One module, on purpose: a job that runs from a ConfigMap mounts this file next to its own script and runs on its
image's Python, so it imports only the standard library and keeps to Python 3.10 syntax. Nothing here logs a key, a
URL, a header, a body or a provider answer: failures are codes.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import http.client
import json
import os
import re
import signal
import time
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

USER_AGENT = "personal-cloud-job/1"
CODE = re.compile(r"[a-z][a-z0-9_]{0,63}")
JOB = re.compile(r"[a-z][a-z0-9-]{0,62}")

FAILURE_CODES: dict[str, str] = {}


def declare_codes(codes: Mapping[str, str]) -> Mapping[str, str]:
    """Adds a job's failure codes (code → one line of meaning) to FAILURE_CODES; the same code means one thing."""
    for code, meaning in codes.items():
        if CODE.fullmatch(code) is None or not meaning:
            raise ValueError("a failure code is lowercase snake case with a meaning")
        if FAILURE_CODES.get(code, meaning) != meaning:
            raise ValueError("failure code declared twice with different meanings: " + code)
        FAILURE_CODES[code] = meaning
    return codes


declare_codes(
    {
        "internal": "an unexpected failure (its text is never logged)",
        "deadline": "the job was stopped (SIGTERM) before it finished",
        "secret_missing": "a credential is neither in its variable nor in the file <NAME>_FILE names",
        "report_key_invalid": "the Fleet report key is not 64 hex digits",
        "storage_origin_invalid": "Storage's origin is not https (or the loopback)",
        "object_empty": "an empty object cannot go in a batch",
        "object_too_large": "an object is larger than the job reads",
        "batch_header_too_large": "a batch's X-Storage-Batch header is over 8,192 bytes",
        "upload_refused": "Storage refused a batch, or kept answering it as retryable",
        "upload_unreachable": "Storage did not answer a batch",
        "list_refused": "Storage refused a list page",
        "list_invalid": "a list page is not the documented shape",
        "list_too_long": "a listing has more pages than the job reads",
        "read_refused": "Storage refused a read",
        "storage_unreachable": "Storage did not answer a list page or a read",
    }
)


class JobError(Exception):
    """A failure with a declared code (FAILURE_CODES), safe to log."""

    def __init__(self, code: str) -> None:
        if code not in FAILURE_CODES:
            raise ValueError("undeclared failure code: " + code)
        super().__init__(code)
        self.code = code


Value = str | int | float | bool | None


def emit(event: str, **fields: Value) -> None:
    """One JSON line on stdout, `{"event": event, ...fields}`: plain values only (counts, names, codes)."""
    for name, value in fields.items():
        if value is not None and not isinstance(value, (str, int, float, bool)):
            raise TypeError("event field is not a plain value: " + name)
    print(json.dumps({"event": event, **fields}, separators=(",", ":")), flush=True)


def _deadline(_signum: int, _frame: object) -> None:
    raise JobError("deadline")


def run(
    main: Callable[[], Mapping[str, Value] | None],
    *,
    job: str,
    clock: Callable[[], float] = time.monotonic,
) -> int:
    """Runs a job's main and returns the exit status: 0 with `done` and its counts, 1 with `failed` and a code."""
    if JOB.fullmatch(job) is None:
        raise ValueError("a job name is lowercase with dashes")
    started = clock()
    emit("started", job=job)
    previous = signal.signal(signal.SIGTERM, _deadline)

    def took() -> int:
        return max(0, round((clock() - started) * 1000))

    try:
        counts = main() or {}
    except JobError as error:
        emit("failed", job=job, code=error.code, duration_ms=took())
        return 1
    except Exception:  # noqa: BLE001 — an unexpected failure is a code, never its text (it could hold a value).
        emit("failed", job=job, code="internal", duration_ms=took())
        return 1
    finally:
        signal.signal(signal.SIGTERM, previous)
    emit("done", job=job, duration_ms=took(), **counts)
    return 0


def secret(name: str, environ: Mapping[str, str] | None = None) -> str:
    """A credential from the variable `name`, or from the file the variable `<name>_FILE` names (a mounted Secret)."""
    environ = os.environ if environ is None else environ
    value = environ.get(name, "")
    if not value and environ.get(name + "_FILE"):
        try:
            value = Path(environ[name + "_FILE"]).read_text(encoding="utf-8").strip()
        except OSError:
            value = ""
    if not value:
        raise JobError("secret_missing")
    return value


@dataclass(frozen=True)
class Response:
    """An answer: its status (0 when none came whole: a network failure or a timeout), headers (lowercase names) and
    body (at most the requested limit plus one byte, so a caller can tell an oversized body)."""

    status: int
    headers: Mapping[str, str] = field(default_factory=dict)
    body: bytes = b""


Send = Callable[..., Response]
RETRYABLE = frozenset({0, 429, 500, 502, 503, 504})


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """A redirect is the answer: a request carrying a key never follows one to another place."""

    def redirect_request(self, *_args: object, **_kwargs: object) -> None:
        return None


OPENER = urllib.request.build_opener(_NoRedirect())


def send(request: urllib.request.Request, *, timeout: float, limit: int) -> Response:
    """One attempt through urllib, never following a redirect: the status, headers and at most `limit` + 1 bytes of
    the body. A body the connection cut short is no answer (status 0): urllib raises only for a chunked one, and for
    any other leaves the bytes still missing in `length`."""
    try:
        try:
            answer = OPENER.open(request, timeout=timeout)
        except urllib.error.HTTPError as error:
            answer, limit = error, min(limit, 1 << 16)
        with answer:
            headers = {name.lower(): value for name, value in answer.headers.items()}
            body = answer.read(limit + 1)
            if len(body) <= limit and answer.length:
                return Response(0)
            return Response(answer.status, headers, body)
    except (OSError, TimeoutError, ValueError, http.client.HTTPException):
        return Response(0)


def retry_delay(answer: Response, attempt: int, max_delay: float) -> float:
    """Retry-After's seconds when given, else 4, 8, 16 … seconds; never more than `max_delay`."""
    after = answer.headers.get("retry-after", "")
    return float(min(int(after) if after.isdigit() else 2 ** (attempt + 2), max_delay))


def request(
    url: str,
    *,
    method: str = "GET",
    headers: Mapping[str, str] | None = None,
    data: bytes | None = None,
    timeout: float = 60.0,
    limit: int = 1 << 20,
    attempts: int = 4,
    retryable: frozenset[int] = RETRYABLE,
    max_delay: float = 60.0,
    sleep: Callable[[float], None] = time.sleep,
    transport: Send = send,
) -> Response:
    """Sends a request, repeating a retryable answer (none, 429, 500, 502, 503, 504) up to `attempts` times in all,
    after Retry-After or a doubling pause; returns the last answer, whatever its status."""
    merged = {"User-Agent": USER_AGENT, **(headers or {})}
    for attempt in range(attempts):
        answer = transport(
            urllib.request.Request(url, data=data, method=method, headers=merged),
            timeout=timeout,
            limit=limit,
        )
        if answer.status not in retryable or attempt == attempts - 1:
            return answer
        sleep(retry_delay(answer, attempt, max_delay))
    raise ValueError("attempts must be at least 1")


BLOCK = 4 << 20


def storage_key(report_key: str, info: str) -> str:
    """A namespace's application key, derived from the hex Fleet report key a backup job holds anyway (HKDF-SHA256, RFC
    5869, empty salt), so that no second secret exists: Storage's deploy derives the same one (storage/deploy/
    deploy-vars.mjs)."""
    if re.fullmatch(r"[0-9a-fA-F]{64}", report_key) is None:
        raise JobError("report_key_invalid")
    prk = hmac.new(b"\0" * 32, bytes.fromhex(report_key), hashlib.sha256).digest()
    okm = hmac.new(prk, info.encode() + b"\x01", hashlib.sha256).digest()
    return "sto_" + base64.urlsafe_b64encode(okm).decode().rstrip("=")


def content_hash(data: bytes) -> str:
    """Dropbox's content hash: SHA-256 of the SHA-256 of each 4 MiB block."""
    outer = hashlib.sha256()
    for start in range(0, len(data), BLOCK):
        outer.update(hashlib.sha256(data[start : start + BLOCK]).digest())
    return outer.hexdigest()


ORIGIN = re.compile(r"https://[a-z0-9.-]+|http://127\.0\.0\.1:\d+")


class StorageObjects:
    """One Storage namespace, as its application key sees it (contracts/storage-objects-v1, storage/README.md).

    Writes are create-only batches (`POST /api/storage/v1/content`): `put` queues an object and sends what is queued
    first when the next object would pass 32 objects, 24 MiB or the header bound; `put(..., alone=True)` sends what is
    queued, then that object by itself (a manifest written last); `flush` sends the rest. Storage reuses an object that
    already holds the same bytes, so a batch answered as retryable, or not at all, is sent again as it is, a bounded
    number of times. Reads are list pages (`keys`) and one object up to a byte limit (`read`).
    """

    BATCH_OBJECTS = 32
    BATCH_BYTES = 24 << 20
    # The X-Storage-Batch header is at most 8,192 ASCII bytes; leave room for the top-level hash and the framing.
    HEADER_BYTES = 7_600
    PAGE_SIZE = 100
    MAX_LIST_PAGES = 2_000

    def __init__(
        self,
        origin: str,
        key: str,
        *,
        timeout: float = 120.0,
        attempts: int = 4,
        sleep: Callable[[float], None] = time.sleep,
        transport: Send = send,
    ) -> None:
        if ORIGIN.fullmatch(origin) is None:
            raise JobError("storage_origin_invalid")
        self.origin = origin
        self.key = key
        self.timeout = timeout
        self.attempts = attempts
        self.sleep = sleep
        self.transport = transport
        self.pending: list[tuple[dict[str, Any], bytes]] = []
        self.proven_backup: str | None = None
        self.objects = 0
        self.bytes = 0
        self.batches = 0
        self.reads = 0
        self.read_bytes = 0

    def _call(
        self,
        method: str,
        path: str,
        *,
        data: bytes | None = None,
        headers: Mapping[str, str] | None = None,
        limit: int = 1 << 16,
    ) -> Response:
        return request(
            self.origin + path,
            method=method,
            headers={"Authorization": "Bearer " + self.key, **(headers or {})},
            data=data,
            timeout=self.timeout,
            limit=limit,
            attempts=self.attempts,
            sleep=self.sleep,
            transport=self.transport,
        )

    def put(self, key: str, data: bytes, *, alone: bool = False) -> None:
        if not data:
            raise JobError("object_empty")
        entry = {
            "key": key,
            "size_bytes": len(data),
            "content_hash": content_hash(data),
        }
        if alone:
            self.flush()
            self.pending.append((entry, data))
            self.flush()
            return
        if self.pending and (
            len(self.pending) >= self.BATCH_OBJECTS
            or sum(len(item) for _, item in self.pending) + len(data) > self.BATCH_BYTES
            or len(self._header([*self.pending, (entry, data)])) > self.HEADER_BYTES
        ):
            self.flush()
        self.pending.append((entry, data))

    @staticmethod
    def _header(items: list[tuple[dict[str, Any], bytes]]) -> str:
        body = b"".join(data for _, data in items)
        return json.dumps(
            {
                "objects": [entry for entry, _ in items],
                "content_hash": content_hash(body),
            },
            separators=(",", ":"),
        )

    def flush(self) -> None:
        if not self.pending:
            return
        items, self.pending = self.pending, []
        body = b"".join(data for _, data in items)
        header = self._header(items)
        if len(header) > 8192:
            raise JobError("batch_header_too_large")
        answer = self._call(
            "POST",
            "/api/storage/v1/content",
            data=body,
            headers={
                "Content-Type": "application/octet-stream",
                "X-Storage-Batch": header,
            },
        )
        if answer.status != 200:
            raise JobError("upload_refused" if answer.status else "upload_unreachable")
        self.objects += len(items)
        self.bytes += len(body)
        self.batches += 1

    def _list_pages(self, prefix: str) -> list[dict[str, Any]]:
        found: list[dict[str, Any]] = []
        cursor = ""
        for _ in range(self.MAX_LIST_PAGES):
            body = json.dumps({"prefix": prefix, "cursor": cursor, "page_size": self.PAGE_SIZE}).encode()
            answer = self._call(
                "POST",
                "/api/storage/v1/list",
                data=body,
                headers={"Content-Type": "application/json"},
                limit=1 << 20,
            )
            if answer.status != 200 or len(answer.body) > 1 << 20:
                raise JobError("list_refused" if answer.status else "storage_unreachable")
            proven = answer.headers.get("x-storage-proven-backup")
            if proven:
                self.proven_backup = proven
            try:
                page = json.loads(answer.body)
                objects = page["objects"]
                cursor = page["next_cursor"]
            except (ValueError, KeyError, TypeError):
                raise JobError("list_invalid") from None
            if not isinstance(objects, list) or not isinstance(cursor, str):
                raise JobError("list_invalid")
            for item in objects:
                if not isinstance(item, dict) or not isinstance(item.get("key"), str):
                    raise JobError("list_invalid")
                found.append(item)
            if cursor == "":
                return found
        raise JobError("list_too_long")

    def keys(self, prefix: str) -> list[str]:
        """Every key under `prefix`, page by page (at most MAX_LIST_PAGES pages)."""
        return [str(item["key"]) for item in self._list_pages(prefix)]

    def list_objects(self, prefix: str) -> list[dict[str, Any]]:
        """Every object's metadata (`key`, `revision`, `size_bytes`, `content_hash`) under `prefix`."""
        items: list[dict[str, Any]] = []
        for item in self._list_pages(prefix):
            revision = item.get("revision")
            size_bytes = item.get("size_bytes")
            item_hash = item.get("content_hash")
            if (
                not isinstance(revision, str)
                or isinstance(size_bytes, bool)
                or not isinstance(size_bytes, int)
                or size_bytes < 0
                or not isinstance(item_hash, str)
            ):
                raise JobError("list_invalid")
            items.append(
                {
                    "key": str(item["key"]),
                    "revision": revision,
                    "size_bytes": size_bytes,
                    "content_hash": item_hash,
                }
            )
        return items

    def read(self, key: str, limit: int) -> bytes:
        """One object's bytes, at most `limit` of them (a larger object is `object_too_large`)."""
        answer = self._call(
            "GET",
            "/api/storage/v1/content?" + urllib.parse.urlencode({"key": key}),
            limit=limit,
        )
        if answer.status != 200:
            raise JobError("read_refused" if answer.status else "storage_unreachable")
        if len(answer.body) > limit:
            raise JobError("object_too_large")
        self.reads += 1
        self.read_bytes += len(answer.body)
        return answer.body
