"""Execute one compatible group from the current SHA's Bazel plan."""

import argparse
import json
import subprocess
import tempfile
import zipfile
from collections.abc import Iterable, Iterator, Sequence
from pathlib import Path
from urllib.parse import unquote, urlparse

from plan import GROUPS, cache_family

# Main saves each family's action cache again, so this bounds every entry in the 10 GB quota.
DISK_CACHE_LIMIT = 1536 * 1024 * 1024
# A bounded test (tools/workerd-cpu's assertBelow) appends {"name", "value", "bound", "unit"} lines here in its
# undeclared outputs; the weekly CI health run reads the printed lines (docs/ci-health.md).
BOUNDS_FILE = "bounds.jsonl"
OUTPUTS_ZIP = "test.outputs__outputs.zip"
NEAR = 0.9


def command(
    bazel: str,
    group: str,
    patterns: str,
    cache: Path,
    startup: Sequence[str] = (),
    *,
    keep_going: bool = False,
    events: str | None = None,
) -> list[str]:
    args = [
        bazel,
        *startup,
        "test",
        "--build_tests_only",
        "--target_pattern_file=" + patterns,
        "--repository_cache=" + str(cache / "repository"),
        "--disk_cache=" + str(cache / "actions"),
    ]
    if events is not None:
        args.append("--build_event_json_file=" + events)
    args.append(
        "--local_test_jobs=" + ("1" if cache_family(group) in ("workerd", "cpu", "browser", "container") else "4")
    )
    if group == "cpu":
        args.append("--nocache_test_results")
    # The new-account drill's groups build and test their other targets after one fails to build. A failing test
    # never stops a group either way: Bazel's --test_keep_going is on by default.
    if keep_going:
        args.append("--keep_going")
    return args


def seconds(value: object) -> float | None:
    """A protobuf Duration in JSON ("12.5s")."""
    if isinstance(value, str) and value.endswith("s"):
        try:
            return float(value[:-1])
        except ValueError:
            return None
    return None


def executed(result: dict) -> bool:
    if result.get("cachedLocally"):
        return False
    info = result.get("executionInfo")
    return not (isinstance(info, dict) and info.get("cachedRemotely"))


def recorded_bounds(name: str, uri: str) -> Iterator[dict]:
    """The entries of BOUNDS_FILE in one test output: Bazel lists undeclared outputs one file at a time
    (`test.outputs/<path>`), or as one zip under --zip_undeclared_test_outputs."""
    path = Path(unquote(urlparse(uri).path))
    try:
        if name == "test.outputs/" + BOUNDS_FILE:
            lines = path.read_text(encoding="utf-8").splitlines()
        elif name == OUTPUTS_ZIP:
            with zipfile.ZipFile(path) as archive:
                lines = [
                    line
                    for member in archive.namelist()
                    if member.rsplit("/", 1)[-1] == BOUNDS_FILE
                    for line in archive.read(member).decode().splitlines()
                ]
        else:
            return
    except (OSError, zipfile.BadZipFile, UnicodeDecodeError):
        return
    for line in lines:
        try:
            entry = json.loads(line)
        except ValueError:
            continue
        if isinstance(entry, dict) and isinstance(entry.get("name"), str):
            value, bound = entry.get("value"), entry.get("bound")
            if isinstance(value, int | float) and isinstance(bound, int | float) and bound > 0:
                yield entry


