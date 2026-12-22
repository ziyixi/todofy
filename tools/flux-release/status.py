"""The VPS's status API as Deploy and the reconcile read it: whether the running Pods are the release they should be."""

import os
import time
from collections.abc import Callable
from datetime import UTC, datetime

from transport import CREDENTIALS, ReleaseFailure, TransientFailure, Transport
from ziyixi_proto.platform.runtime.v1 import runtime_pb as pb


def fresh(value: str, now: datetime) -> bool:
    try:
        age = (now - datetime.fromisoformat(value)).total_seconds()
        return -30 <= age <= 120
    except (TypeError, ValueError):
        return False


def current(node: pb.NodeStatus, now: datetime) -> dict[str, pb.WorkloadStatus]:
    """The workloads by key; none when the answer is old or names one twice."""
    statuses = {item.workload_key: item for item in node.workloads}
    return statuses if fresh(node.observed_at, now) and len(statuses) == len(node.workloads) else {}


def _identity(target: pb.ReleaseTarget) -> tuple[str | None, ...]:
    return target.workload_key, target.source_sha, target.image_digest, target.request_id


def settled(item: pb.WorkloadStatus, now: datetime) -> bool:
    """The workload runs exactly the release its own ConfigMap names, and is well enough to serve."""
    release = item.release
    if (
        item.name != "workloads/" + item.workload_key
        or item.process_state != "running"
        or item.admission_state not in {"accepting", "unsupported"}
        or not _healthy(item)
        or not fresh(item.observed_at, now)
        or release is None
        or release.state != "ready"
        or not fresh(release.observed_at, now)
        or release.desired is None
        or release.actual is None
    ):
        return False
    generation = release.desired.generation
    return _identity(release.desired) == _identity(release.actual) and (
        generation is None or {release.actual.generation, release.observed_generation} == {generation}
    )


def _healthy(item: pb.WorkloadStatus) -> bool:
    if item.health_state in {"healthy", "unsupported"}:
        return True
    if item.health_state != "degraded":
        return False
    # The gateway's degraded health is its login, and Newsletter's a delivery whose outcome is unknown: neither is
    # about the release.
    return item.workload_key == "codex-gateway" or (
        item.workload_key == "newsletter" and type(item.unknown_count) is int and item.unknown_count > 0
    )


def running(node: pb.NodeStatus, target: pb.ReleaseTarget, now: datetime) -> bool:
    """The target's workload is settled on exactly this commit, image and request."""
    item = current(node, now).get(target.workload_key)
    return (
        item is not None
        and settled(item, now)
        and item.release is not None
        and item.release.desired is not None
        and _identity(item.release.desired) == _identity(target)
    )


def stopped(node: pb.NodeStatus, target: pb.ReleaseTarget, now: datetime) -> bool:
    """The target is what the workload should run, and its Pod has ended rather than being on its way."""
    item = current(node, now).get(target.workload_key)
    return (
        item is not None
        and item.process_state == "stopped"
        and item.release is not None
        and item.release.desired is not None
        and _identity(item.release.desired) == _identity(target)
    )


class Status:
    """Reads the node's status until a deadline; the API restarts with its own release, so a lost answer is asked
    for again."""

    def __init__(
        self,
        transport: Transport,
        *,
        monotonic: Callable[[], float] = time.monotonic,
        sleep: Callable[[float], None] = time.sleep,
        now: Callable[[], datetime] = lambda: datetime.now(UTC),
    ) -> None:
        self.transport, self.monotonic, self.sleep, self.now = transport, monotonic, sleep, now

    def node(self, deadline: float) -> pb.NodeStatus:
        while True:
            remaining = deadline - self.monotonic()
            if remaining <= 0:
                raise ReleaseFailure("RELEASE_OBSERVATION_TIMEOUT")
            try:
                return self.transport.node(min(30, remaining))
            except TransientFailure:
                self.wait(deadline)

    def wait(self, deadline: float, seconds: float = 5) -> None:
        remaining = deadline - self.monotonic()
        if remaining <= 0:
            raise ReleaseFailure("RELEASE_OBSERVATION_TIMEOUT")
        self.sleep(min(seconds, remaining))


def connect(profile: dict) -> Status:
    """The status API of the profile's VPS, with this job's Access identity."""
    host = profile["vps"]["platform_runtime_host"]
    return Status(Transport(host, {name: os.environ.get(name, "") for name in CREDENTIALS}))
