"""Proves that the lint and breaking rules catch what they are meant to (README.md, Rules).

Each case of rules_selftest_cases.txt is an edit of a real .proto file with the findings it must cause: none for a
compatible change. "Breaking" is what //proto:breaking runs against its base: tools/retired.py, then `buf breaking`
(FILE), then tools/profile_breaking.py (REQUIRED and presence, which the wire profile treats as wire, the value rules
and closed enums of common/wire/v1, and the HTTP APIs' bindings, signatures, resources, OUTPUT_ONLY inputs and formats).

One copy of the module takes the edits of a whole batch, because compiling and comparing it is what costs time. A batch
passes only when every case's findings are there and nothing else is. A finding is the tool's line, or for buf its rule
and the names it quotes.
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
from collections.abc import Callable
from dataclasses import dataclass, field
from fnmatch import fnmatchcase
from pathlib import Path
from typing import Any
from unittest.mock import patch

import profile_breaking
import retired
import wire_rules
import yaml


@dataclass
class Case:
    name: str
    file: str = ""
    edits: list[tuple[str, str]] = field(default_factory=list)
    delete: bool = False
    retires: list[tuple[str, dict[str, Any]]] = field(default_factory=list)
    findings: list[str] = field(default_factory=list)


def read_cases(text: str) -> list[tuple[str, list[Case]]]:
    """The batches (lint or breaking, and their cases) of rules_selftest_cases.txt."""
    batches: list[tuple[str, list[Case]]] = []
    for line in text.splitlines(keepends=True):
        word, _, rest = line.rstrip("\n").partition(" ")
        if word == "===":
            batches.append((rest, []))
        elif word == "case":
            batches[-1][1].append(case := Case(rest))
        elif word == "file":
            case.file = rest
        elif word == "delete":
            case.delete = True
        elif word == "retires":
            kind, _, entry = rest.partition(" ")
            case.retires.append((kind, json.loads(entry)))
        elif word == "finds":
            case.findings.append(rest)
        elif word == "@@":
            case.edits.append(("", ""))
        elif line[0] in " -+":
            old, new = case.edits.pop() if case.edits else ("", "")
            case.edits.append((old + line[1:] * (line[0] != "+"), new + line[1:] * (line[0] != "-")))
        elif line[0] not in "#\n":
            raise SystemExit(f"rules_selftest_cases.txt: cannot read {line!r}")
    return batches


def stage(sources: list[Path], config: Path, root: Path) -> None:
    """The module with its google/ dependencies as local files, and its configuration: as committed, without the
    registry dependency, and without lint findings in google/."""
    for source in sources:
        name = source.as_posix()
        if "/_virtual_imports/" in name:
            name = name.split("/_virtual_imports/", 1)[1].split("/", 1)[1]
        for marker in ("proto/", "google/"):
            _, found, rest = name.partition(marker)
            name = (marker.removeprefix("proto/") + rest) if found else name
        target = root / name
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, target)
    module = yaml.safe_load(config.read_text())
    del module["deps"]
    module["lint"]["ignore"] = [*module["lint"].get("ignore", []), "google"]
    (root / "buf.yaml").write_text(json.dumps(module))


def buf(command: list[str], root: Path) -> list[str]:
    """buf's findings in the module (exit status 100); any other failure stops the test."""
    env = dict(os.environ, BAZEL_BINDIR=".", JS_BINARY__NO_CD_BINDIR="1")
    result = subprocess.run(command, cwd=root, env=env, capture_output=True, text=True, check=False)
    if result.returncode not in (0, 100):
        raise SystemExit(f"{' '.join(command[1:])} failed:\n{result.stdout}{result.stderr}")
    findings = [json.loads(line) for line in result.stdout.splitlines() if line.startswith("{")]
    if result.returncode and not findings:
        raise SystemExit(f"{' '.join(command[1:])} failed without a finding:\n{result.stdout}{result.stderr}")
    return [" ".join([item["type"], *item["message"].split('"')[1::2]]) for item in findings]


