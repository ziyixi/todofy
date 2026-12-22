"""Prepare the pinned browsers' OS libraries with the locked Playwright CLI (`playwright install-deps <browsers>`).

Playwright refreshes every apt source before it installs, and a GitHub-hosted Ubuntu image ships a Microsoft package
source no browser library comes from: when that host answers 403, `apt-get update` exits 100 and the step fails
(2026-12-12 and 12-14, each passing on a re-run). On a GitHub-hosted runner, which is discarded after its job, the
step drops that source first. Anywhere else (an owner's machine, a self-hosted runner) it changes no source.

With BROWSER_PACKAGES set to a directory (CI keeps it in its cache), the packages in it are installed without asking a
mirror: some runners get 70 KB/s from Ubuntu's (2026-12-22), which made these packages 8 of a job's 10 minutes. When it
holds none, or apt refuses them, Playwright installs as before and what that downloaded is left there.
"""

import os
import shutil
import subprocess
import sys
from collections.abc import Callable, Mapping, Sequence
from pathlib import Path

SOURCES = Path("/etc/apt/sources.list.d")
UNUSED_HOST = "packages.microsoft.com"
# Where apt-get leaves what it downloaded.
ARCHIVES = Path("/var/cache/apt/archives")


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


def install_kept(directory: Path) -> bool:
    """Installs the packages in `directory`; False when there are none, or apt refuses them and changes nothing."""
    kept = sorted(str(path.absolute()) for path in directory.glob("*.deb"))
    if not kept:
        return False
    # Every package is a local file: apt needs no package list, and a set that is not complete is refused as a whole.
    done = subprocess.run(["sudo", "apt-get", "install", "-y", "--no-install-recommends", *kept], check=False)
    print(f"BROWSER_PACKAGES {'installed' if done.returncode == 0 else 'refused'}={len(kept)}", flush=True)
    return done.returncode == 0


def keep(directory: Path, before: Sequence[Path]) -> None:
    """Leaves in `directory` exactly the packages downloaded since `before`."""
    shutil.rmtree(directory, ignore_errors=True)
    directory.mkdir(parents=True)
    downloaded = sorted(set(ARCHIVES.glob("*.deb")) - set(before))
    for path in downloaded:
        shutil.copyfile(path, directory / path.name)
    print(f"BROWSER_PACKAGES downloaded={len(downloaded)}", flush=True)


def main(argv: Sequence[str]) -> None:
    if len(argv) < 2:
        raise SystemExit("usage: install_dependencies.py <playwright cli> <browser>...")
    cli, *browsers = argv
    packages = os.environ.get("BROWSER_PACKAGES")
    if packages and install_kept(Path(packages)):
        return
    for name in drop_unused_sources(lambda command: subprocess.run(command, check=True)):
        print(f"Dropped the runner's unused package source {name} before installing browser libraries.", flush=True)
    before = list(ARCHIVES.glob("*.deb"))
    subprocess.run([cli, "install-deps", *browsers], check=True)
    if packages:
        keep(Path(packages), before)


if __name__ == "__main__":
    main(sys.argv[1:])
