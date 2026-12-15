"""One Worker's release from its built bundle, for the releases that do not run the shared workflow (the private
applications' Workers, from their own release scripts): the hostname guard, the deploy, and the read-back that
production serves exactly one version at 100 %, built from this source (what tools/deploy-probes/production.sh checks
for the shared workflow).

The caller passes `run(arguments, capture=False)`, which runs a command from the repository root with the deploy token
in its environment, raises on a non-zero exit, and returns standard output when `capture` is set; and the Wrangler
command (`["bazel", "run", "<wrangler target>", *options, "--"]` or a plain `wrangler`). Secrets reach Wrangler only
through a 0600 `--secrets-file`; vars (BUILD_SHA and the like) go on the command line. Errors and log lines are fixed
codes: never a Worker name, host, var value or Wrangler's JSON, which names the token's account.
"""

import json
import re
import time
from collections.abc import Callable, Mapping, Sequence
from pathlib import Path

from api import ReleaseError

# The caller's command runner: run(arguments, capture=False), standard output when `capture` is set.
Run = Callable[..., str | None]

SHA = re.compile(r"[0-9a-f]{40}")
VAR_NAME = re.compile(r"[A-Z][A-Z0-9_]*")
VERSION_ID = re.compile(r"[A-Za-z0-9-]{1,64}")
# A var value is a single printable line: Wrangler takes NAME:value as one argument.
VAR_VALUE = re.compile(r"[\x21-\x7e][\x20-\x7e]{0,1023}")
# Cloudflare can answer with the version it served before for a few seconds after a deploy, and a read can fail outright
# in that time (production.sh, which waits the same): a mismatch or a failed read is read again after each of these
# waits. On 12-11 two releases kept reading the old and the new version in turn for more than the first three waits.
READ_BACK_WAITS = (5, 10, 15, 30, 30)
# The reads that failed rather than answered: read again, as a mismatch is. A split or an invalid version id is an
# answer, and refuses at once.
UNREADABLE = frozenset({"WORKER_DEPLOYMENT_UNREADABLE", "WORKER_VERSION_UNREADABLE"})
GUARD = ("node", "tools/cf-guard/cf-guard.mjs")


def _log(step: str) -> None:
    print(json.dumps({"event": "worker_release", "step": step}), flush=True)


def deploy_command(
    wrangler: Sequence[str],
    bundle: str | Path,
    config: str | Path,
    secrets_file: str | Path,
    variables: Mapping[str, str],
) -> list[str]:
    """The `wrangler deploy` arguments: the built bundle as is, its committed config, the secrets file and each var."""
    if "BUILD_SHA" not in variables or not SHA.fullmatch(variables["BUILD_SHA"]):
        raise ReleaseError("WORKER_BUILD_SHA_INVALID")
    pairs = []
    for name, value in sorted(variables.items()):
        if not VAR_NAME.fullmatch(name) or not isinstance(value, str) or not VAR_VALUE.fullmatch(value):
            raise ReleaseError("WORKER_VAR_INVALID")
        pairs += ["--var", f"{name}:{value}"]
    secrets = Path(secrets_file)
    if not secrets.is_file() or secrets.stat().st_mode & 0o077:
        raise ReleaseError("WORKER_SECRETS_FILE_INVALID")
    return [
        *wrangler,
        "deploy",
        str(bundle),
        "--no-bundle",
        "--config",
        str(config),
        "--secrets-file",
        str(secrets),
        *pairs,
    ]


def _read(run: Run, command: list[str], code: str) -> dict:
    """One read's JSON object; a failed command (the caller's run raises, with a message that may name the account) or
    an answer that is not an object is `code`."""
    try:
        text = run(command, capture=True)
    except Exception:  # noqa: BLE001 (any failed command is this read failing)
        raise ReleaseError(code) from None
    return _json(text, code)


def _json(text: str | None, code: str) -> dict:
    try:
        value = json.loads(text or "")
    except ValueError:
        raise ReleaseError(code) from None
    if not isinstance(value, dict):
        raise ReleaseError(code)
    return value


def served_build(run: Run, wrangler: Sequence[str], config: str | Path) -> str | None:
    """The BUILD_SHA of the one version production serves at 100 % (None when that version has none)."""
    status = _read(
        run, [*wrangler, "deployments", "status", "--json", "--config", str(config)], "WORKER_DEPLOYMENT_UNREADABLE"
    )
    versions = status.get("versions")
    if (
        not isinstance(versions, list)
        or len(versions) != 1
        or not isinstance(versions[0], dict)
        or versions[0].get("percentage") != 100
    ):
        raise ReleaseError("WORKER_VERSION_SPLIT")
    version = versions[0].get("version_id")
    # An API answer never becomes a Wrangler argument unchecked.
    if not isinstance(version, str) or not VERSION_ID.fullmatch(version):
        raise ReleaseError("WORKER_VERSION_INVALID")
    details = _read(
        run, [*wrangler, "versions", "view", version, "--json", "--config", str(config)], "WORKER_VERSION_UNREADABLE"
    )
    bindings = (details.get("resources") or {}).get("bindings") if isinstance(details.get("resources"), dict) else None
    builds = [
        binding.get("text")
        for binding in bindings or []
        if isinstance(binding, dict) and binding.get("name") == "BUILD_SHA" and binding.get("type") == "plain_text"
    ]
    return builds[0] if len(builds) == 1 and isinstance(builds[0], str) else None


def verify_build(
    run: Run,
    wrangler: Sequence[str],
    config: str | Path,
    sha: str,
    *,
    waits: Sequence[float] = READ_BACK_WAITS,
    sleep: Callable[[float], None] = time.sleep,
) -> None:
    """Production serves one version at 100 %, built from `sha`; a mismatch or a failed read is read again after each
    wait, and the last one's code is the refusal."""
    for wait in (*waits, None):
        try:
            if served_build(run, wrangler, config) == sha:
                _log("verified")
                return
            failure = "WORKER_NOT_BUILT_FROM_SOURCE"
        except ReleaseError as error:
            if str(error) not in UNREADABLE:
                raise
            failure = str(error)
        if wait is None:
            raise ReleaseError(failure)
        sleep(wait)


def release(
    run: Run,
    wrangler: Sequence[str],
    *,
    bundle: str | Path,
    config: str | Path,
    secrets_file: str | Path,
    variables: Mapping[str, str],
    sleep: Callable[[float], None] = time.sleep,
) -> None:
    """Guard the config's hostnames, deploy the bundle, and read back that production runs it."""
    command = deploy_command(wrangler, bundle, config, secrets_file, variables)
    run([*GUARD, "--config", str(config)])
    _log("guarded")
    run(command)
    _log("deployed")
    verify_build(run, wrangler, config, variables["BUILD_SHA"], sleep=sleep)