def build(tool: str, root: Path) -> dict[str, Any]:
    buf([tool, "build", "--exclude-source-info", "-o", "image.json#format=json"], root)
    return json.loads((root / "image.json").read_text())


def apply(case: Case, root: Path) -> None:
    path = root / case.file
    if case.delete:
        shutil.rmtree(path) if path.is_dir() else path.unlink()
        return
    for old, new in case.edits:
        text = path.read_text()
        if old not in text:
            raise SystemExit(f"{case.name}: {case.file} has no {old!r}")
        path.write_text(text.replace(old, new, 1))


def entries(cases: list[Case]) -> dict[str, list[dict[str, Any]]]:
    merged: dict[str, list[dict[str, Any]]] = {}
    for case in cases:
        for kind, entry in case.retires:
            merged.setdefault(kind, []).append(entry)
    return merged


def breaking(tool: str, cases: list[Case], base: str, root: Path, ignore: tuple[str, ...]) -> list[str]:
    head = build(tool, root)
    problems = (
        retired.head_problems(entries(cases), head) + retired.without_retired(entries(cases), json.loads(base))[2]
    )
    # The base loses only what was retired properly: //proto:breaking stops at the first broken promise.
    kept = [case for case in cases if not any(line.startswith("RETIRED_") for line in case.findings)]
    against = retired.without_retired(entries(kept), json.loads(base))[0]
    (root / "against.json").write_text(json.dumps(against))
    image, old = "image.json#format=json", "against.json#format=json"
    problems += buf([tool, "breaking", image, "--against", old, "--config", "buf.yaml", "--error-format", "json"], root)
    found = profile_breaking.violations(against, head, ignore)
    return problems + profile_breaking.apply_reviewed_rules(against, head, found, ignore)


def report(cases: list[Case], found: list[str]) -> int:
    """Print every case's verdict and what no case expects; the number of failures."""
    failures, expected = 0, set()
    for case in cases:
        missing = []
        for pattern in case.findings:
            matches = [line for line in found if fnmatchcase(line, pattern + "*")]
            expected.update(matches)
            if not matches:
                missing.append(pattern)
        failures += bool(missing)
        print(
            f"{'FAIL' if missing else 'ok  '}  {case.name}",
            *(f"no finding {line}" for line in missing),
            sep="\n      ",
            flush=True,
        )
    for line in found:
        if line not in expected:
            failures += 1
            print(f"FAIL  no case expects: {line}")
    return failures


def once_per_file(formats: Callable[[dict[str, Any]], Any]) -> Callable[[dict[str, Any]], Any]:
    """wire_rules.formats, read once for each file: every message asks again, and that is most of the comparison's work.
    The file is kept with its answer, so no other file can take its id."""
    known: dict[int, tuple[dict[str, Any], Any]] = {}

    def read(file: dict[str, Any]) -> Any:
        if id(file) not in known:
            known[id(file)] = (file, formats(file))
        return known[id(file)][1]

    return read


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cases", type=Path, required=True)
    parser.add_argument("--buf", type=Path, required=True)
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--source", nargs="+", type=Path, required=True)
    args = parser.parse_args()
    tool, failures, batches = str(args.buf.resolve()), 0, read_cases(args.cases.read_text())
    with (
        tempfile.TemporaryDirectory(prefix="proto-rules-") as temporary,
        patch.object(wire_rules, "formats", once_per_file(wire_rules.formats)),
    ):
        module = Path(temporary) / "module"
        stage(args.source, args.config, module)
        ignore = profile_breaking.ignored_dirs(args.config.read_text())
        base = json.dumps(build(tool, module))
        for index, (kind, cases) in enumerate(batches):
            root = Path(temporary) / str(index)
            shutil.copytree(module, root)
            for case in cases:
                apply(case, root)
            if kind == "lint":
                found = buf([tool, "lint", "--error-format", "json"], root)
            else:
                found = breaking(tool, cases, base, root, ignore)
            failures += report(cases, found)
    print(f"{failures} failure(s) in {sum(len(cases) for _, cases in batches)} cases")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
