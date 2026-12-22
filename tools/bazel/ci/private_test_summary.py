"""Summarize private Bazel test results in the public log without naming a private target.

The private check steps run `bazel test --build_event_json_file=...` and then:

    python3 tools/bazel/ci/private_test_summary.py --bep BEP.json --targets TARGETS.txt

It prints one `PRIVATE_TEST_COUNTS ...` line and, sorted by hash, one `PRIVATE_TEST_<STATUS> <hash> attempts=<n>`
line for every selected test that did not pass or ran more than once, then the timings: `PRIVATE_TEST_GROUPS`, the
slowest tests (`PRIVATE_TEST_SLOW`) and every test whose slowest attempt used 90% of its Bazel timeout
(`PRIVATE_TEST_NEAR_TIMEOUT <hash> 92% 276/300 s`, as `run.py`'s `TEST_NEAR_TIMEOUT`; the job still passes). `<hash>`
is 10 hex digits over the label written `private//<package>:<name>` (the label without its `@`), whatever repository
form Bazel printed: its HMAC-SHA-256 with the private repository's salt, or its plain SHA-256 without `--salt-file`.
Map the hashes back on your own machine, with the same salt file:

    bazel query 'tests(@private//:check)' | python3 tools/bazel/ci/private_test_summary.py --map \\
        --salt-file private/ci/obfuscation_salt.hex

`--map` refuses to run inside GitHub Actions. Nothing here prints a label, a path or an exception message.
"""

from __future__ import annotations

import argparse
import hashlib
import hmac
import json
import os
import re
import sys
from collections.abc import Iterable, Iterator, Sequence
from pathlib import Path

MAX_LINE = 65536
LISTING_LIMIT = 50
SLOW_LIMIT = 10
GROUPS_LIMIT = 16
# A test attempt that used this share of its Bazel timeout is listed (run.py lists the public ones from the same share).
NEAR_TIMEOUT = 0.9
SALT_HEX = re.compile(r"[0-9a-f]{64}")
DURATION_SECONDS = re.compile(r"([0-9]+)(?:\.([0-9]{1,9}))?s")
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
# One package group's timing summary: (group_hash, targets, duration_ms, non_passed).
GroupRow = tuple[str, int, int, int]
# One slow test row: (label_hash, duration_ms, status).
SlowRow = tuple[str, int, str]
# One test close to its timeout: (label_hash, slowest attempt in ms, timeout in ms).
NearRow = tuple[str, int, int]


def load_salt(salt_file: str | None = None) -> bytes | None:
    """Optional 256-bit hex salt from `--salt-file` or `PRIVATE_OBFUSCATION_SALT`; None when unset or missing."""
    raw = ""
    if salt_file:
        path = Path(salt_file)
        if path.is_file():
            try:
                raw = path.read_text(encoding="utf-8").strip()
            except OSError:
                return None
    if not raw:
        raw = os.environ.get("PRIVATE_OBFUSCATION_SALT", "").strip()
    return bytes.fromhex(raw) if SALT_HEX.fullmatch(raw) else None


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


def label_hash(normalized: str, salt: bytes | None = None) -> str:
    if salt is not None:
        return hmac.new(salt, b"test\0" + normalized.encode("utf-8"), hashlib.sha256).hexdigest()[:10]
    return hashlib.sha256(normalized.encode("utf-8")).hexdigest()[:10]


def group_of(normalized: str) -> str:
    """Top-level private package name of a normalized `private//<pkg>:<target>` label."""
    package = normalized.removeprefix("private//").split(":", 1)[0]
    return package.split("/", 1)[0] if package else "root"


def group_hash(group: str, salt: bytes | None = None) -> str:
    """Salted 16-hex unit digest matching `private/ci/obfuscation.py unit_id` when salted, else 10-hex SHA-256."""
    if salt is not None:
        return hmac.new(salt, b"unit\0" + group.encode("utf-8"), hashlib.sha256).hexdigest()[:16]
    return hashlib.sha256(("group:" + group).encode("utf-8")).hexdigest()[:10]


def duration_ms(value: object) -> int | None:
    """Parse BEP duration millis (int/numeric string) or protobuf Duration string (`1.25s`) into non-negative ms."""
    if type(value) is int and value >= 0:
        return value
    if isinstance(value, str):
        if value.isdigit():
            return int(value)
        match = DURATION_SECONDS.fullmatch(value.strip())
        if match is not None:
            secs = int(match.group(1))
            frac = (match.group(2) or "").ljust(3, "0")[:3]
            return secs * 1000 + int(frac)
    return None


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


