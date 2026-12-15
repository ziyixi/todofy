"""Hands main's signed host intent to the release daemon and has root converge the host to it
(contracts/host-converge-v1; the daemon's side is platform/src/personal_cloud/deployment/README.md "Host converge").

  bazel run //tools/vps-release:host_converge_cli -- store --intent-dir DIR --newsletter-image IMAGE
      --platform-image IMAGE --deadline EPOCH --github-output FILE
  bazel run //tools/vps-release:host_converge_cli -- start [--etag ETAG] --deadline EPOCH

`store` is Deploy's host converge job (deploy.yml `host-converge`): SetHostIntent with the intent and token CI signed
(tools/deploy-state/host_input.py found and checked them) and the Newsletter and platform-runtime images the job's
Deploy run released, then writes `stored` and the stored intent's `etag`. `start` asks for one converge attempt
(StartHostConverge, a new UUID4 each attempt) against that etag, or without `--etag` against the intent the daemon
already stores (the converge-only dispatch, vps-host-converge.yml, which signs nothing). It polls the authenticated
host view (GetNodeStatus `view=host`) every POLL_SECONDS, well inside root's echo wait, until the attempt finished or
the daemon's hold for it ended. A retryable answer (RETRYABLE, or the daemon's UNAVAILABLE) is tried again after
BACKOFF, while a new attempt still has START_RESERVE_SECONDS before `--deadline` (wall-clock seconds since the epoch, so
the job's steps share one budget).

Each run ends with one JSON line and one annotation: a notice for HOST_CONVERGED, HOST_ALREADY_CONVERGED, HOST_PENDING
(the deadline, a broken transport or a hold the daemon did not end: never success; the daemon carries the attempt on
by itself), HOST_UNARMED, HOST_INTENT_UNSUPPORTED (a daemon without the methods), HOST_INTENT_SUPERSEDED,
HOST_INTENT_MISSING and HOST_CONVERGE_DISABLED; a warning with the code otherwise. It always exits 0: the job never
fails Deploy, and it never starts a release, a reconcile or an arm.
"""

import argparse
import hashlib
import json
import os
import re
import sys
import time
import uuid
from collections.abc import Callable
from datetime import datetime
from pathlib import Path

from deploy import Deployment
from release_identity import load_profile
from transport import ReleaseFailure, Transport
from ziyixi_proto.platform.runtime.v1 import runtime_pb as pb
from ziyixi_proto.platform.runtime.v1 import runtime_service_pb as api

ROOT = Path(os.environ.get("BUILD_WORKSPACE_DIRECTORY", Path(__file__).resolve().parents[2]))
TITLE = "VPS host converge"
# Root waits 120 s for an authenticated machine request before it echoes (contracts/host-converge-v1 step 5).
POLL_SECONDS = 10
# One call, its transport retries included (Deployment.call retries a broken transport every 5 s until then).
CALL_SECONDS = 60
BACKOFF = (30, 60, 120, 240)
# A new attempt needs this long before the deadline: drain, fetch and root's `received` come to 480 s at most.
START_RESERVE_SECONDS = 600
# How often a reconcile looks again while a host converge holds releases.
HOLD_POLL_SECONDS = 30
# Past the daemon's hold_expire_time an unfinished attempt is the daemon's to end; after this much more it is pending.
HOLD_GRACE_SECONDS = 90
# The retryable class of contracts/host-converge-v1 fixtures/codes.json (the tests compare): another attempt may answer
# otherwise. UNARMED ends the run (only an arm changes it); the daemon's UNAVAILABLE retries too.
RETRYABLE = frozenset(
    {
        "BINARY_DOWNLOAD_FAILED",
        "BUNDLE_INCOMPLETE",
        "CONVERGE_CLUSTER_UNAVAILABLE",
        "CONVERGE_UPGRADE_HELPER_RUNNING",
        "HOST_BUSY",
        "HOST_CONVERGE_IN_PROGRESS",
        "INTENT_KEYS_UNAVAILABLE",
        "NEWSLETTER_ACTIVE",
        "PRIVATE_LANE_BUSY",
        "RELEASE_ACTIVE",
        "REQUEST_MISSING",
        "TRANSPORT_UNCONFIRMED",
        "UNARMED",
    }
)
SUCCESS = {"CONVERGED": "HOST_CONVERGED", "ALREADY_CONVERGED": "HOST_ALREADY_CONVERGED"}
# What a daemon without the host methods answers: an unknown route NOT_FOUND, no messenger METHOD_NOT_ALLOWED
# (UNIMPLEMENTED), an unknown `view` BAD_REQUEST (INVALID_ARGUMENT).
UNSUPPORTED = frozenset({"NOT_FOUND", "METHOD_NOT_ALLOWED", "BAD_REQUEST"})
# The daemon's refusals of a call that are an answer, not a failure: each ends the run with a notice.
ANSWERS = {
    "HOST_CONVERGE_DISABLED": "HOST_CONVERGE_DISABLED",
    "HOST_INTENT_MISSING": "HOST_INTENT_MISSING",
    "HOST_INTENT_STALE": "HOST_INTENT_SUPERSEDED",
    "ETAG_MISMATCH": "HOST_INTENT_SUPERSEDED",
    **dict.fromkeys(UNSUPPORTED, "HOST_INTENT_UNSUPPORTED"),
}
NOTICES = frozenset({*SUCCESS.values(), *ANSWERS.values(), "HOST_PENDING", "HOST_UNARMED"})
# Deploy's record outputs pin each image as `ghcr.io/<repository>-<service>@sha256:<hex>`.
IMAGE = re.compile(r"ghcr\.io/[a-z0-9._-]+/[a-z0-9._-]+@(sha256:[0-9a-f]{64})")
INTENT = re.compile(r"[!-~]{2,1024}")
TOKEN = re.compile(r"[A-Za-z0-9._-]{1,8192}")
ETAG = re.compile(r"[A-Za-z0-9_-]{1,128}")
# Deployment.call's answer when the transport stayed broken (or the daemon answered 429/5xx) for the whole call.
BROKEN = "RELEASE_OBSERVATION_TIMEOUT"


