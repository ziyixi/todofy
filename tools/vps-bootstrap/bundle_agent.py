"""The host converge agent's part of the bootstrap bundle (contracts/host-converge-v1), rendered at build time.

The bundle carries root's host agent (`installer/host-agent`, the static binary Bazel builds), its three units
(`units/host-converge.*`), the trust policy a host installs with it (`trust-policy.json`), the bundle's place in
`main`'s order (`sequence.json`) and the digests a first arm accepts for the host files a converge may replace
(`arm-baseline.json`). prepare.py lists every one of them in `manifest.json`. This module runs only where the bundle is
built: the bundle's installer/ leaves it out, and nothing on a host imports it.

The sequence is `git rev-list --count --first-parent` of the `main` commit, passed to Bazel as
`--define=TODOFY_BUNDLE_SEQUENCE=<n>`. A build without it (a local or branch build) writes the sentinel 0, which no host
agent and no converge accepts.

The production policy the build takes is the committed PRODUCTION_POLICY, the one reviewed home of the repository's
numeric ID and the policy's epoch; the build refuses any other kind (TRUST_POLICY_NOT_PRODUCTION) and a repository that
is not config/cloud.toml's (TRUST_POLICY_REPOSITORY_MISMATCH). Run as a script, this module writes that file for the
repository config/cloud.toml names (docs/rebuild.md step 2, after a move to another repository):

  python3 tools/vps-bootstrap/bundle_agent.py --repository-id "$(gh api repos/<owner>/<repository> --jq .id)"

The epoch stays the committed policy's unless --epoch raises it; a lower one is refused.
"""

import argparse
import hashlib
import json
import re
import shutil
import sys
import tomllib
from collections.abc import Sequence
from pathlib import Path

import binaries
import cluster
import node_address
import observer_policy

from config import BUNDLE_FILE_BYTES, BootstrapError, checksum, fail, require

PROTOCOL = "host-converge-v1"
# The committed production policy, relative to the repository: main() writes it, and test_bundle_agent checks it is
# the rendering for config/cloud.toml's repository.
PRODUCTION_POLICY = "contracts/host-converge-v1/trust-policy-production.json"
PROFILE = "config/cloud.toml"
AGENT = "installer/host-agent"
POLICY = "trust-policy.json"
SEQUENCE = "sequence.json"
BASELINE = "arm-baseline.json"
UNITS = ("host-converge-recover.service", "host-converge.path", "host-converge.service")
# What add_agent writes into a bundle, relative to it.
FILES = (AGENT, POLICY, SEQUENCE, BASELINE, *("units/" + name for name in UNITS))

MAX_SAFE_INTEGER = 2**53 - 1
ISSUER = "https://token.actions.githubusercontent.com"
JWKS_URL = ISSUER + "/.well-known/jwks"
MAIN = "refs/heads/main"
PRODUCTION_EVENTS = ("push", "workflow_dispatch")
DRILL_EVENTS = ("push", "schedule", "workflow_dispatch")
MAX_IAT_AHEAD_SECONDS = 300
POLICY_KEYS = frozenset(
    {
        "environment",
        "epoch",
        "event_names",
        "issuer",
        "job_workflow_ref",
        "jwks_url",
        "kind",
        "max_iat_ahead_seconds",
        "protocol",
        "ref",
        "ref_type",
        "repository",
        "repository_id",
        "runner_environment",
        "schema_version",
        "workflow_ref",
    }
)
# The agent's own patterns (host-agent/policy.go and protocol.go).
REPOSITORY = re.compile(r"[A-Za-z0-9][A-Za-z0-9-]{0,38}/[A-Za-z0-9._-]*[A-Za-z0-9_-][A-Za-z0-9._-]*")
REPOSITORY_ID = re.compile(r"[1-9][0-9]{0,19}")
DRILL_REF = re.compile(r"refs/heads/[A-Za-z0-9][A-Za-z0-9._/-]{0,199}")
SOURCE_SHA = re.compile(r"[0-9a-f]{40}")
# The Bazel define: decimal digits without a leading zero; "" is the sentinel.
SEQUENCE_DEFINE = re.compile(r"[1-9][0-9]{0,15}")

POLICY_INVALID = "TRUST_POLICY_INVALID"


def positive(value: object, limit: int = MAX_SAFE_INTEGER) -> bool:
    """An integer from 1 to limit (a bool is not one)."""
    return type(value) is int and 1 <= value <= limit


def drill_ref(ref: object) -> bool:
    """One plain branch: no empty, "." or ".." component and no trailing slash or dot (the agent's validDrillRef)."""
    return (
        isinstance(ref, str)
        and DRILL_REF.fullmatch(ref) is not None
        and not any(part in ref for part in ("..", "//", "/."))
        and not ref.endswith(("/", "."))
    )


def workflow_ref(repository: str, workflow: str, ref: str) -> str:
    return repository + "/.github/workflows/" + workflow + "@" + ref


