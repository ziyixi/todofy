"""Filter active handoff files by `Area:` and evaluate or archive probe-satisfied `Branch: none` follow-ups.

Read-only by default (used by agents to read only relevant handoffs and by the weekly doc upkeep to close verified
follow-ups with zero extra cron jobs or reminder noise):

    python3 tools/handoff/handoff_reap.py --repo . --list [--area kv-store]
    python3 tools/handoff/handoff_reap.py --repo . --check [--area ci]
    python3 tools/handoff/handoff_reap.py --repo . --apply [--today YYYY-MM-DD]

Supported `Check:` specifications (validated by handoff_check.py R5):
- `actions: <workflow.yml> since=<YYYY-MM-DD> [branch=<main>] [event=<name>] [min=<N>]`
- `healthz: https://<host>/<path> [expect=<key>[=<value>]]`
- `file-absent: <repo-relative-path>`
- `owner: <minimal action>` (never auto-archived)
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import subprocess
import sys
import urllib.error
import urllib.request
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any, TextIO

from handoff_check import (
    ARCHIVE_DIR,
    HANDOFF_DIR,
    NONE,
    header_value,
    parse_areas,
    shown,
)

DEFAULT_GITHUB_REPO = "ziyixi/todofy"
HTTP_TIMEOUT_SECONDS = 10


@dataclass(frozen=True)
class FollowUp:
    path: str
    slug: str
    branch: str
    status: str
    updated: str
    areas: tuple[str, ...]
    check: str


@dataclass(frozen=True)
class ProbeResult:
    item: FollowUp
    state: str  # "satisfied" | "pending" | "owner" | "error"
    detail: str


RunGh = Callable[[list[str]], tuple[int, str, str]]
FetchUrl = Callable[[str], tuple[int, str]]


def _default_run_gh(args: list[str]) -> tuple[int, str, str]:
    proc = subprocess.run(["gh", *args], capture_output=True, text=True, check=False)
    return proc.returncode, proc.stdout, proc.stderr


def _default_fetch_url(url: str) -> tuple[int, str]:
    request = urllib.request.Request(url, headers={"Accept": "application/json", "User-Agent": "handoff-reap/1"})
    try:
        with urllib.request.urlopen(request, timeout=HTTP_TIMEOUT_SECONDS) as response:
            return int(response.status), response.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as err:
        return int(err.code), ""
    except (urllib.error.URLError, TimeoutError, OSError):
        return 0, ""


def load_handoffs(repo: Path, *, area: str | None = None) -> list[FollowUp]:
    """Every active handoff/<slug>.md, optionally filtered to those matching `area`."""
    directory = repo / HANDOFF_DIR
    if not directory.is_dir():
        return []
    items: list[FollowUp] = []
    for file_path in sorted(directory.glob("*.md")):
        if not file_path.is_file():
            continue
        lines = file_path.read_text(encoding="utf-8", errors="replace").splitlines()
        raw_area = header_value(lines, "Area") or ""
        areas = tuple(parse_areas(raw_area) or ())
        if area is not None and area not in areas:
            continue
        items.append(
            FollowUp(
                path=f"{HANDOFF_DIR}/{file_path.name}",
                slug=file_path.stem,
                branch=header_value(lines, "Branch") or "",
                status=header_value(lines, "Status") or "",
                updated=header_value(lines, "Updated") or "",
                areas=areas,
                check=header_value(lines, "Check") or "",
            )
        )
    return items


def _eval_actions(
    body: str,
    *,
    github_repo: str,
    run_gh: RunGh,
) -> tuple[str, str]:
    tokens = body.split()
    workflow = tokens[0]
    options = dict(token.split("=", 1) for token in tokens[1:])
    since = options["since"]
    branch = options.get("branch", "main")
    want_event = options.get("event")
    want_min = int(options.get("min", "1"))
    code, stdout, stderr = run_gh(
        [
            "run",
            "list",
            "--repo",
            github_repo,
            "--workflow",
            workflow,
            "--branch",
            branch,
            "--status",
            "success",
            "--limit",
            "20",
            "--json",
            "createdAt,event,conclusion",
        ]
    )
    if code != 0:
        return "error", f"gh run list failed ({stderr.strip() or f'exit {code}'})"
    try:
        runs: list[dict[str, Any]] = json.loads(stdout)
    except json.JSONDecodeError:
        return "error", "gh run list returned invalid JSON"
    matched_dates: list[str] = []
    for run in runs:
        if run.get("conclusion") != "success":
            continue
        if want_event and run.get("event") != want_event:
            continue
        created = str(run.get("createdAt", ""))[:10]
        if created >= since:
            matched_dates.append(created)
    if len(matched_dates) >= want_min:
        newest = max(matched_dates)
        return "satisfied", f"{workflow} succeeded on {newest} ({len(matched_dates)} run(s) >= {want_min})"
    return "pending", f"no qualifying successful {workflow} run on/after {since}"


def _eval_healthz(body: str, *, fetch_url: FetchUrl) -> tuple[str, str]:
    tokens = body.split()
    url = tokens[0]
    expect = tokens[1].removeprefix("expect=") if len(tokens) == 2 else None
    status, text = fetch_url(url)
    if status == 0:
        return "error", "healthz probe unreachable"
    if status != 200:
        return "pending", f"healthz returned HTTP {status}"
    if expect is None:
        return "satisfied", "healthz returned HTTP 200"
    try:
        payload = json.loads(text)
    except json.JSONDecodeError:
        return "pending", "healthz body is not JSON"
    if not isinstance(payload, dict):
        return "pending", "healthz JSON is not an object"
    if "=" in expect:
        key, expected_val = expect.split("=", 1)
        actual = payload.get(key)
        if str(actual) == expected_val:
            return "satisfied", f"healthz {key}={expected_val}"
        return "pending", f"healthz {key} did not match expected value"
    if payload.get(expect):
        return "satisfied", f"healthz {expect} is present"
    return "pending", f"healthz {expect} is absent or empty"


def evaluate(
    item: FollowUp,
    repo: Path,
    *,
    github_repo: str = DEFAULT_GITHUB_REPO,
    run_gh: RunGh = _default_run_gh,
    fetch_url: FetchUrl = _default_fetch_url,
) -> ProbeResult:
    """Evaluate one `Branch: none` (`Status: follow-up`) check without mutating any file."""
    kind, sep, rest = item.check.partition(":")
    body = rest.strip()
    if not sep or kind == "owner":
        return ProbeResult(item, "owner", body or "owner check")
    if kind == "file-absent":
        target = repo / body
        if not target.exists():
            return ProbeResult(item, "satisfied", f"{body} is absent")
        return ProbeResult(item, "pending", f"{body} still exists")
    if kind == "actions":
        state, detail = _eval_actions(body, github_repo=github_repo, run_gh=run_gh)
        return ProbeResult(item, state, detail)
    if kind == "healthz":
        state, detail = _eval_healthz(body, fetch_url=fetch_url)
        return ProbeResult(item, state, detail)
    return ProbeResult(item, "error", f"unsupported check kind `{kind}`")


def archive_follow_up(repo: Path, result: ProbeResult, *, today: dt.date) -> Path:
    """Archive one probe-satisfied follow-up to docs/history/handoff/<YYYY-MM-DD>-<slug>.md."""
    if result.state != "satisfied":
        raise ValueError(f"refusing to archive non-satisfied follow-up: {result.item.path}")
    src = repo / result.item.path
    date_str = today.isoformat()
    dest = repo / ARCHIVE_DIR / f"{date_str}-{result.item.slug}.md"
    if dest.exists():
        raise FileExistsError(f"archive destination already exists: {dest}")
    lines = src.read_text(encoding="utf-8").splitlines()
    out: list[str] = []
    in_header = True
    archived_written = False
    for line in lines:
        if line.startswith("## "):
            if in_header and not archived_written:
                out.append(f"Archived: {date_str}")
                archived_written = True
            in_header = False
        if in_header and line.startswith("Status:"):
            out.append("Status: merged")
            continue
        if in_header and line.startswith("Updated:"):
            out.append(f"Archived: {date_str}")
            archived_written = True
            continue
        out.append(line)
    if in_header and not archived_written:
        out.append(f"Archived: {date_str}")
    out.extend(["", "## Auto-archived", "", f"- {date_str}: probe satisfied ({result.detail}).", ""])
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_text("\n".join(out), encoding="utf-8")
    src.unlink()
    return dest


def list_handoffs(items: list[FollowUp], out: TextIO) -> int:
    if not items:
        print("No matching handoff files.", file=out)
        return 0
    print("file\tArea\tStatus\tUpdated\tCheck", file=out)
    for item in items:
        areas = ",".join(item.areas) or "-"
        fields = [item.path, areas, item.status or "?", item.updated or "?", item.check or "-"]
        print("\t".join(shown(field) for field in fields), file=out)
    return 0


def main(
    argv: list[str] | None = None,
    *,
    out: TextIO | None = None,
    run_gh: RunGh = _default_run_gh,
    fetch_url: FetchUrl = _default_fetch_url,
) -> int:
    out = out or sys.stdout
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--repo", type=Path, default=Path("."), help="repository checkout (default: .)")
    parser.add_argument("--area", default=None, help="filter active handoff files by Area slug")
    parser.add_argument("--list", action="store_true", help="list active handoff files (filtered by --area)")
    parser.add_argument("--check", action="store_true", help="evaluate machine probes on follow-up handoffs")
    parser.add_argument("--apply", action="store_true", help="archive probe-satisfied follow-up handoffs")
    parser.add_argument("--today", default="", help="YYYY-MM-DD archive date (default: UTC today)")
    parser.add_argument("--github-repo", default=DEFAULT_GITHUB_REPO, help="owner/repo for `actions:` probes")
    parser.add_argument("--json", action="store_true", help="print probe results as JSON")
    args = parser.parse_args(argv)

    modes = sum(bool(flag) for flag in (args.list, args.check, args.apply))
    if modes != 1:
        parser.error("pass exactly one of --list, --check, or --apply")

    items = load_handoffs(args.repo, area=args.area)
    if args.list:
        return list_handoffs(items, out)

    follow_ups = [item for item in items if item.branch == NONE and item.status == "follow-up"]
    results = [
        evaluate(item, args.repo, github_repo=args.github_repo, run_gh=run_gh, fetch_url=fetch_url)
        for item in follow_ups
    ]
    today = dt.date.fromisoformat(args.today) if args.today else dt.datetime.now(dt.UTC).date()
    archived: list[str] = []
    if args.apply:
        for result in results:
            if result.state == "satisfied":
                dest = archive_follow_up(args.repo, result, today=today)
                archived.append(dest.relative_to(args.repo).as_posix())

    if args.json:
        payload = [
            {
                "path": shown(r.item.path),
                "areas": list(r.item.areas),
                "state": r.state,
                "detail": shown(r.detail),
            }
            for r in results
        ]
        print(json.dumps({"results": payload, "archived": [shown(p) for p in archived]}, indent=2), file=out)
        return 0

    for result in results:
        print(f"{result.state}\t{shown(result.item.path)}\t{shown(result.detail)}", file=out)
    counts = {
        state: sum(1 for r in results if r.state == state) for state in ("satisfied", "pending", "owner", "error")
    }
    summary = (
        f"handoff reap: {len(results)} follow-ups "
        f"(satisfied={counts['satisfied']}, pending={counts['pending']}, "
        f"owner={counts['owner']}, error={counts['error']})"
    )
    if args.apply:
        summary += f", archived={len(archived)}"
    print(summary, file=out)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
