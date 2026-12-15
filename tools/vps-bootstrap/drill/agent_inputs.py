"""Inputs of the clean-host drill's host agent phase (README.md), made without root before the drill runs.

  bazel run //tools/vps-bootstrap/drill:agent_inputs -- --bundle DIR --out DIR --repository OWNER/NAME \
    --repository-id ID --ref REF --event EVENT --source-sha SHA

The workflow passes its own `GITHUB_REPOSITORY`, `GITHUB_REPOSITORY_ID`, `GITHUB_REF`, `GITHUB_EVENT_NAME` and
`GITHUB_SHA`. From the bootstrap bundle Bazel rendered for this commit (its sequence passed as a constant), it writes
into the new, empty --out:

- bundle/: that bundle with a **drill** trust policy (bundle_agent.render_policy) for this repository, branch and event
  instead of the production one, its digest updated in manifest.json. The drill installs and arms from it, so the host
  trusts this workflow's tokens on this branch only, and never a production token: no production policy is ever
  installed on the drill's host, and the kind of an installed policy never changes.
- below.tar: that bundle as the agent reads a request's bundle (bundle_tar.write), at the bundle's sequence N;
- forward.tar: the same with sequence N + 1 whose only other change is one comment line at the end of
  `units/host-converge-recover.service`, so that its converge installs a changed unit (a real `converged`);
- for each tar, its canonical intent (`<name>.intent`, the exact bytes) and the audience a token for it must carry
  (`<name>.audience`), naming this commit.

A workflow step then asks GitHub for one OIDC token per audience. Nothing here is secret: the tokens are signed
statements for these intents alone, and only the drill policy above accepts them.

A ref that is not a branch is refused (DRILL_REF_NOT_BRANCH), and so is a bundle of another commit
(DRILL_SOURCE_MISMATCH). When this repository is the one the bundle's production policy names, its numeric ID must be
that policy's too (DRILL_REPOSITORY_ID_MISMATCH): the committed policy's ID is checked on every drill run.
"""

import argparse
import hashlib
import json
import shutil
import sys
from pathlib import Path

import bundle_agent
import bundle_tar

RECOVER_UNIT = "units/host-converge-recover.service"
MANIFEST = "manifest.json"
NAMES = ("below", "forward")


class AgentInputsError(Exception):
    """A fixed code."""


def require(condition: object, code: str) -> None:
    if not condition:
        raise AgentInputsError(code)


def read_json(path: Path) -> dict:
    value = json.loads(path.read_bytes())
    require(isinstance(value, dict), "DRILL_BUNDLE_INVALID")
    return value


def writable_copy(source: Path, target: Path) -> None:
    """The bundle as Bazel left it (read-only), copied with modes the drill can change: directories 0755, files 0755
    when executable and 0644 otherwise."""
    shutil.copytree(source, target)
    for path in (target, *target.rglob("*")):
        executable = path.is_dir() or path.stat().st_mode & 0o111
        path.chmod(0o755 if executable else 0o644)


def replace(bundle: Path, name: str, content: bytes) -> None:
    """One file of the bundle changed, its digest in manifest.json with it."""
    manifest = read_json(bundle / MANIFEST)
    require(name in manifest["files"], "DRILL_BUNDLE_INVALID")
    (bundle / name).write_bytes(content)
    manifest["files"][name] = hashlib.sha256(content).hexdigest()
    (bundle / MANIFEST).write_text(json.dumps(manifest, indent=2, sort_keys=True) + "\n")


def checked(bundle: Path, args: argparse.Namespace) -> dict:
    """The bundle's sequence.json, once the bundle is this commit's and the run's ref and repository may sign."""
    require(bundle_agent.drill_ref(args.ref), "DRILL_REF_NOT_BRANCH")
    require(args.event in bundle_agent.DRILL_EVENTS, "DRILL_EVENT_UNSUPPORTED")
    sequence = read_json(bundle / bundle_agent.SEQUENCE)
    expected = bundle_agent.sequence_file(sequence.get("epoch"), sequence.get("sequence"), args.source_sha)
    require(sequence == expected, "DRILL_SOURCE_MISMATCH")
    require(read_json(bundle / MANIFEST).get("source_sha") == args.source_sha, "DRILL_SOURCE_MISMATCH")
    # The sentinel of a build without TODOFY_BUNDLE_SEQUENCE: no agent takes it.
    require(sequence["sequence"] >= 1, "DRILL_BUNDLE_UNSEQUENCED")
    production = bundle_agent.check_policy((bundle / bundle_agent.POLICY).read_bytes())
    require(production["kind"] == "production", "DRILL_BUNDLE_POLICY_NOT_PRODUCTION")
    if production["repository"] == args.repository:
        require(production["repository_id"] == args.repository_id, "DRILL_REPOSITORY_ID_MISMATCH")
    return sequence


