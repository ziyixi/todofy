"""What a run of the clean VPS drill says about this commit, for the workflow that decides whether to try again.

    python3 verdict.py run --github-output FILE -- COMMAND...
    python3 verdict.py say --github-output FILE

`run` runs one of the drill's programs, passes its exit code on, and writes `answer`:

- `passed`: it exited with 0;
- `refused`: it exited with REFUSED, so a check of the drill failed on this commit. Another machine would say the same,
  and a program that starts only sometimes must not pass by being tried twice;
- `broken`: it ended any other way, before or between its checks: a download, the runner, the host's own programs.

`say` closes the job. It reads ANSWER (empty when a step before the program failed, which counts as broken) and
ANOTHER_TRY (`true` when the caller runs the drill once more on fresh machines after a broken run), and writes
`verdict`. It fails for a refused run, and for a broken one that nobody tries again; a broken run with another try is a
warning, so it leaves no red job in a run that the second try turns green.

Standard library only: the runner's own Python runs it.
"""

import argparse
import os
import subprocess
from pathlib import Path

# The exit code of a drill program whose check refused this commit. A Python program that breaks exits with 1 or 2.
REFUSED = 3
ANSWERS = {0: "passed", REFUSED: "refused"}


def write(output: Path, name: str, value: str) -> None:
    with output.open("a", encoding="utf-8") as stream:
        stream.write(f"{name}={value}\n")


def run(command: list[str], output: Path) -> int:
    code = subprocess.run(command, check=False).returncode
    write(output, "answer", ANSWERS.get(code, "broken"))
    return code


def say(answer: str, another_try: bool, output: Path) -> int:
    verdict = answer if answer in ANSWERS.values() else "broken"
    write(output, "verdict", verdict)
    if verdict == "passed":
        return 0
    if verdict == "refused":
        print("::error::The drill refused this commit: its last JSON line above names the check.")
        return 1
    if another_try:
        print("::warning::The drill broke off without judging this commit; it runs once more on a fresh machine.")
        return 0
    print("::error::The drill broke off without judging this commit: see the first failed step above.")
    return 1


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    actions = parser.add_subparsers(dest="action", required=True)
    for action in ("run", "say"):
        command = actions.add_parser(action)
        command.add_argument("--github-output", type=Path, required=True)
        if action == "run":
            command.add_argument("command", nargs="+")
    args = parser.parse_args()
    if args.action == "run":
        return run(args.command, args.github_output)
    return say(os.environ.get("ANSWER", ""), os.environ.get("ANOTHER_TRY") == "true", args.github_output)


if __name__ == "__main__":
    raise SystemExit(main())
