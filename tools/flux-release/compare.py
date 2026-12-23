"""Whether every VPS service runs the release its own ConfigMap names: Personal cloud reconcile's VPS comparison.

Flux puts a changed object back by itself every ten minutes, so this waits once for a service that is being replaced
and then names what still differs: `VPS_WORKLOAD_UNSETTLED <workload>` lines, exit 1.

A new service without a release is not waited for: `VPS_WORKLOAD_UNRELEASED <workload>`, which is no drift. Its first
release may itself wait for what is applied only after this comparison, such as the bucket of the Worker it calls.
"""

from __future__ import annotations

import json
import os
import sys
from collections.abc import Collection
from pathlib import Path

from cloud_profile import load_profile
from release_identity import UNITS, workload_key
from status import Status, connect, current, settled
from transport import ReleaseFailure
from ziyixi_proto.platform.runtime.v1 import runtime_pb as pb

ROOT = Path(os.environ.get("BUILD_WORKSPACE_DIRECTORY", Path(__file__).resolve().parents[2]))
# A Newsletter that is stopping has up to half an hour to finish its step.
TIMEOUT_SECONDS = 2100
PAUSE_SECONDS = 30
# The file that holds releases.json of the deploy-state branch (tools/deploy-state/README.md).
RELEASES = "DEPLOY_RELEASES"


def never_released(releases: dict) -> set[str]:
    """The workloads of the services without a verified release on record."""
    return {workload_key(unit) for unit in UNITS if "source" not in releases["units"].get(unit, {})}


def _missing(item: pb.WorkloadStatus | None) -> bool:
    return item is None or item.release is None or item.release.state == "missing"


def compare(
    status: Status, unrecorded: Collection[str] = (), timeout: float = TIMEOUT_SECONDS
) -> tuple[list[str], list[str]]:
    """The services that do not run their release, after giving them `timeout` to, and those of `unrecorded` that are
    not there at all, which nobody waits for."""
    expected = sorted(workload_key(unit) for unit in UNITS)
    deadline = status.monotonic() + timeout
    while True:
        found, now = current(status.node(deadline), status.now()), status.now()
        left = [key for key in expected if key not in found or not settled(found[key], now)]
        unreleased = [key for key in left if key in unrecorded and _missing(found.get(key))]
        unsettled = [key for key in left if key not in unreleased]
        if not unsettled or deadline - status.monotonic() <= PAUSE_SECONDS:
            return unsettled, unreleased
        status.wait(deadline, PAUSE_SECONDS)


def main() -> int:
    try:
        unrecorded = never_released(json.loads(Path(os.environ[RELEASES]).read_text()))
        unsettled, unreleased = compare(connect(load_profile(ROOT)), unrecorded)
    except (ReleaseFailure, OSError, LookupError, TypeError, ValueError) as error:
        code = str(error) if isinstance(error, ReleaseFailure) else "RELEASE_CONFIGURATION_INVALID"
        print(json.dumps({"error_code": code}))
        return 1
    for key in unsettled:
        print("VPS_WORKLOAD_UNSETTLED " + key)
    for key in unreleased:
        print("VPS_WORKLOAD_UNRELEASED " + key)
    print(json.dumps({"workloads": len(UNITS), "unsettled": len(unsettled), "unreleased": len(unreleased)}))
    return 1 if unsettled else 0


if __name__ == "__main__":
    sys.exit(main())
