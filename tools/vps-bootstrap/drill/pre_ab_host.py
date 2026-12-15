"""The clean-host drill's converge case (README.md): the bundle's own converge.py on a host installed before the A/B
connector slots.

The freshly installed host is first reshaped into one installed before the slots: the slot units, the slots, their
marker, the upgrade helper and its control directory go, and the bundle's single `cloudflared-platform.service` runs
the compatibility copy, with a placeholder as its process (a synthetic token opens no tunnel). Slot `a` runs a mock
connector instead of the pinned build (a drill drop-in), so its health check answers as the drill chooses
(mock_connector). Every run also installs the host agent's files before it moves the connector (the agent, its trust
policy, its units, `installed.json` and its directories; never enabling a unit). Each failing run must put back every
file it watches, the agent's among them, and every connector unit's state (`rolled_back`), and its progress lines must
show where it failed:

1. a mock that never reports ready fails slot `a`'s first health check, while the single unit still runs;
2. one that stops reporting ready once the active-slot marker names `a` fails the check of the slot alone, after the
   single unit was stopped and disabled: the rollback starts and enables it again;
3. the same run killed (SIGKILL, so no rollback of its own) while that check waits leaves its kept copies, the next run
   refuses, and `--rollback` puts the host back;
4. one that crashes (a non-zero exit, so systemd restarts it) once the single unit's file is gone fails the check that
   the connector converged, since a restarting slot is not `active`: the rollback puts that file back before it starts
   the unit.

Then, with a healthy mock, converge must move the connector to slot `a`, new connection first, retire the single
unit and leave the agent's files installed, no unit of it enabled (`converged`; host_agent_drill.py checks them). K3s
then restarts once, and converge.py's own reading of K3s's systemd run (converge.k3s_run, on which its rollback
decides whether to restart K3s) must name an invocation that a `daemon-reload` keeps and the restart replaces. A
second converge must change nothing (`already_converged`).

K3s and the connector already run the bundle's pins here, so the drill moves the layout only; the unit tests
(tools/vps-bootstrap/tests/test_converge.py) cover replacing the binaries, K3s's rollback and the observer profile's.
"""

import hashlib
import json
import os
import queue
import shutil
import subprocess
import threading
import time
from collections.abc import Callable, Iterable
from pathlib import Path
from typing import IO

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
# The upgrade helper a fresh install lays beside the slots (cluster.HELPER); a host installed before the slots has none.
HELPER = "connector-upgrade"
# The links `systemctl enable` and `disable` write for the connector units.
WANTS = SYSTEMD / "multi-user.target.wants"
# Every other host path converge.py may write: K3s, the observer profile, its own marker and kept copies, and the shared
# host lock it makes when missing (the install made it here).
STATE = Path("/var/lib/personal-cloud/converge")
WATCHED = (
    Path("/usr/local/bin/k3s"),
    Path("/etc/apparmor.d/personal-cloud-systemd-observer-v1"),
    Path("/etc/rancher/k3s/personal-cloud-converge.json"),
    STATE,
    Path("/var/lib/personal-cloud/host.lock"),
)
# The host agent the converge installs (converge_agent.AGENT_FILES: the agent and its policy under BASE, its units,
# installed.json under its directories, converge_agent.LAYOUT) and the links `systemctl enable` would write for its
# units: the converge installs files only, and only the arm enables the units.
AGENT_CONTROL = Path("/var/lib/personal-cloud/host-converge")
AGENT_UNITS = ("host-converge.path", "host-converge.service", "host-converge-recover.service")
AGENT_ENABLED = ("host-converge.path", "host-converge-recover.service")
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
# converge.py's own reading of K3s's systemd run, run in the bundle's installer directory: [InvocationID, ActiveState].
K3S_RUN = "import json, converge; print(json.dumps(converge.k3s_run()))"
# The failing runs, by mock: converge.py's error code and the connector progress it reported before it failed.
FAILURES = {
    "never": ("CONVERGE_SLOT_READY_NOT_200", []),
    "alone": ("CONVERGE_SLOT_READY_NOT_200", ["slot_a_healthy"]),
    "retired": ("CONVERGE_INCOMPLETE", ["slot_a_healthy", "slot_a_alone", "slot_a"]),
}


class ConvergeDrillError(Exception):
    """A fixed code."""


def require(condition: object, code: str) -> None:
    if not condition:
        raise ConvergeDrillError(code)


