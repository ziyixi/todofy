"""Record a VPS release's verified public receipt (tools/flux-release/observe.py) as a GitHub deployment."""

import argparse
import json
import os
import re
import sys
from pathlib import Path
from uuid import UUID

from api import Api, ReleaseError
from deployments import identity, record_success

# The deployment each workload's release is recorded under.
APPS = {
    "codex-gateway": "codex-gateway",
    "kv-store": "kv-store",
    "newsletter": "newsletter",
    "platform-runtime": "platform",
}


def receipt(path: Path) -> tuple[str, dict]:
    """The deployment's app and the receipt, whose one target must be the release it names."""
    if path.stat().st_size > 16_384:
        raise ReleaseError("RELEASE_EVIDENCE_INVALID")
    value = json.loads(path.read_text())
    fields = {"source_sha", "release", "etag", "phase", "targets"}
    if not isinstance(value, dict) or set(value) != fields or value["phase"] != "ready":
        raise ReleaseError("RELEASE_EVIDENCE_INVALID")
    if not re.fullmatch(r"sha256:[0-9a-f]{64}", value["etag"]) or len(value["targets"]) != 1:
        raise ReleaseError("RELEASE_EVIDENCE_INVALID")
    (target,) = value["targets"]
    if set(target) != {"workload_key", "image_digest", "source_sha", "request_id"} or (
        target["workload_key"] not in APPS
        or target["source_sha"] != value["source_sha"]
        or value["release"] != "releases/" + str(UUID(target["request_id"]))
        or not re.fullmatch(r"sha256:[0-9a-f]{64}", target["image_digest"])
    ):
        raise ReleaseError("RELEASE_EVIDENCE_INVALID")
    app = APPS[target["workload_key"]]
    identity(os.environ["GITHUB_REPOSITORY"], app, value["source_sha"])
    return app, value


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--evidence-file", type=Path, required=True)
    args = parser.parse_args()
    try:
        if os.environ.get("GITHUB_REF") != "refs/heads/main":
            raise ReleaseError("MAIN_REQUIRED")
        app, value = receipt(args.evidence_file)
        repository = os.environ["GITHUB_REPOSITORY"]
        run_url = "https://github.com/" + repository + "/actions/runs/" + os.environ["GITHUB_RUN_ID"]
        identifier = record_success(
            Api("github", os.environ.get("GH_TOKEN", "")),
            repository,
            app,
            value["source_sha"],
            evidence={"runtime": value},
            run_url=run_url,
        )
        print(
            json.dumps(
                {
                    "deployment_id": identifier,
                    "app": app,
                    "source_sha": value["source_sha"],
                    "verified": True,
                }
            )
        )
        return 0
    except (ReleaseError, OSError, KeyError, ValueError, TypeError):
        print(json.dumps({"error_code": "VPS_DEPLOYMENT_RECORD_FAILED"}))
        return 1


if __name__ == "__main__":
    sys.exit(main())
