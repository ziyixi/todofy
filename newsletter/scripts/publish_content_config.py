"""CI-only configuration release; host orchestration uses only the stdlib.

Candidate Markdown/YAML/Jinja is never imported or executed on the host. A
tested, immutable service image owns all bundle parsing and template validation.
Publishing updates only the `published` Git branch, never production or email.
"""

from __future__ import annotations

import argparse
import base64
from collections.abc import Callable
import hashlib
import http.client as http_client
import json
import os
import pathlib
import re
import subprocess
import sys
import tempfile
import time
from typing import Any, IO
import urllib.error as error
import urllib.request as urllib_request
import uuid

SHA = re.compile(r"[0-9a-f]{40}\Z")
DIGEST = re.compile(r"sha256:[0-9a-f]{64}\Z")
MAX_RESPONSE = 2 * 1024 * 1024
MAX_BUNDLE = 768_000
PUBLISHED_BRANCH = "published"
CONTENT_PREFIX = "newsletter/content-config/"
# What the configuration can depend on: the engine's own sources. No other file
# of the monorepo gives a configuration a new meaning, so a commit elsewhere
# never holds one back, and the released image validates it in any case.
ENGINE_PREFIX = "newsletter/"
NOT_ENGINE = (
    CONTENT_PREFIX,
    "newsletter/docs/",
    "newsletter/tests/",
    "newsletter/README.md",
    "newsletter/AGENTS.md",
)
SERVICE_IMAGE = "ghcr.io/ziyixi/todofy-newsletter"
# What production runs now, recorded by the Deploy state workflow
# (tools/deploy-state/README.md).
LEDGER_BRANCH = "deploy-state"
LEDGER_FILE = "releases.json"
# What newsletter.config_cli prints when an engine cannot read a bundle.
REFUSAL = "CONTENT_CONFIG_INVALID"
PUBLISH_JOB = "newsletter image"
# GitHub answers a slow read, such as a heavy CI run's job listing, with a
# transient 5xx. A read is safe to repeat; a write (an ambiguous ref update)
# is not. Five attempts in all, sleeping these seconds between them: three
# within seven seconds still failed one run in sixty on 2026-12-04.
RETRY_DELAYS = (2, 5, 15, 30)
RETRY_STATUSES = frozenset({500, 502, 503, 504})
# Freshly created or completed Actions runs can briefly return 404 on `/jobs`
# while GitHub's jobs index catches up (observed 2026-12-25); every other 404
# stays an immediate refusal or allowed missing ref.
ACTIONS_RUN_JOBS = re.compile(r"/actions/runs/[1-9][0-9]*/jobs(?:\?.*)?\Z")
# Job listings at 100 per page took over 8 s for a heavy run and sometimes
# answered 502; six pages of 50 keep the same 300-job bound.
JOB_PAGE_SIZE = 50
JOB_PAGES = 6


class ReleaseError(RuntimeError):
    """A safe failure that excludes credentials and candidate content."""


class ResponseTooLargeError(ReleaseError):
    """A GitHub response that cannot be read completely within the bound."""


class RefusedError(ReleaseError):
    """An engine that ran and refused the bundle, unlike one that failed."""


# The failures whose text main() prints: each is built from fixed phrases.
SAFE_ERRORS = (ReleaseError, ResponseTooLargeError, RefusedError)


class NoRedirect(urllib_request.HTTPRedirectHandler):
    """Keep repository-scoped credentials on the requested GitHub endpoint."""

    def redirect_request(
        self,
        req: urllib_request.Request,
        fp: IO[bytes],
        code: int,
        msg: str,
        headers: http_client.HTTPMessage,
        newurl: str,
    ) -> None:
        """Refuse all redirects instead of forwarding authorization headers."""
        return


def sha(value: object) -> str:
    """Require an exact full Git commit identity from an untrusted response."""
    if not isinstance(value, str) or not SHA.fullmatch(value):
        raise ReleaseError("Invalid commit identity")
    return value


def _retryable_http(
    method: str, path: str, code: int, *, missing: bool
) -> bool:
    """Whether a failed GET status should be retried after backoff."""
    if code in RETRY_STATUSES:
        return True
    return (
        method == "GET"
        and not missing
        and code == 404
        and ACTIONS_RUN_JOBS.fullmatch(path) is not None
    )


