"""Signs main's host converge intent (contracts/host-converge-v1 "Intent"): the `intent` job of vps-host.yml.

  python3 tools/vps-bootstrap/host-bundle/host_intent.py --bundle TAR --bundle-sha256 HEX --bundle-bytes N
      --policy POLICY --github-output FILE --artifact-dir DIR

From the bundle tar package-vps packed for this commit (the `vps-bundle-<sha>` artifact, the same bytes the publish
job pushed) and the committed production trust policy, it renders the canonical intent and asks GitHub for this job's
OIDC token with the audience `host-converge-v1:<SHA-256 of the intent>`. Before it signs, it checks again what the
bundle claims, trusting nothing the build job wrote:

- the downloaded tar is exactly the bytes the bundle job packed: its SHA-256 and size are that job's outputs
  (`--bundle-sha256`, `--bundle-bytes`), which only that job can set, while any job of the run could replace an
  artifact of the same name;
- the run is on `refs/heads/main`, the checkout is this commit with its full history, and the commit is on the first-
  parent chain of main's live tip (fetched into a ref of its own, as package-vps does, with a pause between attempts);
- the policy is the production policy of this repository (its name and numeric ID), and the bundle carries exactly the
  committed policy's bytes;
- the tar is one `bundle_tar.write` made, its manifest names this commit and lists exactly the tar's files with their
  digests, every path the agent's target T reads among them (the contract's `fixtures/target-cases.json` components,
  the list the agent's own test checks its TargetComponents against), and its `sequence.json` is exactly the policy's
  epoch, the protocol, this commit and its place on main's first-parent chain, counted here.

The token's audience is checked against the intent before the job answers; every other claim is the host agent's to
check (vps-host.yml's `converge` job runs its `verify`). The intent and the token are the step's outputs, and the same
two go to `--artifact-dir` as `intent.json` (the canonical bytes, no newline) and `token`, which the job uploads as the
`vps-host-intent-<sha>` artifact: the read-back and Deploy's host converge job (deploy.yml `host-converge`) read them
from there, since GitHub drops a job output it takes for a secret, as it did the token. The
token proves only this intent and is not secret (the contract does not check its expiry), so it is not masked; the
request token GitHub gives the job goes to curl on its standard input, never on a command line, and is never printed.

Standard library, git and curl only: the runner's python3 runs it from the checkout. Any failure is one fixed code,
also printed as an error annotation, and fails the job (exit 1) and with it CI; nothing is signed then.
"""

import argparse
import base64
import binascii
import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path

import bundle_tar

ROOT = Path(__file__).absolute().parents[3]
# The manifest paths whose digests make the agent's target T (contracts/host-converge-v1 "Bundle").
COMPONENTS = ROOT / "contracts/host-converge-v1/fixtures/target-cases.json"
MAIN = "refs/heads/main"
TIP = "refs/remotes/origin/main-tip"
SHA = re.compile(r"[0-9a-f]{40}")
REPOSITORY_ID = re.compile(r"[1-9][0-9]{0,19}")
HEX_DIGEST = re.compile(r"[0-9a-f]{64}")
BYTES = re.compile(r"[1-9][0-9]{0,8}")
JWS = re.compile(r"[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+")
MAX_TOKEN_BYTES = 8192
MAX_MEMBER_BYTES = 1 << 20
# Bounded to fit the job's 12 minutes with room for its checkout: four local git commands, three fetches with their
# pauses, then curl, at most 500 seconds in all (.github/scripts/test_vps_host_workflow.py checks the fit).
GIT_SECONDS = 60
FETCH_SECONDS = 60
FETCH_PAUSES = (5, 15)  # seconds before the second and the third fetch
CURL_SECONDS = 60
TITLE = "VPS host"


class IntentError(Exception):
    """A fixed code."""


def require(condition: object, code: str) -> None:
    if not condition:
        raise IntentError(code)


def canonical(value: object) -> bytes:
    return json.dumps(value, sort_keys=True, separators=(",", ":")).encode()


