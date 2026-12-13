"""Public immutable release identity shared by offline manifest rendering and the Actions HTTP client."""

import hashlib
import re
import sys
from pathlib import Path
from uuid import UUID

sys.path.insert(0, str(Path(__file__).absolute().parents[1] / "cloud-config"))
from cloud_profile import image_repositories, load_profile


def release_id(sha: str, *, gateway_only: bool = False, standalone: str | None = None) -> str:
    """Same verified source SHA retains the existing canonical UUID4 across network retries."""
    if not re.fullmatch(r"[0-9a-f]{40}", sha):
        raise ValueError("Invalid source identity")
    if standalone == "kv-store":
        prefix = "personal-cloud-kv-store-release-v1:"
    elif gateway_only or standalone == "codex-gateway":
        prefix = "personal-cloud-codex-release-v1:"
    else:
        prefix = "personal-cloud-release-v1:"
    digest = hashlib.sha256((prefix + sha).encode()).digest()
    return str(UUID(bytes=digest[:16], version=4))


def resume_id(name: str, etag: str) -> str:
    """An explicit continuation of the same observed revision retains its request identity."""
    digest = hashlib.sha256(("personal-cloud-resume-v1:" + name + ":" + etag).encode()).digest()
    return str(UUID(bytes=digest[:16], version=4))


def reconcile_id(repository: str, run_id: str, attempt: str) -> str:
    """One Actions attempt keeps its repair/resume request stable across transport retries."""
    if not re.fullmatch(r"[A-Za-z0-9-]+/[A-Za-z0-9_.-]+", repository) or any(
        not re.fullmatch(r"[1-9][0-9]{0,19}", value) for value in (run_id, attempt)
    ):
        raise ValueError("Invalid reconciliation identity")
    value = f"personal-cloud-reconcile-v1:{repository}:{run_id}:{attempt}"
    return str(UUID(bytes=hashlib.sha256(value.encode()).digest()[:16], version=4))


def verified_images(root: Path, sha: str, images: dict[str, str]) -> tuple[dict, dict[str, str]]:
    """Accept only the profile's fixed repositories, pinned by full SHA256."""
    profile = release_profile(root, sha)
    if set(images) not in (
        {"newsletter", "platform"},
        {"codex-gateway"},
        {"kv-store"},
        {"newsletter", "platform", "codex-gateway"},
        {"newsletter", "platform", "kv-store"},
        {"newsletter", "platform", "codex-gateway", "kv-store"},
    ):
        raise ValueError("Invalid release images")
    repositories = image_repositories(profile)
    digests = {}
    for service, image in images.items():
        if not isinstance(image, str) or not re.fullmatch(
            re.escape(repositories[service]) + r"@sha256:[0-9a-f]{64}",
            image,
        ):
            raise ValueError("Invalid verified image")
        digests["platform-runtime" if service == "platform" else service] = image.split("@", 1)[1]
    return profile, digests


def release_profile(root: Path, sha: str) -> dict:
    """Both create and resume use the same validated public origin and canonical source identity."""
    release_id(sha)
    return load_profile(root)