def events(event_names: Sequence[str]) -> list[str]:
    """The events sorted; empty, repeated or non-string names are refused."""
    require(
        isinstance(event_names, (list, tuple)) and all(isinstance(name, str) for name in event_names),
        POLICY_INVALID,
    )
    names = sorted(set(event_names))
    require(names and len(names) == len(event_names), POLICY_INVALID)
    return names


def render_policy(
    kind: str,
    *,
    repository: str,
    repository_id: str,
    epoch: int,
    ref: str = MAIN,
    event_names: Sequence[str] = PRODUCTION_EVENTS,
) -> dict:
    """The trust policy of `kind` (contract "Trust policy"): the kind fixes everything but the repository, its ID,
    the epoch and, for a drill, its branch and events. Anything the agent would refuse is TRUST_POLICY_INVALID."""
    require(
        isinstance(repository, str) and len(repository) <= 140 and REPOSITORY.fullmatch(repository) is not None,
        POLICY_INVALID,
    )
    require(isinstance(repository_id, str) and REPOSITORY_ID.fullmatch(repository_id) is not None, POLICY_INVALID)
    require(positive(epoch), POLICY_INVALID)
    names = events(event_names)
    if kind == "production":
        require(ref == MAIN and tuple(names) == PRODUCTION_EVENTS, POLICY_INVALID)
        job, caller, environment = (
            workflow_ref(repository, "vps-host.yml", MAIN),
            workflow_ref(repository, "ci.yml", MAIN),
            "production",
        )
    elif kind == "drill":
        require(drill_ref(ref) and set(names) <= set(DRILL_EVENTS), POLICY_INVALID)
        job = caller = workflow_ref(repository, "vps-drill.yml", ref)
        environment = ""
    else:
        fail(POLICY_INVALID)
    return {
        "environment": environment,
        "epoch": epoch,
        "event_names": names,
        "issuer": ISSUER,
        "job_workflow_ref": job,
        "jwks_url": JWKS_URL,
        "kind": kind,
        "max_iat_ahead_seconds": MAX_IAT_AHEAD_SECONDS,
        "protocol": PROTOCOL,
        "ref": ref,
        "ref_type": "branch",
        "repository": repository,
        "repository_id": repository_id,
        "runner_environment": "github-hosted",
        "schema_version": 1,
        "workflow_ref": caller,
    }


def encode(value: dict) -> bytes:
    """Root's canonical JSON file: keys sorted, no spaces, one trailing newline (contract "Files")."""
    return (json.dumps(value, sort_keys=True, separators=(",", ":")) + "\n").encode()


def unique_object(pairs: list[tuple[str, object]]) -> dict:
    keys = [key for key, _ in pairs]
    require(len(set(keys)) == len(keys), POLICY_INVALID)
    return dict(pairs)


def check_policy(raw: bytes) -> dict:
    """A policy file as a bundle carries it: exactly the canonical bytes of the policy its own fields render."""
    try:
        value = json.loads(raw, object_pairs_hook=unique_object)
    except (UnicodeError, ValueError):
        raise BootstrapError(POLICY_INVALID) from None
    if not isinstance(value, dict) or set(value) != POLICY_KEYS:
        fail(POLICY_INVALID)
    rendered = render_policy(
        value["kind"],
        repository=value["repository"],
        repository_id=value["repository_id"],
        epoch=value["epoch"],
        ref=value["ref"],
        event_names=value["event_names"],
    )
    require(encode(rendered) == raw, POLICY_INVALID)
    return rendered


def parse_sequence(text: str) -> int:
    """The Bazel define's value: "" (no define) is the sentinel 0, otherwise a positive decimal without a leading zero
    and at most 2^53 - 1 (BUNDLE_SEQUENCE_INVALID)."""
    if text == "":
        return 0
    require(SEQUENCE_DEFINE.fullmatch(text) is not None and int(text) <= MAX_SAFE_INTEGER, "BUNDLE_SEQUENCE_INVALID")
    return int(text)


def sequence_file(epoch: int, sequence: int, source_sha: str) -> dict:
    """`sequence.json`: the policy's epoch, the commit's place on main's first-parent chain (0: the sentinel of a
    build without one) and the commit."""
    require(
        positive(epoch)
        and type(sequence) is int
        and 0 <= sequence <= MAX_SAFE_INTEGER
        and isinstance(source_sha, str)
        and SOURCE_SHA.fullmatch(source_sha) is not None,
        "BUNDLE_SEQUENCE_INVALID",
    )
    return {"epoch": epoch, "protocol": PROTOCOL, "sequence": sequence, "source_sha": source_sha}


def digest(content: bytes) -> str:
    return hashlib.sha256(content).hexdigest()