def read_results(path: str) -> tuple[dict[str, str], dict[str, int], dict[str, int]]:
    """{label: overall status}, {label: attempts}, and {label: duration_ms} from a build event file."""
    statuses: dict[str, str] = {}
    attempts: dict[str, int] = {}
    summary_durations: dict[str, int] = {}
    attempt_durations: dict[str, int] = {}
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
                dur = duration_ms(body.get("totalRunDurationMillis"))
                if dur is None:
                    dur = duration_ms(body.get("totalRunDuration"))
                if dur is not None:
                    summary_durations[label] = max(summary_durations.get(label, 0), dur)
        result_id = identity.get("testResult")
        if isinstance(result_id, dict):
            label = normalize(result_id.get("label"))
            if label and positive(result_id.get("attempt")):
                attempts[label] = max(attempts.get(label, 1), result_id["attempt"])
            body = event.get("testResult")
            if label and isinstance(body, dict):
                dur = duration_ms(body.get("testAttemptDurationMillis"))
                if dur is None:
                    dur = duration_ms(body.get("testAttemptDuration"))
                if dur is not None:
                    attempt_durations[label] = attempt_durations.get(label, 0) + dur
    durations = {**attempt_durations, **summary_durations}
    return statuses, attempts, durations


def near_timeouts(path: str, salt: bytes | None = None) -> list[NearRow]:
    """The tests whose slowest attempt, on any shard, used `NEAR_TIMEOUT` of their Bazel timeout; closest first."""
    timeouts: dict[str, int] = {}
    slowest: dict[str, int] = {}
    for event in events(path):
        identity = event.get("id")
        if not isinstance(identity, dict):
            continue
        for kind, body_name, field, values in (
            ("targetCompleted", "completed", "testTimeout", timeouts),
            ("testResult", "testResult", "testAttemptDuration", slowest),
        ):
            subject, body = identity.get(kind), event.get(body_name)
            if not isinstance(subject, dict) or not isinstance(body, dict) or body.get("cachedLocally"):
                continue
            label, taken = normalize(subject.get("label")), duration_ms(body.get(field))
            if label and taken:
                values[label] = max(values.get(label, 0), taken)
    rows = [
        (label_hash(label, salt), taken, timeouts[label])
        for label, taken in slowest.items()
        if label in timeouts and taken >= NEAR_TIMEOUT * timeouts[label]
    ]
    return sorted(rows, key=lambda row: (-row[1] / row[2], row[0]))


def read_targets(path: str) -> list[str]:
    targets: list[str] = []
    with open(path, encoding="utf-8", errors="replace") as source:
        for line in source:
            label = normalize(line)
            if label and label not in targets:
                targets.append(label)
    return targets


def _timing_rows(
    targets: list[str],
    statuses: dict[str, str],
    durations: dict[str, int],
    salt: bytes | None,
) -> tuple[list[GroupRow], list[SlowRow]]:
    if not any(durations.get(label, 0) > 0 for label in targets):
        return [], []
    groups: dict[str, list[int]] = {}
    slow: list[SlowRow] = []
    for label in targets:
        dur = durations.get(label, 0)
        status = statuses.get(label, "NO_STATUS")
        listed = status if status in LISTED_STATUSES else "OTHER"
        acc = groups.setdefault(group_of(label), [0, 0, 0])
        acc[0] += 1
        acc[1] += dur
        acc[2] += int(status != "PASSED")
        if dur > 0:
            slow.append((label_hash(label, salt), dur, listed))
    group_rows = [(group_hash(name, salt), vals[0], vals[1], vals[2]) for name, vals in groups.items()]
    group_rows.sort(key=lambda row: (-row[2], row[0]))
    slow.sort(key=lambda row: (-row[1], row[0]))
    return group_rows[:GROUPS_LIMIT], slow[:SLOW_LIMIT]


def summarize(
    bep: str,
    targets_file: str,
    *,
    salt: bytes | None = None,
) -> tuple[str, list[Row], list[GroupRow], list[SlowRow]] | None:
    """The public lines and step summary rows, or None when an input cannot be read."""
    try:
        statuses, attempts, durations = read_results(bep)
        targets = read_targets(targets_file)
    except OSError:
        return None
    counts = dict.fromkeys(("passed", "flaky", "failed", "timeout", "other", "retried"), 0)
    rows: list[Row] = []
    for label in targets:
        status = statuses.get(label, "NO_STATUS")
        tries = attempts.get(label, 1)
        key = {"PASSED": "passed", "FLAKY": "flaky", "FAILED": "failed", "TIMEOUT": "timeout"}.get(status, "other")
        counts[key] += 1
        counts["retried"] += tries > 1
        if status != "PASSED" or tries > 1:
            rows.append((label_hash(label, salt), status if status in LISTED_STATUSES else "OTHER", tries))
    rows.sort()
    group_rows, slow_rows = _timing_rows(targets, statuses, durations, salt)
    counts_line = f"targets={len(targets)} " + " ".join(f"{key}={value}" for key, value in counts.items())
    return counts_line, rows, group_rows, slow_rows


