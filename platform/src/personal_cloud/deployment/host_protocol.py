"""The release daemon's side of host-converge-v1's files (contracts/host-converge-v1): the intent it carries, the
request and echo it writes, and root's marker and status it reads. Every rule here is the contract's; its fixtures test
them."""

from __future__ import annotations

import hashlib
import json
import re
from collections.abc import Mapping
from dataclasses import dataclass
from datetime import UTC, datetime

PROTOCOL = "host-converge-v1"
MARKER = (PROTOCOL + "\n").encode()
AUDIENCE_PREFIX = PROTOCOL + ":"
# The caps root reads each file with (Requests): nothing larger is written.
REQUEST_LIMIT = 16 * 1024
ECHO_LIMIT = 512
INTENT_LIMIT = 1024
TOKEN_LIMIT = 8 * 1024
BUNDLE_LIMIT = 128 * 1024 * 1024
# Root's status.json is small; the observer and the daemon read at most this much of it.
STATUS_LIMIT = 4096
MAX_SAFE = 2**53 - 1
INT32 = 2**31 - 1

INTENT_KEYS = ("bundle_bytes", "bundle_sha256", "epoch", "repository_id", "schema_version", "sequence", "source_sha")
STATUS_KEYS = frozenset(
    {
        "code",
        "detail",
        "epoch",
        "lockout",
        "protocol",
        "request_id",
        "retry_streak",
        "root_nonce",
        "sequence",
        "source_sha",
        "state",
        "target",
        "updated",
    }
)
INTERMEDIATE = frozenset({"received", "echoing", "converging", "confirming"})
FINAL = frozenset({"converged", "already_converged", "rolled_back", "refused", "failed"})
# The states root waits in for the daemon's echo of `root_nonce` (Run step 11, and Converge's confirmation).
WAITING = frozenset({"echoing", "confirming"})

REPOSITORY = re.compile(r"[1-9][0-9]{0,19}")
SHA = re.compile(r"[0-9a-f]{40}")
SHA256 = re.compile(r"[0-9a-f]{64}")
NONCE = re.compile(r"[0-9a-f]{32}")
UUID4 = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")
TOKEN = re.compile(r"[A-Za-z0-9._-]{1,8192}")
CODE = re.compile(r"[A-Z][A-Z0-9_]{0,63}")
DETAIL = re.compile(r"[A-Za-z0-9_]{0,64}")
UPDATED = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z")


@dataclass(frozen=True)
class Intent:
    """A decoded intent: the bytes as received and what the daemon orders intents by."""

    raw: str
    epoch: int
    sequence: int
    source_sha: str

    @property
    def point(self) -> tuple[int, int]:
        return self.epoch, self.sequence

    @property
    def audience(self) -> str:
        return audience_sha256(self.raw)


def audience_sha256(raw: str) -> str:
    """The SHA-256 of the intent bytes, which the token's audience names after the prefix."""
    return hashlib.sha256(raw.encode()).hexdigest()


def _natural(value: object, low: int, high: int) -> bool:
    return type(value) is int and low <= value <= high


def decode_intent(raw: str) -> Intent | None:
    """The intent the agent's strict decoder accepts (Intent: exact keys, types and ranges, then the same bytes encoded
    again), or None."""
    if not raw or len(raw) > INTENT_LIMIT or not raw.isascii():
        return None
    try:
        value = json.loads(raw)
    except ValueError:
        return None
    if not isinstance(value, dict) or tuple(sorted(value)) != INTENT_KEYS:
        return None
    if (
        not _natural(value["schema_version"], 1, 1)
        or not _natural(value["epoch"], 1, MAX_SAFE)
        or not _natural(value["sequence"], 1, MAX_SAFE)
        or not _natural(value["bundle_bytes"], 1, BUNDLE_LIMIT)
        or not isinstance(value["repository_id"], str)
        or REPOSITORY.fullmatch(value["repository_id"]) is None
        or not isinstance(value["source_sha"], str)
        or SHA.fullmatch(value["source_sha"]) is None
        or not isinstance(value["bundle_sha256"], str)
        or SHA256.fullmatch(value["bundle_sha256"]) is None
    ):
        return None
    if json.dumps(value, sort_keys=True, separators=(",", ":")) != raw:
        return None
    return Intent(raw, value["epoch"], value["sequence"], value["source_sha"])


