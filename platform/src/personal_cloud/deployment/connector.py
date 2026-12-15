"""The release daemon's side of the host connector's upgrade bridge (contracts/connector-upgrade-v1).

At a paired release's `connector` checkpoint (after the release activated, before it is ready) the daemon asks root's
upgrade helper on the host to run the image's pinned connector build. It writes `request.json` into the request
directory it owns and reads the helper's `status.json`. When the helper waits for confirmation (`pending` at
`confirming`: the new connector alone runs), the daemon echoes the helper's root nonce, and only after an authenticated
machine request reached it after that: the deploy client's polls, which come through the connector. Without that echo
the helper rolls back by itself. The daemon never holds a release on the bridge: it moves on once the helper answers
this release's request, once the idle helper still has not answered it NUDGE_SECONDS after the daemon's last write and
no write would change that (its nudges spent, which a watch its start limit stopped never hears, or an answer that it
could not read the file), or after WAIT_SECONDS. A HOST_BUSY answer (another party held the host, such as a converge)
names no request and is retryable: the daemon writes the request again within the same nudges. A host without the
protocol marker (a host the converge has not moved to the bridge) is left alone.

The pins are the image's own (`personal_cloud/versions.json`, the observer's too); the host mounts only the request
directory (read-write) and the status directory (read-only) here (platform/k3s/newsletter/platform-runtime.yaml)."""

from __future__ import annotations

import hmac
import json
import os
import re
import secrets
import stat
import time
import uuid
from collections.abc import Callable
from importlib.resources import files
from pathlib import Path

PROTOCOL = "connector-upgrade-v1"
REQUEST_DIRECTORY = Path("/run/personal-cloud/connector-upgrade/request")
STATUS_DIRECTORY = Path("/run/personal-cloud/connector-upgrade/status")
# The namespace of request identities: one per release and pinned build, so a restarted daemon asks the same.
REQUESTS = uuid.UUID("7d3c1f0a-6b2e-4f59-8a1d-2c9e5b7f4a63")
# The longest the release waits at the checkpoint: the helper's own deadline (420 s) and a margin.
WAIT_SECONDS = 540
# How long a written request may go unanswered while the helper is idle before it is written again (a path event the
# watch missed while the helper ran an earlier request), and how many times. The helper's unit allows six starts in ten
# minutes (StartLimitBurst) before its watch stops, so one request starts it at most three times: its first write and
# the nudges, each heard only by an idle helper. The confirmation echo is written while the helper waits for it, and
# starts it again only when that wait just ended, a run that only republishes its answer; such a request had one start
# before. Two releases in a row stay within the limit. NUDGE_SECONDS after the last nudge an idle helper that still has
# not answered never will (its watch stopped), and the release moves on: about 90 s after the first write.
NUDGE_SECONDS = 30
MAX_NUDGES = 2
FILE_LIMIT = 4096
TERMINAL = frozenset({"committed", "rolled_back", "refused", "failed"})
# Answers that name no request yet are worth writing it again for: another party held the host lock (a converge, the
# install or recovery) or converge's working directory was there, and the helper read nothing.
RETRYABLE = frozenset({"HOST_BUSY"})
VERSION = re.compile(r"20\d{2}\.\d{1,2}\.\d{1,2}")
SHA256 = re.compile(r"[0-9a-f]{64}")
NONCE = re.compile(r"[0-9a-f]{32}")
REQUEST_KEYS = frozenset({"confirm", "nonce", "protocol", "request_id", "sha256", "version"})
STATUS_KEYS = frozenset(
    {
        "active_slot",
        "attempts",
        "code",
        "committed_sha256",
        "committed_version",
        "nonce",
        "phase",
        "protocol",
        "request_id",
        "root_nonce",
        "sha256",
        "state",
        "version",
    }
)


def encode(value: dict[str, str]) -> bytes:
    """The protocol's canonical bytes: sorted keys, no spaces, one newline (the helper's Go encoder writes the same)."""
    return (json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False) + "\n").encode()


def pinned() -> tuple[str, str] | None:
    """The connector build the image was made with (version, SHA-256); None when the image carries none."""
    try:
        raw = files("personal_cloud").joinpath("versions.json").read_text()
        if len(raw) > 16_384:
            return None
        value = json.loads(raw)["cloudflared"]
        version, sha = value["version"], value["linux_amd64_sha256"]
    except (OSError, ValueError, TypeError, KeyError):
        return None
    if not isinstance(version, str) or VERSION.fullmatch(version) is None:
        return None
    if not isinstance(sha, str) or SHA256.fullmatch(sha) is None:
        return None
    return version, sha


def _read(path: Path) -> bytes | None:
    """A small regular file's bytes, or None (missing, not a regular file, a symlink, or too large)."""
    try:
        descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
    except OSError:
        return None
    try:
        details = os.fstat(descriptor)
        if not stat.S_ISREG(details.st_mode) or details.st_size > FILE_LIMIT:
            return None
        data = os.read(descriptor, FILE_LIMIT + 1)
        return data if len(data) <= FILE_LIMIT else None
    except OSError:
        return None
    finally:
        os.close(descriptor)


def parse_request(raw: bytes | None) -> dict[str, str] | None:
    """A request the daemon wrote earlier, or None when it is not one."""
    try:
        value = json.loads(raw) if raw is not None else None
    except ValueError:
        return None
    if not isinstance(value, dict) or set(value) != REQUEST_KEYS or not all(isinstance(v, str) for v in value.values()):
        return None
    if value["protocol"] != PROTOCOL or NONCE.fullmatch(value["nonce"]) is None:
        return None
    return value