def drill_bundle(bundle: Path, args: argparse.Namespace, epoch: int) -> None:
    """The bundle's trust policy replaced with the drill policy for this run's repository, branch and event."""
    policy = bundle_agent.render_policy(
        "drill",
        repository=args.repository,
        repository_id=args.repository_id,
        epoch=epoch,
        ref=args.ref,
        event_names=[args.event],
    )
    replace(bundle, bundle_agent.POLICY, bundle_agent.encode(policy))


def forward_bundle(bundle: Path, target: Path, sequence: dict) -> None:
    """The next sequence of `bundle`, its recover unit one comment line longer."""
    shutil.copytree(bundle, target)
    following = bundle_agent.sequence_file(sequence["epoch"], sequence["sequence"] + 1, sequence["source_sha"])
    replace(target, bundle_agent.SEQUENCE, bundle_agent.encode(following))
    unit = (target / RECOVER_UNIT).read_bytes()
    require(unit.endswith(b"\n"), "DRILL_BUNDLE_INVALID")
    note = f"# Clean-host drill: sequence {following['sequence']}, the converge under the agent installs this.\n"
    replace(target, RECOVER_UNIT, unit + note.encode())


def signed_for(out: Path, name: str, tree: Path, sequence: dict, repository_id: str) -> dict:
    """`<name>.tar` of the bundle `tree`, its intent and its audience; answers what the run log may show."""
    digest, size = bundle_tar.write(tree, out / (name + ".tar"))
    intent = bundle_tar.intent(
        epoch=sequence["epoch"],
        repository_id=repository_id,
        source_sha=sequence["source_sha"],
        sequence=sequence["sequence"],
        bundle_sha256=digest,
        bundle_bytes=size,
    )
    (out / (name + ".intent")).write_bytes(intent)
    (out / (name + ".audience")).write_text(bundle_tar.audience(intent))
    return {"sequence": sequence["sequence"], "bytes": size}


def prepare(source: Path, out: Path, args: argparse.Namespace) -> dict:
    require(not out.exists() or not any(out.iterdir()), "DRILL_OUT_NOT_EMPTY")
    out.mkdir(parents=True, exist_ok=True)
    bundle = out / "bundle"
    writable_copy(source, bundle)
    sequence = checked(bundle, args)
    drill_bundle(bundle, args, sequence["epoch"])
    below = signed_for(out, "below", bundle, sequence, args.repository_id)
    forward_tree = out / "forward" / "bundle"
    forward_bundle(bundle, forward_tree, sequence)
    forward = signed_for(
        out, "forward", forward_tree, read_json(forward_tree / bundle_agent.SEQUENCE), args.repository_id
    )
    shutil.rmtree(out / "forward")
    return {"event": "host_agent_inputs", "status": "ok", "below": below, "forward": forward}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--bundle", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--repository", required=True)
    parser.add_argument("--repository-id", required=True)
    parser.add_argument("--ref", required=True)
    parser.add_argument("--event", required=True)
    parser.add_argument("--source-sha", required=True)
    args = parser.parse_args()
    try:
        result = prepare(args.bundle, args.out, args)
    except (AgentInputsError, bundle_agent.BootstrapError, bundle_tar.BundleTarError) as error:
        result = {"event": "host_agent_inputs", "status": "failed", "code": str(error)}
    except (OSError, ValueError, KeyError, TypeError):
        result = {"event": "host_agent_inputs", "status": "failed", "code": "DRILL_INPUT_INVALID"}
    print(json.dumps(result, sort_keys=True), file=sys.stdout, flush=True)
    return 0 if result["status"] == "ok" else 1


if __name__ == "__main__":
    raise SystemExit(main())
