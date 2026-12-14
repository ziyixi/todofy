#!/usr/bin/env python3
"""Controlled A/B dual-slot upgrade helper for the host control-plane cloudflared connector.

Triggered by cloudflared-platform-upgrade.path whenever /var/lib/personal-cloud/connector-upgrade/request.json changes.
Validates the requested version and SHA-256, downloads the official binary (or a drill-injected local mirror when
CONNECTOR_UPGRADE_SOURCE_ORIGIN is set by a root-only systemd drop-in), stages it into the inactive slot (a or b),
starts cloudflared-platform@<slot>.service, verifies both HTTP 200 on :2001/:2002/ready and sufficient registered HA
connections on /metrics, then atomically switches active-slot and stops the previous slot. Any failed check rolls back
automatically without disturbing the active slot.
"""

from __future__ import annotations

import contextlib
import hashlib
import json
import os
import re
import shutil
import subprocess
import tempfile
import time
import urllib.error
import urllib.request
from collections.abc import Callable
from pathlib import Path

BASE_DIR = Path("/usr/local/libexec/personal-cloud")
SLOTS_DIR = BASE_DIR / "slots"
ACTIVE_SLOT_FILE = BASE_DIR / "active-slot"
COMPAT_BINARY = BASE_DIR / "cloudflared"
CONTROL_DIR = Path("/var/lib/personal-cloud/connector-upgrade")
REQUEST_FILE = CONTROL_DIR / "request.json"
STATUS_FILE = CONTROL_DIR / "status.json"

SLOT_PORTS = {"a": 2001, "b": 2002}
VERSION_RE = re.compile(r"^20\d{2}\.\d{1,2}\.\d{1,2}$")
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
HA_CONNECTIONS_RE = re.compile(
    r"(?m)^cloudflared_tunnel_ha_connections(?:\{[^}]*\})?\s+([0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)\s*$"
)
MAX_BINARY_BYTES = 200 * 1024 * 1024
MAX_REQUEST_BYTES = 4096
DEFAULT_READY_TIMEOUT = 30.0
DEFAULT_POLL_INTERVAL = 1.0
DEFAULT_MIN_CONNECTIONS = 2


class UpgradeError(Exception):
    """Fixed safe diagnostic code."""


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        while chunk := handle.read(1024 * 1024):
            digest.update(chunk)
    return digest.hexdigest()


def _atomic_write(path: Path, data: bytes, *, mode: int = 0o644) -> None:
    if path.is_symlink() or any(parent.is_symlink() for parent in path.parents):
        raise UpgradeError("UPGRADE_SYMLINK_REFUSED")
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".connector-upgrade-", dir=path.parent)
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "wb") as handle:
            os.fchmod(handle.fileno(), mode)
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_path, path)
    finally:
        tmp_path.unlink(missing_ok=True)


def _read_request(request_file: Path) -> tuple[str, str]:
    if request_file.is_symlink() or not request_file.is_file():
        raise UpgradeError("UPGRADE_REQUEST_MISSING")
    raw = request_file.read_bytes()
    if not raw or len(raw) > MAX_REQUEST_BYTES:
        raise UpgradeError("UPGRADE_REQUEST_INVALID")
    try:
        doc = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        raise UpgradeError("UPGRADE_REQUEST_INVALID") from None
    if not isinstance(doc, dict) or set(doc) != {"version", "sha256"}:
        raise UpgradeError("UPGRADE_REQUEST_INVALID")
    version = doc["version"]
    expected = doc["sha256"]
    if not (isinstance(version, str) and VERSION_RE.fullmatch(version)):
        raise UpgradeError("UPGRADE_VERSION_INVALID")
    if not (isinstance(expected, str) and SHA256_RE.fullmatch(expected)):
        raise UpgradeError("UPGRADE_SHA256_INVALID")
    return version, expected


