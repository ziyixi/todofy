"""Whether the Tasks Mac app differs from the one already built, so that an unchanged one takes no macOS runner.

    python3 .github/scripts/mac_app_changed.py --github-output FILE
    python3 .github/scripts/mac_app_changed.py --release --github-output FILE

GitHub starts tasks-mac.yml on paths, also for a comment in a proto file or a README. This compares what a build reads:
each side generates its own sources (tasks/mac/scripts/generate.sh runs on Linux too), and then the files of INPUTS are
compared byte for byte. The side already built is the release that the update feed names, or a branch's merge base with
main, so a branch that only merged main differs in nothing.

In doubt the app is built: when a person started the run, when there is no side to compare with or a generation fails,
when a branch changes the workflow itself, and on main while the update feed cannot be read. It appends
`unchanged=<true|false>` and prints one line, `MAC_APP unchanged base=<ref>` or
`MAC_APP build reason=<by_hand|no_base|feed|workflow|generation|files>` with the first files that differ.

With `--release` it chooses the commit that the release of this checkout's build names, and appends `commit=<sha>`.
GitHub refuses a release (HTTP 403) on a commit whose workflow files differ from main's, unless a ref points at it
already, and no permission lets a job token do it. Main often moves on while a build waits for a Mac. The release then
names main's newest commit when the app is the same there. When it is not, `commit=` stays empty and nothing is
published: the push that changed the app has its own run, which publishes both changes.

Runs with the runner's own Python: standard library only.
"""

import argparse
import os
import re
import subprocess
import sys
import tempfile
from collections.abc import Mapping
from fnmatch import fnmatch
from pathlib import Path

import git_remote

WORKFLOW = ".github/workflows/tasks-mac.yml"
GENERATED = "tasks/mac/Sources/TasksKit/Generated"
INPUTS = ("proto/swift", "tasks/mac", "tasks/parity/check_surfaces.py", "tasks/parity/fixtures")
# Files among them that only the generation reads, whose result is compared, or other checks and people.
UNREAD = (
    "*/.gitignore",
    "*/BUILD.bazel",
    "*/README.md",
    "tasks/mac/native_controls_baseline.json",
    "tasks/mac/scripts/check_*.py",
    "tasks/mac/scripts/gen_tokens.py",
    "tasks/mac/scripts/generate.sh",
    "tasks/mac/scripts/install.sh",
)
FEED = ["gh", "release", "download", "tasks-mac-appcast", "--pattern", "appcast.xml", "--output", "-"]
FEED_VERSION = re.compile(r"<sparkle:shortVersionString>([^<]+)<")


def output(command: list[str], root: Path) -> str:
    """What a command prints, or nothing when it fails."""
    return subprocess.run(command, cwd=root, text=True, capture_output=True, check=False).stdout.strip()


def app(root: Path) -> dict[str, tuple[bool, bytes]]:
    """The files a build of this checkout reads, by name, with whether each is executable."""
    subprocess.run([root / "tasks/mac/scripts/generate.sh"], cwd=root, check=True, stdout=subprocess.DEVNULL)
    names = subprocess.check_output(["git", "ls-files", "-z", "--", *INPUTS], cwd=root, text=True).split("\0")
    paths = [root / name for name in names if name and not any(fnmatch(name, pattern) for pattern in UNREAD)]
    paths += (root / GENERATED).iterdir()
    return {str(path.relative_to(root)): (os.access(path, os.X_OK), path.read_bytes()) for path in paths}


def difference(root: Path, base: str) -> list[str]:
    """The files that differ from a build of `base`."""
    with tempfile.TemporaryDirectory() as temporary:
        built = Path(temporary) / "base"
        subprocess.run(["git", "worktree", "add", "--quiet", "--detach", built, base], cwd=root, check=True)
        try:
            before, after = app(built), app(root)
        finally:
            subprocess.run(["git", "worktree", "remove", "--force", built], cwd=root, check=True)
    return sorted(name for name in before | after if before.get(name) != after.get(name))


def decide(root: Path, environment: Mapping[str, str]) -> tuple[bool, str]:
    """Whether the app is unchanged, and the rest of the line that says why."""
    if environment.get("GITHUB_EVENT_NAME") != "push":
        return False, "build reason=by_hand"
    if environment.get("GITHUB_REF") == "refs/heads/main":
        # The release people have. A tag's place in the history does not tell it: a release may name a later commit.
        feed = FEED_VERSION.search(output(FEED, root))
        if feed is None:
            return False, "build reason=feed"
        base = output(["git", "tag", "--list", f"tasks-mac-v{feed[1]}"], root)
    else:
        base = output(["git", "merge-base", "HEAD", "origin/main"], root)
        if base and output(["git", "diff", "--name-only", base, "HEAD", "--", WORKFLOW], root):
            return False, "build reason=workflow"
    if not base:
        return False, "build reason=no_base"
    try:
        files = difference(root, base)
    except subprocess.CalledProcessError:
        return False, "build reason=generation"
    if files:
        return False, f"build reason=files count={len(files)} {' '.join(files[:5])}"
    return True, f"unchanged base={base}"


def release_commit(root: Path) -> str:
    """The commit that the release of this checkout's build names, or nothing when main's newest app differs."""
    git = ["git", "-C", str(root)]
    fetched = git_remote.run("-C", str(root), "fetch", "--quiet", "origin", "+refs/heads/main:refs/remotes/origin/main")
    sys.stderr.write(fetched.stderr)
    fetched.check_returncode()
    built, newest = subprocess.check_output([*git, "rev-parse", "HEAD", "origin/main"], text=True).split()
    if not subprocess.check_output([*git, "diff", "--name-only", built, newest, "--", ".github/workflows"]):
        return built
    return "" if difference(root, newest) else newest


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--github-output", type=Path, required=True)
    parser.add_argument("--release", action="store_true", help="choose the commit that the release names")
    arguments = parser.parse_args()
    if arguments.release:
        commit = release_commit(Path.cwd())
        print(f"MAC_APP release commit={commit}" if commit else "::notice::main has a newer app: its own run publishes")
        result = f"commit={commit}"
    else:
        unchanged, line = decide(Path.cwd(), os.environ)
        print(f"MAC_APP {line}")
        result = f"unchanged={str(unchanged).lower()}"
    with arguments.github_output.open("a", encoding="utf-8") as file:
        file.write(f"{result}\n")


if __name__ == "__main__":
    main()
