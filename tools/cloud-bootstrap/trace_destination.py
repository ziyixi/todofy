"""A new account's destination for the Workers' spans, registered before the first Worker that names it is released:
Cloudflare refuses a Worker whose `[observability.traces]` names a destination the account does not have."""

from __future__ import annotations

import os
import subprocess
from pathlib import Path

from private_input import BootstrapError

TOOL = Path(__file__).resolve().parents[1] / "cloud-config/trace-export.mjs"


def register(token: str, account: str, zone: str, report_key: str) -> None:
    """Runs the step every traces release runs (tools/cloud-config/trace-export.mjs); it may run any number of times."""
    result = subprocess.run(
        ["node", str(TOOL), "register", "--account", account, "--host", f"traces.{zone}"],
        env={**os.environ, "CLOUDFLARE_API_TOKEN": token, "FLEET_REPORT_HMAC_KEY": report_key},
        capture_output=True,
        timeout=120,
        check=False,
    )
    if b"TRACE_DESTINATION_REFUSED" in result.stdout:
        raise BootstrapError("TRACE_DESTINATION_REFUSED")
    if result.returncode:
        raise BootstrapError("TRACE_DESTINATION_FAILED")
