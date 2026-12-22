"""Fill in the release Flux is about to take (platform/flux/README.md): the last checks before Deploy publishes it.

    prepare_release.py --unit kv-store --source <commit> --image <image@digest> --directory <the commit's manifests>

The commit is on main, main's CI passed at it and no newer commit of the unit was released; the image is the unit's
own, pinned by digest. Then the directory's `release.properties` names the release, which is all Deploy adds to the
manifests CI checked. The step's outputs are `release` (false when a newer release superseded this one).

Output is fixed codes, unit names and public commit IDs only: `FLUX_RELEASE_PREPARED <unit> source=… release=…`,
`FLUX_RELEASE_SUPERSEDED <unit> source=…` or `FLUX_RELEASE_ERROR <code>` (exit 2, nothing written).
"""

from __future__ import annotations

import argparse
import os
import re
import sys
from collections.abc import Callable, Mapping
from pathlib import Path

from api import Api, ReleaseError
from control import forward_source, require_green_ci
from release_identity import release_id, verified_images

ROOT = Path(__file__).resolve().parents[2]
# What Flux releases (platform/flux/releases/releases.yaml); the release daemon releases the other VPS units.
UNITS = ("codex-gateway", "kv-store")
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
        raise ReleaseError("RELEASE_FILE_INVALID")
    return "".join(
        f"{name}={values.get(name, line.split('=', 1)[1])}\n" for name, line in zip(declared, lines, strict=True)
    )


def prepare(
    github: Api,
    repository: str,
    *,
    unit: str,
    source: str,
    image: str,
    directory: Path,
    root: Path = ROOT,
    ci_green: Callable[[Api, str, str], None] = require_green_ci,
    forward: Callable[[Api, str, str, str], bool] = forward_source,
) -> tuple[bool, str]:
    """Whether to publish the release, and the log line."""
    try:
        verified_images(root, source, {unit: image})
        identity = release_id(source, standalone=unit)
    except ValueError:
        raise ReleaseError("RELEASE_INPUT_INVALID") from None
    ci_green(github, repository, source)
    if not forward(github, repository, unit, source):
        return False, f"FLUX_RELEASE_SUPERSEDED {unit} source={source[:12]}"
    path = directory / FILE
    if path.is_symlink() or not path.is_file():
        raise ReleaseError("RELEASE_FILE_INVALID")
    path.write_text(filled(path.read_text(), {"source_sha": source, "image": image, "request_id": identity}))
    return True, f"FLUX_RELEASE_PREPARED {unit} source={source[:12]} release={identity}"


def main(argv: list[str] | None = None, environ: Mapping[str, str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    parser.add_argument("--unit", choices=UNITS, required=True)
    parser.add_argument("--source", required=True)
    parser.add_argument("--image", required=True)
    parser.add_argument("--directory", type=Path, required=True)
    parser.add_argument("--github-output", type=Path, required=True)
    arguments = parser.parse_args(sys.argv[1:] if argv is None else argv)
    environ = os.environ if environ is None else environ
    repository = environ.get("GITHUB_REPOSITORY", "")
    try:
        if not re.fullmatch(r"[\w.-]+/[\w.-]+", repository):
            raise ReleaseError("REPOSITORY_INVALID")
        publish, event = prepare(
            Api("github", environ.get("GITHUB_TOKEN", "")),
            repository,
            unit=arguments.unit,
            source=arguments.source,
            image=arguments.image,
            directory=arguments.directory,
        )
    except ReleaseError as error:
        print("FLUX_RELEASE_ERROR " + str(error), flush=True)
        return 2
    print(event, flush=True)
    with arguments.github_output.open("a", encoding="utf-8") as handle:
        handle.write(f"release={'true' if publish else 'false'}\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
