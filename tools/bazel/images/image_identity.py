"""Write into an image which commit it is and whom its listener admits: `build-info.json` with the source commit and,
from config/, the public Access application (packages/py-access). An application without a recorded audience bakes none,
and its listener then refuses everyone."""

import argparse
import hashlib
import json
import re
import tomllib
from pathlib import Path

from ziyixi_access import AccessVerifier, Caller


def access_policy(profile: Path, resources: Path, application: str, caller: Caller) -> dict[str, str]:
    """The application's issuer and audience, and the client digest of the program it admits once one is recorded: its
    service token's, or for a page the owner agent's (packages/py-access).

    ValueError for a recorded value that a verifier would refuse, so the build fails instead of the service.
    """
    known = tomllib.loads(resources.read_text())
    audience = known.get("access_audiences", {}).get(application)
    if audience is None:
        return {}
    policy = {"access_issuer": tomllib.loads(profile.read_text())["access_issuer"], "access_audience": audience}
    if caller == "service":
        digest = known.get("access_client_digests", {}).get(application)
    else:
        agent = known.get("owner_agent_client_id")
        digest = hashlib.sha256(agent.encode()).hexdigest() if agent else None
    if digest is not None:
        policy["access_client_digest"] = digest
    AccessVerifier(policy["access_issuer"], audience, caller=caller, client_digest=digest)
    return policy


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--status", type=Path, required=True)
    parser.add_argument("--profile", type=Path, required=True)
    parser.add_argument("--resources", type=Path, required=True)
    parser.add_argument("--application", required=True)
    parser.add_argument("--caller", choices=("identity", "service"), required=True)
    parser.add_argument("--build-info", required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--labels", type=Path, required=True)
    args = parser.parse_args()
    status = dict(line.split(" ", 1) for line in args.status.read_text().splitlines())
    sha = status.get("BUILD_EMBED_LABEL") or "0" * 40
    if not re.fullmatch("[0-9a-f]{40}", sha):
        raise ValueError("Build the image with --embed_label=<full-source-SHA>")
    output = args.out / args.build_info
    output.parent.mkdir(parents=True)
    policy = access_policy(args.profile, args.resources, args.application, args.caller)
    output.write_text(json.dumps({"source_sha": sha, **policy}))
    args.labels.write_text(
        f"org.opencontainers.image.source=https://github.com/ziyixi/todofy\norg.opencontainers.image.revision={sha}\n"
    )


if __name__ == "__main__":
    main()
