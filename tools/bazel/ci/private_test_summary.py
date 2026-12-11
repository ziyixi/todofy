"""Summarize private Bazel test results in the public log without naming a private target.

The private check steps run `bazel test --build_event_json_file=...` and then:

    python3 tools/bazel/ci/private_test_summary.py --bep BEP.json --targets TARGETS.txt

It prints one `PRIVATE_TEST_COUNTS ...` line and, sorted by hash, one `PRIVATE_TEST_<STATUS> <hash> attempts=<n>`
line for every selected test that did not pass or ran more than once. `<hash>` is the first 10 hex digits of the
SHA-256 of the label written `private//<package>:<name>` (the label without its `@`, the convention of the earlier
hashed failure lines), whatever repository form Bazel printed. Map hashes back on your own machine:

    bazel query 'tests(@private//:check)' | python3 tools/bazel/ci/private_test_summary.py --map

`--map` refuses to run inside GitHub Actions. Nothing here prints a label, a path or an exception message.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
from collections.abc import Iterable, Iterator

MAX_LINE = 65536
LISTING_LIMIT = 50
PRIVATE_REPOSITORIES = frozenset({"@private", "@@private"})
# Bazel's overall test statuses that keep their own name in the public listing; anything else prints as OTHER.
LISTED_STATUSES = frozenset(
    {
        "PASSED",
        "FLAKY",
        "FAILED",
        "TIMEOUT",
        "NO_STATUS",
        "INCOMPLETE",
        "FAILED_TO_BUILD",
        "REMOTE_FAILURE",
        "TOOL_HALTED_BEFORE_TESTING",
    }
)
UNAVAILABLE = "PRIVATE_TEST_SUMMARY_UNAVAILABLE"
# One listed test: its label hash, its listed status and its attempts.
Row = tuple[str, str, int]


def normalize(label: object) -> str | None:
    """`private//<package>:<name>` for a label of the private repository in any spelling, else None."""
    if not isinstance(label, str):
        return None
    text = label.strip()
    if "//" not in text:
        return None
    repository, rest = text.split("//", 1)
    if repository not in PRIVATE_REPOSITORIES and not repository.endswith("+private"):
        return None
    if not rest or any(character.isspace() for character in rest):
        return None
    if ":" not in rest:
        rest = f"{rest}:{rest.rsplit('/', 1)[-1]}"
    return "private//" + rest


def label_hash(normalized: str) -> str:
    return hashlib.sha256(normalized.encode("utf-8")).hexdigest()[:10]


def positive(value: object) -> bool:
    return type(value) is int and value > 0


def events(path: str) -> Iterator[dict]:
    """Yield the JSON objects of a build event file; overlong or malformed lines are skipped. OSError propagates."""
    with open(path, "rb") as source:
        while line := source.readline(MAX_LINE + 1):
            if len(line) > MAX_LINE:
                while line and not line.endswith(b"\n"):
                    line = source.readline(MAX_LINE + 1)
                continue
            try:
                event = json.loads(line)
            except (ValueError, UnicodeDecodeError, RecursionError):
                continue
            if isinstance(event, dict):
                yield event


def rank(status: str) -> int:
    return 0 if status == "PASSED" else 1 if status == "FLAKY" else 2


def read_results(path: str) -> tuple[dict[str, str], dict[str, int]]:
    """{normalized label: overall status} and {normalized label: attempts} from a build event file."""
    statuses: dict[str, str] = {}
    attempts: dict[str, int] = {}
    for event in events(path):
        identity = event.get("id")
        if not isinstance(identity, dict):
            continue
        summary_id = identity.get("testSummary")
        if isinstance(summary_id, dict):
            label = normalize(summary_id.get("label"))
            body = event.get("testSummary")
            if label and isinstance(body, dict):
                # proto3 JSON leaves out the default enum value, so a summary without a status is NO_STATUS.
                status = body.get("overallStatus", "NO_STATUS")
                status = status if isinstance(status, str) else "NO_STATUS"
                # A label tested in two configurations keeps its worse result.
                if label not in statuses or rank(status) > rank(statuses[label]):
                    statuses[label] = status
                if positive(body.get("attemptCount")):
                    attempts[label] = max(attempts.get(label, 1), body["attemptCount"])
        result_id = identity.get("testResult")
        if isinstance(result_id, dict):
            label = normalize(result_id.get("label"))
            if label and positive(result_id.get("attempt")):
                attempts[label] = max(attempts.get(label, 1), result_id["attempt"])
    return statuses, attempts


def read_targets(path: str) -> list[str]:
    targets: list[str] = []
    with open(path, encoding="utf-8", errors="replace") as source:
        for line in source:
            label = normalize(line)
            if label and label not in targets:
                targets.append(label)
    return targets


def summarize(bep: str, targets_file: str) -> tuple[str, list[Row]] | None:
    """The public lines and the step summary rows, or None when an input cannot be read."""
    try:
        statuses, attempts = read_results(bep)
        targets = read_targets(targets_file)
    except OSError:
        return None
    counts = dict.fromkeys(("passed", "flaky", "failed", "timeout", "other", "retried"), 0)
    rows = []
    for label in targets:
        status = statuses.get(label, "NO_STATUS")
        tries = attempts.get(label, 1)
        key = {"PASSED": "passed", "FLAKY": "flaky", "FAILED": "failed", "TIMEOUT": "timeout"}.get(status, "other")
        counts[key] += 1
        counts["retried"] += tries > 1
        if status != "PASSED" or tries > 1:
            rows.append((label_hash(label), status if status in LISTED_STATUSES else "OTHER", tries))
    rows.sort()
    counts_line = f"targets={len(targets)} " + " ".join(f"{key}={value}" for key, value in counts.items())
    return counts_line, rows


def step_summary(path: str, counts_line: str, rows: list[Row]) -> None:
    lines = ["### Private tests", "", counts_line, ""]
    if rows:
        lines += ["| hash | status | attempts |", "| --- | --- | --- |"]
        lines += [f"| `{digest}` | {status} | {tries} |" for digest, status, tries in rows[:LISTING_LIMIT]]
        if len(rows) > LISTING_LIMIT:
            lines += ["", f"{len(rows) - LISTING_LIMIT} more not listed."]
        lines.append("")
    try:
        with open(path, "a", encoding="utf-8") as summary:
            summary.write("\n".join(lines) + "\n")
    except OSError:
        pass


def report(bep: str, targets_file: str) -> int:
    result = summarize(bep, targets_file)
    if result is None:
        print(UNAVAILABLE)
        return 0
    counts_line, rows = result
    output = [f"PRIVATE_TEST_COUNTS {counts_line}"]
    output += [f"PRIVATE_TEST_{status} {digest} attempts={tries}" for digest, status, tries in rows[:LISTING_LIMIT]]
    if len(rows) > LISTING_LIMIT:
        output.append(f"PRIVATE_TEST_LISTING_TRUNCATED {len(rows) - LISTING_LIMIT}")
    print("\n".join(output))
    if os.environ.get("GITHUB_STEP_SUMMARY"):
        step_summary(os.environ["GITHUB_STEP_SUMMARY"], counts_line, rows)
    return 0


def map_labels(source: Iterable[str]) -> int:
    """Local helper: `<hash> <normalized label>` for each private label read from `source`."""
    if os.environ.get("GITHUB_ACTIONS") == "true":
        return 2
    seen: set[str] = set()
    for line in source:
        label = normalize(line)
        if label and label not in seen:
            seen.add(label)
            print(f"{label_hash(label)} {label}")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    parser.add_argument("--bep", help="Bazel's --build_event_json_file output")
    parser.add_argument("--targets", help="the selected private test labels, one per line")
    parser.add_argument("--map", action="store_true", help="print '<hash> <label>' for labels read on stdin")
    arguments = parser.parse_args(argv)
    if arguments.map:
        return map_labels(sys.stdin)
    if not arguments.bep or not arguments.targets:
        parser.error("--bep and --targets are required without --map")
    try:
        return report(arguments.bep, arguments.targets)
    except Exception:  # noqa: BLE001 - an unexpected error must not print a traceback that could name a target.
        print(UNAVAILABLE)
        return 0


if __name__ == "__main__":
    sys.exit(main())