def unique(pairs: list[tuple[str, object]]) -> dict:
    keys = [key for key, _ in pairs]
    require(len(set(keys)) == len(keys), "INTENT_POLICY_INVALID")
    return dict(pairs)


def environment() -> dict[str, str]:
    """What the run says about itself: the commit, the repository's name and numeric ID, the ref, the token service."""
    names = ("GITHUB_SHA", "GITHUB_REPOSITORY", "GITHUB_REPOSITORY_ID", "GITHUB_REF")
    values = {name: os.environ.get(name, "") for name in names}
    require(SHA.fullmatch(values["GITHUB_SHA"]), "INTENT_INPUT_INVALID")
    require(REPOSITORY_ID.fullmatch(values["GITHUB_REPOSITORY_ID"]), "INTENT_INPUT_INVALID")
    require(values["GITHUB_REPOSITORY"].count("/") == 1, "INTENT_INPUT_INVALID")
    require(values["GITHUB_REF"] == MAIN, "INTENT_REF_NOT_MAIN")
    return values


def production_policy(path: Path, run: dict[str, str]) -> tuple[bytes, int]:
    """The committed policy's bytes and epoch: a production policy of this repository, by name and numeric ID."""
    raw = path.read_bytes()
    try:
        policy = json.loads(raw, object_pairs_hook=unique)
    except ValueError:
        raise IntentError("INTENT_POLICY_INVALID") from None
    require(isinstance(policy, dict) and policy.get("kind") == "production", "INTENT_POLICY_INVALID")
    epoch = policy.get("epoch")
    require(type(epoch) is int and 1 <= epoch <= bundle_tar.MAX_SAFE_INTEGER, "INTENT_POLICY_INVALID")
    require(policy.get("protocol") == bundle_tar.PROTOCOL, "INTENT_POLICY_INVALID")
    same = (policy.get("repository"), policy.get("repository_id")) == (
        run["GITHUB_REPOSITORY"],
        run["GITHUB_REPOSITORY_ID"],
    )
    require(same, "INTENT_POLICY_REPOSITORY_MISMATCH")
    return raw, epoch


def packed(sha256: str, size: str) -> tuple[str, int]:
    """The digest and size the bundle job answered, in the forms its outputs take."""
    require(HEX_DIGEST.fullmatch(sha256) and BYTES.fullmatch(size), "INTENT_INPUT_INVALID")
    return sha256, int(size)


def git(*args: str, seconds: int = GIT_SECONDS) -> str:
    try:
        result = subprocess.run(
            ["git", *args], capture_output=True, text=True, timeout=seconds, check=False, stdin=subprocess.DEVNULL
        )
    except (OSError, subprocess.TimeoutExpired):
        raise IntentError("INTENT_GIT_FAILED") from None
    require(result.returncode == 0, "INTENT_GIT_FAILED")
    return result.stdout.strip()


def wait(seconds: float) -> None:
    """The pause between fetch attempts; tests replace it instead of the process-wide time.sleep, which subprocess's
    own waits also use."""
    time.sleep(seconds)


def main_sequence(sha: str) -> int:
    """This commit's place on main's first-parent chain, once it is the checkout's commit with its full history and on
    the first-parent chain of main's live tip."""
    require(git("rev-parse", "HEAD") == sha, "INTENT_CHECKOUT_MISMATCH")
    require(git("rev-parse", "--is-shallow-repository") == "false", "INTENT_HISTORY_SHALLOW")
    pauses = (0, *FETCH_PAUSES)
    for attempt, pause in enumerate(pauses, 1):
        if pause:
            wait(pause)
        try:
            git("fetch", "--no-tags", "--quiet", "origin", f"+{MAIN}:{TIP}", seconds=FETCH_SECONDS)
            break
        except IntentError:
            if attempt == len(pauses):
                raise
    require(sha in git("rev-list", "--first-parent", TIP).split(), "INTENT_NOT_ON_MAIN")
    count = git("rev-list", "--count", "--first-parent", "HEAD")
    require(count.isdigit() and 1 <= int(count) <= bundle_tar.MAX_SAFE_INTEGER, "INTENT_GIT_FAILED")
    return int(count)