class Stop(Exception):
    """The run's answer: a code, and whether it is a notice (else a warning)."""

    def __init__(self, code: str, detail: str = "") -> None:
        super().__init__(code)
        self.code, self.detail = code, detail


def _stamp(value: str | None) -> float | None:
    try:
        return datetime.fromisoformat(str(value)).timestamp() if value else None
    except ValueError:
        return None


class Host:
    """The daemon's host methods over the release transport, each call bounded by CALL_SECONDS and the deadline. Its
    clock is the client's: the CLI gives the client the wall clock, so a deadline is seconds since the epoch and the
    daemon's hold_expire_time compares with it."""

    def __init__(
        self,
        client: Deployment,
        *,
        new_id: Callable[[], str] = lambda: str(uuid.uuid4()),
        log: Callable[[str], None] = lambda line: print(line, flush=True),
    ) -> None:
        self.client, self.clock, self.new_id, self.log = client, client.monotonic, new_id, log

    def call[T](self, kind: type[T], method: str, request: object, deadline: float) -> T:
        try:
            return self.client.call_as(kind, method, request, min(deadline, self.clock() + CALL_SECONDS))
        except ReleaseFailure as failure:
            code = str(failure)
            raise Stop(ANSWERS.get(code, code)) from None

    def view(self, deadline: float) -> pb.HostStatus:
        """The host view; HOST_INTENT_UNSUPPORTED from a daemon without it."""
        node = self.call(
            pb.NodeStatus, "GetNodeStatus", api.GetNodeStatusRequest(name="nodeStatus", view="host"), deadline
        )
        if node.host is None:
            raise Stop("HOST_INTENT_UNSUPPORTED")
        return node.host

    def store(self, intent: str, token: str, images: tuple[str, str], deadline: float) -> pb.HostIntent:
        if not INTENT.fullmatch(intent) or not TOKEN.fullmatch(token):
            raise Stop("HOST_INTENT_ARTIFACT_INVALID")
        request = api.SetHostIntentRequest(
            name="hostIntent",
            intent=intent,
            token=token,
            newsletter_image_digest=images[0],
            platform_image_digest=images[1],
        )
        stored = self.call(pb.HostIntent, "SetHostIntent", request, deadline)
        if (
            stored.intent != intent
            or stored.audience_sha256 != hashlib.sha256(intent.encode()).hexdigest()
            or not ETAG.fullmatch(stored.etag or "")
        ):
            raise Stop("HOST_INTENT_ACKNOWLEDGEMENT_INVALID")
        return stored

    def stored_etag(self, deadline: float) -> str:
        """The etag of the intent the daemon stores (the converge-only dispatch)."""
        intent = self.view(deadline).intent
        if intent is None:
            raise Stop("HOST_INTENT_MISSING")
        return intent.etag

    def converge(self, etag: str, deadline: float) -> str:
        """Attempts until one answers for good: the notice HOST_CONVERGED or HOST_ALREADY_CONVERGED, else Stop."""
        for pause in (*BACKOFF, None):
            if deadline - self.clock() < START_RESERVE_SECONDS:
                raise Stop("HOST_PENDING", "no time for an attempt")
            code = self.attempt(etag, deadline)
            if code in SUCCESS:
                return SUCCESS[code]
            if code == "UNARMED":
                raise Stop("HOST_UNARMED")
            if code not in RETRYABLE and code != "UNAVAILABLE":
                raise Stop(code)
            if pause is None or deadline - self.clock() < pause + START_RESERVE_SECONDS:
                raise Stop(code, "retries spent")
            self.log(json.dumps({"event": "vps_host_converge", "retry_after": pause, "code": code}))
            self.client.sleep(pause)
        raise AssertionError("unreachable")

    def attempt(self, etag: str, deadline: float) -> str:
        """One attempt: its refusal, or how it finished (`code`, else `error_code`)."""
        request = api.StartHostConvergeRequest(name="hostConverge", intent_etag=etag, request_id=self.new_id())
        try:
            started = self.call(pb.HostConverge, "StartHostConverge", request, deadline)
        except Stop as stop:
            # The daemon may have started it: the attempt is the daemon's to carry on, never a success here.
            if stop.code == BROKEN:
                raise Stop("HOST_PENDING", "start unconfirmed") from None
            raise
        self.log(json.dumps({"event": "vps_host_converge", "phase": started.phase, "code": started.code}))
        if started.phase == "refused":
            if started.code == "HOST_CONVERGE_IN_PROGRESS":
                self.follow(None, deadline)
            return started.code or "INTERNAL"
        if started.request_id != request.request_id or not started.agent_request_id:
            raise Stop("HOST_CONVERGE_ACKNOWLEDGEMENT_INVALID")
        return self.follow(started, deadline)

    def follow(self, started: pb.HostConverge | None, deadline: float) -> str:
        """Poll the host view until `started` finished (its code), or, for None, until the newest attempt stops holding
        releases. HOST_PENDING at the deadline, past the daemon's hold, or when another attempt replaced it."""
        seen: tuple[object, ...] = ()
        expire: float | None = None
        while True:
            converge, agent = self.observe(deadline)
            if started is not None and converge is not None and converge.request_id != started.request_id:
                raise Stop("HOST_PENDING", "another attempt")
            if converge is not None and started is not None and converge.phase == "finished":
                return converge.code or converge.error_code or "INTERNAL"
            if started is None and (converge is None or converge.hold_expire_time is None):
                return ""
            if converge is not None:
                # An unfinished attempt the daemon no longer holds for gets HOLD_GRACE_SECONDS from when it was seen so.
                expire = _stamp(converge.hold_expire_time) or expire or self.clock()
                matched = agent if agent is not None and agent.request_id == converge.agent_request_id else None
                now = (converge.phase, matched.state if matched else None, matched.code if matched else None)
                if now != seen:
                    seen = now
                    self.log(
                        json.dumps({"event": "vps_host_converge", "phase": now[0], "agent": now[1], "code": now[2]})
                    )
            if expire is not None and self.clock() > expire + HOLD_GRACE_SECONDS:
                raise Stop("HOST_PENDING", "hold ended unanswered")
            if self.clock() + POLL_SECONDS >= deadline:
                raise Stop("HOST_PENDING", "deadline")
            self.client.sleep(POLL_SECONDS)

    def observe(self, deadline: float) -> tuple[pb.HostConverge | None, pb.HostAgentStatus | None]:
        """The newest attempt and root's answer; nothing new while the transport is broken (only the deadline ends the
        wait then, never a success)."""
        try:
            status = self.view(deadline)
        except Stop as stop:
            if stop.code != BROKEN:
                raise
            return None, None
        return status.converge, status.agent


