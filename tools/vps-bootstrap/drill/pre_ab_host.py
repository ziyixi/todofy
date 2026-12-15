"""The clean-host drill's converge case (README.md): the bundle's own converge.py on a host installed before the A/B
connector slots.

The freshly installed host is first reshaped into one installed before the slots: the slot units, the slots, their
marker, the upgrade helper and its control directory go, and the bundle's single `cloudflared-platform.service` runs
the compatibility copy, with a placeholder as its process (a synthetic token opens no tunnel). Slot `a` runs a mock
connector instead of the pinned build (a drill drop-in), so its health check answers as the drill chooses. Then:

1. with a mock that never reports ready, converge must fail at slot `a`'s health check and put back every file it
   watches and every connector unit's state (`rolled_back`);
2. with a healthy mock, converge must move the connector to slot `a`, new connection first, and retire the single unit
   (`converged`);
3. a second converge must change nothing (`already_converged`).

K3s and the connector already run the bundle's pins here, so the drill moves the layout only; the unit tests
(tools/vps-bootstrap/tests/test_converge.py) cover replacing the binaries and each rollback step.
"""

import hashlib
import json
import shutil
import subprocess
from collections.abc import Callable, Iterable
from pathlib import Path

SYSTEMD = Path("/etc/systemd/system")
BASE = Path("/usr/local/libexec/personal-cloud")
COMPAT = BASE / "cloudflared"
LEGACY = "cloudflared-platform.service"
SLOT_UNITS = (
    "cloudflared-platform@.service",
    "cloudflared-platform-upgrade.path",
    "cloudflared-platform-upgrade.service",
)
# The units whose states converge.py keeps and puts back (converge.CONNECTOR_UNITS).
UNITS = (
    LEGACY,
    "cloudflared-platform@a.service",
    "cloudflared-platform@b.service",
    "cloudflared-platform-upgrade.path",
)
CONTROL = Path("/var/lib/personal-cloud/connector-upgrade")
# Every other host path converge.py may write: K3s, the observer profile, its own marker and kept copies.
WATCHED = (
    Path("/usr/local/bin/k3s"),
    Path("/etc/apparmor.d/personal-cloud-systemd-observer-v1"),
    Path("/etc/rancher/k3s/personal-cloud-converge.json"),
    Path("/var/lib/personal-cloud/converge"),
)
LEGACY_DROP_IN = SYSTEMD / (LEGACY + ".d") / "clean-host-drill.conf"
LEGACY_DROP_IN_TEXT = """# Clean-host drill only: a synthetic token opens no tunnel, so the unit runs a placeholder.
[Service]
Type=simple
ExecStart=
ExecStart=/usr/bin/sleep infinity
"""
# Readable by the slot's dynamic user.
MOCKS = Path("/var/lib/clean-host-drill-converge")
CONVERGE_TIMEOUT = 10 * 60


class ConvergeDrillError(Exception):
    """A fixed code."""


def require(condition: object, code: str) -> None:
    if not condition:
        raise ConvergeDrillError(code)


def legacy_unit(bundle: Path) -> bytes:
    """The single connector unit as an install before the slots wrote it (cluster.unit_text)."""
    return (bundle / "units" / LEGACY).read_text().replace("@CLOUDFLARED@", str(COMPAT)).encode()


def slot_drop_in(script: Path) -> str:
    """Slot `a`'s process: a mock connector serving /ready and /metrics on the slot's METRICS_ADDR."""
    return (
        "# Clean-host drill only: a mock connector answers the slot's health check.\n"
        "[Service]\n"
        "ExecStart=\n"
        f"ExecStart=/usr/bin/python3 -E -s {script}\n"
    )


def watched() -> list[Path]:
    """Every path converge.py may change, as files or under a directory (test_drill checks it against converge.py)."""
    return [BASE, CONTROL, SYSTEMD / LEGACY, *(SYSTEMD / name for name in SLOT_UNITS), *WATCHED]


def fingerprint(paths: Iterable[Path], state: Callable[[str], str]) -> dict[str, object]:
    """Each path (and everything under a directory) with its mode and SHA-256, and each connector unit's state."""
    found: dict[str, object] = {}
    for path in paths:
        for item in (path, *sorted(path.rglob("*"))) if path.is_dir() else (path,):
            if item.is_symlink() or not item.exists():
                found[str(item)] = None
                continue
            digest = hashlib.sha256(item.read_bytes()).hexdigest() if item.is_file() else "directory"
            found[str(item)] = (item.stat().st_mode & 0o7777, digest)
    return {"paths": found, "units": {unit: state(unit) for unit in UNITS}}


def final(lines: Iterable[str]) -> dict:
    """converge.py's last line: its result, never one of its progress lines."""
    result: dict = {}
    for line in lines:
        try:
            value = json.loads(line)
        except ValueError:
            continue
        if isinstance(value, dict) and value.get("event") == "vps_host_converge" and "phase" not in value:
            result = value
    return result


