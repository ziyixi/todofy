"""One non-root system-bus observation, handed off through a per-pod emptyDir."""

import contextlib
import datetime as dt
import json
import os
import tempfile
from collections.abc import Iterable, Mapping
from pathlib import Path

from ziyixi_proto.fleet.telemetry.v1.host_report_pb import SystemDaemonSnapshot
from ziyixi_proto.http_routes import decode_json_body
from ziyixi_proto.wire_json import from_wire, to_wire

from ..status_daemon.config import DAEMON_ALIASES, expected_daemons
from .systemd import ACTIVE_STATES, DIAGNOSTIC_CODES, DIAGNOSTIC_STAGES, UNITS, daemon
from .transport import ObserverError

SNAPSHOT_PATH = Path("/run/observer-systemd/snapshot.json")
MAX_BYTES = 4096
MAX_AGE_SECONDS = 120
FUTURE_TOLERANCE_SECONDS = 5
TERMINATION_PATH = Path("/dev/termination-log")
READ_CODES = {"NOT_READ", "READ_OK", "UNREADABLE", "INVALID", "STALE", "FUTURE"}
READ_CODE = "NOT_READ"


def configured_daemons(env: Mapping[str, str] | None = None) -> tuple[str, ...]:
    env = os.environ if env is None else env
    return expected_daemons(json.loads(env.get("FLEET_EXPECTED_DAEMONS", json.dumps(DAEMON_ALIASES))))


def legacy_daemons(daemons: Mapping[str, dict[str, str]]) -> dict[str, dict[str, str]]:
    """Keep the v1 map shape without claiming unconfigured daemons were observed."""
    return {
        **{name: {"state": "unknown"} for name in ("k3s", "cloudflared", "ssh")},
        **daemons,
    }


def write_termination(
    code: str, *, units: Iterable[Mapping[str, str]] | None = None, snapshot: str | None = None
) -> None:
    """Only fixed status metadata; never logs or D-Bus response contents."""
    if code not in {
        "SYSTEMD_COMPLETE",
        "SYSTEMD_FAILED",
        "OBSERVER_ACCEPTED",
        "OBSERVER_FAILED",
    }:
        raise ValueError("invalid termination code")
    value: dict[str, object] = {"version": 1, "code": code}
    if units is not None:
        kept: list[Mapping[str, str]] = []
        value["units"] = kept
        for unit in units:
            if (
                set(unit) == {"unit", "state", "stage", "code"}
                and unit["unit"] in UNITS
                and unit["state"] in ACTIVE_STATES | {"unknown", "missing"}
                and unit["stage"] in DIAGNOSTIC_STAGES
                and unit["code"] in DIAGNOSTIC_CODES
            ):
                kept.append(unit)
    if snapshot in READ_CODES:
        value["snapshot"] = snapshot
    raw = json.dumps(value, separators=(",", ":"), ensure_ascii=True).encode()
    if len(raw) > 1024:
        raw = b'{"version":1,"code":"DIAGNOSTIC_TOO_LARGE"}'
    with contextlib.suppress(OSError):
        TERMINATION_PATH.write_bytes(raw)


def read() -> dict[str, dict[str, str]]:
    """Unreadable, malformed and stale observations remain unknown."""
    global READ_CODE
    READ_CODE = "UNREADABLE"
    aliases = configured_daemons()
    unknown = {name: {"state": "unknown"} for name in aliases}
    try:
        with SNAPSHOT_PATH.open("rb") as source:
            raw = source.read(MAX_BYTES + 1)
        READ_CODE = "INVALID"
        input_value = decode_json_body(raw, max_bytes=MAX_BYTES)
        value = to_wire(
            from_wire(
                SystemDaemonSnapshot,
                input_value,
                strict=True,
            ).message
        )
        observed = dt.datetime.fromisoformat(value["observation_time"])
        age = (dt.datetime.now(dt.UTC) - observed).total_seconds()
        if not -FUTURE_TOLERANCE_SECONDS <= age <= MAX_AGE_SECONDS:
            READ_CODE = "STALE" if age > MAX_AGE_SECONDS else "FUTURE"
            return unknown
        READ_CODE = "READ_OK"
        if "configured_daemons" in input_value:
            daemons = value.get("configured_daemons", {})
            if not {"k3s", "ssh"} <= set(daemons):
                READ_CODE = "INVALID"
                return unknown
        else:
            daemons = {name: value["daemons"][name] for name in aliases if name in value["daemons"]}
        if not set(daemons) <= set(aliases) or any(
            value["daemons"].get(name) != daemon for name, daemon in daemons.items()
        ):
            READ_CODE = "INVALID"
            return unknown
        return {**unknown, **daemons}
    except (OSError, KeyError, TypeError, ValueError):
        return unknown


def write(diagnostics: list[dict[str, str]] | None = None) -> None:
    """No application configuration or credentials are read by this init command."""
    diagnostics = diagnostics if diagnostics is not None else []
    configured: dict[str, dict[str, str]] = {}
    value: dict[str, object] = {
        "observation_time": dt.datetime.now(dt.UTC).isoformat(timespec="seconds").replace("+00:00", "Z"),
        "configured_daemons": configured,
    }
    for name in configured_daemons():
        detail: dict[str, str] = {}
        diagnostics.append(detail)
        configured[name] = daemon(name, diagnostic=detail)
    value["daemons"] = legacy_daemons(configured)
    message = from_wire(SystemDaemonSnapshot, value, strict=True).message
    raw = json.dumps(to_wire(message), separators=(",", ":"), ensure_ascii=True).encode()
    if len(raw) > MAX_BYTES:
        raise ObserverError("systemd_snapshot_too_large")
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(
            dir=SNAPSHOT_PATH.parent, prefix=".snapshot-", mode="wb", delete=False
        ) as output:
            temporary = Path(output.name)
            os.fchmod(output.fileno(), 0o640)
            output.write(raw)
            output.flush()
            os.fsync(output.fileno())
        os.replace(temporary, SNAPSHOT_PATH)
        descriptor = os.open(SNAPSHOT_PATH.parent, os.O_DIRECTORY)
        try:
            os.fsync(descriptor)
        finally:
            os.close(descriptor)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def main() -> int:
    diagnostics: list[dict[str, str]] = []
    try:
        write(diagnostics)
    except (ObserverError, OSError, KeyError, TypeError, ValueError) as error:
        result = {"event": "systemd_observer", "status": "failed"}
        if error.args == ("unsafe_system_bus_authorization",):
            result["code"] = "UNSAFE_SYSTEM_BUS_AUTHORIZATION"
        write_termination("SYSTEMD_FAILED", units=diagnostics)
        print(json.dumps(result))
        return 1
    print(json.dumps({"event": "systemd_observer", "status": "complete"}))
    write_termination("SYSTEMD_COMPLETE", units=diagnostics)
    return 0
