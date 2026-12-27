"""Stage validated Newsletter settings for signed Flux OCI publication.

Candidate Markdown/YAML/Jinja is never parsed on the host. A tested, immutable
service image builds and validates bundle.json with no network or credentials,
and staging verifies the receipt and checks for stale main commits or no-op
runs before handing a clean Kustomize directory to Flux.
"""

from __future__ import annotations

import argparse
import base64
from collections.abc import Callable
import hashlib
import http.client as http_client
import io
import json
import os
import pathlib
import re
import subprocess
import sys
import tarfile
import tempfile
import time
from typing import Any, IO
import urllib.error as urllib_error
import urllib.parse as urllib_parse
import urllib.request as urllib_request
import uuid

SHA = re.compile(r"[0-9a-f]{40}\Z")
DIGEST = re.compile(r"sha256:[0-9a-f]{64}\Z")
MAX_RESPONSE = 2 * 1024 * 1024
MAX_BUNDLE = 768_000
CONTENT_PREFIX = "newsletter/content-config/"
ENGINE_PREFIX = "newsletter/"
NOT_ENGINE = (
    CONTENT_PREFIX,
    "newsletter/docs/",
    "newsletter/tests/",
    "newsletter/README.md",
    "newsletter/AGENTS.md",
)
SERVICE_IMAGE = "ghcr.io/ziyixi/todofy-newsletter"
LEDGER_BRANCH = "deploy-state"
LEDGER_FILE = "releases.json"
REFUSAL = "CONTENT_CONFIG_INVALID"
PUBLISH_JOB = "newsletter image"
RETRY_DELAYS = (2, 5, 15, 30)
RETRY_STATUSES = frozenset({500, 502, 503, 504})
ACTIONS_RUN_JOBS = re.compile(r"/actions/runs/[1-9][0-9]*/jobs(?:\?.*)?\Z")
JOB_PAGE_SIZE = 50
JOB_PAGES = 6
IDENTITY_KEYS = frozenset({"revision", "digest"})


class SettingsError(RuntimeError):
    """A fixed failure message without credentials or candidate content."""


class ResponseTooLargeError(SettingsError):
    """A GitHub response larger than the allowed safety bound."""


class RefusedError(SettingsError):
    """An engine that ran cleanly and refused the bundle format."""


SAFE_ERRORS = (SettingsError, ResponseTooLargeError, RefusedError)


class NoRedirect(urllib_request.HTTPRedirectHandler):
    """Prevent forwarding repository credentials on HTTP redirects."""

    def redirect_request(
        self,
        req: urllib_request.Request,
        fp: IO[bytes],
        code: int,
        msg: str,
        headers: http_client.HTTPMessage,
        newurl: str,
    ) -> None:
        """Reject every redirect response."""
        return


def require_sha(value: object) -> str:
    """Require a 40-hex commit SHA from untrusted input."""
    if not isinstance(value, str) or not SHA.fullmatch(value):
        raise SettingsError("Invalid commit identity")
    return value


def _retryable_http(
    method: str, path: str, code: int, *, missing: bool
) -> bool:
    """Return whether a failed GET response should be retried."""
    if code in RETRY_STATUSES:
        return True
    return (
        method == "GET"
        and not missing
        and code == 404
        and ACTIONS_RUN_JOBS.fullmatch(path) is not None
    )


