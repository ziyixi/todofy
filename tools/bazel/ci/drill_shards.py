"""The new-account drill's test jobs: the tests a rebuilt checkout changed, in the groups CI runs them in.

account-drill.yml's plan job rebuilds the checkout for a synthetic account (tools/cloud-bootstrap/account_drill.py
writes <work>/changed.txt), queries the tests that read a changed file into <work>/tests.xml and runs `plan`. Each test
job then downloads the plan, runs `apply` on its own checkout of the same commit and `run.py --group <group>
--keep-going`:

    python3 tools/bazel/ci/drill_shards.py plan --work "$RUNNER_TEMP/account-drill"
    python3 tools/bazel/ci/drill_shards.py apply --work "$RUNNER_TEMP/account-drill" --plan-sha256 "$PLAN_SHA256"

`plan` groups the queried tests with plan.target_groups, as CI's own plan does (workerd, Node and browser leaves
packed into their shards by recorded duration, one cache family per group), and refuses a grouping that misses a
queried test, adds one or names one twice. It writes the rebuild as <work>/drill.patch (`git diff --binary`, new files
included) and <work>/plan.json with the commit's code tree and the digests of that patch and of changed.txt, and gives
the workflow the job matrix, `has_work` and the plan's digest. `apply` refuses a plan whose digest is not the plan
job's, checks the plan's coverage again and that this checkout is the same code tree and clean, applies the patch and
requires this checkout's changed list and whole diff to have the plan's digests, so every job tests the very tree the
plan job planned. Each prints one JSON line; a refusal is a fixed code (the labels it names on stderr are public Bazel labels).
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import subprocess
import sys
import xml.etree.ElementTree as ET
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Any

from plan import GROUPS, ci_matrix, target_groups

CHANGED = "changed.txt"
TESTS = "tests.xml"
PATCH = "drill.patch"
PLAN = "plan.json"
SHA256 = re.compile(r"[0-9a-f]{64}")
OBJECT_ID = re.compile(r"[0-9a-f]{40}|[0-9a-f]{64}")
# The same diff on every runner: no colour, external diff driver or rename detection from a configuration.
DIFF = ("diff", "--binary", "--no-color", "--no-ext-diff", "--no-renames")


class ShardError(RuntimeError):
    """A fixed code, safe for a public log."""


def digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def git(checkout: Path, *arguments: str) -> bytes:
    result = subprocess.run(["git", *arguments], cwd=checkout, capture_output=True, timeout=300, check=False)
    if result.returncode:
        sys.stderr.write(result.stderr.decode(errors="replace")[-2000:])
        raise ShardError("GIT_" + arguments[0].upper().replace("-", "_") + "_FAILED")
    return result.stdout


def base_tree(checkout: Path) -> str:
    """The checked-out commit's code tree, which every job of the run checks out."""
    return git(checkout, "rev-parse", "HEAD^{tree}").decode().strip()


def changed_files(checkout: Path) -> bytes:
    """The tracked files the rebuild changed, as account_drill.py lists them in changed.txt."""
    return git(checkout, "diff", "--name-only")


def rebuild_patch(checkout: Path) -> bytes:
    """The checkout's whole change, binary-safe: each tracked file's edit and each new file (marked intent-to-add)."""
    new = [name for name in git(checkout, "ls-files", "-z", "--others", "--exclude-standard").split(b"\0") if name]
    if new:
        git(checkout, "add", "--intent-to-add", "--", *(name.decode() for name in new))
    return git(checkout, *DIFF)


def coverage(groups: Mapping[str, Sequence[str]], tests: Sequence[str]) -> None:
    """Every planned test in exactly one group, and every group one that run.py runs; a ShardError otherwise."""
    if set(groups) - set(GROUPS):
        raise ShardError("GROUP_UNKNOWN")
    if any(not members for members in groups.values()):
        raise ShardError("GROUP_EMPTY")
    members = [label for group in groups.values() for label in group]
    if len(members) != len(set(members)):
        raise ShardError("TEST_IN_TWO_GROUPS")
    missing, extra = set(tests) - set(members), set(members) - set(tests)
    if missing or extra:
        for label in sorted(missing):
            sys.stderr.write(f"planned but in no group: {label}\n")
        for label in sorted(extra):
            sys.stderr.write(f"in a group but not planned: {label}\n")
        raise ShardError("SHARDS_DO_NOT_COVER_THE_PLAN")


def read_plan(text: bytes) -> dict[str, Any]:
    """plan.json, refused unless it has the shape `plan` writes."""
    try:
        document = json.loads(text)
    except ValueError as error:
        raise ShardError("PLAN_MALFORMED") from error

    def labels(value: object) -> bool:
        return isinstance(value, list) and all(isinstance(label, str) and label.startswith("//") for label in value)

    if (
        not isinstance(document, dict)
        or set(document) != {"tree", "groups", "tests", "changed_sha256", "patch_sha256"}
        or not OBJECT_ID.fullmatch(str(document["tree"]))
        or not isinstance(document["groups"], dict)
        or not all(isinstance(name, str) and labels(members) for name, members in document["groups"].items())
        or not labels(document["tests"])
        or not all(SHA256.fullmatch(str(document[key])) for key in ("changed_sha256", "patch_sha256"))
    ):
        raise ShardError("PLAN_MALFORMED")
    return document


