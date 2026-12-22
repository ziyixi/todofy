"""Whether every VPS service runs the release its own ConfigMap names: Personal cloud reconcile's VPS comparison.

Flux puts a changed object back by itself every ten minutes, so this waits once for a service that is being replaced
and then names what still differs: `VPS_WORKLOAD_UNSETTLED <workload>` lines, exit 1.
"""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path

from cloud_profile import load_profile
from release_identity import UNITS, workload_key
from status import Status, connect, current, settled
from transport import ReleaseFailure

ROOT = Path(os.environ.get("BUILD_WORKSPACE_DIRECTORY", Path(__file__).resolve().parents[2]))
# A Newsletter that is stopping has up to half an hour to finish its step.
TIMEOUT_SECONDS = 2100
PAUSE_SECONDS = 30


def unsettled(status: Status, timeout: float = TIMEOUT_SECONDS) -> list[str]:
    """The services that do not run their release, after giving them `timeout` to."""
    expected = sorted(workload_key(unit) for unit in UNITS)
    deadline = status.monotonic() + timeout
    while True:
        found, now = current(status.node(deadline), status.now()), status.now()
        left = [key for key in expected if key not in found or not settled(found[key], now)]
        if not left or deadline - status.monotonic() <= PAUSE_SECONDS:
            return left
        status.wait(deadline, PAUSE_SECONDS)


def main() -> int:
    try:
        left = unsettled(connect(load_profile(ROOT)))
    except (ReleaseFailure, ValueError) as error:
        code = str(error) if isinstance(error, ReleaseFailure) else "RELEASE_CONFIGURATION_INVALID"
        print(json.dumps({"error_code": code}))
        return 1
    for key in left:
        print("VPS_WORKLOAD_UNSETTLED " + key)
    print(json.dumps({"workloads": len(UNITS), "unsettled": len(left)}))
    return 1 if left else 0


if __name__ == "__main__":
    sys.exit(main())