class GitHub:
    """Bounded read-only GitHub API client without redirects or proxies."""

    def __init__(self, repository: str, token: str) -> None:
        if (
            not re.fullmatch(
                r"[A-Za-z0-9][A-Za-z0-9_.-]{0,99}/"
                r"[A-Za-z0-9][A-Za-z0-9_.-]{0,99}",
                repository,
            )
            or not token
        ):
            raise SettingsError(
                "GitHub settings credentials or repository are unavailable"
            )
        self.prefix = "https://api.github.com/repos/" + repository
        self.token = token
        self.opener = urllib_request.build_opener(
            urllib_request.ProxyHandler({}), NoRedirect()
        )
        self.sleep: Callable[[float], object] = time.sleep

    def get(self, path: str, *, missing: bool = False) -> Any:
        """Read bounded GitHub JSON with retries for transient failures."""
        if (
            not path.startswith("/")
            or path.startswith("//")
            or "#" in path
            or "\\" in path
        ):
            raise SettingsError("Unsupported GitHub request")
        request = urllib_request.Request(
            self.prefix + path,
            method="GET",
            headers={
                "Authorization": "Bearer " + self.token,
                "Accept": "application/vnd.github+json",
                "X-GitHub-Api-Version": "2022-11-28",
                "User-Agent": "newsletter-settings-flux-ci",
            },
        )
        waits = list(RETRY_DELAYS)
        while True:
            try:
                with self.opener.open(request, timeout=30) as response:
                    raw = response.read(MAX_RESPONSE + 1)
                if len(raw) > MAX_RESPONSE:
                    raise ResponseTooLargeError(
                        "GitHub response exceeds the settings limit"
                    )
                return json.loads(raw)
            except urllib_error.HTTPError as exc:
                if missing and exc.code == 404:
                    return None
                if not waits or not _retryable_http(
                    "GET", path, exc.code, missing=missing
                ):
                    raise SettingsError(
                        f"GitHub settings request failed (HTTP {exc.code})"
                    ) from None
            except (
                urllib_error.URLError,
                TimeoutError,
                ConnectionError,
                http_client.HTTPException,
            ):
                if not waits:
                    raise SettingsError(
                        "GitHub settings request failed"
                    ) from None
            except (ValueError, RecursionError):
                raise SettingsError("GitHub settings request failed") from None
            self.sleep(waits.pop(0))

    def main(self) -> str:
        """Return the current full main-branch commit SHA."""
        return require_sha(self.get("/git/ref/heads/main")["object"]["sha"])


def changed_paths(api: GitHub, base: str, head: str) -> list[str] | None:
    """Return paths changed from base to head, or None when uncertain."""
    try:
        compared = api.get(
            f"/compare/{require_sha(base)}...{require_sha(head)}"
        )
    except ResponseTooLargeError:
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
    """Return whether newsletter engine sources did not change."""
    if base == head:
        return True
    paths = changed_paths(api, base, head)
    return paths is not None and not any(
        path.startswith(ENGINE_PREFIX) and not path.startswith(NOT_ENGINE)
        for path in paths
    )


def superseded(api: GitHub, revision: str) -> bool:
    """Return whether main already holds a newer content-config commit."""
    current = api.main()
    if current == revision:
        return False
    paths = changed_paths(api, revision, current)
    return paths is None or any(
        path.startswith(CONTENT_PREFIX) for path in paths
    )


def released_image(api: GitHub, run: dict[str, Any]) -> bool:
    """Return whether the CI run published a tested newsletter image."""
    identity = run.get("id")
    if (
        not isinstance(identity, int)
        or isinstance(identity, bool)
        or identity < 1
    ):
        return False
    for page in range(1, JOB_PAGES + 1):
        result = api.get(
            f"/actions/runs/{identity}/jobs?filter=latest"
            f"&per_page={JOB_PAGE_SIZE}&page={page}"
        )
        jobs = result.get("jobs", [])
        if not isinstance(jobs, list):
            raise SettingsError("Invalid image publication job response")
        for job in jobs:
            if isinstance(job, dict) and job.get("name") == PUBLISH_JOB:
                return bool(job.get("conclusion") == "success")
        if len(jobs) < JOB_PAGE_SIZE:
            break
    return False


def compatible_engine(api: GitHub, revision: str) -> str | None:
    """Find the newest tested main image compatible with revision."""
    source_checked = False
    for page in range(1, 4):
        result = api.get(
            "/actions/workflows/ci.yml/runs"
            f"?branch=main&event=push&per_page=100&page={page}"
        )
        runs = result.get("workflow_runs", [])
        for run in runs:
            if (
                run.get("conclusion") != "success"
                or run.get("event") != "push"
                or run.get("head_branch") != "main"
            ):
                continue
            source_sha = require_sha(run.get("head_sha"))
            if not source_checked:
                if not engine_unchanged(api, source_sha, revision):
                    return None
                source_checked = True
            if released_image(api, run):
                return source_sha
        if len(runs) < 100:
            break
    return None


