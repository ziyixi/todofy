"""Actions actively compares, repairs or explicitly resumes the accepted immutable runtime.

It also reports the host converge (contracts/host-converge-v1) from the daemon's authenticated host view, as one
notice; the host's state never fails it, and it never starts a host converge. While a host converge attempt holds
releases (HOST_CONVERGE_IN_PROGRESS), a repair waits for the hold to end while REPAIR_RESERVE_SECONDS of its budget
remain, then answers `not_compared`; an explicit resume waits like Deploy's release client and fails when its budget
ends."""

import argparse
import json
import os
import re
from collections.abc import Mapping
from pathlib import Path
from uuid import uuid4

from deploy import HOST_HELD, Deployment, verified_snapshot
from evidence import write_evidence
from host_converge import HOLD_POLL_SECONDS, holding, host_report, report_line, wait_unheld
from release_identity import load_profile
from transport import ReleaseFailure, Transport
from ziyixi_proto.platform.runtime.v1 import runtime_pb as pb
from ziyixi_proto.platform.runtime.v1 import runtime_service_pb as api

ROOT = Path(os.environ.get("BUILD_WORKSPACE_DIRECTORY", Path(__file__).resolve().parents[2]))
UUID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")
# The part of a repair's budget kept for the repair itself: a host converge hold is waited out only before then.
REPAIR_RESERVE_SECONDS = 900


def frozen(client: Deployment, release: pb.Release, name: str) -> tuple[pb.ReleaseTarget, ...]:
    targets = release.targets
    keys = {x.workload_key for x in targets}
    if (
        len(targets) != len(keys)
        or keys
        not in (
            {"newsletter", "platform-runtime"},
            {"codex-gateway"},
            {"kv-store"},
            {"newsletter", "platform-runtime", "codex-gateway"},
            {"newsletter", "platform-runtime", "kv-store"},
            {"newsletter", "platform-runtime", "codex-gateway", "kv-store"},
        )
        or any(x.request_id != release.request_id or x.generation is not None for x in targets)
    ):
        raise ReleaseFailure("RELEASE_ACKNOWLEDGEMENT_INVALID")
    client.validate(release, name, targets)
    return targets


def observe(
    client: Deployment,
    release: pb.Release,
    name: str,
    targets: tuple[pb.ReleaseTarget, ...],
    *,
    source_name: str,
    deadline: float,
    evidence_file: Path | None,
) -> dict[str, str]:
    # The daemon continues a held or failed release by itself (platform/intent.toml); its code is the failure only if
    # it is still stopped when the budget ends.
    stopped = None
    while True:
        client.validate(release, name, targets)
        if release.source_release != source_name:
            raise ReleaseFailure("RELEASE_ACKNOWLEDGEMENT_INVALID")
        stopped = (release.error_code or "RELEASE_HELD") if release.phase in {"held", "failed"} else None
        if release.phase == "ready":
            node = client.call_as(pb.NodeStatus, "GetNodeStatus", api.GetNodeStatusRequest(name="nodeStatus"), deadline)
            if verified_snapshot(node, targets, name, client.now()):
                if evidence_file is not None:
                    write_evidence(evidence_file, release)
                return {
                    "result": "repaired",
                    "release": name,
                    "source_release": source_name,
                    "source_sha": targets[0].source_sha,
                    "state": "ready",
                }
        if client.monotonic() >= deadline:
            raise ReleaseFailure(stopped or "RELEASE_OBSERVATION_TIMEOUT")
        try:
            client.wait(deadline)
            release = client.call_as(pb.Release, "GetRelease", api.GetReleaseRequest(name=name), deadline)
        except ReleaseFailure as failure:
            if stopped and str(failure) == "RELEASE_OBSERVATION_TIMEOUT":
                raise ReleaseFailure(stopped) from None
            raise


def execute(
    client: Deployment,
    operation: str,
    request_id: str,
    timeout: float = 1800,
    *,
    evidence_file: Path | None = None,
    release_name: str | None = None,
) -> Mapping[str, object]:
    deadline = client.monotonic() + timeout
    if operation == "resume":
        return resume(client, request_id, release_name, deadline, evidence_file)
    while True:
        plan = client.call_as(
            pb.ReconcilePlan, "GetReconcilePlan", api.GetReconcilePlanRequest(name="reconcilePlan"), deadline
        )
        summary = plan_summary(plan)
        if operation == "plan":
            return {**summary, "host": host_report(client, deadline)}
        if plan.state not in {"clean", "repairable"}:
            raise ReleaseFailure(plan.reason_code or "RECONCILE_MANUAL_REQUIRED")
        if plan.state == "clean":
            return {**summary, "result": "no_change"}
        if not holding(client, deadline):
            try:
                return repair(client, plan, summary, request_id, deadline, evidence_file=evidence_file)
            except ReleaseFailure as failure:
                if str(failure) != HOST_HELD:
                    raise
                client.wait(deadline, HOLD_POLL_SECONDS)
        # A converge's hold ends when root answers it or by the daemon's deadline; the plan is read again after it.
        until = deadline - REPAIR_RESERVE_SECONDS
        if client.monotonic() >= until or not wait_unheld(client, until, deadline):
            return {**summary, "result": "not_compared", "reason_code": HOST_HELD}


