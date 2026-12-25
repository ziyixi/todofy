"""A synthetic status API: one node whose workloads run their releases."""

from datetime import datetime

from release_identity import UNITS, release_id, workload_key
from status import Status
from ziyixi_proto.platform.runtime.v1 import runtime_pb as pb

SOURCE, OLD = "a" * 40, "b" * 40
DIGEST = "sha256:" + "c" * 64
TIME = "2026-12-21T00:00:00Z"
NOW = datetime.fromisoformat(TIME)


def target(unit: str = "books-convert", source: str = SOURCE) -> pb.ReleaseTarget:
    return pb.ReleaseTarget(
        workload_key=workload_key(unit), source_sha=source, image_digest=DIGEST, request_id=release_id(source, unit)
    )


def workload(unit: str = "books-convert", source: str = SOURCE) -> pb.WorkloadStatus:
    release = target(unit, source)
    release = pb.ReleaseTarget(
        workload_key=release.workload_key,
        source_sha=source,
        image_digest=DIGEST,
        request_id=release.request_id,
        generation=3,
    )
    return pb.WorkloadStatus(
        name="workloads/" + release.workload_key,
        workload_key=release.workload_key,
        process_state="running",
        admission_state="accepting" if unit == "newsletter" else "unsupported",
        health_state="healthy",
        observed_at=TIME,
        release=pb.ReleaseStatus(
            state="ready", desired=release, actual=release, observed_at=TIME, observed_generation=3
        ),
    )


def node(*workloads: pb.WorkloadStatus) -> pb.NodeStatus:
    """The API's answer; every unit's workload unless the test names its own."""
    return pb.NodeStatus(
        name="nodeStatus",
        node_key="vps",
        state="ready",
        observed_at=TIME,
        workloads=workloads or tuple(workload(unit) for unit in UNITS),
    )


class Answers:
    """The status API's answers in order, the last one repeated; an exception among them is raised."""

    def __init__(self, *answers: pb.NodeStatus | Exception) -> None:
        self.answers = list(answers)
        self.calls = 0

    def node(self, timeout: float) -> pb.NodeStatus:
        assert 0 < timeout <= 30
        self.calls += 1
        answer = self.answers.pop(0) if len(self.answers) > 1 else self.answers[0]
        if isinstance(answer, Exception):
            raise answer
        return answer


def status(answers: Answers) -> Status:
    """The client on a clock that only its own waits move."""
    clock = [0.0]
    return Status(
        answers,
        monotonic=lambda: clock[0],
        sleep=lambda seconds: clock.__setitem__(0, clock[0] + seconds),
        now=lambda: NOW,
    )