def running_image(api: GitHub) -> str:
    """Read the newsletter image digest from deploy-state, or empty string."""
    answer = api.get(
        f"/contents/{LEDGER_FILE}?ref={LEDGER_BRANCH}", missing=True
    )
    if answer is None:
        return ""
    value: Any = json.loads(base64.b64decode(answer["content"]))
    for key in ("units", "newsletter", "images", "newsletter"):
        if value is None:
            return ""
        if not isinstance(value, dict):
            raise SettingsError("The release ledger is unreadable")
        value = value.get(key)
    if value is None:
        return ""
    if not isinstance(value, str) or not DIGEST.fullmatch(value):
        raise SettingsError("The release ledger names no image digest")
    return value


def plan(api: GitHub, event_name: str, event: dict[str, Any]) -> dict[str, str]:
    """Select the main revision and compatible tested engine image."""
    if event_name == "push":
        if event.get("ref") != "refs/heads/main":
            raise SettingsError("Settings are published only from main")
    elif event_name not in {"schedule", "workflow_dispatch"}:
        raise SettingsError("Unsupported settings workflow event")
    revision = api.main()
    engine = compatible_engine(api, revision)
    if engine is None:
        return {"ready": "false", "reason": "candidate_engine_ci_required"}
    return {
        "ready": "true",
        "revision": revision,
        "engine_sha": engine,
        "running": running_image(api),
    }


def run_command(args: list[str], *, timeout: int = 180) -> str:
    """Run one bounded command without exposing remote content on failure."""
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
        raise SettingsError(
            "Settings image validation command failed"
        ) from None


