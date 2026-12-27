"""Check literal rollout commands for the field manager that preserves a restart across Flux reconciles."""

import ast
import re
import shlex
from collections.abc import Iterable, Iterator
from itertools import pairwise
from pathlib import Path

MANAGER = "--field-manager=flux-client-side-apply"


def _python_commands(source: str) -> Iterator[list[str]]:
    for node in ast.walk(ast.parse(source)):
        if isinstance(node, ast.List | ast.Tuple):
            yield [
                arg.value if isinstance(arg, ast.Constant) and isinstance(arg.value, str) else "" for arg in node.elts
            ]


def _shell_commands(source: str) -> Iterator[list[str]]:
    # Check each invocation on its own, including continued shell lines in workflow steps.
    for line in re.split(r"[;&|\n]", source.replace("\\\n", "")):
        if "restart" not in line:
            continue
        try:
            yield shlex.split(line, comments=True)
        except ValueError:  # A shell fragment in a surrounding YAML or shell string.
            yield line.partition("#")[0].split()


def bare_restarts(source: str, suffix: str) -> int:
    if "restart" not in source or "rollout" not in source:
        return 0
    if suffix in {".yml", ".yaml"}:
        source = re.sub(r"""(?m)^[ \t-]*run:[ \t]*(["'])(.*)\1[ \t]*$""", r"\2", source)
    commands = _python_commands(source) if suffix == ".py" else _shell_commands(source)
    return sum(
        1
        for args in commands
        if MANAGER not in args
        for first, second in pairwise(args)
        if first == "rollout" and second == "restart"
    )


def findings(root: Path, files: Iterable[Path]) -> dict[str, int]:
    result = {}
    for path in files:
        if path.suffix not in {".py", ".sh", ".yml", ".yaml"}:
            continue
        if (
            path.name.startswith("test_")
            or path.name.endswith("_test.py")
            or {"test", "tests"}.intersection(path.parts)
        ):
            continue
        if count := bare_restarts((root / path).read_text(encoding="utf-8"), path.suffix):
            result[path.as_posix()] = count
    return result
