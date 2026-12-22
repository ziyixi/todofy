"""Wait until the cluster runs the release Flux took, then write its receipt.

    observe.py --unit kv-store --source <commit> --image <image@digest> --artifact <sha256:…> --evidence-file <path>

The status API answers for the running Pod: its image digest, the commit it was built from and the release it was
started for must all be this release's. The receipt names them and the artifact Flux took, as its etag;
tools/cloud-release/vps_record.py records it.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
from pathlib import Path

from evidence import write_evidence
from release_identity import UNITS, release_id, verified_image, workload_key
from status import Status, connect, running, stopped
from transport import ReleaseFailure
from ziyixi_proto.platform.runtime.v1 import runtime_pb as pb

ROOT = Path(os.environ.get("BUILD_WORKSPACE_DIRECTORY", Path(__file__).resolve().parents[2]))
# Flux looks for a new artifact every minute; the rest is the Pod's own start, the KV store's restore included.
TIMEOUT_SECONDS = 1200
# The old Pod of these first finishes its work: Newsletter the step it is in, the gateway its open conversations.
DRAINING_SECONDS = 3000
DRAINING = ("codex-gateway", "newsletter")
# The release's own Pod still ends this long after it first did: it will not start, and the releases behind it go on.
STOPPED_SECONDS = 300


def observe(status: Status, target: pb.ReleaseTarget, timeout: float) -> None:
    """Returns once the status API reports the release running; ends early when its Pod keeps ending."""
    deadline = status.monotonic() + timeout
    first: float | None = None
    while not running(node := status.node(deadline), target, status.now()):
        if stopped(node, target, status.now()):
            first = status.monotonic() if first is None else first
            if status.monotonic() - first >= STOPPED_SECONDS:
                raise ReleaseFailure("RELEASE_DOES_NOT_START")
        status.wait(deadline)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    parser.add_argument("--unit", choices=sorted(UNITS), required=True)
    for name in ("--source", "--image", "--artifact"):
        parser.add_argument(name, required=True)
    parser.add_argument("--evidence-file", type=Path, required=True)
    arguments = parser.parse_args(sys.argv[1:] if argv is None else argv)
    unit = arguments.unit
    try:
        if not re.fullmatch(r"sha256:[0-9a-f]{64}", arguments.artifact):
            raise ReleaseFailure("RELEASE_CONFIGURATION_INVALID")
        profile, digest = verified_image(ROOT, unit, arguments.image)
        target = pb.ReleaseTarget(
            workload_key=workload_key(unit),
            source_sha=arguments.source,
            image_digest=digest,
            request_id=release_id(arguments.source, unit),
        )
        observe(connect(profile), target, DRAINING_SECONDS if unit in DRAINING else TIMEOUT_SECONDS)
        write_evidence(arguments.evidence_file, target, arguments.artifact)
    except ReleaseFailure as error:
        print(json.dumps({"error_code": str(error)}))
        return 1
    except ValueError:
        print(json.dumps({"error_code": "RELEASE_CONFIGURATION_INVALID"}))
        return 1
    print(json.dumps({"release_id": target.request_id, "source_sha": arguments.source, "phase": "ready"}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