def legacy_unit(bundle: Path) -> bytes:
    """The single connector unit as an install before the slots wrote it (cluster.unit_text)."""
    return (bundle / "units" / LEGACY).read_text().replace("@CLOUDFLARED@", str(COMPAT)).encode()


def slot_drop_in(script: Path) -> str:
    """Slot `a`'s process: a mock connector serving /ready and /metrics on the slot's METRICS_ADDR. It has the file
    name of the slot template's drill drop-in (clean_host.TEMPLATE_DROP_IN), which systemd then skips for slot `a`, so
    it sets `Type=simple` itself: a mock sends no readiness notification. A mock that crashed waits in systemd's
    auto-restart (`activating`) for longer than converge.py waits for a restarting slot (the slot health check's
    time)."""
    return (
        "# Clean-host drill only: a mock connector answers the slot's health check.\n"
        "[Service]\n"
        "Type=simple\n"
        "RestartSec=120\n"
        "ExecStart=\n"
        f"ExecStart=/usr/bin/python3 -E -s {script}\n"
    )


def mock_connector(
    failure: str | None, *, active: Path = BASE / "active-slot", single: Path = SYSTEMD / LEGACY
) -> bytes:
    """Slot `a`'s mock: /ready and /metrics (four tunnel connections) on the slot's METRICS_ADDR, as the upgrade
    helper's health check reads them. `failure` (FAILURES) says where converge.py's run fails; None is healthy."""
    return f"""import os
import threading
import time
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

FAILURE = {failure!r}
ACTIVE = Path({str(active)!r})
SINGLE = Path({str(single)!r})


def named():
    try:
        return ACTIVE.read_text() == "a\\n"
    except OSError:
        return False


def ready():
    return FAILURE != "never" and not (FAILURE == "alone" and named())


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/ready":
            code, body = (200, b"ok") if ready() else (503, b"not ready")
        elif self.path == "/metrics":
            code, body = 200, b"cloudflared_tunnel_ha_connections 4\\n"
        else:
            code, body = 404, b""
        self.send_response(code)
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


def retired():
    while SINGLE.exists():
        time.sleep(0.02)
    os._exit(1)


if FAILURE == "retired":
    threading.Thread(target=retired, daemon=True).start()
host, port = os.environ["METRICS_ADDR"].rsplit(":", 1)
HTTPServer((host, int(port)), Handler).serve_forever()
""".encode()


def watched() -> list[Path]:
    """Every path converge.py may change, as files or under a directory (test_drill checks it against converge.py and
    converge_agent.py), and the links enabling the connector units and the agent's."""
    links = (WANTS / unit for unit in (*UNITS, *AGENT_ENABLED))
    agent = (AGENT_CONTROL, *(SYSTEMD / name for name in AGENT_UNITS))
    return [BASE, CONTROL, SYSTEMD / LEGACY, *(SYSTEMD / name for name in SLOT_UNITS), *WATCHED, *agent, *links]


def fingerprint(paths: Iterable[Path], state: Callable[[str], str]) -> dict[str, object]:
    """Each path (and everything under a directory) with its mode, owner, group and SHA-256 (a link with its target),
    and each connector unit's state."""
    found: dict[str, object] = {}
    for path in paths:
        for item in (path, *sorted(path.rglob("*"))) if path.is_dir() and not path.is_symlink() else (path,):
            if item.is_symlink():
                found[str(item)] = ("link", os.readlink(item))
                continue
            if not item.exists():
                found[str(item)] = None
                continue
            digest = hashlib.sha256(item.read_bytes()).hexdigest() if item.is_file() else "directory"
            attributes = item.stat()
            found[str(item)] = (attributes.st_mode & 0o7777, attributes.st_uid, attributes.st_gid, digest)
    return {"paths": found, "units": {unit: state(unit) for unit in UNITS}}


def converge_lines(lines: Iterable[str]) -> list[dict]:
    """converge.py's own JSON lines, in order."""
    found = []
    for line in lines:
        try:
            value = json.loads(line)
        except ValueError:
            continue
        if isinstance(value, dict) and value.get("event") == "vps_host_converge":
            found.append(value)
    return found


def final(lines: Iterable[str]) -> dict:
    """converge.py's last line: its result, never one of its progress lines."""
    results = [value for value in converge_lines(lines) if "phase" not in value]
    return results[-1] if results else {}


def progress(lines: Iterable[str]) -> list[str]:
    """The connector steps converge.py reported, in order."""
    return [str(value.get("status")) for value in converge_lines(lines) if value.get("phase") == "connector"]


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
    for name in ("active-slot", HELPER):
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


