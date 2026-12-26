"""Refuse a release that would delete an object nobody marked for deletion.

    removals.py --unit newsletter --running <rendered YAML> --next <rendered YAML> --directory <the commit's manifests>

Flux deletes what a service's running release holds and its next one no longer does (`prune`). A manifest can also go
missing by accident, such as by a generator's mistake, so every object that goes must be named in `removed.toml` beside
the manifests, as `"<Kind>/<name>" = "<why>"`. The two inputs are `flux build kustomization` of the artifact that is
out and of the one about to go out. An entry whose object the next release still holds contradicts itself and is refused
too; once the object is gone, drop the entry.

A ConfigMap or Secret that kustomize generates carries a hash of its content in its name, so changed settings are a new
object in the place of the old one. That is no deletion as long as the next release holds the name with another hash.

Output is fixed codes and object names of the public manifests only: `FLUX_REMOVALS_CHECKED <unit> removed=<n>`, or one
`FLUX_REMOVAL_UNDECLARED <Kind>/<name>` or `FLUX_REMOVAL_STILL_THERE <Kind>/<name>` a line and
`FLUX_RELEASE_ERROR <code>` (exit 2).
"""

from __future__ import annotations

import argparse
import re
import sys
import tomllib
from pathlib import Path

FILE = "removed.toml"
OBJECT = re.compile(r"[A-Z][A-Za-z0-9]*/[a-z0-9]([-a-z0-9.:]*[a-z0-9])?")
# The suffix of kustomize's configMapGenerator and secretGenerator: ten characters of its own alphabet.
GENERATED = re.compile(r"((?:ConfigMap|Secret)/.+)-[2456789bcdfghkmt]{10}")


class RemovalError(Exception):
    """A fixed error code."""


def objects(rendered: str) -> set[str]:
    """`<Kind>/<name>` of every object, read from kustomize's own layout: `kind` at the top level, and `name` as the
    first two-space key of that name after `metadata`."""
    found = set()
    for document in re.split(r"(?m)^---\s*$", rendered):
        if not re.sub(r"(?m)^\s*(#.*)?$", "", document).strip():
            continue
        kind = re.search(r"(?m)^kind: ([A-Za-z0-9]+)\s*$", document)
        name = re.search(r"(?m)^metadata:\n(?: .*\n)*?  name: \"?([^\s\"]+)\"?\s*$", document)
        if kind is None or name is None:
            raise RemovalError("RENDERED_MANIFEST_INVALID")
        found.add(f"{kind[1]}/{name[1]}")
    if not found:
        raise RemovalError("RENDERED_MANIFEST_EMPTY")
    return found


def declared(directory: Path) -> set[str]:
    """The objects `removed.toml` names; none without the file."""
    path = directory / FILE
    if not path.exists():
        return set()
    try:
        entries = tomllib.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        raise RemovalError("REMOVALS_INVALID") from None
    for name, reason in entries.items():
        if not OBJECT.fullmatch(name) or not isinstance(reason, str) or not reason.strip():
            raise RemovalError("REMOVALS_INVALID")
    return set(entries)


def generated(names: set[str]) -> dict[str, str]:
    """The generated objects among `names`, and what each is called without the hash of its content."""
    return {name: match[1] for name in names if (match := GENERATED.fullmatch(name))}


def check(running: str, following: str, removed: set[str]) -> tuple[int, list[str]]:
    """How many objects the next release deletes, and one line for each reason to refuse it."""
    before, after = objects(running), objects(following)
    kept = set(generated(after).values())
    replaced = {name for name, plain in generated(before).items() if plain in kept}
    gone = before - after - replaced
    refused = [f"FLUX_REMOVAL_UNDECLARED {name}" for name in sorted(gone - removed)]
    refused += [f"FLUX_REMOVAL_STILL_THERE {name}" for name in sorted(after & removed)]
    return len(gone), refused


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    parser.add_argument("--unit", required=True)
    parser.add_argument("--running", type=Path, required=True)
    parser.add_argument("--next", type=Path, required=True, dest="following")
    parser.add_argument("--directory", type=Path, required=True)
    arguments = parser.parse_args(sys.argv[1:] if argv is None else argv)
    try:
        count, refused = check(
            arguments.running.read_text(encoding="utf-8"),
            arguments.following.read_text(encoding="utf-8"),
            declared(arguments.directory),
        )
        if refused:
            print("\n".join(refused), flush=True)
            raise RemovalError("REMOVALS_NOT_DECLARED")
    except RemovalError as error:
        print("FLUX_RELEASE_ERROR " + str(error), flush=True)
        return 2
    print(f"FLUX_REMOVALS_CHECKED {arguments.unit} removed={count}", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
