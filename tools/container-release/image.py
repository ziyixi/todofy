#!/usr/bin/env python3
"""Publish exactly the independent service image tested by the CI gate."""

import argparse
import hashlib
import json
import os
import re
import subprocess
import sys
import time
from collections.abc import Callable
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "cloud-config"))
from cloud_profile import image_package, image_repository, image_tag, load_profile

ROOT = Path(__file__).resolve().parents[2]
IMAGE = "ghcr.io/ziyixi/todofy-newsletter"
PUSH_MAX_ATTEMPTS = 4
PUSH_INITIAL_BACKOFF_SECONDS = 2.0
_TRANSIENT_PUSH_ERROR_RE = re.compile(
    r"unknown blob"
    r"|blob upload unknown"
    r"|blob_upload_unknown"
    r"|unexpected eof"
    r"|\beof\b"
    r"|connection reset"
    r"|broken pipe"
    r"|tls handshake timeout"
    r"|i/o timeout"
    r"|context deadline exceeded"
    r"|temporarily unavailable"
    r"|service unavailable"
    r"|bad gateway"
    r"|gateway timeout"
    r"|internal server error"
    r"|too many requests"
    r"|toomanyrequests"
    r"|try again"
    r"|received unexpected http status:\s*(?:429|5\d\d)\b",
    re.IGNORECASE,
)


def _error_output(error: subprocess.CalledProcessError) -> str:
    parts = [part for part in (error.output, error.stderr) if isinstance(part, str) and part]
    return "\n".join(dict.fromkeys(parts))


def is_transient_push_error(output: str) -> bool:
    return bool(_TRANSIENT_PUSH_ERROR_RE.search(output))


def push_image(
    target: str,
    *,
    max_attempts: int = PUSH_MAX_ATTEMPTS,
    initial_backoff: float = PUSH_INITIAL_BACKOFF_SECONDS,
    sleep: Callable[[float], None] = time.sleep,
) -> None:
    if max_attempts < 1:
        raise ValueError("max_attempts must be at least 1")
    for attempt in range(1, max_attempts + 1):
        try:
            result = subprocess.run(
                ["docker", "push", target],
                check=True,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True,
            )
            if isinstance(result.stdout, str) and result.stdout:
                sys.stdout.write(result.stdout)
                sys.stdout.flush()
            return
        except subprocess.CalledProcessError as error:
            output = _error_output(error)
            if output:
                sys.stderr.write(output)
                if not output.endswith("\n"):
                    sys.stderr.write("\n")
                sys.stderr.flush()
            if attempt >= max_attempts or not is_transient_push_error(output):
                raise
            delay = initial_backoff * (2 ** (attempt - 1))
            sys.stderr.write(
                f"image.py: transient docker push failure for {target} "
                f"(attempt {attempt}/{max_attempts}), retrying in {delay:.1f}s\n"
            )
            sys.stderr.flush()
            sleep(delay)


def digest(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def inspect(image: str) -> str:
    value = subprocess.check_output(["docker", "image", "inspect", "--format", "{{.Id}}", image], text=True).strip()
    if not re.fullmatch(r"sha256:[0-9a-f]{64}", value):
        raise ValueError("Invalid tested image ID")
    return value


def registry_digest(image: str, repository: str = IMAGE) -> str:
    values = json.loads(
        subprocess.check_output(["docker", "image", "inspect", "--format", "{{json .RepoDigests}}", image], text=True)
    )
    matches = {
        value
        for value in values or []
        if isinstance(value, str) and re.fullmatch(re.escape(repository) + r"@sha256:[0-9a-f]{64}", value)
    }
    if len(matches) != 1:
        raise ValueError("Published registry digest is unavailable or ambiguous")
    return matches.pop()


def save(image: str, sha: str, directory: Path) -> None:
    image_id = inspect(image)
    directory.mkdir(parents=True, exist_ok=False)
    archive = directory / "image.tar"
    subprocess.run(["docker", "save", "--output", str(archive), image_id], check=True)
    (directory / "manifest.json").write_text(
        json.dumps({"version": 1, "sha": sha, "image_id": image_id, "archive_sha256": digest(archive)}, sort_keys=True)
        + "\n"
    )


def verify(sha: str, directory: Path) -> dict:
    manifest_path, archive = directory / "manifest.json", directory / "image.tar"
    if directory.is_symlink() or any(p.is_symlink() or not p.is_file() for p in (manifest_path, archive)):
        raise ValueError("Release artifact is missing or unsafe")
    if manifest_path.stat().st_size > 2048:
        raise ValueError("Invalid release manifest")
    manifest = json.loads(manifest_path.read_text())
    if (
        not isinstance(manifest, dict)
        or set(manifest) != {"version", "sha", "image_id", "archive_sha256"}
        or type(manifest["version"]) is not int
        or manifest["version"] != 1
        or manifest["sha"] != sha
        or not isinstance(manifest["image_id"], str)
        or not re.fullmatch(r"sha256:[0-9a-f]{64}", manifest["image_id"])
        or manifest["archive_sha256"] != digest(archive)
    ):
        raise ValueError("Release artifact identity or checksum mismatch")
    return manifest


def publish(sha: str, directory: Path, repository: str = IMAGE, name: str = "service") -> dict:
    """Push the tested image as `<name>-<commit>` and `<name>`."""
    manifest = verify(sha, directory)
    # There is no build in this job. Both the checked tar bytes and the loaded image ID must match.
    subprocess.run(["docker", "load", "--input", str(directory / "image.tar")], check=True)
    image_id = manifest["image_id"]
    if inspect(image_id) != image_id:
        raise ValueError("Loaded image differs from the tested image")
    for tag in (f"{name}-{sha}", name):
        target = f"{repository}:{tag}"
        subprocess.run(["docker", "tag", image_id, target], check=True)
        push_image(target)
    # Docker image IDs are not registry manifest digests. Promotion must pin this pullable identity.
    receipt = {
        "source_sha": sha,
        "tested_image_id": image_id,
        "image": registry_digest(f"{repository}:{name}-{sha}", repository),
    }
    print(json.dumps(receipt, sort_keys=True))
    return receipt


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("save", "publish"))
    parser.add_argument("--sha", required=True)
    parser.add_argument("--directory", type=Path, required=True)
    parser.add_argument("--image")
    parser.add_argument("--service", help="publish: the app whose image it is")
    parser.add_argument("--receipt", type=Path)
    parser.add_argument("--github-output", action="store_true")
    args = parser.parse_args()
    if not re.fullmatch(r"[0-9a-f]{40}", args.sha):
        parser.error("Expected a full source commit SHA")
    if args.command == "save":
        if not args.image:
            parser.error("save requires --image")
        save(args.image, args.sha, args.directory)
    else:
        if not re.fullmatch(r"[a-z][a-z0-9-]*", args.service or ""):
            parser.error("publish requires --service")
        package = image_package(ROOT, args.service)
        repository = image_repository(load_profile(ROOT), package).lower()
        receipt = publish(args.sha, args.directory, repository, image_tag(package, args.service))
        if args.receipt:
            args.receipt.write_text(json.dumps(receipt, sort_keys=True) + "\n")
        if args.github_output:
            output = os.environ.get("GITHUB_OUTPUT")
            if not output:
                raise ValueError("Missing Actions output file")
            # The pinned reference, and its repository and digest apart for the provenance attestation's subject.
            name, image_digest = receipt["image"].split("@", 1)
            with open(output, "a") as handle:
                handle.write(f"image={receipt['image']}\nname={name}\ndigest={image_digest}\n")


if __name__ == "__main__":
    main()
