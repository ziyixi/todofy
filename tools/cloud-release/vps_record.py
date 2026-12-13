"""Record the daemon's independently verified public release receipt in GitHub."""

import argparse
import json
import os
import re
import sys
from pathlib import Path
from uuid import UUID

from api import Api, ReleaseError
from deployments import identity, record_success


def receipt(path: Path) -> dict:
    if path.stat().st_size > 16_384:
        raise ReleaseError("RELEASE_EVIDENCE_INVALID")
    value = json.loads(path.read_text())
    fields = {"source_sha", "release", "etag", "phase", "targets"}
    if not isinstance(value, dict) or set(value) != fields or value["phase"] != "ready":
        raise ReleaseError("RELEASE_EVIDENCE_INVALID")
    identity(os.environ["GITHUB_REPOSITORY"], "platform", value["source_sha"])
    if not re.fullmatch(r"releases/[0-9a-f-]{36}", value["release"]):
        raise ReleaseError("RELEASE_EVIDENCE_INVALID")
    UUID(value["release"].split("/", 1)[1])
    if not isinstance(value["etag"], str) or not value["etag"] or len(value["etag"]) > 128:
        raise ReleaseError("RELEASE_EVIDENCE_INVALID")
    targets = value["targets"]
    if not isinstance(targets, list) or len(targets) not in {1, 2, 3, 4}:
        raise ReleaseError("RELEASE_EVIDENCE_INVALID")
    target_keys = {target.get("workload_key") for target in targets if isinstance(target, dict)}
    if target_keys not in (
        {"newsletter", "platform-runtime"},
        {"codex-gateway"},
        {"kv-store"},
        {"newsletter", "platform-runtime", "codex-gateway"},
        {"newsletter", "platform-runtime", "kv-store"},
        {"newsletter", "platform-runtime", "codex-gateway", "kv-store"},
    ):
        raise ReleaseError("RELEASE_EVIDENCE_INVALID")
    for target in targets:
        if set(target) != {"workload_key", "image_digest", "source_sha", "request_id"}:
            raise ReleaseError("RELEASE_EVIDENCE_INVALID")
        if (
            not re.fullmatch(r"[0-9a-f]{40}", target["source_sha"])
            or (
                target["workload_key"] in {"newsletter", "platform-runtime"}
                and target["source_sha"] != value["source_sha"]
            )
        ) or not re.fullmatch(r"sha256:[0-9a-f]{64}", target["image_digest"]):
            raise ReleaseError("RELEASE_EVIDENCE_INVALID")
        UUID(target["request_id"])
    return value


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--evidence-file", type=Path, required=True)
    args = parser.parse_args()
    try:
        if os.environ.get("GITHUB_REF") != "refs/heads/main":
            raise ReleaseError("MAIN_REQUIRED")
        value = receipt(args.evidence_file)
        app = value["targets"][0]["workload_key"] if len(value["targets"]) == 1 else "platform"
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