def _active_slot(active_file: Path) -> str:
    if active_file.is_symlink():
        raise UpgradeError("UPGRADE_SYMLINK_REFUSED")
    if not active_file.is_file():
        return "a"
    value = active_file.read_text(encoding="utf-8").strip()
    if value not in SLOT_PORTS:
        raise UpgradeError("UPGRADE_ACTIVE_SLOT_INVALID")
    return value


def _download_binary(version: str, expected_sha256: str, destination: Path, *, source_origin: str = "") -> None:
    if source_origin:
        if not re.fullmatch(r"http://127\.0\.0\.1:\d{1,5}", source_origin):
            raise UpgradeError("UPGRADE_SOURCE_ORIGIN_INVALID")
        url = f"{source_origin}/cloudflared/{version}/cloudflared-linux-amd64"
        require_https = False
    else:
        url = f"https://github.com/cloudflare/cloudflared/releases/download/{version}/cloudflared-linux-amd64"
        require_https = True
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    destination.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".cloudflared-stage-", dir=destination.parent)
    tmp_path = Path(tmp_name)
    digest = hashlib.sha256()
    length = 0
    try:
        with opener.open(url, timeout=30) as response, os.fdopen(fd, "wb") as target:
            os.fchmod(target.fileno(), 0o755)
            if require_https and not response.geturl().startswith("https://"):
                raise UpgradeError("UPGRADE_SOURCE_INVALID")
            while chunk := response.read(65536):
                length += len(chunk)
                if length > MAX_BINARY_BYTES:
                    raise UpgradeError("UPGRADE_BINARY_TOO_LARGE")
                digest.update(chunk)
                target.write(chunk)
            target.flush()
            os.fsync(target.fileno())
        if length == 0 or digest.hexdigest() != expected_sha256:
            raise UpgradeError("UPGRADE_CHECKSUM_MISMATCH")
        os.replace(tmp_path, destination)
    except UpgradeError:
        raise
    except (urllib.error.URLError, TimeoutError, OSError):
        raise UpgradeError("UPGRADE_DOWNLOAD_FAILED") from None
    finally:
        tmp_path.unlink(missing_ok=True)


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


def _systemctl(*args: str, check: bool = True) -> subprocess.CompletedProcess[bytes]:
    result = subprocess.run(["systemctl", *args], capture_output=True, timeout=60, check=False)
    if check and result.returncode != 0:
        raise UpgradeError("UPGRADE_SYSTEMCTL_FAILED")
    return result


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


def _unit_is_active(unit: str) -> bool:
    result = _systemctl("is-active", unit, check=False)
    return result.returncode == 0 and result.stdout.decode(errors="replace").strip() in {"active", "activating"}