def host_report(client: Deployment, deadline: float) -> dict[str, object]:
    """The host view in a few public fields (fixed codes, states and a count) for the reconcile's report. It never
    raises: the host's state never turns a reconcile red. `read` names why there is no view."""
    try:
        status = Host(client).view(deadline)
    except Stop as stop:
        return {"read": stop.code}
    converge, agent = status.converge, status.agent
    report: dict[str, object] = {"armed": status.armed, "intent": status.intent is not None}
    if converge is not None:
        report |= {
            "converge": converge.phase,
            "code": converge.code or converge.error_code,
            "holding": converge.hold_expire_time is not None,
        }
    if agent is not None:
        report |= {"agent": agent.state, "agent_code": agent.code, "retry_streak": agent.retry_streak}
        if agent.lockout:
            report["lockout"] = agent.lockout
    return report


def report_line(report: dict[str, object]) -> str:
    """The report as one notice: `key=value` pairs of the fields set."""
    fields = " ".join(
        f"{key}={str(value).lower() if isinstance(value, bool) else value}" for key, value in report.items()
    )
    return f"::notice title=VPS host::{fields}"


def holding(client: Deployment, deadline: float) -> bool:
    """Whether a host converge attempt holds releases now, by one read of the host view. A daemon without the view holds
    nothing; an unreadable view says nothing (the daemon refuses a held release itself)."""
    try:
        converge = Host(client).view(deadline).converge
    except Stop:
        return False
    return converge is not None and converge.hold_expire_time is not None


