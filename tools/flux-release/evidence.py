"""The release's receipt, written only once the status API reported it running."""

from __future__ import annotations

import json
import os
from typing import TYPE_CHECKING

from transport import ReleaseFailure

if TYPE_CHECKING:
    from pathlib import Path

    from ziyixi_proto.platform.runtime.v1 import runtime_pb as pb


def write_evidence(path: Path, target: pb.ReleaseTarget, artifact: str) -> None:
    """`target` runs; `artifact` is the digest of the manifests Flux applied for it, the receipt's etag."""
    value = {
        "source_sha": target.source_sha,
        "release": f"releases/{target.request_id}",
        "etag": artifact,
        "phase": "ready",
        "targets": [
            {field: getattr(target, field) for field in ("workload_key", "image_digest", "source_sha", "request_id")}
        ],
    }
    try:
        descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(descriptor, "w") as output:
            json.dump(value, output, separators=(",", ":"))
            output.write("\n")
            output.flush()
            os.fsync(output.fileno())
    except OSError:
        raise ReleaseFailure("RELEASE_EVIDENCE_WRITE_FAILED") from None
