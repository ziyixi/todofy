"""What identifies a VPS release: its service, the commit, the request made for that commit, and the pinned image."""

import hashlib
import re
import sys
from pathlib import Path
from uuid import UUID

sys.path.insert(0, str(Path(__file__).absolute().parents[1] / "cloud-config"))
from cloud_profile import SHARED_PACKAGE, image_repository, load_profile

ROOT = Path(__file__).absolute().parents[2]
# Every service Flux releases: a directory under platform/k3s with the file a release fills in.
UNITS = tuple(sorted(path.parent.name for path in (ROOT / "platform/k3s").glob("*/release.properties")))
# The name a request is derived from is the service's, but for the gateway's first one.
REQUEST_NAMES = {"codex-gateway": "codex"}


def workload_key(unit: str) -> str:
    """The workload the status API reports the unit's release under."""
    return "platform-runtime" if unit == "platform" else unit


def release_id(sha: str, unit: str) -> str:
    """The request of releasing `sha`: the same UUID4 every time the release is tried again."""
    if unit not in UNITS or not re.fullmatch(r"[0-9a-f]{40}", sha):
        raise ValueError("Invalid release identity")
    name = f"personal-cloud-{REQUEST_NAMES.get(unit, unit)}-release-v1:"
    digest = hashlib.sha256((name + sha).encode()).digest()
    return str(UUID(bytes=digest[:16], version=4))


def image_package(root: Path, unit: str) -> str:
    """The app in whose package the unit's images are (tools/cloud-config/cloud_profile.py): its release file names it,
    and unlike app.toml that file is in the bootstrap bundle too."""
    text = (root / "platform/k3s" / unit / "release.properties").read_text()
    image = re.search(r"^image=([^@\n]+)@", text, re.MULTILINE)
    return SHARED_PACKAGE if image is not None and image[1].endswith("-" + SHARED_PACKAGE) else unit


def verified_image(root: Path, unit: str, image: str) -> tuple[dict, str]:
    """The public profile and the image's digest: only the package of the unit's images, pinned by a full SHA-256."""
    profile = load_profile(root)
    if unit not in UNITS:
        raise ValueError("Invalid release image")
    repository = image_repository(profile, image_package(root, unit))
    if not re.fullmatch(re.escape(repository) + r"@sha256:[0-9a-f]{64}", image):
        raise ValueError("Invalid release image")
    return profile, image.split("@", 1)[1]
