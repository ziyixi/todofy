"""Public deployment receipt, written only after independent runtime verification."""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import TYPE_CHECKING

from transport import ReleaseFailure

if TYPE_CHECKING:
    from ziyixi_proto.platform.runtime.v1 import runtime_pb as pb


def write_evidence(path: Path, release: pb.Release) -> None:
    if release.phase != "ready" or not release.targets:
        raise ReleaseFailure("RELEASE_EVIDENCE_INVALID")
    source = next(
        (target for target in release.targets if target.workload_key == "platform-runtime"),
        release.targets[0],
    )
    value = {
        "source_sha": source.source_sha,
        "release": release.name,
        "etag": release.etag,
        "phase": "ready",
        "targets": [
            {
                field: getattr(target, field)
                for field in (
                    "workload_key",
                    "image_digest",
                    "source_sha",
                    "request_id",
                )
            }
            for target in release.targets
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
