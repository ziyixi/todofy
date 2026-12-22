"""A service's manifests (platform/k3s/<unit>) with one release filled in: what Deploy publishes for Flux, and what the
bootstrap bundle installs on a new host."""

from __future__ import annotations

import subprocess
import tempfile
from collections.abc import Mapping
from pathlib import Path
from shutil import copytree

from release_identity import release_id, verified_image

FILE = "release.properties"


def filled(text: str, values: Mapping[str, str]) -> str:
    """`release.properties` with the release's own values; it declares each of them, and keeps every other line."""
    lines = text.splitlines()
    declared = [line.split("=", 1)[0] for line in lines]
    if (
        any("=" not in line for line in lines)
        or not set(values) <= set(declared)
        or len(declared) != len(set(declared))
    ):
        raise ValueError("Invalid release file")
    return "".join(
        f"{name}={values.get(name, line.split('=', 1)[1])}\n" for name, line in zip(declared, lines, strict=True)
    )


def fill(directory: Path, *, unit: str, source: str, image: str) -> str:
    """Write the release into the unit's directory, whose kustomization.yaml puts it where it belongs; its request."""
    identity = release_id(source, unit)
    path = directory / FILE
    if path.is_symlink() or not path.is_file():
        raise ValueError("Invalid release file")
    path.write_text(filled(path.read_text(), {"source_sha": source, "image": image, "request_id": identity}))
    return identity


def objects(directory: Path) -> list[dict]:
    """The objects of a Kustomize directory, as Flux renders it."""
    import yaml

    text = subprocess.run(["kubectl", "kustomize", str(directory)], capture_output=True, text=True, check=True).stdout
    return [item for item in yaml.safe_load_all(text) if item]


def render(root: Path, unit: str, source: str, image: str) -> list[dict]:
    """The unit's objects as Flux applies them at this release."""
    verified_image(root, unit, image)
    with tempfile.TemporaryDirectory(prefix="release-") as temporary:
        directory = Path(copytree(root / "platform/k3s" / unit, Path(temporary) / unit))
        fill(directory, unit=unit, source=source, image=image)
        return objects(directory)