def arm_baseline(bundle: Path) -> dict:
    """`arm-baseline.json`: for each host file a converge may replace (the agent's own binary aside: installed.json
    tracks it), the digests a first arm accepts. They are this bundle's pins and renderings, the K3s files' forms
    before the fixed node address, and the observer profile's superseded releases. Older builds are not listed."""
    versions = json.loads((bundle / "versions.json").read_text())

    def unit(name: str) -> bytes:
        return cluster.unit_text(bundle, name, str(binaries.CONNECTOR))

    def rendered(name: str) -> list[bytes]:
        content = (bundle / "units" / name).read_bytes()
        return [content, node_address.legacy(name, content)]

    accepted = {
        "connector_copy": [versions["cloudflared"]["linux_amd64_sha256"]],
        "k3s_binary": [versions["k3s"]["linux_amd64_sha256"]],
        "k3s_config": [digest(content) for content in rendered("k3s-config.yaml")],
        "k3s_unit": [digest(content) for content in rendered("k3s.service")],
        "legacy_unit": [digest(unit("cloudflared-platform.service"))],
        "observer_profile": [
            checksum(bundle / "units" / observer_policy.PROFILE),
            *observer_policy.SUPERSEDED_SHA256,
        ],
        "slot_unit": [digest(unit("cloudflared-platform@.service"))],
        "upgrade_path_unit": [digest(unit("cloudflared-platform-upgrade.path"))],
        "upgrade_service_unit": [digest(unit("cloudflared-platform-upgrade.service"))],
    }
    return {
        "accepted": {category: sorted(set(digests)) for category, digests in accepted.items()},
        "protocol": PROTOCOL,
        "schema_version": 1,
    }


def add_agent(
    output: Path, *, agent: Path, units: Path, policy: Path, sequence: int, sha: str, repository: str
) -> None:
    """Write the agent's files into the bundle at `output` (before its manifest): the binary (0755), the three units
    from the directory `units`, which holds exactly them, the policy file as given (a valid canonical production policy
    of the bundle's own `repository`), `sequence.json` with the policy's epoch, and `arm-baseline.json`."""
    require(agent.is_file() and agent.stat().st_size > 0, "HOST_AGENT_MISSING")
    # A larger file passes here and only fails when converge reads the bundle on the host.
    require(agent.stat().st_size <= BUNDLE_FILE_BYTES, "HOST_AGENT_TOO_LARGE")
    require(
        units.is_dir() and sorted(path.name for path in units.iterdir()) == sorted(UNITS),
        "HOST_AGENT_UNITS_INVALID",
    )
    raw = policy.read_bytes()
    rendered = check_policy(raw)
    # A host keeps the kind of the first policy it installs, so a drill policy here would leave a host that never takes
    # a production token. Every bundle ships production; the drill puts its own policy in its copy after the build.
    require(rendered["kind"] == "production", "TRUST_POLICY_NOT_PRODUCTION")
    require(rendered["repository"] == repository, "TRUST_POLICY_REPOSITORY_MISMATCH")
    shutil.copyfile(agent, output / AGENT)
    (output / AGENT).chmod(0o755)
    for name in UNITS:
        require((units / name).is_file(), "HOST_AGENT_UNITS_INVALID")
        shutil.copyfile(units / name, output / "units" / name)
    (output / POLICY).write_bytes(raw)
    (output / SEQUENCE).write_bytes(encode(sequence_file(rendered["epoch"], sequence, sha)))
    (output / BASELINE).write_bytes(encode(arm_baseline(output)))


def production_policy(root: Path, repository_id: str, epoch: int | None = None) -> bytes:
    """The committed production policy's bytes for the repository `root`'s config/cloud.toml names: its numeric ID
    and the committed policy's epoch, or a higher `epoch` (TRUST_POLICY_EPOCH_LOWER below it)."""
    repository = tomllib.loads((root / PROFILE).read_text()).get("repository", "")
    committed = root / PRODUCTION_POLICY
    current = check_policy(committed.read_bytes())["epoch"] if committed.is_file() else 1
    if epoch is None:
        epoch = current
    require(type(epoch) is int and epoch >= current, "TRUST_POLICY_EPOCH_LOWER")
    return encode(render_policy("production", repository=repository, repository_id=repository_id, epoch=epoch))


def main(argv: Sequence[str] | None = None) -> int:
    """Write PRODUCTION_POLICY for this checkout (the module docstring); one JSON line answers."""
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--repository-id", required=True, help="GitHub's numeric ID of the repository")
    parser.add_argument("--epoch", type=int, help="a higher epoch than the committed policy's (default: keep it)")
    args = parser.parse_args(argv)
    root = Path(__file__).resolve().parents[2]
    try:
        raw = production_policy(root, args.repository_id, args.epoch)
    except BootstrapError as error:
        print(json.dumps({"event": "production_policy", "status": "failed", "code": str(error)}), file=sys.stderr)
        return 1
    (root / PRODUCTION_POLICY).write_bytes(raw)
    print(json.dumps({"event": "production_policy", "status": "written", "path": PRODUCTION_POLICY}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
