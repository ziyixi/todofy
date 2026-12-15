"""Reads main's signed host intent back as root's host agent will (contracts/host-converge-v1): the `converge` job of
vps-host.yml. It only reads; nothing reaches a host from here.

  python3 tools/vps-bootstrap/host-bundle/host_verify.py --policy POLICY --intent-dir DIR

The intent job's `vps-host-intent-<sha>` artifact, downloaded to DIR, holds the intent (`intent.json`) and the token
(`token`): the same files Deploy's host converge job reads, and not the job's outputs, which GitHub drops for a value
it takes for a secret (a JWS, as the token is). The commit comes in GITHUB_SHA. It pulls the tag
`vps-bundle-<sha>` anonymously from the public platform package (bundle_image.pull: it must be exactly the image of the
intent's bundle digest and size, and the layer is read by that digest, as a host will), takes the host agent from that
tar, and runs `host-agent verify` with the committed policy, the intent and the token byte for byte, and the tar. The
agent checks the token's signature against GitHub's published keys and every claim, then the bundle, as its daemon
does before it acts; it prints one JSON line and changes nothing.

The pull and the agent together end within VERIFY_DEADLINE_SECONDS: the pull stops before a request or a pause past
the deadline (BUNDLE_IMAGE_DEADLINE), the agent gets at most the time left (HOST_VERIFY_DEADLINE when none is), so the
job answers with a code inside its timeout-minutes rather than being cancelled.

It prints that line as a notice when the agent answers VERIFIED and as a warning otherwise (a refusal, a retryable
answer, a pull that failed, an agent that did not answer, or no intent or token: then a local code), and always exits
0. This job's result blocks nothing, and the job continues on error: it reads GitHub's
published keys live, which this check must not turn into a red main, and the host agent runs the same `verify` itself
before Deploy's host converge job can make it act (deploy.yml `host-converge`).

Standard library only: the runner's python3 runs it from the checkout.
"""

import argparse
import http.client
import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

import bundle_image
import bundle_tar

AGENT_SECONDS = 120
# The pull and the agent, within the converge job's timeout-minutes with room for its checkout
# (.github/scripts/test_vps_host_workflow.py checks the fit).
VERIFY_DEADLINE_SECONDS = 300
SHA = re.compile(r"[0-9a-f]{40}")
TITLE = "VPS host"
MAX_LINE_BYTES = 4096
MAX_INPUT_BYTES = 16384  # the intent and the token, each (the contract's caps are lower)


class VerifyError(Exception):
    """A local code: the agent gave no answer of its own."""


def require(condition: object, code: str) -> None:
    if not condition:
        raise VerifyError(code)


def read_input(path: Path) -> str:
    """One file of the artifact, or empty when it is missing, not a regular file, too large or not ASCII."""
    try:
        if not path.is_file() or path.is_symlink() or path.stat().st_size > MAX_INPUT_BYTES:
            return ""
        return path.read_bytes().decode("ascii")
    except (OSError, UnicodeDecodeError):
        return ""


def inputs(intent_dir: Path) -> tuple[str, bytes, bytes, str, int]:
    """The commit, the intent and token bytes exactly as the intent job wrote them, and the bundle they name."""
    sha = os.environ.get("GITHUB_SHA", "")
    intent, token = read_input(intent_dir / "intent.json"), read_input(intent_dir / "token")
    require(SHA.fullmatch(sha), "HOST_VERIFY_INPUT_INVALID")
    require(intent and token, "HOST_VERIFY_INTENT_MISSING")
    try:
        value = json.loads(intent)
        digest, size, source = value["bundle_sha256"], value["bundle_bytes"], value["source_sha"]
    except (ValueError, KeyError, TypeError):
        raise VerifyError("HOST_VERIFY_INTENT_MISSING") from None
    require(isinstance(digest, str) and type(size) is int, "HOST_VERIFY_INTENT_MISSING")
    require(source == sha, "HOST_VERIFY_OTHER_COMMIT")
    return sha, intent.encode(), token.encode(), "sha256:" + digest, size


def run_agent(work: Path, policy: Path, intent_dir: Path, registry: bundle_image.Registry) -> tuple[int, str]:
    """The agent's exit code and its last output line, from the pulled tar's own agent, all within
    VERIFY_DEADLINE_SECONDS."""
    deadline = registry.limit(VERIFY_DEADLINE_SECONDS)
    sha, intent, token, layer, size = inputs(intent_dir)
    tar = work / "bundle.tar"
    bundle_image.pull(registry, sha, layer, size, tar)
    agent = work / "host-agent"
    agent.write_bytes(bundle_tar.member(tar, bundle_tar.PREFIX + "installer/host-agent"))
    agent.chmod(0o755)
    (work / "intent.json").write_bytes(intent)
    (work / "token.jwt").write_bytes(token)
    command = [str(agent), "verify", "--policy", str(policy), "--intent", str(work / "intent.json")]
    command += ["--token", str(work / "token.jwt"), "--bundle", str(tar)]
    left = deadline - registry.clock()
    require(left > 0, "HOST_VERIFY_DEADLINE")
    try:
        result = subprocess.run(
            command,
            capture_output=True,
            text=True,
            timeout=min(AGENT_SECONDS, left),
            check=False,
            stdin=subprocess.DEVNULL,
        )
    except subprocess.TimeoutExpired:
        raise VerifyError("HOST_VERIFY_AGENT_TIMEOUT") from None
    lines = result.stdout.strip().splitlines()
    require(lines and len(lines[-1]) <= MAX_LINE_BYTES, "HOST_VERIFY_AGENT_SILENT")
    try:
        answer = json.loads(lines[-1])
    except ValueError:
        raise VerifyError("HOST_VERIFY_AGENT_SILENT") from None
    require(isinstance(answer, dict), "HOST_VERIFY_AGENT_SILENT")
    return result.returncode, json.dumps(answer, sort_keys=True, separators=(",", ":"))


def escape(message: str) -> str:
    """A workflow command's message: `%`, CR and LF escaped, so the line stays one annotation."""
    return message.replace("%", "%25").replace("\r", "%0D").replace("\n", "%0A")


def verify(policy: Path, intent_dir: Path, registry: bundle_image.Registry | None = None) -> tuple[str, str]:
    """The annotation's level (notice or warning) and its message."""
    try:
        with tempfile.TemporaryDirectory(dir=os.environ.get("RUNNER_TEMP") or None) as directory:
            used = registry or bundle_image.Registry(bundle_image.repository())
            code, line = run_agent(Path(directory), policy.resolve(), intent_dir, used)
    except (VerifyError, bundle_image.ImageError, bundle_tar.BundleTarError) as error:
        return "warning", json.dumps({"code": str(error)}, sort_keys=True)
    except (OSError, KeyError, ValueError, http.client.HTTPException):
        return "warning", json.dumps({"code": "HOST_VERIFY_INPUT_INVALID"}, sort_keys=True)
    return ("notice" if code == 0 else "warning"), line


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--policy", type=Path, required=True)
    parser.add_argument("--intent-dir", type=Path, required=True, help="the downloaded vps-host-intent-<sha> artifact")
    args = parser.parse_args(argv)
    level, message = verify(args.policy, args.intent_dir)
    print(f"::{level} title={TITLE}::{escape(message)}", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
