"""Actions pushes a constrained typed release to the daemon, then verifies observed running identities."""

import argparse
import json
import os
import time
from collections.abc import Callable
from datetime import UTC, datetime
from pathlib import Path

from evidence import write_evidence
from release_identity import release_id, release_profile, resume_id, verified_images
from transport import ReleaseFailure, TransientFailure, Transport
from ziyixi_proto.platform.runtime.v1 import runtime_pb as pb
from ziyixi_proto.platform.runtime.v1 import runtime_service_pb as service

ROOT = Path(os.environ.get("BUILD_WORKSPACE_DIRECTORY", Path(__file__).resolve().parents[2]))
BINDINGS = {binding.rpc: binding for binding in service.HTTP_BINDINGS}
# A host converge attempt holds new releases, resumes and repairs until root answers it or its deadline passes (up to
# about an hour; contracts/host-converge-v1): the client asks again every HOLD_PAUSE_SECONDS within its budget.
HOST_HELD = "HOST_CONVERGE_IN_PROGRESS"
HOLD_PAUSE_SECONDS = 30


def fresh(value: str, now: datetime) -> bool:
    try:
        age = (now - datetime.fromisoformat(value)).total_seconds()
        return -30 <= age <= 120
    except (TypeError, ValueError):
        return False


def verified_snapshot(node: pb.NodeStatus, targets: tuple[pb.ReleaseTarget, ...], name: str, now: datetime) -> bool:
    """Source labels alone never pass: require independent actual digest/provenance and adapter readiness."""
    standalone_only = {target.workload_key for target in targets} in ({"codex-gateway"}, {"kv-store"})
    if (not standalone_only and node.state not in {"ready", "degraded"}) or not fresh(node.observed_at, now):
        return False
    summary = node.current_release
    if summary is None or summary.phase != "ready":
        return False
    # Another standalone rollout can own the node summary by the time this workload is observed.
    if not standalone_only and (summary.name != name or summary.request_id != targets[0].request_id):
        return False
    statuses = {item.workload_key: item for item in node.workloads}
    if len(statuses) != len(node.workloads) or not {target.workload_key for target in targets} <= set(statuses):
        return False
    for target in targets:
        item = statuses.get(target.workload_key)
        if (
            item is None
            or item.name != "workloads/" + target.workload_key
            or item.process_state != "running"
            or item.admission_state not in {"accepting", "unsupported"}
            or (
                item.health_state not in {"healthy", "unsupported"}
                and not (
                    item.workload_key == "newsletter"
                    and item.health_state == "degraded"
                    and type(item.unknown_count) is int
                    and item.unknown_count > 0
                )
                # The gateway's degraded health is its login, not its release.
                and not (item.workload_key == "codex-gateway" and item.health_state == "degraded")
            )
            or not fresh(item.observed_at, now)
        ):
            return False
        release = item.release
        if release is None or release.state != "ready" or not fresh(release.observed_at, now):
            return False
        for evidence in (release.desired, release.actual):
            if evidence is None or any(
                getattr(evidence, key) != getattr(target, key)
                for key in ("workload_key", "source_sha", "image_digest", "request_id")
            ):
                return False
        generation = release.desired.generation
        if generation is not None and (
            release.actual.generation != generation or release.observed_generation != generation
        ):
            return False
    return True


def deployed_source(node: pb.NodeStatus, keys: set[str]) -> str | None:
    """The one source the selected workloads' configured release targets name; None before any or when they differ."""
    sources = {
        item.workload_key: item.release.desired.source_sha
        for item in node.workloads
        if item.workload_key in keys and item.release is not None and item.release.desired is not None
    }
    values = set(sources.values())
    return values.pop() if set(sources) == keys and len(values) == 1 else None


