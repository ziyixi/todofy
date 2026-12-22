"""Prepare the pinned browsers' OS libraries with the locked Playwright CLI (`playwright install-deps <browsers>`).

Playwright refreshes every apt source before it installs, and a GitHub-hosted Ubuntu image ships a Microsoft package
source no browser library comes from: when that host answers 403, `apt-get update` exits 100 and the step fails
(2026-12-12 and 12-14, each passing on a re-run). On a GitHub-hosted runner, which is discarded after its job, the
step drops that source first. Anywhere else (an owner's machine, a self-hosted runner) it changes no source.

With BROWSER_PACKAGES set to a directory, what Playwright downloaded is left there, and CI keeps it in its cache
(.github/actions/browser-packages). `--kept <directory>` installs those packages without Playwright and without asking a
mirror: some runners get 70 KB/s from Ubuntu's (2026-12-22), which made these packages 8 of a job's 10 minutes. It fails
when there are none, when apt refuses them, or when a library Playwright asks for is still missing after them, as on a
runner image that ships fewer than the one they were downloaded on.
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
# Where apt-get records each command, and the names of the last one's packages beside the kept ones.
HISTORY = Path("/var/log/apt/history.log")
REQUIRED = "required.txt"
# apt with no package source. With the runner's sources, apt takes a package they list from the mirror even when its
# file is on the command line: 21 of Chromium's 23 MB came from there.
OFFLINE = ("-o", "Dir::Etc::sourcelist=/dev/null", "-o", "Dir::Etc::sourceparts=/dev/null")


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


def requested() -> list[str]:
    """The packages the last `apt-get install` was asked for: every library the browsers need."""
    commands = [line for line in HISTORY.read_text().splitlines() if line.startswith("Commandline: ")]
    _, _, names = commands[-1].partition(" install ") if commands else ("", "", "")
    return [name for name in names.split() if not name.startswith("-")]


def installed(names: Sequence[str]) -> set[str]:
    """Those of these packages that are installed here."""
    query = ["dpkg-query", "--show", "--showformat=${Package} ${db:Status-Status}\\n", *names]
    listed = subprocess.run(query, check=False, capture_output=True, text=True).stdout
    return {line.split()[0] for line in listed.splitlines() if line.endswith(" installed")}


def install_kept(directory: Path) -> bool:
    """Installs the packages in `directory`; False when there are none or they do not give every library asked for."""
    kept = sorted(str(path.absolute()) for path in directory.glob("*.deb"))
    required = directory / REQUIRED
    if not kept or not required.is_file():
        return False
    # Every package is a local file, and a set that is not complete is refused as a whole.
    install = ["sudo", "apt-get", *OFFLINE, "install", "-y", "--no-install-recommends", *kept]
    done = subprocess.run(install, check=False)
    names = required.read_text().split()
    whole = done.returncode == 0 and set(names) <= installed(names)
    print(f"BROWSER_PACKAGES {'installed' if whole else 'refused'}={len(kept)}", flush=True)
    return whole


def keep(directory: Path, before: Sequence[Path]) -> None:
    """Leaves in `directory` exactly the packages downloaded since `before`, and the names they were asked for."""
    shutil.rmtree(directory, ignore_errors=True)
    directory.mkdir(parents=True)
    downloaded = sorted(set(ARCHIVES.glob("*.deb")) - set(before))
    for path in downloaded:
        shutil.copyfile(path, directory / path.name)
    (directory / REQUIRED).write_text("".join(f"{name}\n" for name in sorted(installed(requested()))))
    print(f"BROWSER_PACKAGES downloaded={len(downloaded)}", flush=True)


def main(argv: Sequence[str]) -> None:
    if len(argv) < 2:
        raise SystemExit("usage: install_dependencies.py <playwright cli> <browser>... | --kept <directory>")
    cli, *browsers = argv
    if cli == "--kept":
        raise SystemExit(0 if install_kept(Path(browsers[0])) else 1)
    packages = os.environ.get("BROWSER_PACKAGES")
    for name in drop_unused_sources(lambda command: subprocess.run(command, check=True)):
        print(f"Dropped the runner's unused package source {name} before installing browser libraries.", flush=True)
    before = list(ARCHIVES.glob("*.deb"))
    subprocess.run([cli, "install-deps", *browsers], check=True)
    if packages:
        keep(Path(packages), before)


if __name__ == "__main__":
    main(sys.argv[1:])
