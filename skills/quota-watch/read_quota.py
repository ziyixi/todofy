#!/usr/bin/env python3
"""Read Claude plan 5-hour and weekly quota utilization via one tiny official CLI request."""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
import time
from collections.abc import Callable, Sequence
from typing import Any

DEFAULT_CLI = "claude"
DEFAULT_MODEL = "claude-haiku-5-5"
DEFAULT_TIMEOUT_S = 60.0

SubprocessRunner = Callable[..., subprocess.CompletedProcess[str]]


def build_command(*, cli: str = DEFAULT_CLI, model: str = DEFAULT_MODEL) -> list[str]:
    """Build the minimal official CLI command that emits a rate_limit_event without tools or session state."""
    return [
        cli,
        "-p",
        "ok",
        "--model",
        model,
        "--output-format",
        "stream-json",
        "--verbose",
        "--max-turns",
        "1",
        "--strict-mcp-config",
        "--mcp-config",
        '{"mcpServers":{}}',
        "--tools",
        "",
        "--system-prompt",
        "Reply ok.",
        "--no-session-persistence",
        "--setting-sources",
        "",
    ]


def utc_timestamp(seconds: float) -> str:
    """Format epoch seconds as a compact UTC ISO-8601 timestamp."""
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(seconds))


def parse_stream_json(stdout: str, *, now: float | None = None, elapsed_s: float = 0.0) -> dict[str, Any]:
    """Extract quota window utilizations, reset epochs, cost, and error status from CLI stream-json output."""
    at = time.time() if now is None else now
    row: dict[str, Any] = {"at": utc_timestamp(at)}
    for raw_line in stdout.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        event = json.loads(line)
        if not isinstance(event, dict):
            continue
        event_type = event.get("type")
        if event_type == "rate_limit_event":
            info = event.get("rate_limit_info")
            windows = info.get("unifiedWindows") if isinstance(info, dict) else None
            if isinstance(windows, dict):
                for name, window in windows.items():
                    if isinstance(window, dict) and "utilization" in window and "resetsAt" in window:
                        row[str(name)] = window["utilization"]
                        row[f"{name}_resets"] = window["resetsAt"]
        elif event_type == "result":
            row["usd"] = event.get("total_cost_usd")
            row["error"] = event.get("is_error")
    row["took_s"] = round(elapsed_s, 1)
    return row


def read_quota(
    *,
    cli: str = DEFAULT_CLI,
    model: str = DEFAULT_MODEL,
    timeout: float = DEFAULT_TIMEOUT_S,
    runner: SubprocessRunner = subprocess.run,
    clock: Callable[[], float] = time.time,
) -> tuple[dict[str, Any], int]:
    """Run one minimal CLI request and return the parsed quota row plus the CLI exit code."""
    started = clock()
    completed = runner(
        build_command(cli=cli, model=model),
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        timeout=timeout,
        check=False,
    )
    finished = clock()
    row = parse_stream_json(completed.stdout, now=finished, elapsed_s=max(0.0, finished - started))
    return row, completed.returncode


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cli", default=DEFAULT_CLI, help="Official CLI executable name or path.")
    parser.add_argument("--model", default=DEFAULT_MODEL, help="Model passed to the CLI.")
    parser.add_argument("--timeout", type=float, default=DEFAULT_TIMEOUT_S, help="CLI timeout in seconds.")
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    row, code = read_quota(cli=args.cli, model=args.model, timeout=args.timeout)
    print(json.dumps(row))
    return code


if __name__ == "__main__":
    sys.exit(main())
