"""The host's pinned components against the image's platform/versions.json: states only, never paths or bytes."""

from __future__ import annotations

import hashlib
import json
import re
from importlib.resources import files
from pathlib import Path

# The platform connector directory, mounted read-only from the host (platform/k3s/newsletter/observer.yaml).
CONNECTOR = Path("/host-connector")
SLOTS = frozenset({"a", "b"})
CONNECTOR_MAX_BYTES = 512 * 1024 * 1024
K3S_VERSION = re.compile(r"v(\d{1,4})\.(\d{1,4})\.(\d{1,4})\+k3s(\d{1,4})")
SHA256 = re.compile(r"[0-9a-f]{64}")


def pins() -> dict[str, str] | None:
    """The k3s version and the connector's SHA-256 the image was built with; None when the image carries none."""
    try:
        raw = files("personal_cloud").joinpath("versions.json").read_text()
        if len(raw) > 16_384:
            return None
        value = json.loads(raw)
        k3s, connector = value["k3s"]["version"], value["cloudflared"]["linux_amd64_sha256"]
    except (OSError, ValueError, TypeError, KeyError):
        return None
    if not isinstance(k3s, str) or K3S_VERSION.fullmatch(k3s) is None:
        return None
    if not isinstance(connector, str) or SHA256.fullmatch(connector) is None:
        return None
    return {"k3s": k3s, "cloudflared": connector}


def k3s_state(kubelet_versions: list[str] | None, pinned: str) -> str:
    """Outdated when any node's kubelet is older than the pin; unknown when a version cannot be read."""
    wanted = K3S_VERSION.fullmatch(pinned)
    parsed = [K3S_VERSION.fullmatch(item) if isinstance(item, str) else None for item in kubelet_versions or []]
    if wanted is None or not parsed or any(item is None for item in parsed):
        return "unknown"
    floor = tuple(map(int, wanted.groups()))
    return "outdated" if any(tuple(map(int, item.groups())) < floor for item in parsed if item) else "current"


def _resolve_connector_binary(path: Path) -> Path | None:
    """Resolve the active A/B slot binary from the connector directory, falling back to legacy cloudflared."""
    if path.is_file():
        return path
    if not path.is_dir():
        return None
    active_file = path / "active-slot"
    if active_file.is_file():
        try:
            slot = active_file.read_text(encoding="utf-8").strip()
        except OSError:
            return None
        if slot not in SLOTS:
            return None
        return path / "slots" / slot / "cloudflared"
    return path / "cloudflared"


def connector_state(pinned_sha256: str, path: Path = CONNECTOR) -> str:
    """current when the mounted active connector is the pinned build, outdated when another, unknown unreadable."""
    target = _resolve_connector_binary(path)
    if target is None:
        return "unknown"
    digest = hashlib.sha256()
    size = 0
    try:
        with target.open("rb") as source:
            while chunk := source.read(1024 * 1024):
                size += len(chunk)
                if size > CONNECTOR_MAX_BYTES:
                    return "unknown"
                digest.update(chunk)
    except OSError:
        return "unknown"
    if not size:
        return "unknown"
    return "current" if digest.hexdigest() == pinned_sha256 else "outdated"


def host_components(kubelet_versions: list[str] | None, *, connector: bool) -> list[dict[str, str]] | None:
    """Each pinned component's state, or None when the image carries no pins. The connector only where it is
    expected (FLEET_EXPECT_PLATFORM_TUNNEL)."""
    pinned = pins()
    if pinned is None:
        return None
    components = [{"component": "k3s", "state": k3s_state(kubelet_versions, pinned["k3s"])}]
    if connector:
        components.append({"component": "cloudflared", "state": connector_state(pinned["cloudflared"])})
    return components