def parse_status(raw: bytes | None) -> dict[str, object] | None:
    """The helper's status, or None when it is not one of this protocol."""
    try:
        value = json.loads(raw) if raw is not None else None
    except ValueError:
        return None
    if not isinstance(value, dict) or set(value) != STATUS_KEYS or value.get("protocol") != PROTOCOL:
        return None
    if not isinstance(value["attempts"], int) or not all(
        isinstance(item, str) for key, item in value.items() if key != "attempts"
    ):
        return None
    return value


def _unreadable(status: dict[str, object] | None) -> bool:
    """The helper refused a request file it could not read, or failed on its own state: an answer that names no
    request, which the same bytes again would not change. A retryable code (RETRYABLE) is not one."""
    return (
        status is not None
        and status["request_id"] == ""
        and status["state"] in {"refused", "failed"}
        and status["code"] not in RETRYABLE
    )


class Bridge:
    """One daemon's requests to the host's upgrade helper. `authenticated` records each authenticated machine
    request; `step` is the release's checkpoint (True once the release may move on)."""

    def __init__(
        self,
        request_directory: Path = REQUEST_DIRECTORY,
        status_directory: Path = STATUS_DIRECTORY,
        *,
        pins: Callable[[], tuple[str, str] | None] = pinned,
        clock: Callable[[], float] = time.monotonic,
        nonce: Callable[[], str] = lambda: secrets.token_hex(16),
    ) -> None:
        self.request_path = request_directory / "request.json"
        self.status_directory = status_directory
        self.pins, self.clock, self.nonce = pins, clock, nonce
        self.last_request: float | None = None
        # Per request: when this daemon first saw the helper wait for confirmation, when it last wrote the request and
        # how many times it wrote it again (a restarted daemon never writes the same request again).
        self.confirming: dict[str, float] = {}
        self.written: dict[str, float] = {}
        self.nudged: dict[str, int] = {}

    def authenticated(self) -> None:
        self.last_request = self.clock()

    def supported(self) -> bool:
        """Whether the host runs the bridge: the marker root writes once the watch runs (tools/vps-bootstrap)."""
        return _read(self.status_directory / "protocol") == (PROTOCOL + "\n").encode()

    def status(self) -> dict[str, object] | None:
        return parse_status(_read(self.status_directory / "status.json"))

    def step(self, identity: str) -> bool:
        """Ask for this release's pinned build, confirm it once it is proven, and say whether the release may move on:
        True on a host without the bridge, an image without pins, or once the helper answered this request."""
        pin = self.pins()
        if pin is None or not self.supported():
            return True
        version, sha = pin
        request_id = str(uuid.uuid5(REQUESTS, f"{identity}:{version}:{sha}"))
        status = self.status()
        if status is not None and status["request_id"] == request_id and status["state"] in TERMINAL:
            return True
        raw = _read(self.request_path)
        earlier = parse_request(raw)
        earlier = earlier if earlier is not None and earlier["request_id"] == request_id else None
        nonce = earlier["nonce"] if earlier is not None else self.nonce()
        desired = {
            "confirm": self._confirmation(request_id, nonce, status, earlier),
            "nonce": nonce,
            "protocol": PROTOCOL,
            "request_id": request_id,
            "sha256": sha,
            "version": version,
        }
        if encode(desired) != raw:
            self._write(request_id, encode(desired))
        elif self._unanswered(request_id, status):
            if self.nudged.get(request_id, 0) >= MAX_NUDGES or _unreadable(status):
                # The same bytes again would only spend the helper's start limit, or go unheard: it will not answer.
                return True
            self.nudged[request_id] = self.nudged.get(request_id, 0) + 1
            self._write(request_id, encode(desired))
        return False

    def _confirmation(
        self, request_id: str, nonce: str, status: dict[str, object] | None, earlier: dict[str, str] | None
    ) -> str:
        """The helper's root nonce once a machine request reached the daemon after the helper began waiting; a
        confirmation already written stays."""
        if earlier is not None and earlier["confirm"]:
            return earlier["confirm"]
        if (
            status is None
            or status["request_id"] != request_id
            or (status["state"], status["phase"]) != ("pending", "confirming")
            or not hmac.compare_digest(str(status["nonce"]), nonce)
            or NONCE.fullmatch(str(status["root_nonce"])) is None
        ):
            return ""
        seen = self.confirming.setdefault(request_id, self.clock())
        return str(status["root_nonce"]) if self.last_request is not None and self.last_request > seen else ""

    def _unanswered(self, request_id: str, status: dict[str, object] | None) -> bool:
        """Whether the helper is idle without an answer to this request NUDGE_SECONDS after this daemon last wrote it:
        no status, or a final one that names another request or none. A restarted daemon, which never wrote it, waits
        for the answer or WAIT_SECONDS."""
        written = self.written.get(request_id)
        if written is None or self.clock() - written < NUDGE_SECONDS:
            return False
        return status is None or (status["request_id"] != request_id and status["state"] in TERMINAL)

    def _write(self, request_id: str, data: bytes) -> None:
        """Replace request.json in one rename (the helper refuses a file with another link)."""
        temporary = self.request_path.with_name(".request.json.tmp")
        temporary.unlink(missing_ok=True)
        descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
        with os.fdopen(descriptor, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, self.request_path)
        self.written[request_id] = self.clock()
