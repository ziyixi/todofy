"""Bake a Go service's identity (and its Access policy, once resources.toml has one) into its image's last layer."""

import argparse
import json
import re
import tomllib
from pathlib import Path

from ziyixi_access import AccessVerifier

if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--app", required=True)
    parser.add_argument("--status", type=Path, required=True)
    parser.add_argument("--profile", type=Path, required=True)
    parser.add_argument("--resources", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--labels", type=Path, required=True)
    args = parser.parse_args()
    status = dict(line.split(" ", 1) for line in args.status.read_text().splitlines())
    sha = status.get("BUILD_EMBED_LABEL") or "0" * 40
    if not re.fullmatch("[0-9a-f]{40}", sha):
        raise ValueError("Build the image with --embed_label=<full-source-SHA>")
    profile = tomllib.loads(args.profile.read_text())
    resources = tomllib.loads(args.resources.read_text())
    issuer = profile["access_issuer"]
    policy: dict[str, str] = {"source_sha": sha, "access_issuer": issuer}
    audience = resources.get("access_audiences", {}).get(args.app)
    if isinstance(audience, str) and audience:
        policy["access_audience"] = audience
        digest = resources.get("access_client_digests", {}).get(args.app)
        if isinstance(digest, str) and digest:
            policy["access_client_digest"] = digest
        AccessVerifier(issuer, audience, caller="service", client_digest=digest if isinstance(digest, str) else None)
    output = args.out / "opt" / args.app / "build-info.json"
    output.parent.mkdir(parents=True)
    output.write_text(json.dumps(policy) + "\n")
    args.labels.write_text(
        f"org.opencontainers.image.source=https://github.com/ziyixi/todofy\norg.opencontainers.image.revision={sha}\n"
    )
