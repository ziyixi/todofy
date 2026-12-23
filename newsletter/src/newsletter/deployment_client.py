"""The Pod's stop command: a client of the live service, never of its SQLite."""

import argparse
import json
import os
import sys
import time
from typing import cast
import urllib.parse as parse
import urllib.request as request

# How long a stop waits for tracked activity with no running work behind it: a
# short write ends by itself, and only a new process settles a lost activity.
LEFTOVER_SECONDS = 120
# How many status reads in a row may fail before a stop gives up waiting.
STOP_READ_FAILURES = 3


def configure(parser: argparse.ArgumentParser) -> None:
    """Register the stop with its bounded wait."""
    parser.add_argument("action", choices=("stop",))
    parser.add_argument("--timeout", type=float, default=600)


def close_admission() -> dict[str, object]:
    """Close admission, or read how far the closing is.

    Uses the existing machine token over an exact private service origin.
    """
    origin = os.getenv("NEWSLETTER_SERVICE_URL", "http://127.0.0.1:8080")
    parsed = parse.urlsplit(origin)
    if (
        parsed.scheme not in {"http", "https"}
        or not parsed.hostname
        or parsed.username is not None
        or parsed.password is not None
        or parsed.path not in {"", "/"}
        or parsed.query
        or parsed.fragment
        or (
            parsed.scheme == "http"
            and parsed.hostname not in {"127.0.0.1", "localhost", "newsletter"}
        )
    ):
        raise ValueError("Invalid private service origin")
    token = os.getenv("NEWSLETTER_SEND_TOKEN", "")
    if not token:
        raise ValueError("Missing machine identity")
    operation = request.Request(
        origin.rstrip("/") + "/internal/deployment/drain",
        data=b"",
        headers={"Authorization": "Bearer " + token},
        method="POST",
    )
    # Do not follow redirects carrying deployment credentials to another host.
    opener = request.build_opener(request.ProxyHandler({}), _NoRedirect())
    with opener.open(operation, timeout=10) as response:
        body = response.read(65537)
        if len(body) > 65536:
            raise ValueError("Deployment response too large")
        value = json.loads(body)
    return validate_response(value)


def validate_response(value: object) -> dict[str, object]:
    """Fail closed on incomplete or misleading successful responses."""
    fields = {
        "version",
        "request_key",
        "state",
        "busy",
        "inflight",
        "unknown",
        "queued",
    }
    if not isinstance(value, dict) or set(value) != fields:
        raise ValueError("Invalid deployment response")
    if type(value["version"]) is not int or value["version"] != 1:
        raise ValueError("Invalid deployment response version")
    if type(value["busy"]) is not bool:
        raise ValueError("Invalid deployment activity flag")
    _counts(
        value["inflight"],
        {
            "activities",
            "editions",
            "workflow_attempts",
            "delivery",
        },
    )
    _counts(
        value["unknown"],
        {
            "interrupted_activities",
            "packets",
            "workflow_attempts",
            "delivery",
        },
    )
    _counts(value["queued"], {"editions", "collection_runs"})
    if value["busy"] is not any(value["inflight"].values()):
        raise ValueError("Inconsistent deployment activity counts")
    if value["state"] != "draining" or not isinstance(
        value["request_key"], str
    ):
        raise ValueError("Deployment acknowledgement does not match")
    return value


def _counts(value: object, names: set[str]) -> None:
    if (
        not isinstance(value, dict)
        or set(value) != names
        or any(type(count) is not int or count < 0 for count in value.values())
    ):
        raise ValueError("Invalid deployment counts")


class _NoRedirect(request.HTTPRedirectHandler):
    def redirect_request(
        self,
        req: request.Request,
        fp: object,
        code: int,
        msg: str,
        headers: object,
        newurl: str,
    ) -> None:
        return None


def _leftover(status: dict[str, object]) -> bool:
    """Whether nothing but tracked activity is left, with no work behind it."""
    inflight = cast("dict[str, int]", status["inflight"])
    queued = cast("dict[str, int]", status["queued"])
    return queued["collection_runs"] == 0 and not any(
        count for name, count in inflight.items() if name != "activities"
    )


def stop(timeout: float) -> dict[str, object]:
    """Close admission and wait for the running work, before a Pod's exit."""
    if not 0 < timeout <= 86400:
        raise ValueError("Invalid deployment wait")
    deadline = time.monotonic() + timeout
    leftover_since: float | None = None
    failures = 0
    while True:
        try:
            status = close_admission()
            failures = 0
        except OSError:
            failures += 1
            if failures >= STOP_READ_FAILURES:
                raise
            time.sleep(2)
            continue
        now = time.monotonic()
        if not status["busy"]:
            return status
        if not _leftover(status):
            leftover_since = None
        elif leftover_since is None:
            leftover_since = now
        elif now - leftover_since >= LEFTOVER_SECONDS:
            return status
        if now >= deadline:
            raise TimeoutError("Running work outlasted the stop")
        time.sleep(min(2, max(0, deadline - now)))


def main(args: argparse.Namespace) -> int:
    """Print content-free JSON or one safe error; never echo credentials."""
    try:
        print(json.dumps(stop(args.timeout), sort_keys=True))
    except (OSError, ValueError, RuntimeError):
        print("NEWSLETTER_DEPLOYMENT_CONTROL_FAILED", file=sys.stderr)
        return 1
    return 0
