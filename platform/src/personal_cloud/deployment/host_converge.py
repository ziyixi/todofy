"""The release daemon's messenger for root's host agent (contracts/host-converge-v1, design step 5).

SetHostIntent stores the intent GitHub signed, its token and the images of the release that signed it. StartHostConverge
starts one attempt to have root converge the host to that intent, only when all of these hold, in this order (the first
that fails is the answer, `refused` with its code; nothing is stored):

1. no earlier attempt still runs or keeps Newsletter's gate closed (HOST_CONVERGE_IN_PROGRESS);
2. the host is armed: root's marker `status/protocol` is there (UNARMED);
3. no release is unfinished and the newest one is ready (RELEASE_ACTIVE), and the stored intent's Newsletter and
   platform-runtime images are the ones the ledger's newest ready releases deploy (INTENT_NOT_CURRENT; a Codex gateway
   or KV store release changes neither);
4. when the last attempt ended HOST_AGENT_UNRESPONSIVE or HOST_CONVERGE_STALLED, the intent is another one or root
   showed a new sign of life since (its status or arm report changed); else that code again, and nothing is sent.

The caller's request ID names the attempt in the API and keys Newsletter's gate; root sees another one, a UUID4 the
daemon makes for every accepted attempt (`agent_request_id`), so no answer root stored or still shows for an earlier
request can pass for this one. An accepted attempt holds releases (create, resume, reconcile, and the controller's own
continuations and pulls answer HOST_CONVERGE_IN_PROGRESS) and goes through these phases, each a durable step of the
controller's loop:

- `draining`: record the gate as `beginning`, then begin Newsletter's gate under the key `host-<request_id>` and freeze
  it; tracked work still running after DRAIN_SECONDS (or another deployment holding the gate) ends the attempt
  NEWSLETTER_ACTIVE.
- `fetching`: fetch the bundle by its digest into `bundle.tar`, stage `request.json` (protocol, the agent request ID,
  the intent and the token), read root's status as the baseline, record `sent`, then rename `request.json` in.
- `sent`: wait for root's `received` (a status naming the agent request ID, or one naming none that is new since the
  baseline and not older than the write): RECEIVED_SECONDS after the write without it ends the attempt
  HOST_AGENT_UNRESPONSIVE.
- `running`: echo root's nonce when it waits for one, once an authenticated machine request reached the daemon after it
  saw that nonce (the same proof the connector bridge confirms a new build by), and wait for root's final answer, whose
  code ends the attempt; FINAL_SECONDS after the write ends it HOST_CONVERGE_STALLED.

A deadline is applied before anything root says at that step: a `received` that comes after its deadline neither moves
the attempt on nor extends the hold, and no nonce is echoed once the hold may have ended, so root, which changes the
host only after its echo, answers TRANSPORT_UNCONFIRMED and changes nothing. The hold itself lasts until the attempt
ends, never past its deadline and HOLD_GRACE_SECONDS for the step that applies it.

Every end reopens Newsletter's gate, and releases wait no longer than the hold allows even if that fails. The daemon
never deletes `request.json`: root watches it. A restarted daemon continues the attempt where its record is; it forgets
only which nonces it saw, so it echoes once a machine request arrives after it sees the nonce again. A request it
recorded as sent but never renamed in is renamed while its `received` deadline has not passed, and otherwise dropped:
the attempt then ends UNAVAILABLE, since root never saw it."""

from __future__ import annotations

import hashlib
import hmac
import time
import uuid
from collections.abc import Callable
from datetime import UTC, datetime
from enum import Enum
from pathlib import Path
from typing import Any, Protocol

from ziyixi_proto.common.errors.v1.errors_pb import CommonReason
from ziyixi_proto.platform.runtime.v1 import runtime_pb as pb
from ziyixi_proto.platform.runtime.v1 import runtime_service_pb as api
from ziyixi_proto.platform.runtime.v1.errors_pb import ErrorReason
from ziyixi_proto.rpc_status import RpcError
from ziyixi_proto.wire_json import from_wire, to_wire

from . import connector, host_files, host_protocol
from .admission import Admission, AdmissionBusy, AdmissionConflict, AdmissionUnavailable
from .bundle_fetch import BundleUnavailable
from .host_store import GATE_CLOSED, Attempt, HostLedger, StoredIntent