class GitHub:
    """Bound repository API requests without redirects or inherited proxies."""

    def __init__(self, repository: str, token: str) -> None:
        if (
            not re.fullmatch(
                r"[A-Za-z0-9][A-Za-z0-9_.-]{0,99}/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}",
                repository,
            )
            or not token
        ):
            raise ReleaseError(
                "GitHub release credentials or repository are unavailable"
            )
        self.prefix = "https://api.github.com/repos/" + repository
        self.token = token
        self.opener = urllib_request.build_opener(
            urllib_request.ProxyHandler({}), NoRedirect()
        )
        self.sleep: Callable[[float], object] = time.sleep

    def request(
        self,
        method: str,
        path: str,
        value: object = None,
        *,
        missing: bool = False,
    ) -> Any:
        """Read bounded GitHub JSON or return None for an allowed missing ref.

        JSON shapes vary by endpoint and remain untrusted until callers check
        the required fields. HTTP errors never include response text or tokens.
        Only a GET is retried, on a 5xx gateway or server error, a transient
        404 on `/actions/runs/<id>/jobs`, or a lost connection; POST and PATCH
        are single attempts.
        """
        if (
            method not in {"GET", "POST", "PATCH"}
            or not path.startswith("/")
            or path.startswith("//")
            or "#" in path
            or "\\" in path
            or ("?" in path and method != "GET")
        ):
            raise ReleaseError("Unsupported GitHub request")
        body = json.dumps(value).encode() if value is not None else None
        request = urllib_request.Request(
            self.prefix + path,
            data=body,
            method=method,
            headers={
                "Authorization": "Bearer " + self.token,
                "Accept": "application/vnd.github+json",
                "X-GitHub-Api-Version": "2022-11-28",
                "Content-Type": "application/json",
                "User-Agent": "newsletter-content-config-ci",
            },
        )
        waits = list(RETRY_DELAYS) if method == "GET" else []
        while True:
            try:
                with self.opener.open(request, timeout=30) as response:
                    raw = response.read(MAX_RESPONSE + 1)
                if len(raw) > MAX_RESPONSE:
                    raise ResponseTooLargeError(
                        "GitHub response exceeds the release limit"
                    )
                return json.loads(raw)
            except error.HTTPError as exc:
                if missing and exc.code == 404:
                    return None
                if not waits or not _retryable_http(
                    method, path, exc.code, missing=missing
                ):
                    raise ReleaseError(
                        f"GitHub release request failed (HTTP {exc.code})"
                    ) from None
            except (
                error.URLError,
                TimeoutError,
                ConnectionError,
                # A connection lost mid-body (IncompleteRead) or a garbled
                # status line, which urllib does not wrap in URLError.
                http_client.HTTPException,
            ):
                if not waits:
                    raise ReleaseError(
                        "GitHub release request failed"
                    ) from None
            except (ValueError, RecursionError):
                raise ReleaseError("GitHub release request failed") from None
            self.sleep(waits.pop(0))

    def main(self) -> str:
        """Return the current full main-branch commit identity."""
        return sha(self.request("GET", "/git/ref/heads/main")["object"]["sha"])


def changed_paths(api: GitHub, base: str, head: str) -> list[str] | None:
    """Every path a later commit changed, or None when that cannot be told.

    The base must be an ancestor of the head. GitHub caps a comparison at 300
    changed files, so a list that long may be cut short and tells nothing.
    """
    try:
        compared = api.request("GET", f"/compare/{sha(base)}...{sha(head)}")
    except ResponseTooLargeError:
        # An old engine's comparison grows with every unrelated monorepo
        # commit and passed 2 MiB on 2026-10-14.
        return None
    files = compared.get("files")
    if (
        compared.get("status") != "ahead"
        or not isinstance(files, list)
        or len(files) >= 300
    ):
        return None
    paths: list[str] = []
    for item in files:
        if not isinstance(item, dict):
            return None
        names = [item.get("filename")]
        if "previous_filename" in item:
            names.append(item["previous_filename"])
        for name in names:
            if not isinstance(name, str):
                return None
            paths.append(name)
    return paths


def engine_unchanged(api: GitHub, base: str, head: str) -> bool:
    """Whether a tested engine still is the one the revision was written for."""
    if base == head:
        return True
    paths = changed_paths(api, base, head)
    return paths is not None and not any(
        path.startswith(ENGINE_PREFIX) and not path.startswith(NOT_ENGINE)
        for path in paths
    )


