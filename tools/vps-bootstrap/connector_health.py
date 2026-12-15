"""The connector slots' health gate, as the owner converge (converge.py) checks a slot it starts.

The host's upgrade helper (tools/vps-bootstrap/connector-upgrade, contracts/connector-upgrade-v1) has the same gate:
the slot's unit runs, `/ready` answers 200 and `/metrics` reports at least two registered HA connections. Both replay
the contract's health-cases.json.
"""

from __future__ import annotations

import re
import time
import urllib.error
import urllib.request
from collections.abc import Callable
from pathlib import Path

ACTIVE_SLOT_FILE = Path("/usr/local/libexec/personal-cloud/active-slot")
SLOT_PORTS = {"a": 2001, "b": 2002}
HA_CONNECTIONS_RE = re.compile(
    r"(?m)^cloudflared_tunnel_ha_connections(?:\{[^}]*\})?\s+([0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)\s*$"
)
DEFAULT_READY_TIMEOUT = 30.0
DEFAULT_POLL_INTERVAL = 1.0
DEFAULT_MIN_CONNECTIONS = 2


def _http_get(url: str, *, timeout: float = 3.0) -> tuple[int, str]:
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(url, timeout=timeout) as response:
            return response.status, response.read(262_144).decode("utf-8", errors="replace")
    except urllib.error.HTTPError as err:
        return err.code, ""
    except (urllib.error.URLError, TimeoutError, OSError):
        return 0, ""


def parse_ha_connections(metrics_text: str) -> int:
    """Return total registered HA tunnel connections reported by cloudflared /metrics."""
    values = [float(match.group(1)) for match in HA_CONNECTIONS_RE.finditer(metrics_text)]
    return int(sum(values)) if values else 0


def wait_slot_healthy(
    slot: str,
    *,
    timeout: float = DEFAULT_READY_TIMEOUT,
    poll_interval: float = DEFAULT_POLL_INTERVAL,
    min_connections: int = DEFAULT_MIN_CONNECTIONS,
    is_active_fn: Callable[[str], bool] | None = None,
    http_get_fn: Callable[[str], tuple[int, str]] = _http_get,
    sleep_fn: Callable[[float], None] = time.sleep,
    clock_fn: Callable[[], float] = time.monotonic,
) -> tuple[bool, str]:
    """Wait until target slot reports HTTP 200 on /ready AND >= min_connections on /metrics."""
    port = SLOT_PORTS[slot]
    unit = f"cloudflared-platform@{slot}.service"
    deadline = clock_fn() + timeout
    last_reason = "READY_TIMEOUT"
    while True:
        if is_active_fn is not None and not is_active_fn(unit):
            return False, "UNIT_NOT_ACTIVE"
        ready_code, _ = http_get_fn(f"http://127.0.0.1:{port}/ready")
        if ready_code == 200:
            metrics_code, metrics_body = http_get_fn(f"http://127.0.0.1:{port}/metrics")
            if metrics_code == 200 and parse_ha_connections(metrics_body) >= min_connections:
                return True, "OK"
            last_reason = "INSUFFICIENT_CONNECTIONS"
        else:
            last_reason = "READY_NOT_200"
        if clock_fn() >= deadline:
            return False, last_reason
        sleep_fn(poll_interval)