REQUEST_DIRECTORY = Path("/run/personal-cloud/host-converge/request")
# Root's status directory through the read-only mount of the same host directory.
STATUS_DIRECTORY = Path("/run/personal-cloud/host-converge-ro/status")
DRAIN_SECONDS = 60
FETCH_SECONDS = 300
RECEIVED_SECONDS = 120
FINAL_SECONDS = 3000
# How long past its deadline an attempt still holds releases if the loop step that ends it is late or fails.
HOLD_GRACE_SECONDS = 30
GATE_PREFIX = "host-"
STALLED = frozenset({"HOST_AGENT_UNRESPONSIVE", "HOST_CONVERGE_STALLED"})
ARM_LIMIT = 16 * 1024
HELPER_STATES = frozenset({"pending", "committed", "rolled_back", "refused", "failed"})
HELPER_PHASES = frozenset({"", "staging", "gating", "confirming", "committing"})


class Fetch(Protocol):
    """The bundle's registry (bundle_fetch.Registry)."""

    def fetch(self, sha256: str, size: int, path: Path, *, seconds: float) -> None: ...
    def close(self) -> None: ...


def _error(code: str, reason: Enum, message: str) -> RpcError:
    return RpcError(code, reason.name, message, domain="platform.ziyixi.science")


def _stamp(at: float) -> str:
    return datetime.fromtimestamp(int(at), UTC).isoformat().replace("+00:00", "Z")


def agent_status(status: host_protocol.Status | None) -> pb.HostAgentStatus | None:
    """Root's status as the host view answers it, or None when there is none or its numbers do not fit."""
    if status is None or max(status.epoch, status.sequence, status.retry_streak) > host_protocol.INT32:
        return None
    return pb.HostAgentStatus(
        state=status.state,
        code=status.code or None,
        detail=status.detail or None,
        lockout=status.lockout or None,
        request_id=status.request_id or None,
        target=status.target or None,
        source_sha=status.source_sha or None,
        epoch=status.epoch or None,
        sequence=status.sequence or None,
        retry_streak=status.retry_streak,
        update_time=status.updated.isoformat().replace("+00:00", "Z"),
    )


def helper_status(value: dict[str, object] | None) -> pb.HostUpgradeHelperStatus | None:
    """The upgrade helper's status (connector.parse_status) without nonces or digests, or None."""
    if value is None:
        return None
    strings = {
        key: str(value[key]) for key in ("state", "phase", "code", "version", "committed_version", "active_slot")
    }
    attempts = value["attempts"]
    if (
        strings["state"] not in HELPER_STATES
        or strings["phase"] not in HELPER_PHASES
        or not (strings["code"] == "" or host_protocol.CODE.fullmatch(strings["code"]))
        or not all(
            strings[key] == "" or connector.VERSION.fullmatch(strings[key]) for key in ("version", "committed_version")
        )
        or strings["active_slot"] not in {"", "a", "b"}
        or type(attempts) is not int
        or not 0 <= attempts <= host_protocol.INT32
    ):
        return None
    return pb.HostUpgradeHelperStatus(
        state=strings["state"],
        phase=strings["phase"] or None,
        code=strings["code"] or None,
        version=strings["version"] or None,
        committed_version=strings["committed_version"] or None,
        active_slot=strings["active_slot"] or None,
        attempts=attempts,
    )


def _helper() -> dict[str, object] | None:
    return connector.parse_status(connector._read(connector.STATUS_DIRECTORY / "status.json"))


