"""The backup's objects into Storage's VPS namespace, through its ordinary machine route (storage/docs/vps-backup.md).

The key is not stored anywhere: it is derived from the Fleet report key the job already holds, with HKDF-SHA256 under
its own info string (storage/deploy/deploy-vars.mjs derives the same, and Storage receives only that result). Objects
go in create-only batches (`POST /api/storage/v1/content`): at most 32 objects and 24 MiB a batch, each with its
Dropbox content hash, the manifest alone in the last one. Storage reuses an object that already holds the same bytes,
so a batch whose answer was lost or refused as retryable is sent again as it is, a bounded number of times. Nothing
here logs a key, a path value or a provider answer: failures are fixed codes.
"""

import base64
import hashlib
import hmac
import json
import re
import time
import urllib.error
import urllib.request
from collections.abc import Callable

from .export import MANIFEST, BackupError

INFO = b"todofy storage vps-backup v1"
REPORT_KEY = re.compile(r"[0-9a-fA-F]{64}")
BLOCK = 4 << 20
BATCH_OBJECTS = 32
BATCH_BYTES = 24 << 20
# The X-Storage-Batch header is at most 8,192 ASCII bytes; leave room for the top-level hash and the framing.
HEADER_BYTES = 7_600
ATTEMPTS = 4
RETRY_MAX_SECONDS = 60
TIMEOUT_SECONDS = 120
USER_AGENT = "personal-cloud-backup/1"


def storage_key(report_key: str) -> str:
    """HKDF-SHA256 (RFC 5869, empty salt) of the hex report key, as a Storage application key."""
    if REPORT_KEY.fullmatch(report_key) is None:
        raise BackupError("report_key_invalid")
    prk = hmac.new(b"\0" * 32, bytes.fromhex(report_key), hashlib.sha256).digest()
    okm = hmac.new(prk, INFO + b"\x01", hashlib.sha256).digest()
    return "sto_" + base64.urlsafe_b64encode(okm).decode().rstrip("=")


def content_hash(data: bytes) -> str:
    """Dropbox's content hash: SHA-256 of the SHA-256 of each 4 MiB block."""
    outer = hashlib.sha256()
    for start in range(0, len(data), BLOCK):
        outer.update(hashlib.sha256(data[start : start + BLOCK]).digest())
    return outer.hexdigest()


def _entry(key: str, data: bytes) -> dict:
    return {"key": key, "size_bytes": len(data), "content_hash": content_hash(data)}


Send = Callable[[urllib.request.Request], tuple[int, dict[str, str]]]


def _send(request: urllib.request.Request) -> tuple[int, dict[str, str]]:
    """The answer's status and headers; the body is read and dropped (it holds only metadata)."""
    try:
        with urllib.request.urlopen(request, timeout=TIMEOUT_SECONDS) as response:
            response.read(1 << 20)
            return response.status, {
                name.lower(): value for name, value in response.headers.items()
            }
    except urllib.error.HTTPError as error:
        with error:
            error.read(1 << 16)
            return error.code, {
                name.lower(): value for name, value in error.headers.items()
            }


class UploadStore:
    """A PartStore (export.py) that sends its objects to Storage in batches, the manifest last and alone."""

    def __init__(
        self,
        origin: str,
        key: str,
        *,
        send: Send = _send,
        sleep: Callable[[float], None] = time.sleep,
    ) -> None:
        if re.fullmatch(r"https://[a-z0-9.-]+|http://127\.0\.0\.1:\d+", origin) is None:
            raise BackupError("storage_origin_invalid")
        self.url = origin + "/api/storage/v1/content"
        self.key = key
        self.send = send
        self.sleep = sleep
        self.pending: list[tuple[dict, bytes]] = []
        self.objects = 0
        self.bytes = 0
        self.batches = 0

    def put(self, key: str, data: bytes) -> None:
        if not data:
            raise BackupError("object_empty")
        entry = _entry(key, data)
        if key.endswith("/" + MANIFEST):
            self.flush()
            self.pending.append((entry, data))
            self.flush()
            return
        if self.pending and (
            len(self.pending) >= BATCH_OBJECTS
            or sum(len(item) for _, item in self.pending) + len(data) > BATCH_BYTES
            or len(self._header([*self.pending, (entry, data)])) > HEADER_BYTES
        ):
            self.flush()
        self.pending.append((entry, data))

    @staticmethod
    def _header(items: list[tuple[dict, bytes]]) -> str:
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
            raise BackupError("batch_header_too_large")
        for attempt in range(ATTEMPTS):
            request = urllib.request.Request(
                self.url,
                data=body,
                method="POST",
                headers={
                    "Authorization": "Bearer " + self.key,
                    "Content-Type": "application/octet-stream",
                    "X-Storage-Batch": header,
                    # Cloudflare refuses urllib's default agent before the Worker sees the request.
                    "User-Agent": USER_AGENT,
                },
            )
            try:
                status, headers = self.send(request)
            except (OSError, TimeoutError):
                status, headers = 0, {}
            if status == 200:
                self.objects += len(items)
                self.bytes += len(body)
                self.batches += 1
                return
            if status not in (0, 429, 500, 502, 503, 504) or attempt == ATTEMPTS - 1:
                raise BackupError("upload_refused" if status else "upload_unreachable")
            retry = headers.get("retry-after", "")
            delay = int(retry) if retry.isdigit() else 2 ** (attempt + 2)
            self.sleep(min(delay, RETRY_MAX_SECONDS))