def step_summary(
    path: str,
    counts_line: str,
    rows: list[Row],
    group_rows: Sequence[GroupRow] = (),
    slow_rows: Sequence[SlowRow] = (),
) -> None:
    lines = ["### Private tests", "", counts_line, ""]
    if rows:
        lines += ["| hash | status | attempts |", "| --- | --- | --- |"]
        lines += [f"| `{digest}` | {status} | {tries} |" for digest, status, tries in rows[:LISTING_LIMIT]]
        if len(rows) > LISTING_LIMIT:
            lines += ["", f"{len(rows) - LISTING_LIMIT} more not listed."]
        lines.append("")
    if group_rows:
        lines += ["| group | targets | duration_ms | non_passed |", "| --- | --- | --- | --- |"]
        lines += [f"| `{digest}` | {count} | {dur} | {bad} |" for digest, count, dur, bad in group_rows]
        lines.append("")
    if slow_rows:
        lines += ["| slow_hash | duration_ms | status |", "| --- | --- | --- |"]
        lines += [f"| `{digest}` | {dur} | {status} |" for digest, dur, status in slow_rows]
        lines.append("")
    try:
        with open(path, "a", encoding="utf-8") as summary:
            summary.write("\n".join(lines) + "\n")
    except OSError:
        pass


def report(bep: str, targets_file: str, *, salt: bytes | None = None) -> int:
    result = summarize(bep, targets_file, salt=salt)
    if result is None:
        print(UNAVAILABLE)
        return 0
    counts_line, rows, group_rows, slow_rows = result
    output = [f"PRIVATE_TEST_COUNTS {counts_line}"]
    output += [f"PRIVATE_TEST_{status} {digest} attempts={tries}" for digest, status, tries in rows[:LISTING_LIMIT]]
    if len(rows) > LISTING_LIMIT:
        output.append(f"PRIVATE_TEST_LISTING_TRUNCATED {len(rows) - LISTING_LIMIT}")
    if group_rows:
        parts = [f"{digest}:targets={count}:duration_ms={dur}:failed={bad}" for digest, count, dur, bad in group_rows]
        output.append("PRIVATE_TEST_GROUPS " + " ".join(parts))
    output += [f"PRIVATE_TEST_SLOW {digest} duration_ms={dur} status={status}" for digest, dur, status in slow_rows]
    output += [
        f"PRIVATE_TEST_NEAR_TIMEOUT {digest} {taken / timeout:.0%} {taken / 1000:.0f}/{timeout / 1000:.0f} s"
        for digest, taken, timeout in near_timeouts(bep, salt)[:LISTING_LIMIT]
    ]
    print("\n".join(output))
    if os.environ.get("GITHUB_STEP_SUMMARY"):
        step_summary(os.environ["GITHUB_STEP_SUMMARY"], counts_line, rows, group_rows, slow_rows)
    return 0


def map_labels(source: Iterable[str], *, salt: bytes | None = None, include_groups: bool = False) -> int:
    """Local helper: `<hash> <normalized label>` for each private label read from `source`."""
    if os.environ.get("GITHUB_ACTIONS") == "true":
        return 2
    seen: set[str] = set()
    seen_groups: set[str] = set()
    for line in source:
        label = normalize(line)
        if label and label not in seen:
            seen.add(label)
            print(f"{label_hash(label, salt)} {label}")
            if include_groups:
                group = group_of(label)
                if group not in seen_groups:
                    seen_groups.add(group)
                    print(f"group:{group_hash(group, salt)} {group}")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    parser.add_argument("--bep", help="Bazel's --build_event_json_file output")
    parser.add_argument("--targets", help="the selected private test labels, one per line")
    parser.add_argument("--salt-file", help="optional 64-hex salt file for salted HMAC hashes")
    parser.add_argument("--map", action="store_true", help="print '<hash> <label>' for labels read on stdin")
    parser.add_argument("--groups", action="store_true", help="with --map, also print top-level group hashes")
    arguments = parser.parse_args(argv)
    salt = load_salt(arguments.salt_file)
    if arguments.map:
        return map_labels(sys.stdin, salt=salt, include_groups=arguments.groups)
    if not arguments.bep or not arguments.targets:
        parser.error("--bep and --targets are required without --map")
    try:
        return report(arguments.bep, arguments.targets, salt=salt)
    except Exception:  # noqa: BLE001 - an unexpected error must not print a traceback that could name a target.
        print(UNAVAILABLE)
        return 0


if __name__ == "__main__":
    sys.exit(main())