class Messenger:
    """One daemon's host converge attempts. The controller calls `start`, `set_intent` and `view` from its API (start
    under its step lock), `step` from its loop and `authenticated` for every authenticated machine request."""

    def __init__(
        self,
        ledger: HostLedger,
        admission: Admission,
        registry: Fetch,
        *,
        enabled: bool,
        request_directory: Path = REQUEST_DIRECTORY,
        status_directory: Path = STATUS_DIRECTORY,
        helper: Callable[[], dict[str, object] | None] = _helper,
        clock: Callable[[], datetime] = lambda: datetime.now(UTC),
        monotonic: Callable[[], float] = time.monotonic,
        request_ids: Callable[[], str] = lambda: str(uuid.uuid4()),
    ) -> None:
        self.ledger, self.admission, self.registry, self.enabled = ledger, admission, registry, enabled
        self.request_directory, self.status_directory = request_directory, status_directory
        self.helper, self.clock, self.monotonic, self.request_ids = helper, clock, monotonic, request_ids
        self.last_request: float | None = None
        # When this process first saw root wait with each (request ID, nonce).
        self.seen: dict[tuple[str, str], float] = {}

    # Reads of root's files ----------------------------------------------------------------------------------------

    def authenticated(self) -> None:
        self.last_request = self.monotonic()

    def close(self) -> None:
        self.registry.close()

    def armed(self) -> bool:
        return host_files.read(self.status_directory / "protocol", 64) == host_protocol.MARKER

    def _status_raw(self) -> bytes | None:
        return host_files.read(self.status_directory / "status.json", host_protocol.STATUS_LIMIT)

    def status(self) -> host_protocol.Status | None:
        return host_protocol.parse_status(self._status_raw())

    def life(self) -> str:
        """Root's signs of life: its status and its arm report, as they are now."""
        status = host_protocol.digest(self._status_raw())
        arm = host_protocol.digest(host_files.read(self.status_directory / "arm.json", ARM_LIMIT))
        return hashlib.sha256(f"{status}:{arm}".encode()).hexdigest()

    def _now(self) -> float:
        return self.clock().timestamp()

    def holding(self) -> bool:
        """Whether releases wait for an attempt now."""
        latest = self.ledger.latest()
        return latest is not None and latest.holding(self._now())

    # The API ------------------------------------------------------------------------------------------------------

    def set_intent(self, request: api.SetHostIntentRequest) -> pb.HostIntent:
        intent = host_protocol.decode_intent(request.intent)
        if intent is None or host_protocol.TOKEN.fullmatch(request.token) is None:
            raise _error("INVALID_ARGUMENT", CommonReason.BAD_REQUEST, "The host intent is not canonical.")
        value = StoredIntent(
            request.intent,
            request.token,
            request.newsletter_image_digest,
            request.platform_image_digest,
            _stamp(self._now()),
        )
        return self.intent(self.ledger.set_intent(value, intent.point))

    def start(
        self, request_id: str, intent_etag: str, release_refusal: Callable[[StoredIntent], str]
    ) -> pb.HostConverge:
        """Start an attempt, or answer why not (the module's order). The same request ID answers the same attempt."""
        if not self.enabled:
            raise _error(
                "FAILED_PRECONDITION",
                ErrorReason.HOST_CONVERGE_DISABLED,
                "The declared intent switches host converges off.",
            )
        existing = self.ledger.attempt(request_id)
        if existing is not None:
            if not hmac.compare_digest(existing.intent_etag, intent_etag):
                raise _error(
                    "ALREADY_EXISTS",
                    ErrorReason.HOST_CONVERGE_CONFLICT,
                    "The attempt's request ID already started an attempt with another intent.",
                )
            return self.converge(existing)
        stored = self.ledger.intent()
        if stored is None:
            raise _error("FAILED_PRECONDITION", ErrorReason.HOST_INTENT_MISSING, "Store a host intent first.")
        if not hmac.compare_digest(stored.etag, intent_etag):
            raise _error("ABORTED", ErrorReason.ETAG_MISMATCH, "Read the stored host intent before starting.")
        now = self._now()
        code = self._refusal(stored, now, release_refusal)
        stamp = _stamp(now)
        attempt = Attempt(
            request_id=request_id,
            agent_request_id="" if code else self.request_ids(),
            intent=stored.intent,
            token=stored.token,
            intent_etag=stored.etag,
            phase="refused" if code else "draining",
            gate="",
            code=code,
            detail="",
            error_code="",
            created=stamp,
            updated=stamp,
            created_at=now,
            sent_at=0.0,
            baseline="",
            hold_until=0.0 if code else now + DRAIN_SECONDS + FETCH_SECONDS + RECEIVED_SECONDS + HOLD_GRACE_SECONDS,
            life="",
        )
        if not code:
            self.ledger.insert(attempt)
        return self.converge(attempt)

    def _refusal(self, stored: StoredIntent, now: float, release_refusal: Callable[[StoredIntent], str]) -> str:
        latest = self.ledger.latest()
        if latest is not None and (not latest.finished or latest.gate in GATE_CLOSED):
            return "HOST_CONVERGE_IN_PROGRESS"
        if not self.armed():
            return "UNARMED"
        code = release_refusal(stored)
        if code:
            return code
        if (
            latest is not None
            and latest.code in STALLED
            and latest.audience == stored.audience
            and hmac.compare_digest(latest.life, self.life())
        ):
            return latest.code
        return ""

    def view(self) -> pb.HostStatus:
        """The host view of GetNodeStatus."""
        stored = self.ledger.intent()
        latest = self.ledger.latest()
        value = pb.HostStatus(
            armed=self.armed(),
            intent=self.intent(stored) if stored is not None else None,
            converge=self.converge(latest) if latest is not None else None,
            agent=agent_status(self.status()),
            upgrade_helper=helper_status(self.helper()),
        )
        return from_wire(pb.HostStatus, to_wire(value), strict=True).message

    @staticmethod
    def intent(stored: StoredIntent) -> pb.HostIntent:
        value = pb.HostIntent(
            name="hostIntent",
            intent=stored.intent,
            audience_sha256=stored.audience,
            newsletter_image_digest=stored.newsletter_digest,
            platform_image_digest=stored.platform_digest,
            etag=stored.etag,
            update_time=stored.updated,
        )
        return from_wire(pb.HostIntent, to_wire(value), strict=True).message

    def converge(self, attempt: Attempt) -> pb.HostConverge:
        value = pb.HostConverge(
            name="hostConverge",
            request_id=attempt.request_id,
            agent_request_id=attempt.agent_request_id or None,
            phase=attempt.phase,
            code=attempt.code or None,
            detail=attempt.detail or None,
            error_code=attempt.error_code or None,
            audience_sha256=attempt.audience,
            create_time=attempt.created,
            update_time=attempt.updated,
            hold_expire_time=_stamp(attempt.hold_until) if attempt.holding(self._now()) else None,
        )
        return from_wire(pb.HostConverge, to_wire(value), strict=True).message

    # The loop -----------------------------------------------------------------------------------------------------

    def step(self) -> bool:
        """Take the newest attempt's next step; True when it moved on. Never raises: an attempt that has not sent its
        request ends UNAVAILABLE or INTERNAL on a failure, and one that has keeps waiting for root or its deadline.
        Every change writes only its own columns (HostLedger.update), so ending an attempt never writes back the gate
        it read before the step closed it."""
        attempt = self.ledger.latest()
        if attempt is None or attempt.phase == "refused":
            return False
        if attempt.finished:
            return self._end_drain(attempt)
        if attempt.phase in {"sent", "running"}:
            try:
                return self._wait(attempt)
            except Exception:  # noqa: BLE001 — root has the request: only its answer or the deadline ends the attempt.
                return False
        now = self._now()
        try:
            return self._drain(attempt, now) if attempt.phase == "draining" else self._send(attempt, now)
        except (AdmissionUnavailable, BundleUnavailable, OSError):
            return self._finish(attempt, error_code="UNAVAILABLE")
        except Exception:  # noqa: BLE001 — a safe fixed code; no provider text or traceback leaves the daemon.
            return self._finish(attempt, error_code="INTERNAL")

    def _save(self, attempt: Attempt, **changes: Any) -> Attempt:
        return self.ledger.update(attempt.request_id, **changes, updated=_stamp(self._now()))

    def _finish(
        self, attempt: Attempt, *, code: str = "", detail: str = "", error_code: str = "", life: str = ""
    ) -> bool:
        attempt = self._save(attempt, phase="finished", code=code, detail=detail, error_code=error_code, life=life)
        self._end_drain(attempt)
        return True

    def _end_drain(self, attempt: Attempt) -> bool:
        """Reopen Newsletter's gate whenever a begin may have been sent for the attempt. Newsletter answers a key it
        never began, or one another deployment's gate stands in front of, with a conflict and changes nothing: that
        part is over too. Another deployment's gate is never this attempt's to reopen."""
        if attempt.gate not in GATE_CLOSED:
            return False
        try:
            self.admission.call("resume", GATE_PREFIX + attempt.request_id)
        except AdmissionConflict:
            pass
        except AdmissionUnavailable:
            return False
        self._save(attempt, gate="resumed")
        return True

    def _drain(self, attempt: Attempt, now: float) -> bool:
        key = GATE_PREFIX + attempt.request_id
        try:
            if attempt.gate in {"", "beginning"}:
                if attempt.gate == "":
                    # Before the begin: one Newsletter commits but whose answer is lost is still resumed at the end.
                    attempt = self._save(attempt, gate="beginning")
                self.admission.call("begin", key)
                attempt = self._save(attempt, gate="draining")
            self.admission.call("freeze", key)
        except AdmissionBusy:
            if now - attempt.created_at < DRAIN_SECONDS:
                return False
            return self._finish(attempt, code="NEWSLETTER_ACTIVE")
        except AdmissionConflict:
            return self._finish(attempt, code="NEWSLETTER_ACTIVE")
        self._save(attempt, gate="frozen", phase="fetching")
        return True

    def _send(self, attempt: Attempt, now: float) -> bool:
        """Fetch the bundle, then write the request: one rename, after the attempt records it as sent, and only while
        the start hold is still in force with its grace to spare."""
        left = attempt.created_at + DRAIN_SECONDS + FETCH_SECONDS - now
        intent = host_protocol.decode_intent(attempt.intent)
        if left <= 0 or intent is None:
            return self._finish(attempt, error_code="UNAVAILABLE" if intent is not None else "INTERNAL")
        sha256, size = host_protocol.bundle_of(intent)
        self.registry.fetch(sha256, size, self.request_directory / "bundle.tar", seconds=min(FETCH_SECONDS, left))
        if self._now() >= attempt.hold_until - HOLD_GRACE_SECONDS:
            # The fetch outlasted the start hold's own deadline: releases may run again, so root never gets the request.
            return self._finish(attempt, error_code="UNAVAILABLE")
        path = self.request_directory / "request.json"
        host_files.stage(path, (host_protocol.request(attempt.intent, attempt.agent_request_id, attempt.token),))
        baseline = host_protocol.digest(self._status_raw())
        sent = self._now()
        self._save(
            attempt,
            phase="sent",
            sent_at=sent,
            baseline=baseline,
            hold_until=sent + RECEIVED_SECONDS + HOLD_GRACE_SECONDS,
        )
        host_files.commit(path)
        return True

    def _answers(self, attempt: Attempt, status: host_protocol.Status) -> bool:
        """Whether root's status answers this attempt: it names the attempt's agent request ID, or it names none (root
        published it before it read the request: its `received`, or an answer such as HOST_BUSY) and is new since the
        write."""
        if status.request_id:
            return status.request_id == attempt.agent_request_id
        return status.digest != attempt.baseline and status.updated.timestamp() >= int(attempt.sent_at)

    def _wait(self, attempt: Attempt) -> bool:
        """Follow root's answer to the sent request until it is final or a deadline passes. The deadlines come first:
        `now` is read after root's status, so nothing root wrote before a deadline is missed and nothing after it moves
        the attempt on or is echoed."""
        if attempt.phase == "sent" and host_files.staged(self.request_directory / "request.json"):
            return self._deliver(attempt)
        try:
            status = self.status()
        except Exception:  # noqa: BLE001 — an unreadable status is no answer; the deadlines still apply.
            status = None
        now = self._now()
        answered = status is not None and self._answers(attempt, status)
        if status is not None and answered and status.final:
            return self._finish(attempt, code=status.code, detail=status.detail)
        if attempt.phase == "sent" and now >= attempt.sent_at + RECEIVED_SECONDS:
            return self._finish(attempt, code="HOST_AGENT_UNRESPONSIVE", life=self.life())
        if attempt.phase == "running" and now >= attempt.sent_at + FINAL_SECONDS:
            return self._finish(attempt, code="HOST_CONVERGE_STALLED", life=self.life())
        moved = answered and attempt.phase == "sent"
        if moved:
            attempt = self._save(
                attempt, phase="running", hold_until=attempt.sent_at + FINAL_SECONDS + HOLD_GRACE_SECONDS
            )
        if status is not None and answered:
            self._echo(attempt, status)
        return moved

    def _deliver(self, attempt: Attempt) -> bool:
        """Finish the rename of a request a daemon recorded as sent but did not rename in (it stopped, or the rename
        failed), while root may still answer it in time. After the `received` deadline the request is dropped instead:
        root never saw it, so the attempt ends UNAVAILABLE, not HOST_AGENT_UNRESPONSIVE (no stalled rule follows)."""
        path = self.request_directory / "request.json"
        if self._now() < attempt.sent_at + RECEIVED_SECONDS:
            # An OSError leaves the attempt waiting: the next step tries again, until the deadline.
            host_files.commit(path)
            return False
        host_files.temporary(path).unlink(missing_ok=True)
        return self._finish(attempt, error_code="UNAVAILABLE")

    def _echo(self, attempt: Attempt, status: host_protocol.Status) -> None:
        """Write root's nonce back once an authenticated machine request reached the daemon after it saw root wait."""
        if (
            status.state not in host_protocol.WAITING
            or status.request_id != attempt.agent_request_id
            or host_protocol.NONCE.fullmatch(status.root_nonce) is None
        ):
            return
        seen = self.seen.setdefault((attempt.agent_request_id, status.root_nonce), self.monotonic())
        if self.last_request is None or self.last_request <= seen:
            return
        path = self.request_directory / "echo.json"
        data = host_protocol.echo(status.root_nonce, attempt.agent_request_id)
        if host_files.read(path, host_protocol.ECHO_LIMIT) == data:
            return
        try:
            host_files.write(path, data)
        except OSError:
            # Root waits for the echo and answers TRANSPORT_UNCONFIRMED without it; a later step tries again.
            return