def wait_unheld(client: Deployment, until: float, deadline: float) -> bool:
    """Whether the hold ended by `until`, reading the host view every HOLD_POLL_SECONDS (each read bounded by
    `deadline`)."""
    while holding(client, deadline):
        if client.monotonic() + HOLD_POLL_SECONDS >= until:
            return False
        client.sleep(HOLD_POLL_SECONDS)
    return True


def digest(image: str | None) -> str:
    """The digest of a pinned image Deploy's record named."""
    found = IMAGE.fullmatch(image or "")
    if found is None:
        raise Stop("HOST_IMAGES_INVALID")
    return found[1]


def run(host: Host, args: argparse.Namespace) -> dict[str, str]:
    """The operation's outputs; Stop for every answer but a success."""
    if args.operation == "store":
        intent = (args.intent_dir / "intent.json").read_text(encoding="ascii")
        token = (args.intent_dir / "token").read_text(encoding="ascii")
        images = (digest(args.newsletter_image), digest(args.platform_image))
        stored = host.store(intent, token, images, args.deadline)
        return {"result": "HOST_INTENT_STORED", "stored": "true", "etag": stored.etag}
    etag = args.etag or host.stored_etag(args.deadline)
    return {"result": host.converge(etag, args.deadline)}


def report(operation: str, code: str, detail: str = "") -> None:
    line = json.dumps({"event": "vps_host_converge", "operation": operation, "result": code, "detail": detail or None})
    print(line, flush=True)
    level = "notice" if code in NOTICES or code == "HOST_INTENT_STORED" else "warning"
    print(f"::{level} title={TITLE}::{code}{' ' + detail if detail else ''}", flush=True)


def main(argv: list[str] | None = None, *, host: Host | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n", 1)[0])
    parser.add_argument("operation", choices=("store", "start"))
    parser.add_argument("--deadline", type=float, required=True, help="wall-clock seconds since the epoch")
    parser.add_argument("--intent-dir", type=Path)
    parser.add_argument("--newsletter-image")
    parser.add_argument("--platform-image")
    parser.add_argument("--etag")
    parser.add_argument("--github-output", type=Path)
    args = parser.parse_args(argv)
    outputs = {"stored": "false"} if args.operation == "store" else {}
    try:
        if host is None:
            credentials = {
                name: os.environ.get(name, "")
                for name in ("PLATFORM_ACCESS_CLIENT_ID", "PLATFORM_ACCESS_CLIENT_SECRET", "PLATFORM_DEPLOY_TOKEN")
            }
            transport = Transport(load_profile(ROOT)["vps"]["platform_runtime_host"], credentials)
            host = Host(Deployment(transport, monotonic=time.time))
        outputs |= run(host, args)
        report(args.operation, outputs.pop("result"))
    except Stop as stop:
        report(args.operation, stop.code, stop.detail)
    except ReleaseFailure as failure:
        report(args.operation, str(failure))
    except (OSError, ValueError, KeyError):
        report(args.operation, "HOST_CONVERGE_INPUT_INVALID")
    if args.github_output is not None:
        with args.github_output.open("a", encoding="utf-8") as handle:
            handle.writelines(f"{key}={value}\n" for key, value in sorted(outputs.items()))
    return 0


if __name__ == "__main__":
    sys.exit(main())
