"""observe.py: a Flux release counts only once the status API reports its own Pod running."""

import unittest
from dataclasses import replace
from datetime import datetime
from typing import cast

from deploy import Deployment
from observe import observe
from release_identity import release_id
from transport import ReleaseFailure, Transport
from ziyixi_proto.platform.runtime.v1 import runtime_pb as pb

SOURCE, OLD = "a" * 40, "b" * 40
DIGEST = "sha256:" + "c" * 64
ARTIFACT = "sha256:" + "d" * 64
TIME = "2026-12-21T00:00:00Z"


def node(
    source: str = SOURCE, *, unit: str = "kv-store", state: str = "ready", health: str = "healthy"
) -> pb.NodeStatus:
    """The status API's answer while the daemon's own last release is of no interest here: a held one."""
    evidence = pb.ReleaseTarget(
        workload_key=unit,
        source_sha=source,
        image_digest=DIGEST,
        request_id=release_id(source, standalone=unit),
        generation=3,
    )
    return pb.NodeStatus(
        name="nodeStatus",
        node_key="vps",
        state="degraded",
        observed_at=TIME,
        workloads=(
            pb.WorkloadStatus(
                name="workloads/" + unit,
                workload_key=unit,
                process_state="running",
                admission_state="unsupported",
                health_state=health,
                observed_at=TIME,
                release=pb.ReleaseStatus(
                    state=state, desired=evidence, actual=evidence, observed_at=TIME, observed_generation=3
                ),
            ),
        ),
        current_release=pb.ReleaseSummary(
            name="releases/other", request_id="other", phase="held", etag="1", update_time=TIME
        ),
    )


class Status:
    """The status API's answers in order, the last one repeated."""

    def __init__(self, *answers: pb.NodeStatus) -> None:
        self.answers = list(answers)
        self.calls = 0

    def call(self, binding, _request, *, timeout):
        assert binding.rpc == "GetNodeStatus" and timeout > 0
        self.calls += 1
        return self.answers.pop(0) if len(self.answers) > 1 else self.answers[0]


class Observe(unittest.TestCase):
    def observe(self, *answers: pb.NodeStatus, unit: str = "kv-store") -> tuple[pb.Release, Status]:
        clock = [0.0]
        status = Status(*answers)
        client = Deployment(
            cast(Transport, status),
            monotonic=lambda: clock[0],
            sleep=lambda seconds: clock.__setitem__(0, clock[0] + seconds),
            now=lambda: datetime.fromisoformat(TIME),
        )
        return observe(client, source=SOURCE, digests={unit: DIGEST}, artifact=ARTIFACT, timeout=60), status

    def test_it_waits_for_the_new_pod_and_names_the_artifact(self):
        release, status = self.observe(node(OLD), node(state="degraded"), node())
        self.assertEqual(status.calls, 3)
        identity = release_id(SOURCE, standalone="kv-store")
        self.assertEqual((release.name, release.request_id), ("releases/" + identity, identity))
        self.assertEqual((release.phase, release.etag), ("ready", ARTIFACT))
        self.assertEqual([(item.workload_key, item.image_digest) for item in release.targets], [("kv-store", DIGEST)])

    def test_the_gateways_login_says_nothing_about_its_release(self):
        login = node(unit="codex-gateway", health="degraded")
        self.assertEqual(self.observe(login, unit="codex-gateway")[0].phase, "ready")
        for answer in (node(health="degraded"), node(health="unhealthy")):
            with self.assertRaisesRegex(ReleaseFailure, "^RELEASE_OBSERVATION_TIMEOUT$"):
                self.observe(answer)

    def test_the_old_release_or_a_missing_workload_never_passes(self):
        for answer in (node(OLD), node(state="degraded"), replace(node(), workloads=())):
            with self.assertRaisesRegex(ReleaseFailure, "^RELEASE_OBSERVATION_TIMEOUT$"):
                self.observe(answer)


if __name__ == "__main__":
    unittest.main()