def run_upgrade(
    *,
    base_dir: Path = BASE_DIR,
    control_dir: Path = CONTROL_DIR,
    source_origin: str | None = None,
    ready_timeout: float = DEFAULT_READY_TIMEOUT,
    poll_interval: float = DEFAULT_POLL_INTERVAL,
    min_connections: int = DEFAULT_MIN_CONNECTIONS,
    systemctl_fn: Callable[..., subprocess.CompletedProcess[bytes]] = _systemctl,
    is_active_fn: Callable[[str], bool] = _unit_is_active,
    http_get_fn: Callable[[str], tuple[int, str]] = _http_get,
    sleep_fn: Callable[[float], None] = time.sleep,
    clock_fn: Callable[[], float] = time.monotonic,
) -> dict[str, object]:
    """Execute one A/B slot upgrade from request.json with automatic rollback on health failure."""
    request_file = control_dir / "request.json"
    status_file = control_dir / "status.json"
    active_file = base_dir / "active-slot"
    slots_dir = base_dir / "slots"
    compat_binary = base_dir / "cloudflared"

    version, expected = _read_request(request_file)
    active = _active_slot(active_file)
    active_binary = slots_dir / active / "cloudflared"
    if active_binary.is_file() and _sha256_file(active_binary) == expected:
        result: dict[str, object] = {
            "event": "connector_upgrade",
            "outcome": "noop",
            "active_slot": active,
            "version": version,
            "sha256": expected,
        }
        _atomic_write(status_file, (json.dumps(result, sort_keys=True) + "\n").encode("utf-8"))
        return result

    target = "b" if active == "a" else "a"
    target_binary = slots_dir / target / "cloudflared"
    target_unit = f"cloudflared-platform@{target}.service"
    active_unit = f"cloudflared-platform@{active}.service"
    origin = source_origin if source_origin is not None else os.environ.get("CONNECTOR_UPGRADE_SOURCE_ORIGIN", "")

    _download_binary(version, expected, target_binary, source_origin=origin)
    systemctl_fn("start", target_unit, check=False)
    healthy, reason = wait_slot_healthy(
        target,
        timeout=ready_timeout,
        poll_interval=poll_interval,
        min_connections=min_connections,
        is_active_fn=is_active_fn,
        http_get_fn=http_get_fn,
        sleep_fn=sleep_fn,
        clock_fn=clock_fn,
    )
    if not healthy:
        systemctl_fn("disable", "--now", target_unit, check=False)
        target_binary.unlink(missing_ok=True)
        rolled_back: dict[str, object] = {
            "event": "connector_upgrade",
            "outcome": "rolled_back",
            "active_slot": active,
            "failed_slot": target,
            "version": version,
            "sha256": expected,
            "reason": reason,
        }
        _atomic_write(status_file, (json.dumps(rolled_back, sort_keys=True) + "\n").encode("utf-8"))
        return rolled_back

    _atomic_write(active_file, (target + "\n").encode("utf-8"), mode=0o644)
    # Keep compatibility copy synchronized atomically with the active slot.
    fd, tmp_compat = tempfile.mkstemp(prefix=".cloudflared-compat-", dir=compat_binary.parent)
    tmp_compat_path = Path(tmp_compat)
    try:
        with os.fdopen(fd, "wb") as out, target_binary.open("rb") as src:
            os.fchmod(out.fileno(), 0o755)
            shutil.copyfileobj(src, out)
            out.flush()
            os.fsync(out.fileno())
        os.replace(tmp_compat_path, compat_binary)
    finally:
        tmp_compat_path.unlink(missing_ok=True)
    systemctl_fn("enable", target_unit, check=True)
    systemctl_fn("disable", "--now", active_unit, check=False)
    switched: dict[str, object] = {
        "event": "connector_upgrade",
        "outcome": "switched",
        "active_slot": target,
        "previous_slot": active,
        "version": version,
        "sha256": expected,
    }
    _atomic_write(status_file, (json.dumps(switched, sort_keys=True) + "\n").encode("utf-8"))
    return switched


def main() -> int:
    try:
        timeout = float(os.environ.get("CONNECTOR_UPGRADE_READY_TIMEOUT", str(DEFAULT_READY_TIMEOUT)))
        poll = float(os.environ.get("CONNECTOR_UPGRADE_POLL_INTERVAL", str(DEFAULT_POLL_INTERVAL)))
        min_conn = int(os.environ.get("CONNECTOR_UPGRADE_MIN_CONNECTIONS", str(DEFAULT_MIN_CONNECTIONS)))
        result = run_upgrade(ready_timeout=timeout, poll_interval=poll, min_connections=min_conn)
        print(json.dumps(result, sort_keys=True), flush=True)
        return 0 if result["outcome"] in {"switched", "noop", "rolled_back"} else 1
    except UpgradeError as error:
        payload = {"event": "connector_upgrade", "outcome": "failed", "code": str(error)}
        with contextlib.suppress(OSError, UpgradeError):
            _atomic_write(STATUS_FILE, (json.dumps(payload, sort_keys=True) + "\n").encode("utf-8"))
        print(json.dumps(payload, sort_keys=True), flush=True)
        return 1
    except (OSError, ValueError):
        print(json.dumps({"event": "connector_upgrade", "outcome": "failed", "code": "UPGRADE_ERROR"}), flush=True)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
