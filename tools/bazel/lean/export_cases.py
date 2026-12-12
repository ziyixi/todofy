"""Run a Lean contract's exporter and stamp the cases with the statement they came from.

usage: export_cases.py <lean> <source.lean> <out.json> [exporter args ...]

Runs `lean --run <source.lean> <tmp.json> <exporter args ...>`; the exporter writes one JSON object that names its
`contract` and holds its `cases`. The file written to <out.json> is that object with `statement` (the SHA-256 of the
Lean source) right after `contract`, so an implementation's test can say which statement its cases came from.
An exporter refuses to write cases that miss one of its planted broken implementations (rule LEAN-CONTRACT of
tools/rules/rules.toml). Standard library only.
"""

from __future__ import annotations

import hashlib
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path


def stamp(data: object, source: bytes) -> dict:
    """The exporter's object with `statement` after `contract`; refuses an object without `contract` or `cases`."""
    if (
        not isinstance(data, dict)
        or not isinstance(data.get("contract"), str)
        or not isinstance(data.get("cases"), list)
    ):
        raise ValueError(  # noqa: TRY004  # main catches ValueError for every malformed export
            "the exporter must write an object with a `contract` name and a `cases` list"
        )
    if "statement" in data:
        raise ValueError("the exporter must not write `statement`; this wrapper adds it")
    rest = {key: value for key, value in data.items() if key != "contract"}
    return {"contract": data["contract"], "statement": hashlib.sha256(source).hexdigest(), **rest}


def main(argv: list[str]) -> int:
    if len(argv) < 3:
        print(__doc__.splitlines()[2], file=sys.stderr)
        return 2
    lean, source, out, *args = argv
    with tempfile.TemporaryDirectory(dir=os.environ.get("TMPDIR")) as tmp:
        raw = Path(tmp, "cases.json")
        result = subprocess.run([lean, "--run", source, str(raw), *args], check=False)
        if result.returncode != 0:
            return result.returncode
        try:
            stamped = stamp(json.loads(raw.read_text(encoding="utf-8")), Path(source).read_bytes())
        except ValueError as error:
            print(f"{source}: {error}", file=sys.stderr)
            return 1
    Path(out).write_text(json.dumps(stamped, separators=(",", ":")) + "\n", encoding="utf-8")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