def converge_argv(bundle: Path, *arguments: str) -> list[str]:
    """The bundle's converge as the owner runs it (tools/vps-bootstrap/README.md): a run, or `--rollback`."""
    script = str(bundle / "installer/converge.py")
    if not arguments:
        arguments = ("--installed-bundle", str(bundle), "--bundle", str(bundle))
    return ["/usr/bin/python3", "-E", "-s", script, *arguments]


def converge(bundle: Path, *arguments: str) -> tuple[dict, list[str]]:
    """One converge.py run, its lines echoed: its result and the connector steps it reported."""
    result = subprocess.run(
        converge_argv(bundle, *arguments), capture_output=True, text=True, timeout=CONVERGE_TIMEOUT, check=False
    )
    print(result.stdout.rstrip(), flush=True)
    lines = result.stdout.splitlines()
    return final(lines), progress(lines)


def read_lines(stream: IO[str] | None, lines: queue.Queue[str | None]) -> None:
    """Each line of a run's output as it comes (converge.py flushes each), then None at its end."""
    for line in stream or ():
        lines.put(line)
    lines.put(None)


def cut_off(bundle: Path) -> list[str]:
    """A run with the `alone` mock killed (SIGKILL: no rollback of its own) while slot `a`'s check alone waits, after
    the single unit was stopped and disabled; answers the connector steps it reported. A run that ends, or reports
    nothing, before its first health check passes fails the drill within CONVERGE_TIMEOUT."""
    process = subprocess.Popen(converge_argv(bundle), stdout=subprocess.PIPE, text=True)
    lines: queue.Queue[str | None] = queue.Queue()
    reader = threading.Thread(target=read_lines, args=(process.stdout, lines), daemon=True)
    reader.start()
    output: list[str] = []
    try:
        deadline = time.monotonic() + CONVERGE_TIMEOUT
        while progress(output[-1:]) != ["slot_a_healthy"]:
            try:
                line = lines.get(timeout=max(deadline - time.monotonic(), 0))
            except queue.Empty:
                line = None
            if line is None:
                raise ConvergeDrillError("CONVERGE_DRILL_NOT_CUT_OFF")
            output.append(line)
        deadline = time.monotonic() + 60
        while unit_state(LEGACY) != "disabled/inactive":
            require(time.monotonic() < deadline and process.poll() is None, "CONVERGE_DRILL_NOT_CUT_OFF")
            time.sleep(0.2)
        # The run now waits in that check (the slot no longer reports ready) and writes nothing.
        time.sleep(2)
        require(process.poll() is None, "CONVERGE_DRILL_NOT_CUT_OFF")
    finally:
        process.kill()
        process.wait(timeout=30)
        reader.join(timeout=30)
        while not lines.empty():
            output.append(lines.get_nowait() or "")
        # Echoed whether or not the cut-off worked, so a failed drill shows converge.py's own lines.
        print("".join(output).rstrip(), flush=True)
    return progress("".join(output).splitlines())


def k3s_run(bundle: Path) -> tuple[str, str]:
    """K3s's systemd invocation and state as the bundle's converge.py reads them on this host."""
    result = subprocess.run(
        ["/usr/bin/python3", "-E", "-s", "-c", K3S_RUN],
        cwd=bundle / "installer",
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )
    require(result.returncode == 0, "CONVERGE_DRILL_K3S_RUN_UNREADABLE")
    found = json.loads(result.stdout)
    require(isinstance(found, list) and len(found) == 2, "CONVERGE_DRILL_K3S_RUN_UNREADABLE")
    return str(found[0]), str(found[1])


def k3s_invocations(bundle: Path) -> str:
    """What the rollback's K3s restart decision rests on (converge.pinned_k3s), on this host's systemd: a running K3s
    has an invocation, a daemon-reload keeps it, and a restart replaces it."""
    first = k3s_run(bundle)
    require(first[0] and first[1] == "active", "CONVERGE_DRILL_K3S_RUN_UNREADABLE")
    systemctl("daemon-reload")
    require(k3s_run(bundle) == first, "CONVERGE_DRILL_K3S_INVOCATION_CHANGED")
    restart = subprocess.run(["systemctl", "restart", "k3s.service"], capture_output=True, timeout=300, check=False)
    require(restart.returncode == 0, "CONVERGE_DRILL_SYSTEMCTL_FAILED")
    then = k3s_run(bundle)
    require(then[0] not in {"", first[0]} and then[1] == "active", "CONVERGE_DRILL_K3S_INVOCATION_NOT_NEW")
    return "new_after_restart"