class Deployment:
    def __init__(
        self,
        transport: Transport,
        *,
        monotonic: Callable[[], float] = time.monotonic,
        sleep: Callable[[float], None] = time.sleep,
        now: Callable[[], datetime] = lambda: datetime.now(UTC),
    ) -> None:
        self.transport, self.monotonic, self.sleep, self.now = (
            transport,
            monotonic,
            sleep,
            now,
        )
        self.business_state: dict[str, dict[str, object]] = {}

    def call(self, method: str, request: object, deadline: float) -> object:
        while True:
            remaining = deadline - self.monotonic()
            if remaining <= 0:
                raise ReleaseFailure("RELEASE_OBSERVATION_TIMEOUT")
            try:
                result = self.transport.call(BINDINGS[method], request, timeout=min(30, remaining))
            except TransientFailure:
                # Recreate can replace the daemon for minutes. Keep exactly the frozen
                # Create/Resume identity throughout the one overall operation budget.
                self.wait(deadline)
                continue
            if self.monotonic() >= deadline:
                raise ReleaseFailure("RELEASE_OBSERVATION_TIMEOUT")
            return result

    def call_as[T](self, kind: type[T], method: str, request: object, deadline: float) -> T:
        """`call` for an RPC that answers a `kind` message. The bindings decode exactly the RPC's response message,
        so any other answer is an invalid response."""
        result = self.call(method, request, deadline)
        if not isinstance(result, kind):
            raise ReleaseFailure("DEPLOYMENT_RESPONSE_INVALID")
        return result

    def wait(self, deadline: float, seconds: float = 5) -> None:
        remaining = deadline - self.monotonic()
        if remaining <= 0:
            raise ReleaseFailure("RELEASE_OBSERVATION_TIMEOUT")
        self.sleep(min(seconds, remaining))

    def execute(
        self,
        sha: str,
        digests: dict[str, str] | None = None,
        *,
        resume: bool = False,
        timeout: int = 1800,
        gateway_only: bool = False,
        kv_store_only: bool = False,
        expect_current: bool = False,
    ) -> pb.Release:
        if not 30 <= timeout <= 3600:
            raise ReleaseFailure("INVALID_DEPLOYMENT_TIMEOUT")
        if (resume and digests is not None) or (
            not resume
            and (
                digests is None
                or set(digests) not in ({"newsletter", "platform-runtime"}, {"codex-gateway"}, {"kv-store"})
            )
        ):
            raise ReleaseFailure("INVALID_DEPLOYMENT_IMAGES")
        deadline = self.monotonic() + timeout
        standalone: str | None = None
        if kv_store_only or (digests is not None and set(digests) == {"kv-store"}):
            standalone = "kv-store"
        elif gateway_only or (digests is not None and set(digests) == {"codex-gateway"}):
            standalone = "codex-gateway"
        identity = release_id(sha, standalone=standalone)
        name = "releases/" + identity
        # The checks above leave `digests` None exactly when resuming.
        if digests is None:
            release = self.call_as(pb.Release, "GetRelease", service.GetReleaseRequest(name=name), deadline)
            rolled_back(release)
            targets = self.frozen_targets(release, sha, name)
            release = self.resume(release, name, deadline)
        else:
            targets = tuple(
                pb.ReleaseTarget(
                    workload_key=key,
                    source_sha=sha,
                    image_digest=digest,
                    request_id=identity,
                )
                for key, digest in sorted(digests.items())
            )
            release = self.create(identity, targets, expect_current, deadline)
        # The daemon continues a held or failed release by itself after the retry time its intent declares
        # (platform/intent.toml), so a stopped release is observed on within this operation's budget; the code it
        # stopped with is the failure only if it is still stopped when the budget ends.
        stopped = None
        while True:
            rolled_back(release)
            self.validate(release, name, targets)
            stopped = (release.error_code or "RELEASE_HELD") if release.phase in {"held", "failed"} else None
            if release.phase == "ready":
                node = self.call_as(
                    pb.NodeStatus,
                    "GetNodeStatus",
                    service.GetNodeStatusRequest(name="nodeStatus"),
                    deadline,
                )
                verified = verified_snapshot(node, targets, name, self.now())
                if not verified:
                    candidate = self.ready_repair(node, targets, name, deadline)
                    if candidate is not None:
                        release, verified = candidate, True
                if verified:
                    self.business_state = {
                        item.workload_key: {
                            "health_state": item.health_state,
                            **({"unknown_count": item.unknown_count} if item.unknown_count is not None else {}),
                        }
                        for item in node.workloads
                    }
                    return release
            if deadline - self.monotonic() <= 0:
                raise ReleaseFailure(stopped or "RELEASE_OBSERVATION_TIMEOUT")
            try:
                self.wait(deadline)
                release = self.call_as(pb.Release, "GetRelease", service.GetReleaseRequest(name=name), deadline)
            except ReleaseFailure as failure:
                if stopped and str(failure) == "RELEASE_OBSERVATION_TIMEOUT":
                    raise ReleaseFailure(stopped) from None
                raise

    def create(
        self, identity: str, targets: tuple[pb.ReleaseTarget, ...], expect_current: bool, deadline: float
    ) -> pb.Release:
        """Create the release. While an earlier release still holds the daemon's one slot (RELEASE_HELD), the daemon
        is converging it by itself, and while a host converge holds releases (HOST_CONVERGE_IN_PROGRESS) root is
        converging the host; the create waits for either within the operation's budget and asks again."""
        while True:
            expected = None
            if expect_current:
                # The daemon refuses the release if these workloads deploy another source by the time it arrives.
                node = self.call_as(
                    pb.NodeStatus, "GetNodeStatus", service.GetNodeStatusRequest(name="nodeStatus"), deadline
                )
                expected = deployed_source(node, {target.workload_key for target in targets})
            try:
                return self.call_as(
                    pb.Release,
                    "CreateRelease",
                    service.CreateReleaseRequest(
                        release_id=identity,
                        request_id=identity,
                        release=pb.Release(targets=targets),
                        expected_source_sha=expected,
                    ),
                    deadline,
                )
            except ReleaseFailure as failure:
                pause = HOLD_PAUSE_SECONDS if str(failure) == HOST_HELD else 5
                if str(failure) not in {"RELEASE_HELD", HOST_HELD} or deadline - self.monotonic() <= pause:
                    raise
            self.wait(deadline, pause)

    def resume(self, release: pb.Release, name: str, deadline: float) -> pb.Release:
        """Continue a held or failed release with its current etag. While a host converge holds releases the daemon
        refuses (HOST_CONVERGE_IN_PROGRESS): wait, read the release again, and continue it if it is still stopped."""
        while release.phase in {"held", "failed"}:
            request = service.ResumeReleaseRequest(
                name=name, request_id=resume_id(name, release.etag), etag=release.etag
            )
            try:
                return self.call_as(pb.Release, "ResumeRelease", request, deadline)
            except ReleaseFailure as failure:
                if str(failure) != HOST_HELD or deadline - self.monotonic() <= HOLD_PAUSE_SECONDS:
                    raise
            self.wait(deadline, HOLD_PAUSE_SECONDS)
            release = self.call_as(pb.Release, "GetRelease", service.GetReleaseRequest(name=name), deadline)
            rolled_back(release)
        return release

    def ready_repair(
        self, node: pb.NodeStatus, targets: tuple[pb.ReleaseTarget, ...], original_name: str, deadline: float
    ) -> pb.Release | None:
        """Adopt a physically verified later repair of the same frozen images/source."""
        summary = node.current_release
        if summary is None or summary.phase != "ready" or summary.name == original_name:
            return None
        candidate = self.call_as(pb.Release, "GetRelease", service.GetReleaseRequest(name=summary.name), deadline)
        expected = {(x.workload_key, x.source_sha, x.image_digest) for x in targets}
        actual = {(x.workload_key, x.source_sha, x.image_digest) for x in candidate.targets}
        if (
            candidate.source_release is None
            or candidate.phase != "ready"
            or len(candidate.targets) != len(targets)
            or expected != actual
            or any(x.request_id != candidate.request_id or x.generation is not None for x in candidate.targets)
        ):
            return None
        self.validate(candidate, summary.name, candidate.targets)
        if verified_snapshot(node, candidate.targets, candidate.name, self.now()):
            return candidate
        return None

    @staticmethod
    def frozen_targets(release: pb.Release, sha: str, name: str) -> tuple[pb.ReleaseTarget, ...]:
        """Adopt only this source's original configured, strictly decoded creation targets."""
        targets = release.targets
        keys = {target.workload_key for target in targets}
        standalone = next(iter(keys)) if keys in ({"codex-gateway"}, {"kv-store"}) else None
        identity = release_id(sha, standalone=standalone)
        if (
            len(targets) != len(keys)
            or keys not in ({"newsletter", "platform-runtime"}, {"codex-gateway"}, {"kv-store"})
            or any(
                target.source_sha != sha or target.request_id != identity or target.generation is not None
                for target in targets
            )
        ):
            raise ReleaseFailure("RELEASE_ACKNOWLEDGEMENT_INVALID")
        Deployment.validate(release, name, targets)
        return targets

    @staticmethod
    def validate(release: pb.Release, name: str, targets: tuple[pb.ReleaseTarget, ...]) -> None:
        if (
            release.name != name
            or release.request_id != targets[0].request_id
            or not release.phase
            or not release.etag
            or not release.create_time
            or not release.update_time
            or len(release.targets) != len(targets)
        ):
            raise ReleaseFailure("RELEASE_ACKNOWLEDGEMENT_INVALID")
        expected = {target.workload_key: target for target in targets}
        if len({target.workload_key for target in release.targets}) != len(targets):
            raise ReleaseFailure("RELEASE_ACKNOWLEDGEMENT_INVALID")
        for actual in release.targets:
            target = expected.get(actual.workload_key)
            if target is None or actual != target:
                raise ReleaseFailure("RELEASE_ACKNOWLEDGEMENT_INVALID")