def bundle_file(tar: Path, name: str) -> bytes:
    data = bundle_tar.member(tar, bundle_tar.PREFIX + name)
    require(len(data) <= MAX_MEMBER_BYTES, "INTENT_BUNDLE_INVALID")
    return data


def target_components(path: Path = COMPONENTS) -> list[str]:
    """The paths the agent's target T reads, as the contract's fixture lists them."""
    try:
        components = json.loads(path.read_text())["components"]
    except (OSError, ValueError, KeyError, TypeError):
        raise IntentError("INTENT_COMPONENTS_UNREADABLE") from None
    valid = isinstance(components, list) and components and all(isinstance(item, str) for item in components)
    require(valid, "INTENT_COMPONENTS_UNREADABLE")
    return components


def check_listing(tar: Path, manifest: dict) -> None:
    """The manifest as the agent reads it (contract tar rule 4 and T): schema 1, every file of the tar but the manifest
    listed with its SHA-256, every listed file present, and every target component listed."""
    listed = manifest.get("files")
    version = manifest.get("schema_version")
    if not (type(version) is int and version == 1 and isinstance(listed, dict)):
        raise IntentError("INTENT_MANIFEST_INVALID")
    valid = all(isinstance(digest, str) and HEX_DIGEST.fullmatch(digest) for digest in listed.values())
    require(valid and "manifest.json" not in listed, "INTENT_MANIFEST_INVALID")
    held = {name: digest for name, digest in bundle_tar.digests(tar).items() if name != "manifest.json"}
    require(held.keys() <= listed.keys(), "INTENT_ENTRY_UNLISTED")
    require(listed.keys() <= held.keys(), "INTENT_ENTRY_MISSING")
    require(held == listed, "INTENT_ENTRY_DIGEST")
    require(all(component in listed for component in target_components()), "INTENT_TARGET_COMPONENT_MISSING")


def check_bundle(tar: Path, *, sha: str, epoch: int, sequence: int, policy: bytes) -> None:
    """The tar is one `write` made, of this commit, listed as the agent reads it, at this sequence, carrying exactly
    the committed policy."""
    names = bundle_tar.check(tar)
    for name in ("manifest.json", "sequence.json", "trust-policy.json"):
        require(bundle_tar.PREFIX + name in names, "INTENT_BUNDLE_INVALID")
    try:
        manifest = json.loads(bundle_file(tar, "manifest.json"))
        found = json.loads(bundle_file(tar, "sequence.json"))
    except ValueError:
        raise IntentError("INTENT_BUNDLE_INVALID") from None
    require(isinstance(manifest, dict) and manifest.get("source_sha") == sha, "INTENT_MANIFEST_SOURCE_MISMATCH")
    check_listing(tar, manifest)
    expected = {"epoch": epoch, "protocol": bundle_tar.PROTOCOL, "sequence": sequence, "source_sha": sha}
    require(canonical(found) == canonical(expected), "INTENT_SEQUENCE_MISMATCH")
    require(bundle_file(tar, "trust-policy.json") == policy, "INTENT_POLICY_MISMATCH")


