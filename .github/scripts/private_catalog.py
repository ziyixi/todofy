"""Generate a private catalogue from the selected private revision, without public output.

The revision is the selected parent's exact gitlink (`--source gitlink`, the default), the newest released private
source on the parent's history (`--source released`, see private_source.py), or an exact `--revision` a repair
restores from its receipt.
"""

import argparse
import os
import re
import subprocess
import sys
from pathlib import Path

import private_source

SOURCE_ERROR = "PRIVATE_CATALOG_SOURCE_INVALID"
GENERATION_ERROR = "PRIVATE_CATALOG_GENERATION_FAILED"
SHA = re.compile(r"[0-9a-f]{40}")
SOURCES = ("gitlink", "released")


def git(root, *arguments):
    result = subprocess.run(
        ["git", "-C", str(root), *arguments],
        capture_output=True,
        text=True,
        check=False,
    )
    if result.returncode:
        raise ValueError(SOURCE_ERROR)
    return result.stdout.strip()


def revision(root):
    entry = git(root, "ls-tree", "HEAD", "private")
    match = re.fullmatch(r"160000 commit ([0-9a-f]{40})\tprivate", entry)
    if match is None:
        raise ValueError(SOURCE_ERROR)
    return match[1]


def selected(root, source="gitlink", source_sha="", exact="", *, api=None, repository=None):
    """The private revision to generate from. A non-empty `source_sha` must be the checked source's HEAD; an `exact`
    revision (a repair's recorded one) wins over `source`."""
    if (
        source not in SOURCES
        or (source_sha and not SHA.fullmatch(source_sha))
        or (exact and not SHA.fullmatch(exact))
        or (source == "released" and not source_sha)
    ):
        raise ValueError(SOURCE_ERROR)
    if source_sha and git(root, "rev-parse", "HEAD") != source_sha:
        raise ValueError(SOURCE_ERROR)
    if exact:
        return exact
    if source == "gitlink":
        return revision(root)
    api = api or private_source.GitHub(os.environ.get("GH_TOKEN", ""))
    repository = repository if repository is not None else os.environ.get("GITHUB_REPOSITORY", "")
    return private_source.released(api, repository, source_sha)[0]


def generate(root, output, expected=None):
    """Run the checked private revision's catalogue entry; that revision must be `expected`, by default the gitlink."""
    root, output = Path(root).resolve(), Path(output).resolve()
    if expected is not None and not SHA.fullmatch(expected):
        raise ValueError(SOURCE_ERROR)
    if git(root / "private", "rev-parse", "HEAD") != (expected or revision(root)):
        raise ValueError(SOURCE_ERROR)
    if output.exists():
        raise ValueError(GENERATION_ERROR)
    try:
        result = subprocess.run(
            [
                sys.executable,
                str(root / "private/ci/release.py"),
                "--operation",
                "catalog",
                "--output",
                str(output),
            ],
            cwd=root,
            capture_output=True,
            check=False,
        )
        if (
            result.returncode
            or not output.is_file()
            or (output.stat().st_mode & 0o777) != 0o600
        ):
            raise ValueError(GENERATION_ERROR)
    except Exception:
        output.unlink(missing_ok=True)
        raise ValueError(GENERATION_ERROR) from None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("operation", choices=("revision", "generate"))
    parser.add_argument("--source-root", required=True)
    parser.add_argument("--output")
    # Only for revision: which private revision the catalogue comes from.
    parser.add_argument("--source", default="gitlink")
    parser.add_argument("--source-sha", default="")
    # revision: a repair's recorded revision; generate: the revision the private checkout must be.
    parser.add_argument("--revision", default="")
    args = parser.parse_args()
    if args.operation == "revision":
        if args.output:
            raise ValueError(SOURCE_ERROR)
        print("revision=" + selected(args.source_root, args.source, args.source_sha, args.revision))
    else:
        if not args.output:
            raise ValueError(GENERATION_ERROR)
        if args.source != "gitlink" or args.source_sha:
            raise ValueError(SOURCE_ERROR)
        generate(args.source_root, args.output, args.revision or None)


def exit_code(error):
    """The fixed code a failure exits with; anything unexpected is a generation failure."""
    code = str(error)
    if isinstance(error, ValueError) and code in {SOURCE_ERROR, GENERATION_ERROR}:
        return code
    if isinstance(error, private_source.Refused) and code in private_source.CODES:
        return code
    return GENERATION_ERROR


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        sys.exit(exit_code(error))