def bundle_of(intent: Intent) -> tuple[str, int]:
    """The bundle the intent names: its SHA-256 and size."""
    value = json.loads(intent.raw)
    return value["bundle_sha256"], value["bundle_bytes"]


def encode(value: Mapping[str, object]) -> bytes:
    """Canonical bytes, as root writes its own files: sorted keys, no spaces, one newline."""
    return (json.dumps(value, sort_keys=True, separators=(",", ":")) + "\n").encode()


def request(intent: str, request_id: str, token: str) -> bytes:
    """`request.json`: the intent bytes as a string, the protocol, the attempt's request ID and the token."""
    data = encode({"intent": intent, "protocol": PROTOCOL, "request_id": request_id, "token": token})
    if len(data) > REQUEST_LIMIT:
        raise ValueError("request_too_large")
    return data


def echo(nonce: str, request_id: str) -> bytes:
    """`echo.json`: root's nonce back, for this request."""
    if NONCE.fullmatch(nonce) is None or UUID4.fullmatch(request_id) is None:
        raise ValueError("echo_invalid")
    return encode({"nonce": nonce, "protocol": PROTOCOL, "request_id": request_id})


@dataclass(frozen=True)
class Status:
    """Root's `status/status.json` as the daemon reads it, with the digest of its exact bytes."""

    code: str
    detail: str
    epoch: int
    lockout: str
    request_id: str
    retry_streak: int
    root_nonce: str
    sequence: int
    source_sha: str
    state: str
    target: str
    updated: datetime
    digest: str

    @property
    def final(self) -> bool:
        return self.state in FINAL


def _string_fields_valid(value: dict) -> bool:
    patterns = {
        "code": CODE,
        "lockout": CODE,
        "request_id": UUID4,
        "root_nonce": NONCE,
        "source_sha": SHA,
        "target": SHA256,
    }
    return all(
        isinstance(value[key], str) and (value[key] == "" or pattern.fullmatch(value[key]) is not None)
        for key, pattern in patterns.items()
    )


def parse_status(raw: bytes | None) -> Status | None:
    """Root's status, or None when it is not one of this protocol (fixtures/status.schema.json)."""
    if raw is None:
        return None
    try:
        value = json.loads(raw)
    except ValueError:
        return None
    if not isinstance(value, dict) or set(value) != STATUS_KEYS or value["protocol"] != PROTOCOL:
        return None
    if not all(_natural(value[key], 0, MAX_SAFE) for key in ("epoch", "sequence", "retry_streak")):
        return None
    if (
        not _string_fields_valid(value)
        or not isinstance(value["detail"], str)
        or DETAIL.fullmatch(value["detail"]) is None
        or value["state"] not in INTERMEDIATE | FINAL
        or not isinstance(value["updated"], str)
        or UPDATED.fullmatch(value["updated"]) is None
    ):
        return None
    try:
        updated = datetime.strptime(value["updated"], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=UTC)
    except ValueError:
        return None
    return Status(
        code=value["code"],
        detail=value["detail"],
        epoch=value["epoch"],
        lockout=value["lockout"],
        request_id=value["request_id"],
        retry_streak=value["retry_streak"],
        root_nonce=value["root_nonce"],
        sequence=value["sequence"],
        source_sha=value["source_sha"],
        state=value["state"],
        target=value["target"],
        updated=updated,
        digest=hashlib.sha256(raw).hexdigest(),
    )


def digest(raw: bytes | None) -> str:
    """A file's digest as a sign of life: the SHA-256 of its bytes, or empty when there is none."""
    return "" if raw is None else hashlib.sha256(raw).hexdigest()