def converged_host() -> None:
    require((BASE / "active-slot").read_text() == "a\n", "CONVERGE_DRILL_ACTIVE_SLOT_MISMATCH")
    slot = hashlib.sha256((BASE / "slots/a/cloudflared").read_bytes()).hexdigest()
    require(slot == hashlib.sha256(COMPAT.read_bytes()).hexdigest(), "CONVERGE_DRILL_SLOT_NOT_THE_PINNED_BUILD")
    states = {unit: unit_state(unit) for unit in UNITS}
    require(states["cloudflared-platform@a.service"] == "enabled/active", "CONVERGE_DRILL_SLOT_A_NOT_RUNNING")
    require(states["cloudflared-platform-upgrade.path"] == "enabled/active", "CONVERGE_DRILL_WATCH_NOT_RUNNING")
    require(not states[LEGACY].endswith("/active"), "CONVERGE_DRILL_SINGLE_UNIT_STILL_RUNNING")
    require(not (SYSTEMD / LEGACY).exists(), "CONVERGE_DRILL_SINGLE_UNIT_LEFT")
    require((BASE / HELPER).stat().st_mode & 0o777 == 0o755, "CONVERGE_DRILL_UPGRADE_HELPER_MISSING")
    require((CONTROL / "status/protocol").is_file(), "CONVERGE_DRILL_BRIDGE_MARKER_MISSING")


def rolled_back(bundle: Path, before: dict) -> None:
    """A run cut off with its kept copies: the next run refuses, and `--rollback` puts the host back."""
    require(STATE.is_dir(), "CONVERGE_DRILL_NOT_CUT_OFF")
    refused, _ = converge(bundle)
    require(refused.get("error_code") == "CONVERGE_PREVIOUS_RUN_INCOMPLETE", "CONVERGE_DRILL_CUT_OFF_RUN_NOT_REFUSED")
    result, _ = converge(bundle, "--rollback")
    require(result == {"event": "vps_host_converge", "status": "rolled_back"}, "CONVERGE_DRILL_ROLLBACK_NOT_FINISHED")
    require(fingerprint(watched(), unit_state) == before, "CONVERGE_DRILL_ROLLBACK_INCOMPLETE")


def converge_drill(bundle: Path, slot_drop_in_path: Path) -> dict:
    """The failing runs (FAILURES and one cut off), then the converge and its repeat."""
    reshape(bundle)
    before = fingerprint(watched(), unit_state)
    failed = {}
    for failure, (code, reported) in FAILURES.items():
        mock(slot_drop_in_path, mock_connector(failure), failure + ".py")
        result, steps = converge(bundle)
        require(
            (result.get("status"), result.get("error_code"), steps) == ("rolled_back", code, reported),
            "CONVERGE_DRILL_NOT_ROLLED_BACK_" + failure.upper(),
        )
        require(fingerprint(watched(), unit_state) == before, "CONVERGE_DRILL_ROLLBACK_INCOMPLETE_" + failure.upper())
        failed[failure] = code
        if failure == "alone":
            require(cut_off(bundle) == ["slot_a_healthy"], "CONVERGE_DRILL_NOT_CUT_OFF")
            rolled_back(bundle, before)
    mock(slot_drop_in_path, mock_connector(None), "healthy.py")
    done, _ = converge(bundle)
    require(
        (done.get("status"), done.get("slot"), done.get("layout")) == ("converged", "a", "migrated"),
        "CONVERGE_DRILL_NOT_CONVERGED",
    )
    converged_host()
    shutil.rmtree(LEGACY_DROP_IN.parent)
    systemctl("daemon-reload")
    after = fingerprint(watched(), unit_state)
    # The no-op converge below then also reads a K3s just restarted on its pin (it waits for the API).
    invocations = k3s_invocations(bundle)
    again, _ = converge(bundle)
    require(again.get("status") == "already_converged", "CONVERGE_DRILL_NOT_IDEMPOTENT")
    require(fingerprint(watched(), unit_state) == after, "CONVERGE_DRILL_NOOP_CHANGED_THE_HOST")
    return {
        "rolled_back": failed,
        "cut_off": "rolled_back",
        "converged": done["slot"],
        "k3s_invocation": invocations,
        "again": again["status"],
    }
