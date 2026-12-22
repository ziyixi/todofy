"""What identifies a VPS release: its service, the commit, the request made for that commit, and the pinned image."""

import hashlib
import re
import sys
from pathlib import Path
from uuid import UUID

sys.path.insert(0, str(Path(__file__).absolute().parents[1] / "cloud-config"))
from cloud_profile import image_repositories, load_profile

# Every service Flux releases, by its directory under platform/k3s, with the name its request is derived from.
UNITS = {
    "codex-gateway": "personal-cloud-codex-release-v1:",
    "kv-store": "personal-cloud-kv-store-release-v1:",
    "newsletter": "personal-cloud-newsletter-release-v1:",
    "platform": "personal-cloud-platform-release-v1:",
}


def workload_key(unit: str) -> str:
    """The workload the status API reports the unit's release under."""
    return "platform-runtime" if unit == "platform" else unit


def release_id(sha: str, unit: str) -> str:
    """The request of releasing `sha`: the same UUID4 every time the release is tried again."""
    if unit not in UNITS or not re.fullmatch(r"[0-9a-f]{40}", sha):
        raise ValueError("Invalid release identity")
    digest = hashlib.sha256((UNITS[unit] + sha).encode()).digest()
    return str(UUID(bytes=digest[:16], version=4))


def verified_image(root: Path, unit: str, image: str) -> tuple[dict, str]:
    """The public profile and the image's digest: only the unit's own repository, pinned by a full SHA-256."""
    profile = load_profile(root)
    if unit not in UNITS or not re.fullmatch(
        re.escape(image_repositories(profile)[unit]) + r"@sha256:[0-9a-f]{64}", image
    ):
        raise ValueError("Invalid release image")
    return profile, image.split("@", 1)[1]
