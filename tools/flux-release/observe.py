"""Wait until the cluster runs the release Flux took, then write its receipt.

    observe.py --unit kv-store --source <commit> --image <image@digest> --artifact <sha256:…> --evidence-file <path>

The status API answers for the running Pod: its image digest, the commit it was built from and the release it was
started for must all be this release's. The receipt has the shape the daemon's releases have, with the artifact's digest
as its etag; tools/cloud-release/vps_record.py records it.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
from pathlib import Path

from deploy import Deployment, workloads_verified
from evidence import write_evidence
from release_identity import release_id, verified_images
from transport import ReleaseFailure, Transport
from ziyixi_proto.platform.runtime.v1 import runtime_pb as pb
from ziyixi_proto.platform.runtime.v1 import runtime_service_pb as service

ROOT = Path(os.environ.get("BUILD_WORKSPACE_DIRECTORY", Path(__file__).resolve().parents[2]))
# Flux looks for a new artifact every minute; the rest is the Pod's own start, the KV store's restore included.
TIMEOUT_SECONDS = 1200
# The old gateway Pod first finishes its open conversations.
DRAINING_SECONDS = 3000
DRAINING = ("codex-gateway",)
CREDENTIALS = ("PLATFORM_ACCESS_CLIENT_ID", "PLATFORM_ACCESS_CLIENT_SECRET", "PLATFORM_DEPLOY_TOKEN")


def observe(
    client: Deployment, *, source: str, digests: dict[str, str], artifact: str, timeout: float = TIMEOUT_SECONDS
) -> pb.Release:
    """The release as the receipt records it, once the status API reports it running."""
    ((unit, digest),) = digests.items()
    identity = release_id(source, standalone=unit)
    targets = (pb.ReleaseTarget(workload_key=unit, source_sha=source, image_digest=digest, request_id=identity),)
    deadline = client.monotonic() + timeout
    while True:
        node = client.call_as(pb.NodeStatus, "GetNodeStatus", service.GetNodeStatusRequest(name="nodeStatus"), deadline)
        if workloads_verified(node, targets, client.now()):
            return pb.Release(
                name="releases/" + identity, request_id=identity, etag=artifact, phase="ready", targets=targets
            )
        client.wait(deadline)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    for name in ("--unit", "--source", "--image", "--artifact"):
        parser.add_argument(name, required=True)
    parser.add_argument("--evidence-file", type=Path, required=True)
    arguments = parser.parse_args(sys.argv[1:] if argv is None else argv)
    try:
        if not re.fullmatch(r"sha256:[0-9a-f]{64}", arguments.artifact):
            raise ReleaseFailure("RELEASE_CONFIGURATION_INVALID")
        profile, digests = verified_images(ROOT, arguments.source, {arguments.unit: arguments.image})
        transport = Transport(
            profile["vps"]["platform_runtime_host"], {name: os.environ.get(name, "") for name in CREDENTIALS}
        )
        release = observe(
            Deployment(transport),
            source=arguments.source,
            digests=digests,
            artifact=arguments.artifact,
            timeout=DRAINING_SECONDS if arguments.unit in DRAINING else TIMEOUT_SECONDS,
        )
        write_evidence(arguments.evidence_file, release)
    except ReleaseFailure as error:
        print(json.dumps({"error_code": str(error)}))
        return 1
    except ValueError:
        print(json.dumps({"error_code": "RELEASE_CONFIGURATION_INVALID"}))
        return 1
    print(json.dumps({"release_id": release.request_id, "source_sha": arguments.source, "phase": release.phase}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