def superseded(api: GitHub, revision: str) -> bool:
    """Whether main now holds another configuration than the revision's.

    That newer commit starts its own run. Commits to other files do not make a
    validated bundle stale, so a busy main never delays a configuration.
    """
    current = api.main()
    if current == revision:
        return False
    paths = changed_paths(api, revision, current)
    return paths is None or any(
        path.startswith(CONTENT_PREFIX) for path in paths
    )


def released_image(api: GitHub, run: dict[str, Any]) -> bool:
    """Require the actual image publication job, not a docs-only green run."""
    identity = run.get("id")
    if (
        not isinstance(identity, int)
        or isinstance(identity, bool)
        or identity < 1
    ):
        return False
    for page in range(1, JOB_PAGES + 1):
        result = api.request(
            "GET",
            f"/actions/runs/{identity}/jobs?filter=latest"
            f"&per_page={JOB_PAGE_SIZE}&page={page}",
        )
        jobs = result.get("jobs", [])
        if not isinstance(jobs, list):
            raise ReleaseError("Invalid image publication job response")
        for job in jobs:
            if isinstance(job, dict) and job.get("name") == PUBLISH_JOB:
                return job.get("conclusion") == "success"
        if len(jobs) < JOB_PAGE_SIZE:
            break
    return False


def compatible_engine(api: GitHub, revision: str) -> str | None:
    """Find a successful main-branch image compatible with the revision."""
    # No status=success filter: GitHub's filtered run listing can lag by
    # months and omit recent successes (on 2026-09-30 it began at February),
    # which left every config-only push unpublishable. The unfiltered listing
    # is newest-first; the loop below keeps only successful main pushes.
    source_checked = False
    for page in range(1, 4):
        result = api.request(
            "GET",
            f"/actions/workflows/ci.yml/runs?branch=main&event=push&per_page=100&page={page}",
        )
        runs = result.get("workflow_runs", [])
        for run in runs:
            if (
                run.get("conclusion") != "success"
                or run.get("event") != "push"
                or run.get("head_branch") != "main"
            ):
                continue
            source_sha = sha(run.get("head_sha"))
            if not source_checked:
                # Green CI uses Bazel to decide whether the engine needs a new
                # image. Compare the engine's sources with that tested commit,
                # even when the published image is of an older one.
                if not engine_unchanged(api, source_sha, revision):
                    return None
                source_checked = True
            if released_image(api, run):
                return source_sha
        if len(runs) < 100:
            break
    return None


def repository_json(api: GitHub, name: str, ref: str) -> Any:
    """One JSON file of a branch or commit, or None when there is none."""
    answer = api.request("GET", f"/contents/{name}?ref={ref}", missing=True)
    if answer is None:
        return None
    return json.loads(base64.b64decode(answer["content"]))


def running_image(api: GitHub) -> str:
    """The digest of the image the server runs; empty before its first one."""
    value = repository_json(api, LEDGER_FILE, LEDGER_BRANCH)
    for key in ("units", "newsletter", "images", "newsletter"):
        if value is None:
            return ""
        if not isinstance(value, dict):
            raise ReleaseError("The release ledger is unreadable")
        value = value.get(key)
    if value is None:
        return ""
    if not isinstance(value, str) or not DIGEST.fullmatch(value):
        raise ReleaseError("The release ledger names no image digest")
    return value


def plan(api: GitHub, event_name: str, event: dict[str, Any]) -> dict[str, str]:
    """Choose a tested engine and reject untested mixed-code releases."""
    revision = api.main()
    if event_name == "workflow_run":
        run = event.get("workflow_run", {})
        if (
            run.get("conclusion") != "success"
            or run.get("event") != "push"
            or run.get("head_branch") != "main"
        ):
            return {"ready": "false", "reason": "engine_ci_not_successful"}
    elif event_name == "push":
        # The commit's own configuration check passed before it reached main,
        # so its main CI is not waited for.
        if event.get("ref") != "refs/heads/main":
            raise ReleaseError("Configuration is published only from main")
    elif event_name != "workflow_dispatch":
        # Branch CI validates candidate configuration itself.
        raise ReleaseError("Unsupported configuration workflow event")
    # Configuration that comes with an untested engine change waits for that
    # engine's CI, whose success starts this workflow again.
    engine = compatible_engine(api, revision)
    if engine is None:
        return {"ready": "false", "reason": "candidate_engine_ci_required"}
    return {"ready": "true", "revision": revision, "engine_sha": engine}