def bound_report(events: Iterable[dict]) -> list[str]:
    """TEST_BOUND lines for every bound a test executed in this run measured, and TEST_NEAR_TIMEOUT for a test attempt
    that used 90% of its Bazel timeout. Cached results are not repeated."""
    timeouts: dict[str, float] = {}
    attempts: list[tuple[str, float]] = []
    lines: list[str] = []
    for event in events:
        ident = event.get("id", {})
        completed = event.get("completed")
        if "targetCompleted" in ident and isinstance(completed, dict):
            timeout = seconds(completed.get("testTimeout"))
            if timeout:
                timeouts[ident["targetCompleted"]["label"]] = timeout
        result = event.get("testResult")
        if "testResult" not in ident or not isinstance(result, dict) or not executed(result):
            continue
        label = ident["testResult"]["label"]
        duration = seconds(result.get("testAttemptDuration"))
        if duration is not None:
            attempts.append((label, duration))
        for output in result.get("testActionOutput", []):
            for entry in recorded_bounds(output.get("name", ""), output.get("uri", "")):
                share = entry["value"] / entry["bound"]
                marker = "TEST_BOUND_NEAR" if share >= NEAR else "TEST_BOUND"
                unit = entry.get("unit")
                measured = f"{entry['value']:.2f}/{entry['bound']:.2f}" + (f" {unit}" if isinstance(unit, str) else "")
                lines.append(f"{marker} {label} {share:.0%} {measured}: {entry['name']}")
    for label, duration in attempts:
        timeout = timeouts.get(label)
        if timeout and duration >= NEAR * timeout:
            lines.append(f"TEST_NEAR_TIMEOUT {label} {duration / timeout:.0%} {duration:.0f}/{timeout:.0f} s")
    return lines


def read_events(path: Path) -> list[dict]:
    if not path.is_file():
        return []
    events = []
    for line in path.read_text(encoding="utf-8").splitlines():
        try:
            event = json.loads(line)
        except ValueError:
            continue
        if isinstance(event, dict):
            events.append(event)
    return events


def collect_garbage(directory: Path, limit: int = DISK_CACHE_LIMIT) -> None:
    """Drop the least recently used files first, as Bazel's size-based disk cache GC does."""
    entries = []
    for path in directory.rglob("*"):
        if path.is_file():
            status = path.stat()
            entries.append((status.st_mtime, status.st_size, path))
    total = sum(size for _, size, _ in entries)
    for _, size, path in sorted(entries):
        if total <= limit:
            break
        path.unlink()
        total -= size


def main(argv: Sequence[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bazel", default="bazel")
    parser.add_argument("--bazel-startup-option", action="append", default=[])
    parser.add_argument("--plan", type=Path, required=True)
    parser.add_argument("--group", choices=GROUPS, required=True)
    parser.add_argument(
        "--keep-going",
        action="store_true",
        help="build and test the group's other targets after one fails to build (the new-account drill's groups)",
    )
    args = parser.parse_args(argv)
    targets = json.loads(args.plan.read_text())["groups"].get(args.group, [])
    if not targets:
        raise SystemExit("The selected group has no targets")
    cache = Path.home() / ".cache/personal-cloud-bazel"
    with tempfile.TemporaryDirectory(prefix="bazel-targets-") as temporary:
        patterns = Path(temporary) / "targets.txt"
        patterns.write_text("\n".join(targets) + "\n", encoding="utf-8")
        events = Path(temporary) / "events.json"
        status = subprocess.run(
            command(
                args.bazel,
                args.group,
                str(patterns),
                cache,
                args.bazel_startup_option,
                keep_going=args.keep_going,
                events=str(events),
            ),
            check=False,
        ).returncode
        report = bound_report(read_events(events))
        # Every measured number folds away in the log; the ones near a limit stay visible below it.
        measured = [line for line in report if line.startswith("TEST_BOUND ")]
        if measured:
            print("::group::Measured bounds", *measured, "::endgroup::", sep="\n")
        for line in report:
            if not line.startswith("TEST_BOUND "):
                print(line)
    if status != 0:
        raise SystemExit(status)
    # Bazel's own GC runs only once its server is idle and shutdown interrupts it, so the
    # stopped server leaves the cache to this deterministic pass before Actions saves it.
    subprocess.run([args.bazel, *args.bazel_startup_option, "shutdown"], check=True)
    collect_garbage(cache / "actions")


if __name__ == "__main__":
    main()
