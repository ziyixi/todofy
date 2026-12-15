"""Prepare the pinned browsers' OS libraries with the locked Playwright CLI (`playwright install-deps <browsers>`).

Playwright refreshes every apt source before it installs, and a GitHub-hosted Ubuntu image ships a Microsoft package
source no browser library comes from: when that host answers 403, `apt-get update` exits 100 and the step fails
(2026-12-12 and 12-14, each passing on a re-run). On a GitHub-hosted runner, which is discarded after its job, the
step drops that source first. Anywhere else (an owner's machine, a self-hosted runner) it changes no source.
"""

import os
import subprocess
import sys
from collections.abc import Callable, Mapping, Sequence
from pathlib import Path

SOURCES = Path("/etc/apt/sources.list.d")
UNUSED_HOST = "packages.microsoft.com"


def unused_sources(directory: Path = SOURCES) -> list[Path]:
    """The package sources in `directory` that name the unused host, in name order."""
    if not directory.is_dir():
        return []
    return sorted(
        path
        for path in directory.iterdir()
        if path.is_file() and UNUSED_HOST in path.read_text(encoding="utf-8", errors="replace")
    )


def ephemeral_runner(platform: str, environ: Mapping[str, str]) -> bool:
    """A GitHub-hosted Linux runner: the only machine whose package sources this step may change."""
    return platform == "linux" and environ.get("RUNNER_ENVIRONMENT") == "github-hosted"


def drop_unused_sources(
    run: Callable[[Sequence[str]], object],
    directory: Path = SOURCES,
    platform: str = sys.platform,
    environ: Mapping[str, str] = os.environ,
) -> list[str]:
    """Removes the unused sources on a GitHub-hosted runner and returns their names; elsewhere does nothing."""
    if not ephemeral_runner(platform, environ):
        return []
    dropped = []
    for source in unused_sources(directory):
        run(["sudo", "rm", "-f", "--", str(source)])
        dropped.append(source.name)
    return dropped


def main(argv: Sequence[str]) -> None:
    if len(argv) < 2:
        raise SystemExit("usage: install_dependencies.py <playwright cli> <browser>...")
    cli, *browsers = argv
    for name in drop_unused_sources(lambda command: subprocess.run(command, check=True)):
        print(f"Dropped the runner's unused package source {name} before installing browser libraries.", flush=True)
    os.execv(cli, [cli, "install-deps", *browsers])


if __name__ == "__main__":
    main(sys.argv[1:])