def command(args: list[str], *, timeout: int = 180) -> str:
    """Run one bounded command without exposing tool output on failure."""
    try:
        return subprocess.run(
            args, check=True, capture_output=True, text=True, timeout=timeout
        ).stdout
    except (subprocess.SubprocessError, OSError) as exc:
        if (
            isinstance(exc, subprocess.CalledProcessError)
            and exc.returncode == 1
            and (exc.stderr or "").strip() == REFUSAL
        ):
            raise RefusedError(
                "The engine cannot read this configuration"
            ) from None
        # Tool output could quote template content; exclude it from public CI.
        raise ReleaseError(
            "Configuration image validation command failed"
        ) from None


def docker_base(image_id: str) -> list[str]:
    """Build immutable, unprivileged, network-disabled container arguments."""
    if not DIGEST.fullmatch(image_id):
        raise ReleaseError("Validation requires an immutable local image ID")
    return [
        "docker",
        "run",
        "--rm",
        "--init",
        "--pull",
        "never",
        "--platform",
        "linux/amd64",
        "--network",
        "none",
        "--read-only",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges:true",
        "--user",
        f"{os.getuid()}:{os.getgid()}",
        "--memory",
        "256m",
        "--cpus",
        "1",
        "--pids-limit",
        "64",
        "--tmpfs",
        "/tmp:rw,nosuid,nodev,noexec,size=32m,mode=1777",
        "--entrypoint",
        "python",
    ]


def run_container(arguments: list[str]) -> None:
    """Run a unique validator and remove it even if its client times out."""
    name = "newsletter-content-validation-" + uuid.uuid4().hex
    try:
        command(arguments[:2] + ["--name", name] + arguments[2:])
    finally:
        # Killing a timed-out docker client does not stop its daemon-side
        # container. Remove only this uniquely named, disposable validator.
        try:
            subprocess.run(
                ["docker", "rm", "--force", name],
                check=False,
                capture_output=True,
                text=True,
                timeout=15,
            )
        except (OSError, subprocess.SubprocessError):
            pass


def immutable(image: str) -> str:
    """The local ID of a pulled image, which must run on the server."""
    metadata = json.loads(
        command(
            [
                "docker",
                "image",
                "inspect",
                "--format",
                '{"id":{{json .Id}},"os":{{json .Os}},'
                '"architecture":{{json .Architecture}}}',
                "--",
                image,
            ]
        )
    )
    if metadata.get("os") != "linux" or metadata.get("architecture") != "amd64":
        raise ReleaseError(
            "Configuration validation engine must be linux/amd64"
        )
    return str(metadata["id"])


def pull_image(reference: str) -> None:
    """Pull the server's platform of one image."""
    command(["docker", "pull", "--platform", "linux/amd64", "--", reference])


def check_bundle(image_id: str, output: pathlib.Path) -> None:
    """Have one engine read the bundle; RefusedError when it cannot."""
    run_container(
        docker_base(image_id)
        + [
            "--mount",
            f"type=bind,src={output},dst=/out,readonly",
            image_id,
            "-m",
            "newsletter.config_cli",
            "validate",
            "--bundle",
            "/out/bundle.json",
        ]
    )


def check_in_force(api: GitHub, image: str) -> None:
    """A candidate must read the published settings before a rollout."""
    bundle = repository_json(api, "bundle.json", PUBLISHED_BRANCH)
    if bundle is None:
        ref = api.request(
            "GET", f"/git/ref/heads/{PUBLISHED_BRANCH}", missing=True
        )
        if ref is None:
            print("::notice::No published configuration yet.")
            return
        raise ReleaseError("Published configuration is missing")
    with tempfile.TemporaryDirectory() as temp:
        directory = pathlib.Path(temp)
        (directory / "bundle.json").write_text(
            json.dumps(bundle), encoding="utf-8"
        )
        try:
            check_bundle(immutable(image), directory)
        except RefusedError:
            raise ReleaseError(
                "This engine cannot read the configuration in force. "
                "Release a reader for both formats first."
            ) from None


