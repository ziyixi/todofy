"""An exam on disk: its settings, questions and answer key, and the adapter that turns questions into model requests.

A set is a directory of the private repository (evals/sets/<feature>/; README.md there and here):

- exam.toml     the scorer and its options, the pass line and how many tokens a question's answer takes;
- items.jsonl   one question a line: {"id", "split": "dev" | "hold", "tags": [...], "input": {...}};
- key.jsonl     one answer a line, in the scorer's shape, with "unsure": true where two readers could not settle it;
- exam.py       the adapter: the program that knows how the application asks its model (see ask).
"""

import hashlib
import json
import os
import subprocess
import sys
import tomllib
from dataclasses import dataclass
from pathlib import Path
from typing import Any

ADAPTER_SECONDS = 300
HERE = Path(__file__).resolve().parent
# What an adapter can import: adapter.py, and the ai_kit it reads declared features with.
ADAPTER_CODE = (HERE, HERE.parents[1] / "packages" / "ai-kit" / "python" / "src")
SPLITS = ("hold", "dev", "all")


class ExamError(Exception):
    """A set, an answer or a tool that cannot be used; the message is for the person at the terminal."""


@dataclass(frozen=True)
class Exam:
    """One feature's exam."""

    feature: str
    directory: Path
    settings: dict[str, Any]
    items: dict[str, dict[str, Any]]
    key: dict[str, dict[str, Any]]

    def digest(self, *names: str) -> str:
        """The identity of these files of the set, by default of all that decides a score."""
        whole = hashlib.sha256()
        for name in names or ("exam.toml", "items.jsonl", "key.jsonl"):
            whole.update((self.directory / name).read_bytes())
        return whole.hexdigest()

    def chosen(self, split: str) -> list[str]:
        """The ids of a split, in file order."""
        return [name for name, item in self.items.items() if split in ("all", item["split"])]


def read_lines(path: Path) -> dict[str, dict[str, Any]]:
    """A JSON Lines file by id; a repeated id is an error."""
    rows: dict[str, dict[str, Any]] = {}
    for number, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
        row = json.loads(line)
        if row["id"] in rows:
            raise ExamError(f"{path.name}:{number}: id {row['id']} appears twice")
        rows[row["id"]] = row
    return rows


def load(directory: Path) -> Exam:
    """Reads a set and refuses one whose questions and key do not match. Messages name ids only, never a text."""
    if not (directory / "exam.toml").is_file():
        raise ExamError(f"no exam in {directory}")
    settings = tomllib.loads((directory / "exam.toml").read_text(encoding="utf-8"))
    items, key = read_lines(directory / "items.jsonl"), read_lines(directory / "key.jsonl")
    if set(items) != set(key):
        raise ExamError(f"questions without an answer or the reverse: {sorted(set(items) ^ set(key))[:10]}")
    wrong = [name for name, item in items.items() if item.get("split") not in ("dev", "hold")]
    if wrong:
        raise ExamError(f"split is neither dev nor hold: {wrong[:10]}")
    return Exam(settings["feature"], directory, settings, items, key)


def ask(exam: Exam, message: dict[str, Any], root: Path) -> dict[str, Any]:
    """Runs the set's adapter (exam.py) once: one JSON object in on stdin, one out on stdout, with the repository root
    as its working directory and as message["root"]. adapter.py has what adapters share.

    {"do": "build", "model", "items": [...], "replace": {part: text}} answers {"prompt_sha256", "model", "effort",
    "requests": [{"id", "items": [ids], "system", "user", "schema", "max_output_tokens"}]}: what production would send.
    Without "model" or "effort" the exam.toml's own count, for an application whose choice is a setting and not in its
    code. {"do": "parse", "model", "requests": [{"id", "items", "text"}], "inputs": {item id: input}} answers
    {"answers": {item id: answer}}: what production would read from those replies. An item it leaves out got no answer.
    """
    command = [sys.executable, str(exam.directory / "exam.py")]
    try:
        done = subprocess.run(
            command,
            input=json.dumps({**message, "root": str(root)}, ensure_ascii=False),
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=ADAPTER_SECONDS,
            cwd=root,
            env={**os.environ, "PYTHONPATH": os.pathsep.join(map(str, ADAPTER_CODE))},
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired) as error:
        raise ExamError(f"the adapter did not run: {error}") from error
    if done.returncode != 0:
        raise ExamError(f"the adapter failed ({done.returncode}): {done.stderr.strip()[-600:]}")
    answer = json.loads(done.stdout)
    if not isinstance(answer, dict):
        raise ExamError("the adapter's answer is not an object")
    return answer
