"""Whether a branch itself changes an input of a workflow that starts on `paths`.

GitHub compares a push with the branch's previous commit, so a branch that merges main also starts every workflow whose
inputs main changed meanwhile. Main's own run checks those changes; repeating it on each such branch holds a runner the
other runs wait for. This compares the branch with its merge base instead, over the same paths, which it reads from the
workflow's file. `--pathspecs` only prints those paths as git pathspecs, one a line, for a workflow that compares them
with another commit itself.

Runs with the runner's own Python: standard library only.
"""

import argparse
import re
import subprocess
from pathlib import Path

ITEM = re.compile(r"      - (?P<quote>['\"]?)(?P<path>[^'\"\s]+)(?P=quote)(?: +#.*)?")


def push_paths(text: str) -> list[str]:
    """The `paths` list of a workflow's push trigger, as written in this repository (block style, one path a line)."""
    paths: list[str] = []
    listed = False
    for line in text.splitlines():
        if line == "    paths:":
            listed = True
        elif listed and (match := ITEM.fullmatch(line)):
            paths.append(match["path"])
        elif listed and line.strip() and not line.strip().startswith("#"):
            break
    if not any(not path.startswith("!") for path in paths):
        raise ValueError("OWN_CHANGES_PATHS_MISSING")
    return paths


def pathspecs(paths: list[str]) -> list[str]:
    """Git's form of GitHub's path filters: `*` stops at a slash and `**` does not in both."""
    return [f":(top,exclude,glob){path[1:]}" if path.startswith("!") else f":(top,glob){path}" for path in paths]


def changed(root: Path, paths: list[str], main: str = "origin/main") -> bool:
    """Whether HEAD differs from its merge base with main in one of the paths; without a merge base, yes."""
    base = subprocess.run(
        ["git", "merge-base", "HEAD", main], cwd=root, text=True, capture_output=True, check=False
    ).stdout.strip()
    if not base:
        return True
    found = subprocess.run(["git", "diff", "--quiet", base, "HEAD", "--", *pathspecs(paths)], cwd=root, check=False)
    if found.returncode not in (0, 1):
        raise ValueError("OWN_CHANGES_DIFF_FAILED")
    return found.returncode == 1


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--workflow", type=Path, required=True)
    result = parser.add_mutually_exclusive_group(required=True)
    result.add_argument("--github-output", type=Path)
    result.add_argument("--pathspecs", action="store_true")
    arguments = parser.parse_args()
    paths = push_paths(arguments.workflow.read_text(encoding="utf-8"))
    if arguments.pathspecs:
        print("\n".join(pathspecs(paths)))
        return
    answer = str(changed(Path.cwd(), paths)).lower()
    with arguments.github_output.open("a", encoding="utf-8") as output:
        output.write(f"own_changes={answer}\n")
    print(f"OWN_CHANGES={answer}")


if __name__ == "__main__":
    main()
