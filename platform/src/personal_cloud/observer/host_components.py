"""The host's K3s against the version in the image's platform/versions.json: a state only."""

from __future__ import annotations

import json
import re
from importlib.resources import files

K3S_VERSION = re.compile(r"v(\d{1,4})\.(\d{1,4})\.(\d{1,4})\+k3s(\d{1,4})")


def k3s_pin() -> str | None:
    """The K3s version the image was built with; None when the image carries none."""
    try:
        raw = files("personal_cloud").joinpath("versions.json").read_text()
        if len(raw) > 16_384:
            return None
        version = json.loads(raw)["k3s"]["version"]
    except (OSError, ValueError, TypeError, KeyError):
        return None
    return version if isinstance(version, str) and K3S_VERSION.fullmatch(version) else None


def k3s_state(kubelet_versions: list[str] | None, pinned: str) -> str:
    """Outdated when any node's kubelet is older than the pin; unknown when a version cannot be read."""
    wanted = K3S_VERSION.fullmatch(pinned)
    parsed = [K3S_VERSION.fullmatch(item) if isinstance(item, str) else None for item in kubelet_versions or []]
    if wanted is None or not parsed or any(item is None for item in parsed):
        return "unknown"
    floor = tuple(map(int, wanted.groups()))
    return "outdated" if any(tuple(map(int, item.groups())) < floor for item in parsed if item) else "current"


def host_components(kubelet_versions: list[str] | None) -> list[dict[str, str]] | None:
    """Each pinned component's state, or None when the image carries no pins."""
    pinned = k3s_pin()
    return None if pinned is None else [{"component": "k3s", "state": k3s_state(kubelet_versions, pinned)}]