def docker_base(image_id: str) -> list[str]:
    """Return unprivileged, network-disabled container flags for image_id."""
    if not DIGEST.fullmatch(image_id):
        raise SettingsError("Validation requires an immutable local image ID")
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
    """Run one uniquely named container and force-remove it on exit."""
    name = "newsletter-settings-validation-" + uuid.uuid4().hex
    try:
        run_command(arguments[:2] + ["--name", name] + arguments[2:])
    finally:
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
    """Return the local immutable ID of a linux/amd64 image."""
    metadata = json.loads(
        run_command(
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
        raise SettingsError("Validation engine must be linux/amd64")
    return str(metadata["id"])


def pull_image(reference: str) -> None:
    """Pull one linux/amd64 service image."""
    run_command(
        ["docker", "pull", "--platform", "linux/amd64", "--", reference]
    )


def check_bundle(image_id: str, output: pathlib.Path) -> None:
    """Validate bundle.json inside image_id; RefusedError when incompatible."""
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


def _read_https_bytes(
    opener: urllib_request.OpenerDirector,
    url: str,
    headers: dict[str, str],
    *,
    limit: int,
    missing: bool = False,
    allow_blob_redirect: bool = False,
) -> bytes | None:
    request = urllib_request.Request(url, method="GET", headers=headers)
    try:
        with opener.open(request, timeout=30) as response:
            raw = response.read(limit + 1)
    except urllib_error.HTTPError as exc:
        if missing and exc.code == 404:
            return None
        if allow_blob_redirect and exc.code in {301, 302, 303, 307, 308}:
            location = exc.headers.get("Location", "")
            parsed = urllib_parse.urlsplit(location)
            if parsed.scheme != "https" or not parsed.netloc:
                raise SettingsError(
                    "Unsupported settings blob redirect"
                ) from None
            return _read_https_bytes(
                opener,
                location,
                {"User-Agent": "newsletter-settings-flux-ci"},
                limit=limit,
            )
        raise SettingsError(
            f"Registry settings request failed (HTTP {exc.code})"
        ) from None
    except (
        urllib_error.URLError,
        TimeoutError,
        ConnectionError,
        http_client.HTTPException,
    ):
        raise SettingsError("Registry settings request failed") from None
    if len(raw) > limit:
        raise ResponseTooLargeError(
            "Registry settings response exceeds size limit"
        )
    return bytes(raw)


def _extract_bundle_from_layer(raw: bytes) -> bytes:
    try:
        with tarfile.open(fileobj=io.BytesIO(raw), mode="r:gz") as archive:
            for member in archive.getmembers():
                name = member.name.lstrip("./")
                if name != "bundle.json":
                    continue
                if not member.isfile() or member.size > MAX_BUNDLE:
                    raise SettingsError("Published settings bundle is invalid")
                stream = archive.extractfile(member)
                if stream is None:
                    raise SettingsError("Published settings bundle is invalid")
                data = stream.read(MAX_BUNDLE + 1)
                if len(data) > MAX_BUNDLE:
                    raise SettingsError("Published settings bundle is invalid")
                return data
    except (tarfile.TarError, OSError, EOFError):
        raise SettingsError("Published settings layer is unreadable") from None
    raise SettingsError("Published settings artifact lacks bundle.json")


def fetch_published_bundle(repository: str) -> bytes | None:
    """Fetch bundle.json from the live GHCR settings-newsletter artifact."""
    if not re.fullmatch(
        r"[A-Za-z0-9][A-Za-z0-9_.-]{0,99}/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}",
        repository,
    ):
        raise SettingsError("Settings repository is invalid")
    package = f"{repository.lower()}-platform"
    opener = urllib_request.build_opener(
        urllib_request.ProxyHandler({}), NoRedirect()
    )
    token_raw = _read_https_bytes(
        opener,
        f"https://ghcr.io/token?scope=repository:{package}:pull",
        {"User-Agent": "newsletter-settings-flux-ci"},
        limit=65_536,
    )
    assert token_raw is not None
    token = json.loads(token_raw).get("token")
    if not isinstance(token, str) or not token:
        raise SettingsError("Registry pull token unavailable")
    manifest_raw = _read_https_bytes(
        opener,
        f"https://ghcr.io/v2/{package}/manifests/settings-newsletter",
        {
            "Authorization": "Bearer " + token,
            "Accept": (
                "application/vnd.oci.image.manifest.v1+json, "
                "application/vnd.docker.distribution.manifest.v2+json"
            ),
            "User-Agent": "newsletter-settings-flux-ci",
        },
        limit=65_536,
        missing=True,
    )
    if manifest_raw is None:
        return None
    layers = json.loads(manifest_raw).get("layers")
    if not isinstance(layers, list) or not layers:
        raise SettingsError("Published settings manifest has no layers")
    digest = layers[0].get("digest") if isinstance(layers[0], dict) else None
    if not isinstance(digest, str) or not DIGEST.fullmatch(digest):
        raise SettingsError("Published settings layer digest is invalid")
    layer_raw = _read_https_bytes(
        opener,
        f"https://ghcr.io/v2/{package}/blobs/{digest}",
        {
            "Authorization": "Bearer " + token,
            "User-Agent": "newsletter-settings-flux-ci",
        },
        limit=MAX_RESPONSE,
        allow_blob_redirect=True,
    )
    assert layer_raw is not None
    return _extract_bundle_from_layer(layer_raw)


def check_in_force(repository: str, image: str) -> None:
    """A candidate image must read the live settings-newsletter artifact."""
    bundle = fetch_published_bundle(repository)
    if bundle is None:
        print("::notice::No published settings artifact yet.")
        return
    with tempfile.TemporaryDirectory() as temp:
        directory = pathlib.Path(temp)
        (directory / "bundle.json").write_bytes(bundle)
        try:
            check_bundle(immutable(image), directory)
        except RefusedError:
            raise SettingsError(
                "This engine cannot read the settings artifact in force. "
                "Release a reader for both formats first."
            ) from None


def readable(running: str, output: pathlib.Path) -> bool:
    """Return whether the running server image can read bundle.json."""
    if not DIGEST.fullmatch(running):
        raise SettingsError("The running image needs an immutable digest")
    reference = f"{SERVICE_IMAGE}@{running}"
    pull_image(reference)
    try:
        check_bundle(immutable(reference), output)
    except RefusedError:
        return False
    return True


def read_regular_bytes(path: pathlib.Path, *, limit: int) -> bytes:
    """Read a regular non-symlink file within a strict byte cap."""
    if path.is_symlink() or not path.is_file():
        raise SettingsError("Required settings artifact file is unavailable")
    if path.stat().st_size > limit:
        raise SettingsError("Settings artifact file exceeds size limit")
    return path.read_bytes()


def validate(
    image: str,
    engine_sha: str,
    revision: str,
    source: pathlib.Path,
    output: pathlib.Path,
    *,
    pull: bool,
) -> None:
    """Build and validate bundle.json in the tested image and write receipt."""
    require_sha(engine_sha)
    require_sha(revision)
    if not source.is_dir() or source.is_symlink():
        raise SettingsError("Authored settings directory is unavailable")
    source = source.resolve(strict=True)
    output.mkdir(parents=True, exist_ok=False, mode=0o700)
    output = output.resolve(strict=True)
    if "," in str(source) or "," in str(output):
        raise SettingsError("Docker mount paths cannot contain commas")
    if pull:
        if image != f"{SERVICE_IMAGE}:service-{engine_sha}":
            raise SettingsError(
                "Validation can only pull the tested repository image"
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
    raw = read_regular_bytes(output / "bundle.json", limit=MAX_BUNDLE)
    if json.loads(raw).get("revision") != revision:
        raise SettingsError("Validated bundle revision does not match source")
    receipt = {
        "revision": revision,
        "engine_sha": engine_sha,
        "image_id": image_id,
        "bundle_sha256": hashlib.sha256(raw).hexdigest(),
    }
    (output / "validation.json").write_text(
        json.dumps(receipt, sort_keys=True) + "\n", encoding="utf-8"
    )
    print(
        "Validated newsletter settings bundle in a network-disabled, "
        "immutable linux/amd64 image."
    )


def same_bundle_content(current_raw: bytes, candidate_raw: bytes) -> bool:
    """Compare bundle content ignoring source revision and its digest."""
    try:
        current = json.loads(current_raw)
        candidate = json.loads(candidate_raw)
    except (ValueError, RecursionError):
        return False
    if not isinstance(current, dict) or not isinstance(candidate, dict):
        return False
    return {key: current[key] for key in current.keys() - IDENTITY_KEYS} == {
        key: candidate[key] for key in candidate.keys() - IDENTITY_KEYS
    }


def already_current(
    current_dir: pathlib.Path | None,
    template_bytes: bytes,
    bundle_bytes: bytes,
) -> bool:
    """Return whether the live Flux artifact already holds this content."""
    if current_dir is None or not current_dir.is_dir():
        return False
    kustomization = current_dir / "kustomization.yaml"
    bundle = current_dir / "bundle.json"
    if not kustomization.exists() or not bundle.exists():
        return False
    try:
        existing_kustomization = read_regular_bytes(kustomization, limit=65_536)
        existing_bundle = read_regular_bytes(bundle, limit=MAX_BUNDLE)
    except SettingsError:
        return False
    return existing_kustomization == template_bytes and same_bundle_content(
        existing_bundle, bundle_bytes
    )


def stage(
    api: GitHub,
    revision: str,
    validated_dir: pathlib.Path,
    template_dir: pathlib.Path,
    output: pathlib.Path,
    *,
    current_dir: pathlib.Path | None = None,
) -> bool:
    """Verify receipt, skip stale or unchanged runs, and stage Flux files."""
    require_sha(revision)
    receipt = json.loads(
        read_regular_bytes(validated_dir / "validation.json", limit=16_384)
    )
    bundle_bytes = read_regular_bytes(
        validated_dir / "bundle.json", limit=MAX_BUNDLE
    )
    if (
        not isinstance(receipt, dict)
        or receipt.get("revision") != revision
        or json.loads(bundle_bytes).get("revision") != revision
        or receipt.get("bundle_sha256")
        != hashlib.sha256(bundle_bytes).hexdigest()
        or not DIGEST.fullmatch(str(receipt.get("image_id", "")))
    ):
        raise SettingsError("Validation receipt does not match bundle")
    require_sha(receipt.get("engine_sha"))
    template_bytes = read_regular_bytes(
        template_dir / "kustomization.yaml", limit=65_536
    )
    if not template_bytes.strip():
        raise SettingsError("Staging kustomization template is empty")
    if superseded(api, revision):
        print("Skipped stale settings artifact; main has a newer config.")
        return False
    if already_current(current_dir, template_bytes, bundle_bytes):
        print("Skipped settings artifact; published artifact is current.")
        return False
    output.mkdir(parents=True, exist_ok=False, mode=0o700)
    (output / "kustomization.yaml").write_bytes(template_bytes)
    (output / "bundle.json").write_bytes(bundle_bytes)
    print("Staged verified settings-newsletter artifact directory.")
    return True


def write_outputs(values: dict[str, str]) -> None:
    """Write key=value outputs for downstream GitHub Actions steps."""
    with pathlib.Path(os.environ["GITHUB_OUTPUT"]).open(
        "a", encoding="utf-8"
    ) as stream:
        for key, value in values.items():
            stream.write(f"{key}={value}\n")


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="phase", required=True)
    sub.add_parser("plan")
    val = sub.add_parser("validate")
    val.add_argument("--image", required=True)
    val.add_argument("--engine-sha", required=True)
    val.add_argument("--revision", required=True)
    val.add_argument("--source", required=True, type=pathlib.Path)
    val.add_argument("--output", required=True, type=pathlib.Path)
    val.add_argument("--pull", action="store_true")
    val.add_argument("--running", default="")
    stg = sub.add_parser("stage")
    stg.add_argument("--revision", required=True)
    stg.add_argument("--validated-dir", required=True, type=pathlib.Path)
    stg.add_argument("--template-dir", required=True, type=pathlib.Path)
    stg.add_argument("--output", required=True, type=pathlib.Path)
    stg.add_argument("--current", type=pathlib.Path, default=None)
    inf = sub.add_parser("in-force")
    inf.add_argument("--image", required=True)
    return parser


def _run_phase(args: argparse.Namespace) -> None:
    if args.phase == "in-force":
        check_in_force(os.environ.get("GITHUB_REPOSITORY", ""), args.image)
        return
    if args.phase == "validate":
        validate(
            args.image,
            args.engine_sha,
            args.revision,
            args.source,
            args.output,
            pull=args.pull,
        )
        if args.pull:
            ready = not args.running or readable(args.running, args.output)
            write_outputs({"validated": str(ready).lower()})
            if not ready:
                print(
                    "::notice::The running engine cannot read this "
                    "configuration yet. It will publish once the next "
                    "release is live."
                )
        return
    api = GitHub(
        os.environ.get("GITHUB_REPOSITORY", ""),
        os.environ.get("GITHUB_TOKEN", ""),
    )
    if args.phase == "plan":
        event = json.loads(
            pathlib.Path(os.environ["GITHUB_EVENT_PATH"]).read_bytes()
        )
        write_outputs(plan(api, os.environ["GITHUB_EVENT_NAME"], event))
        return
    should_publish = stage(
        api,
        args.revision,
        args.validated_dir,
        args.template_dir,
        args.output,
        current_dir=args.current,
    )
    write_outputs({"publish": str(should_publish).lower()})


def main() -> int:
    """Run one settings publication phase with safe diagnostics."""
    args = _parser().parse_args()
    try:
        _run_phase(args)
    except (
        SettingsError,
        KeyError,
        ValueError,
        TypeError,
        OSError,
        RecursionError,
    ) as exc:
        reason = f" ({exc})" if type(exc) in SAFE_ERRORS else ""
        print(
            f"Newsletter settings artifact step failed{reason}; "
            "inspect the configuration and CI engine status.",
            file=sys.stderr,
        )
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