def request_token(audience: str) -> str:
    """This job's OIDC token for `audience`, from GitHub's token service through curl."""
    url, bearer = (
        os.environ.get("ACTIONS_ID_TOKEN_REQUEST_URL", ""),
        os.environ.get("ACTIONS_ID_TOKEN_REQUEST_TOKEN", ""),
    )
    require(url.startswith("https://") and bearer, "INTENT_TOKEN_UNAVAILABLE")
    command = ["curl", "-sSf", "--retry", "3", "--max-time", "30", "--get"]
    command += ["--data-urlencode", "audience=" + audience, "-H", "@-", url]
    try:
        result = subprocess.run(
            command,
            input=f"Authorization: bearer {bearer}\n",
            capture_output=True,
            text=True,
            timeout=CURL_SECONDS,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        raise IntentError("INTENT_TOKEN_UNAVAILABLE") from None
    require(result.returncode == 0, "INTENT_TOKEN_UNAVAILABLE")
    try:
        token = json.loads(result.stdout).get("value")
    except (ValueError, AttributeError):
        token = None
    require(isinstance(token, str) and JWS.fullmatch(token) and len(token) <= MAX_TOKEN_BYTES, "INTENT_TOKEN_INVALID")
    return token


def token_audience(token: str) -> object:
    payload = token.split(".")[1]
    try:
        claims = json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))
    except (ValueError, binascii.Error):
        raise IntentError("INTENT_TOKEN_INVALID") from None
    require(isinstance(claims, dict), "INTENT_TOKEN_INVALID")
    return claims.get("aud")


def sign(tar: Path, policy_path: Path, expected: tuple[str, int]) -> dict[str, object]:
    """The checked intent, its audience and the token for it."""
    run = environment()
    sha = run["GITHUB_SHA"]
    policy, epoch = production_policy(policy_path, run)
    size = tar.stat().st_size
    require(0 < size <= bundle_tar.MAX_BUNDLE_BYTES, "INTENT_BUNDLE_TOO_LARGE")
    digest, size = bundle_tar.digest(tar)
    require((digest, size) == expected, "INTENT_BUNDLE_NOT_PACKED")
    sequence = main_sequence(sha)
    check_bundle(tar, sha=sha, epoch=epoch, sequence=sequence, policy=policy)
    intent = bundle_tar.intent(
        epoch=epoch,
        repository_id=run["GITHUB_REPOSITORY_ID"],
        source_sha=sha,
        sequence=sequence,
        bundle_sha256=digest,
        bundle_bytes=size,
    )
    audience = bundle_tar.audience(intent)
    token = request_token(audience)
    require(token_audience(token) == audience, "INTENT_TOKEN_AUDIENCE")
    return {"intent": intent.decode(), "audience": audience, "token": token, "sequence": sequence, "epoch": epoch}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--bundle", type=Path, required=True)
    parser.add_argument("--bundle-sha256", required=True)
    parser.add_argument("--bundle-bytes", required=True)
    parser.add_argument("--policy", type=Path, required=True)
    parser.add_argument("--github-output", type=Path, required=True)
    parser.add_argument("--artifact-dir", type=Path, required=True)
    args = parser.parse_args(argv)
    result: dict[str, object]
    try:
        signed = sign(args.bundle, args.policy, packed(args.bundle_sha256, args.bundle_bytes))
        args.artifact_dir.mkdir(parents=True, exist_ok=True)
        (args.artifact_dir / "intent.json").write_bytes(str(signed["intent"]).encode())
        (args.artifact_dir / "token").write_bytes(str(signed["token"]).encode())
        with args.github_output.open("a", encoding="utf-8") as outputs:
            outputs.write(f"intent={signed['intent']}\ntoken={signed['token']}\n")
        intent = json.loads(str(signed["intent"]))
        result = {"event": "host_intent", "status": "signed", "audience": signed["audience"], **intent}
    except IntentError as error:
        result = {"event": "host_intent", "status": "failed", "code": str(error)}
    except bundle_tar.BundleTarError:
        result = {"event": "host_intent", "status": "failed", "code": "INTENT_BUNDLE_INVALID"}
    except (OSError, KeyError):
        result = {"event": "host_intent", "status": "failed", "code": "INTENT_INPUT_INVALID"}
    line = json.dumps(result, sort_keys=True)
    print(line, flush=True)
    if result["status"] == "signed":
        return 0
    # The code is also an annotation on the run, which the failure turns red.
    print(f"::error title={TITLE}::{line}", flush=True)
    return 1


if __name__ == "__main__":
    sys.exit(main())