def plan_summary(plan: pb.ReconcilePlan) -> dict[str, object]:
    summary: dict[str, object] = {
        "state": plan.state,
        "changes": [
            {
                "resource_key": x.resource_key,
                "action": x.action,
                "reason_code": x.reason_code,
            }
            for x in plan.changes
        ],
    }
    if plan.base_release:
        summary["base_release"] = plan.base_release
    if plan.reason_code:
        summary["reason_code"] = plan.reason_code
    return summary


def resume(
    client: Deployment, request_id: str, release_name: str | None, deadline: float, evidence_file: Path | None
) -> Mapping[str, object]:
    if (
        not isinstance(release_name, str)
        or not release_name.startswith("releases/")
        or not UUID.fullmatch(release_name[9:])
    ):
        raise ReleaseFailure("INVALID_RECONCILIATION_RELEASE")
    release = client.call_as(pb.Release, "GetRelease", api.GetReleaseRequest(name=release_name), deadline)
    targets = frozen(client, release, release_name)
    if not release.source_release:
        raise ReleaseFailure("RECONCILIATION_RELEASE_REQUIRED")
    source_name = release.source_release
    while release.phase in {"held", "failed"}:
        request = api.ResumeReleaseRequest(name=release_name, etag=release.etag, request_id=request_id)
        try:
            release = client.call_as(pb.Release, "ResumeRelease", request, deadline)
        except ReleaseFailure as failure:
            # A host converge holds releases: wait like the release client, and fail with the code when the budget ends.
            if str(failure) != HOST_HELD or not wait_unheld(client, deadline, deadline):
                raise
            release = client.call_as(pb.Release, "GetRelease", api.GetReleaseRequest(name=release_name), deadline)
    return observe(
        client,
        release,
        release_name,
        targets,
        source_name=source_name,
        deadline=deadline,
        evidence_file=evidence_file,
    )


def repair(
    client: Deployment,
    plan: pb.ReconcilePlan,
    summary: dict[str, object],
    request_id: str,
    deadline: float,
    *,
    evidence_file: Path | None,
) -> Mapping[str, object]:
    source = client.call_as(pb.Release, "GetRelease", api.GetReleaseRequest(name=plan.base_release), deadline)
    originals = frozen(client, source, plan.base_release)
    if source.phase != "ready" or source.etag != plan.base_etag:
        raise ReleaseFailure("RECONCILE_PLAN_CHANGED")
    release = client.call_as(
        pb.Release,
        "ReconcileRelease",
        api.ReconcileReleaseRequest(
            name=plan.base_release,
            etag=plan.base_etag,
            fingerprint=plan.fingerprint,
            request_id=request_id,
        ),
        deadline,
    )
    if release.name == source.name:
        return {**summary, "result": "no_change"}
    # Independent ready releases are combined by the server's accepted ledger.
    # Every target from the triggering release must retain its frozen source and image.
    targets = frozen(client, release, release.name)
    retained = {(x.workload_key, x.source_sha, x.image_digest) for x in targets}
    if not {(x.workload_key, x.source_sha, x.image_digest) for x in originals} <= retained:
        raise ReleaseFailure("RELEASE_ACKNOWLEDGEMENT_INVALID")
    return observe(
        client,
        release,
        "releases/" + request_id,
        targets,
        source_name=source.name,
        deadline=deadline,
        evidence_file=evidence_file,
    )


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--operation", choices=("plan", "repair", "resume"), required=True)
    parser.add_argument("--request-id", default=None)
    parser.add_argument("--release-name")
    parser.add_argument("--evidence-file", type=Path)
    args = parser.parse_args()
    request_id = args.request_id or str(uuid4())
    transport = None
    try:
        if not UUID.fullmatch(request_id):
            raise ReleaseFailure("INVALID_RECONCILIATION_IDENTITY")
        if args.operation != "resume" and args.release_name is not None:
            raise ReleaseFailure("UNEXPECTED_RECONCILIATION_RELEASE")
        profile = load_profile(ROOT)
        credentials = {
            name: os.environ.get(name, "")
            for name in (
                "PLATFORM_ACCESS_CLIENT_ID",
                "PLATFORM_ACCESS_CLIENT_SECRET",
                "PLATFORM_DEPLOY_TOKEN",
            )
        }
        transport = Transport(profile["vps"]["platform_runtime_host"], credentials)
        result = execute(
            Deployment(transport),
            args.operation,
            request_id,
            evidence_file=args.evidence_file,
            release_name=args.release_name,
        )
        print(json.dumps({"event": "vps_reconcile", **result}, separators=(",", ":")))
        host = result.get("host")
        if isinstance(host, dict):
            print(report_line(host))
        if result.get("result") == "not_compared":
            print(f"::notice title=VPS reconcile::not compared: {HOST_HELD}")
        return 0
    except (ReleaseFailure, ValueError, OSError) as error:
        code = str(error) if isinstance(error, ReleaseFailure) else "INVALID_RECONCILIATION_INPUT"
        print(json.dumps({"event": "vps_reconcile", "status": "failed", "error_code": code}))
        return 1
    finally:
        if transport is not None:
            transport.close()


if __name__ == "__main__":
    raise SystemExit(main())