def readable(running: str, output: pathlib.Path) -> bool:
    """Whether the engine the server runs reads the bundle.

    A new format reaches the server only once its release did: the running
    engine would refuse it, and warn until that release.
    """
    if not DIGEST.fullmatch(running):
        raise ReleaseError("The running image needs an immutable digest")
    reference = f"{SERVICE_IMAGE}@{running}"
    pull_image(reference)
    try:
        check_bundle(immutable(reference), output)
    except RefusedError:
        return False
    return True


def validate(
    image: str,
    engine_sha: str,
    revision: str,
    source: pathlib.Path,
    output: pathlib.Path,
    *,
    pull: bool,
) -> None:
    """Validate twice in the tested image and write a bundle-hash receipt."""
    sha(engine_sha)
    sha(revision)
    if not source.is_dir() or source.is_symlink():
        raise ReleaseError("Authored configuration directory is unavailable")
    source = source.resolve(strict=True)
    output.mkdir(parents=True, exist_ok=False, mode=0o700)
    output = output.resolve(strict=True)
    if "," in str(source) or "," in str(output):
        raise ReleaseError("Docker mount paths cannot contain commas")
    if pull:
        if image != f"{SERVICE_IMAGE}:service-{engine_sha}":
            raise ReleaseError(
                "Release validation can only pull the tested repository image"
            )
        pull_image(image)
    image_id = immutable(image)
    run_container(
        docker_base(image_id)
        + [
            "--mount",
            f"type=bind,src={source},dst=/config,readonly",
            "--mount",
            f"type=bind,src={output},dst=/out",
            image_id,
            "-m",
            "newsletter.config_cli",
            "build",
            "--source",
            "/config",
            "--revision",
            revision,
            "--output",
            "/out/bundle.json",
        ]
    )
    check_bundle(image_id, output)
    bundle = output / "bundle.json"
    if (
        bundle.is_symlink()
        or not bundle.is_file()
        or bundle.stat().st_size > MAX_BUNDLE
    ):
        raise ReleaseError("Image did not produce a bounded regular bundle")
    raw = bundle.read_bytes()
    if json.loads(raw).get("revision") != revision:
        raise ReleaseError(
            "Validated bundle revision does not match its source"
        )
    receipt = {
        "revision": revision,
        "engine_sha": engine_sha,
        "image_id": image_id,
        "bundle_sha256": hashlib.sha256(raw).hexdigest(),
    }
    (output / "validation.json").write_text(
        json.dumps(receipt, sort_keys=True) + "\n"
    )
    print(
        "Validated content bundle in a network-disabled, "
        "immutable linux/amd64 image."
    )


def already_published(api: GitHub, parent: str, raw: bytes) -> bool:
    """Whether the published bundle already carries this configuration.

    Every bundle embeds its source revision and a digest over it, so the raw
    bytes differ for each main commit. Compare everything else: the schema
    version, the authored files and the limits the engine derived from them.
    A published bundle that cannot be read counts as different.
    """
    try:
        published = repository_json(api, "bundle.json", parent)
        candidate = json.loads(raw)
    except (ReleaseError, KeyError, TypeError, ValueError, RecursionError):
        return False
    if not isinstance(published, dict) or not isinstance(candidate, dict):
        return False
    identity = {"revision", "digest"}
    return {key: published[key] for key in published.keys() - identity} == {
        key: candidate[key] for key in candidate.keys() - identity
    }


