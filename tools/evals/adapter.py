"""What the adapters of the sets share (exams.ask says what an adapter is asked). An adapter defines build and parse and
ends with serve(build, parse)."""

import hashlib
import json
import subprocess
import sys
from collections.abc import Callable, Iterable, Iterator
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
Message = dict[str, Any]


def program(command: list[str], root: str, given: str = "") -> Any:
    """What one of the repository's programs prints as JSON, such as ["go", "run", "./app/cmd/prompts"]. The program is
    the application's own code, so its failure is the exam's."""
    done = subprocess.run(
        command, cwd=root, input=given, capture_output=True, text=True, encoding="utf-8", timeout=280, check=False
    )
    if done.returncode != 0:
        raise SystemExit(f"the application's code did not answer: {done.stderr.strip()[-500:]}")
    return json.loads(done.stdout)


def app_code(root: str, calls: list[dict[str, Any]]) -> list[Any]:
    """Exports of the applications' TypeScript, read or called by app_code.mjs."""
    asked = json.dumps({"root": root, "calls": calls}, ensure_ascii=False)
    return program(["node", str(HERE / "app_code.mjs")], root, asked)


def batches(items: list[Any], size: int) -> Iterator[tuple[str, list[Any]]]:
    """Numbered groups of at most size items."""
    for number, start in enumerate(range(0, len(items), size), 1):
        yield f"{number:03}", items[start : start + size]


def digest(*parts: object) -> str:
    """The identity of a prompt in a scorecard, for an application that does not give one itself."""
    return hashlib.sha256(json.dumps(parts, ensure_ascii=False, sort_keys=True).encode()).hexdigest()


def read_json(text: str) -> Any:
    """A reply as JSON, None when it is none. A reply in a Markdown fence counts: Claude Code sometimes adds one."""
    bare = text.strip()
    if bare.startswith("```") and bare.endswith("```"):
        bare = bare.strip("`").removeprefix("json")
    try:
        return json.loads(bare)
    except ValueError:
        return None


def serve(build: Callable[[Message], Message], parse: Callable[[Message], Iterable[tuple[str, Any]]]) -> None:
    """Answers the one message on stdin: build returns the whole answer, parse yields (item id, answer)."""
    message = json.load(sys.stdin)
    answer = build(message) if message["do"] == "build" else {"answers": dict(parse(message))}
    json.dump(answer, sys.stdout, ensure_ascii=False)