def rolled_back(release: pb.Release) -> None:
    """A release the daemon sent back to the previous ready images (platform/intent.toml `rollback_after`) runs those
    images under this commit's identity: this commit is not released again, and a create of it answers with that."""
    if release.error_code == "RELEASE_ROLLED_BACK":
        raise ReleaseFailure("RELEASE_ROLLED_BACK")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source-sha", required=True)
    parser.add_argument("--newsletter-image")
    parser.add_argument("--platform-image")
    parser.add_argument("--codex-gateway-image")
    parser.add_argument("--kv-store-image")
    parser.add_argument(
        "--gateway-only",
        action="store_true",
        help="Resume the independent gateway release",
    )
    parser.add_argument(
        "--kv-store-only",
        action="store_true",
        help="Resume the independent KV store release",
    )
    parser.add_argument(
        "--resume",
        action="store_true",
        help="Explicitly continue the same held operation with its current etag",
    )
    parser.add_argument(
        "--expect-current",
        action="store_true",
        help="Name the workloads' currently deployed source, which the daemon compares before accepting the release",
    )
    parser.add_argument("--timeout", type=int, default=1800)
    parser.add_argument("--evidence-file", type=Path)
    args = parser.parse_args()
    if args.resume and any(
        img is not None
        for img in (args.newsletter_image, args.platform_image, args.codex_gateway_image, args.kv_store_image)
    ):
        parser.error("--resume reads the original frozen images; do not supply new images")
    modes = sum(
        bool(flag)
        for flag in (
            args.codex_gateway_image,
            args.kv_store_image,
            args.newsletter_image or args.platform_image,
        )
    )
    if not args.resume and modes != 1:
        parser.error("select the gateway image, the KV store image, or both paired runtime images")
    transport = None
    try:
        if args.resume:
            profile, digests = release_profile(ROOT, args.source_sha), None
        else:
            selected = (
                {"codex-gateway": args.codex_gateway_image}
                if args.codex_gateway_image
                else {"kv-store": args.kv_store_image}
                if args.kv_store_image
                else {
                    "newsletter": args.newsletter_image,
                    "platform": args.platform_image,
                }
            )
            profile, digests = verified_images(ROOT, args.source_sha, selected)
        credentials = {
            name: os.environ.get(name, "")
            for name in (
                "PLATFORM_ACCESS_CLIENT_ID",
                "PLATFORM_ACCESS_CLIENT_SECRET",
                "PLATFORM_DEPLOY_TOKEN",
            )
        }
        transport = Transport(profile["vps"]["platform_runtime_host"], credentials)
        deployment = Deployment(transport)
        release = deployment.execute(
            args.source_sha,
            digests,
            resume=args.resume,
            timeout=args.timeout,
            gateway_only=args.gateway_only,
            kv_store_only=args.kv_store_only,
            expect_current=args.expect_current,
        )
        if args.evidence_file is not None:
            write_evidence(args.evidence_file, release)
        print(
            json.dumps(
                {
                    "release_id": release.name.split("/")[1],
                    "source_sha": args.source_sha,
                    "phase": release.phase,
                    "business_state": deployment.business_state,
                }
            )
        )
        return 0
    except ReleaseFailure as error:
        print(json.dumps({"error_code": str(error)}))
        return 1
    except ValueError:
        print(json.dumps({"error_code": "RELEASE_CONFIGURATION_INVALID"}))
        return 1
    finally:
        if transport is not None:
            transport.close()


if __name__ == "__main__":
    raise SystemExit(main())