def systemctl(*args: str, check: bool = True) -> str:
    result = subprocess.run(["systemctl", *args], capture_output=True, text=True, timeout=60, check=False)
    require(not check or result.returncode == 0, "CONVERGE_DRILL_SYSTEMCTL_FAILED")
    return result.stdout.strip()


def unit_state(unit: str) -> str:
    return systemctl("is-enabled", unit, check=False) + "/" + systemctl("is-active", unit, check=False)


def reshape(bundle: Path) -> None:
    """The fresh A/B host as one installed before the slots."""
    systemctl("disable", "--now", "cloudflared-platform@a.service", "cloudflared-platform-upgrade.path")
    for name in SLOT_UNITS:
        (SYSTEMD / name).unlink(missing_ok=True)
    shutil.rmtree(BASE / "slots")
    for name in ("active-slot", "upgrade-connector.py"):
        (BASE / name).unlink()
    shutil.rmtree(CONTROL)
    (SYSTEMD / LEGACY).write_bytes(legacy_unit(bundle))
    (SYSTEMD / LEGACY).chmod(0o644)
    LEGACY_DROP_IN.parent.mkdir(exist_ok=True)
    LEGACY_DROP_IN.write_text(LEGACY_DROP_IN_TEXT)
    systemctl("daemon-reload")
    systemctl("enable", "--now", LEGACY)
    require(unit_state(LEGACY) == "enabled/active", "CONVERGE_DRILL_SINGLE_UNIT_NOT_RUNNING")


def mock(slot_drop_in_path: Path, script: bytes, name: str) -> None:
    MOCKS.mkdir(mode=0o755, exist_ok=True)
    (MOCKS / name).write_bytes(script)
    (MOCKS / name).chmod(0o644)
    slot_drop_in_path.parent.mkdir(exist_ok=True)
    slot_drop_in_path.write_text(slot_drop_in(MOCKS / name))
    systemctl("daemon-reload")


def converge(bundle: Path) -> dict:
    """The bundle's converge, as the owner runs it (tools/vps-bootstrap/README.md), echoing its lines."""
    script = str(bundle / "installer/converge.py")
    argv = ["/usr/bin/python3", "-E", "-s", script, "--installed-bundle", str(bundle), "--bundle", str(bundle)]
    result = subprocess.run(argv, capture_output=True, text=True, timeout=CONVERGE_TIMEOUT, check=False)
    print(result.stdout.rstrip(), flush=True)
    return final(result.stdout.splitlines())


def converged_host() -> None:
    require((BASE / "active-slot").read_text() == "a\n", "CONVERGE_DRILL_ACTIVE_SLOT_MISMATCH")
    slot = hashlib.sha256((BASE / "slots/a/cloudflared").read_bytes()).hexdigest()
    require(slot == hashlib.sha256(COMPAT.read_bytes()).hexdigest(), "CONVERGE_DRILL_SLOT_NOT_THE_PINNED_BUILD")
    states = {unit: unit_state(unit) for unit in UNITS}
    require(states["cloudflared-platform@a.service"] == "enabled/active", "CONVERGE_DRILL_SLOT_A_NOT_RUNNING")
    require(states["cloudflared-platform-upgrade.path"] == "enabled/active", "CONVERGE_DRILL_WATCH_NOT_RUNNING")
    require(not states[LEGACY].endswith("/active"), "CONVERGE_DRILL_SINGLE_UNIT_STILL_RUNNING")
    require(not (SYSTEMD / LEGACY).exists(), "CONVERGE_DRILL_SINGLE_UNIT_LEFT")


def converge_drill(bundle: Path, slot_drop_in_path: Path, scripts: dict[str, bytes]) -> dict:
    """The three runs; `scripts` holds the `healthy` and `unhealthy` mock connectors."""
    reshape(bundle)
    before = fingerprint(watched(), unit_state)
    mock(slot_drop_in_path, scripts["unhealthy"], "unhealthy.py")
    failed = converge(bundle)
    require(
        failed.get("status") == "rolled_back" and failed.get("error_code") == "CONVERGE_SLOT_READY_NOT_200",
        "CONVERGE_DRILL_NOT_ROLLED_BACK",
    )
    require(fingerprint(watched(), unit_state) == before, "CONVERGE_DRILL_ROLLBACK_INCOMPLETE")
    mock(slot_drop_in_path, scripts["healthy"], "healthy.py")
    done = converge(bundle)
    require(
        (done.get("status"), done.get("slot"), done.get("layout")) == ("converged", "a", "migrated"),
        "CONVERGE_DRILL_NOT_CONVERGED",
    )
    converged_host()
    shutil.rmtree(LEGACY_DROP_IN.parent)
    systemctl("daemon-reload")
    after = fingerprint(watched(), unit_state)
    again = converge(bundle)
    require(again.get("status") == "already_converged", "CONVERGE_DRILL_NOT_IDEMPOTENT")
    require(fingerprint(watched(), unit_state) == after, "CONVERGE_DRILL_NOOP_CHANGED_THE_HOST")
    return {"rolled_back": failed["error_code"], "converged": done["slot"], "again": again["status"]}