def publish(api: GitHub, revision: str, directory: pathlib.Path) -> bool:
    """Publish a changed, receipted bundle with stale-main checks and CAS."""
    sha(revision)
    receipt = json.loads((directory / "validation.json").read_bytes())
    bundle = directory / "bundle.json"
    if (
        bundle.is_symlink()
        or not bundle.is_file()
        or bundle.stat().st_size > MAX_BUNDLE
    ):
        raise ReleaseError("Validated bundle is unavailable")
    raw = bundle.read_bytes()
    if (
        receipt.get("revision") != revision
        or json.loads(raw).get("revision") != revision
        or receipt.get("bundle_sha256") != hashlib.sha256(raw).hexdigest()
        or not DIGEST.fullmatch(receipt.get("image_id", ""))
    ):
        raise ReleaseError("Validation receipt does not match the bundle")
    sha(receipt.get("engine_sha"))
    if superseded(api, revision):
        print("Skipped stale configuration publication; main has a newer one.")
        return False
    previous = api.request(
        "GET", f"/git/ref/heads/{PUBLISHED_BRANCH}", missing=True
    )
    parent = sha(previous["object"]["sha"]) if previous else None
    if parent and already_published(api, parent, raw):
        print("Skipped publication; the published bundle has this content.")
        return False
    blob = api.request(
        "POST",
        "/git/blobs",
        {"content": base64.b64encode(raw).decode(), "encoding": "base64"},
    )
    tree = api.request(
        "POST",
        "/git/trees",
        {
            "tree": [
                {
                    "path": "bundle.json",
                    "mode": "100644",
                    "type": "blob",
                    "sha": sha(blob["sha"]),
                }
            ]
        },
    )
    commit = api.request(
        "POST",
        "/git/commits",
        {
            "message": f"Publish newsletter content config {revision}",
            "tree": sha(tree["sha"]),
            "parents": [parent] if parent else [],
        },
    )
    # Check immediately before the only visible mutation. Non-force ref update
    # also rejects concurrent publication from the same old parent.
    if superseded(api, revision):
        print(
            "Skipped stale configuration publication; "
            "a newer one reached main during validation."
        )
        return False
    if parent:
        api.request(
            "PATCH",
            f"/git/refs/heads/{PUBLISHED_BRANCH}",
            {"sha": sha(commit["sha"]), "force": False},
        )
    else:
        api.request(
            "POST",
            "/git/refs",
            {
                "ref": f"refs/heads/{PUBLISHED_BRANCH}",
                "sha": sha(commit["sha"]),
            },
        )
    print(
        "Published validated bundle.json; "
        "no deployment, collection, or email triggered."
    )
    return True


def write_outputs(values: dict[str, str]) -> None:
    """Hand a phase's decision to the workflow's next steps."""
    with pathlib.Path(os.environ["GITHUB_OUTPUT"]).open("a") as output:
        for key, value in values.items():
            output.write(f"{key}={value}\n")


def main() -> int:
    """Run one explicit CI phase and emit only safe release diagnostics."""
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="phase", required=True)
    sub.add_parser("plan")
    sub.add_parser("in-force").add_argument("--image", required=True)
    validation = sub.add_parser("validate")
    validation.add_argument("--image", required=True)
    validation.add_argument("--engine-sha", required=True)
    validation.add_argument("--revision", required=True)
    validation.add_argument("--source", required=True, type=pathlib.Path)
    validation.add_argument("--output", required=True, type=pathlib.Path)
    validation.add_argument("--pull", action="store_true")
    validation.add_argument(
        "--running",
        default="",
        help="digest of the image the server runs; empty checks no second one",
    )
    publication = sub.add_parser("publish")
    publication.add_argument("--revision", required=True)
    publication.add_argument("--directory", required=True, type=pathlib.Path)
    args = parser.parse_args()
    try:
        if args.phase == "validate":
            validate(
                args.image,
                args.engine_sha,
                args.revision,
                args.source,
                args.output,
                pull=args.pull,
            )
            # An image that the ledger does not name yet (a new account) has
            # no server that could refuse the configuration.
            if args.pull:
                ready = not args.running or readable(args.running, args.output)
                write_outputs({"validated": str(ready).lower()})
                if not ready:
                    print(
                        "::notice::The engine the server runs cannot read "
                        "this configuration. It is published once the "
                        "release that can is live."
                    )
        else:
            api = GitHub(
                os.environ.get("GITHUB_REPOSITORY", ""),
                os.environ.get("GITHUB_TOKEN", ""),
            )
            if args.phase == "in-force":
                check_in_force(api, args.image)
            elif args.phase == "plan":
                event = json.loads(
                    pathlib.Path(os.environ["GITHUB_EVENT_PATH"]).read_bytes()
                )
                result = plan(api, os.environ["GITHUB_EVENT_NAME"], event)
                if result["ready"] == "true":
                    result["running"] = running_image(api)
                write_outputs(result)
            else:
                publish(api, args.revision, args.directory)
    except (
        ReleaseError,
        KeyError,
        ValueError,
        TypeError,
        OSError,
        RecursionError,
    ) as exc:
        # A ReleaseError's text is a fixed phrase (at most an HTTP status), so
        # it is printed; any other error's text may carry remote content.
        reason = f" ({exc})" if type(exc) in SAFE_ERRORS else ""
        print(
            f"Configuration release failed{reason}; "
            "inspect the configuration and CI engine status.",
            file=sys.stderr,
        )
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