def plan(work: Path, checkout: Path) -> tuple[dict[str, Any], str]:
    """The plan document and its digest, written to <work>; the patch beside it."""
    try:
        changed = (work / CHANGED).read_bytes()
        xml = (work / TESTS).read_text(encoding="utf-8")
    except FileNotFoundError as error:
        raise ShardError("DRILL_OUTPUT_MISSING") from error
    if changed_files(checkout) != changed:
        raise ShardError("CHANGED_LIST_STALE")
    try:
        rules = ET.fromstring(xml).findall("rule")
    except ET.ParseError as error:
        raise ShardError("TESTS_XML_MALFORMED") from error
    tests = sorted({rule.attrib["name"] for rule in rules})
    groups = target_groups(xml, set(tests))
    coverage(groups, tests)
    patch = rebuild_patch(checkout)
    (work / PATCH).write_bytes(patch)
    document = {
        "tree": base_tree(checkout),
        "groups": groups,
        "tests": tests,
        "changed_sha256": digest(changed),
        "patch_sha256": digest(patch),
    }
    text = (json.dumps(document, indent=2, sort_keys=True) + "\n").encode()
    (work / PLAN).write_bytes(text)
    return document, digest(text)


def apply(work: Path, checkout: Path, plan_sha256: str) -> dict[str, Any]:
    """Make this checkout the plan job's rebuilt one, proven by the plan's digests; the plan document."""
    if not SHA256.fullmatch(plan_sha256):
        raise ShardError("PLAN_DIGEST_INVALID")
    try:
        text, patch = (work / PLAN).read_bytes(), (work / PATCH).read_bytes()
    except FileNotFoundError as error:
        raise ShardError("PLAN_ARTIFACT_MISSING") from error
    if digest(text) != plan_sha256:
        raise ShardError("PLAN_DIGEST_MISMATCH")
    document = read_plan(text)
    coverage(document["groups"], document["tests"])
    if digest(patch) != document["patch_sha256"]:
        raise ShardError("PATCH_DIGEST_MISMATCH")
    if base_tree(checkout) != document["tree"]:
        raise ShardError("BASE_TREE_MISMATCH")
    if git(checkout, "status", "--porcelain"):
        raise ShardError("CHECKOUT_NOT_CLEAN")
    if patch:
        git(checkout, "apply", "--binary", str((work / PATCH).resolve()))
    if digest(changed_files(checkout)) != document["changed_sha256"]:
        raise ShardError("CHANGED_DIGEST_MISMATCH")
    if digest(rebuild_patch(checkout)) != document["patch_sha256"]:
        raise ShardError("TREE_DIGEST_MISMATCH")
    return document


def write_outputs(document: Mapping[str, Any], plan_sha256: str) -> None:
    """The plan job's outputs: an empty matrix is no work, which the workflow skips (its gate counts it a pass)."""
    if output := os.environ.get("GITHUB_OUTPUT"):
        with open(output, "a", encoding="utf-8") as handle:
            handle.write("matrix=" + json.dumps(ci_matrix(document["groups"]), separators=(",", ":")) + "\n")
            handle.write("has_work=" + str(bool(document["groups"])).lower() + "\n")
            handle.write("plan_sha256=" + plan_sha256 + "\n")


def summary(command: str, document: Mapping[str, Any]) -> dict[str, Any]:
    return {
        "event": "account_drill_shards",
        "command": command,
        "status": "ok",
        "tests": len(document["tests"]),
        "groups": {group: len(members) for group, members in sorted(document["groups"].items())},
    }


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=(__doc__ or "").splitlines()[0])
    commands = parser.add_subparsers(dest="command", required=True)
    for name in ("plan", "apply"):
        child = commands.add_parser(name)
        child.add_argument("--work", type=Path, required=True, help="the drill's work directory, outside the checkout")
        child.add_argument("--checkout", type=Path, default=Path.cwd(), help="the checkout of this run's commit")
        if name == "apply":
            child.add_argument("--plan-sha256", required=True, help="the plan job's plan_sha256 output")
    args = parser.parse_args(argv)
    try:
        if args.command == "plan":
            document, plan_sha256 = plan(args.work, args.checkout)
            write_outputs(document, plan_sha256)
        else:
            document = apply(args.work, args.checkout, args.plan_sha256)
    except ShardError as error:
        print(
            json.dumps(
                {"event": "account_drill_shards", "command": args.command, "status": "failed", "code": str(error)}
            )
        )
        return 1
    print(json.dumps(summary(args.command, document), sort_keys=True))
    return 0


if __name__ == "__main__":
    sys.exit(main())
