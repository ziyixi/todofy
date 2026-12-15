"""The clean-host drill's upgrade bridge case (README.md): root's upgrade helper (tools/vps-bootstrap/connector-upgrade,
contracts/connector-upgrade-v1) on the converged host, started by its own watch on the request directory.

The drill writes the release daemon's requests as the daemon's user would (deployment/connector.py), and serves mock
connector builds from a local origin (the helper's drill-only CONNECTOR_UPGRADE_SOURCE_ORIGIN; a mock answers /ready and
/metrics as the drill chooses). Every version is above the bundle's pin, which the converge committed. In order:

1. the host is the bridge's: the protocol marker, root's committed history naming the pin, the directories' owners;
2. a good build switches slots once the drill echoes root's nonce (`committed`, SWITCHED);
3. a good build the drill never confirms goes back (`rolled_back`, UNCONFIRMED), and its slot gets its earlier binary
   back; that does not count against the build's attempts;
4. a build that fails the health gate goes back three times, each counted, and a fourth request for it is refused
   (ATTEMPTS_EXHAUSTED) without touching a slot; a newer build has its own attempts and switches;
5. a request below the last committed version (DOWNGRADE), one naming that version with another SHA-256
   (SHA_CONFLICT), a repeated request (the same status again, nothing run) and one for the running build
   (ALREADY_ACTIVE) change nothing;
6. a request file root owns, a symlink, a FIFO, a hard link and an oversized file are refused unread;
7. the shared host lock: while the drill holds it (as a converge, the install or recovery would), and while converge's
   working directory is there, a request is answered HOST_BUSY (refused, naming no request) with root's history, the
   run state and the slots as they were; written again once the host is free, it gets its own answer;
8. the bundle's converge is refused before it changes anything: while the drill holds the host lock
   (CONVERGE_HOST_BUSY), and, the lock free, for its own connector pin, now below the builds the helper committed
   (CONVERGE_CONNECTOR_DOWNGRADE_REVIEW_REQUIRED);
9. the helper's start limit: the unit's StartLimitBurst starts in its window answer, the next one is refused
   (start-limit-hit) and stops the watch (`failed`), and the owner's recovery (reset-failed, then the watch started)
   brings it back.

The drill starts the helper far more often than releases would (each release asks once, and the daemon writes a request
again at most twice), so every case begins from a fresh start count (`fresh`: reset-failed also resets the limit); only
case 9 runs into the limit.
"""

import fcntl
import hashlib
import json
import os
import re
import subprocess
import time
import uuid
from collections.abc import Callable, Iterator
from contextlib import AbstractContextManager, contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread

import pre_ab_host

SYSTEMD = Path("/etc/systemd/system")
BASE = Path("/usr/local/libexec/personal-cloud")
CONTROL = Path("/var/lib/personal-cloud/connector-upgrade")
REQUEST = CONTROL / "request/request.json"
STATUS = CONTROL / "status/status.json"
PROTOCOL = "connector-upgrade-v1"
# The release daemon's user (platform/k3s/newsletter/platform-runtime.yaml).
DAEMON_UID = 10001
HELPER_UNIT = "cloudflared-platform-upgrade.service"
WATCH = "cloudflared-platform-upgrade.path"
# A request file the helper reads and refuses (REQUEST_INVALID) without touching anything.
INVALID = b"{}\n"
DROP_IN = SYSTEMD / (HELPER_UNIT + ".d") / "clean-host-drill.conf"
TIMEOUT = 120.0
TERMINAL = frozenset({"committed", "rolled_back", "refused", "failed"})
# The shared host lock the install made (root's) and converge's working directory: either makes the helper answer BUSY.
HOST_LOCK = Path("/var/lib/personal-cloud/host.lock")
CONVERGE_STATE = Path("/var/lib/personal-cloud/converge")
BUSY = "HOST_BUSY"
CONVERGE_BUSY = "CONVERGE_HOST_BUSY"
OLDER_PIN = "CONVERGE_CONNECTOR_DOWNGRADE_REVIEW_REQUIRED"


class BridgeDrillError(Exception):
    pass


def require(condition: object, code: str) -> None:
    if not condition:
        raise BridgeDrillError(code)


def mock(version: str, *, ready: int) -> bytes:
    """A mock connector build: /ready answers `ready`, /metrics four tunnel connections (none when not ready)."""
    connections = 4 if ready == 200 else 0
    return f"""#!/usr/bin/python3
# Clean-host drill mock connector {version}.
import os
from http.server import BaseHTTPRequestHandler, HTTPServer


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        metrics = b"cloudflared_tunnel_ha_connections {connections}\\n"
        answers = {{"/ready": ({ready}, b"ready"), "/metrics": (200, metrics)}}
        status, body = answers.get(self.path, (404, b""))
        self.send_response(status)
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


host, port = os.environ["METRICS_ADDR"].rsplit(":", 1)
HTTPServer((host, int(port)), Handler).serve_forever()
""".encode()


def later_versions(pinned: str, count: int) -> list[str]:
    """Versions above the bundle's pin, rising: the first of the next year's."""
    year = int(pinned.split(".", 1)[0]) + 1
    return [f"{year}.1.{index}" for index in range(1, count + 1)]


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def file_sha256(path: Path) -> str | None:
    return sha256(path.read_bytes()) if path.is_file() else None


def is_active(unit: str) -> str:
    result = subprocess.run(["systemctl", "is-active", unit], capture_output=True, text=True, timeout=15, check=False)
    return result.stdout.strip()


def unit_result(unit: str) -> str:
    argv = ["systemctl", "show", "--property=Result", "--value", unit]
    return subprocess.run(argv, capture_output=True, text=True, timeout=15, check=False).stdout.strip()


def fresh() -> None:
    """The helper's start count from zero (reset-failed resets the start limit too), with its watch running."""
    subprocess.run(["systemctl", "reset-failed", HELPER_UNIT, WATCH], check=True, timeout=30)
    require(is_active(WATCH) == "active", "BRIDGE_DRILL_WATCH_STOPPED")


@contextmanager
def origin(builds: dict[str, bytes]) -> Iterator[int]:
    """The mock builds on 127.0.0.1, by the helper's path for a version; yields the port."""

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            body = {f"/cloudflared/{v}/cloudflared-linux-amd64": data for v, data in builds.items()}.get(self.path)
            self.send_response(200 if body is not None else 404)
            self.send_header("Content-Length", str(len(body or b"")))
            self.end_headers()
            self.wfile.write(body or b"")

        def log_message(self, *_args: object) -> None:
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield server.server_address[1]
    finally:
        server.shutdown()
        thread.join(timeout=5)
        server.server_close()


def request(version: str, sha: str, *, request_id: str | None = None, nonce: str | None = None) -> dict[str, str]:
    return {
        "confirm": "",
        "nonce": nonce or uuid.uuid4().hex,
        "protocol": PROTOCOL,
        "request_id": request_id or str(uuid.uuid4()),
        "sha256": sha,
        "version": version,
    }


def encode(value: dict) -> bytes:
    return (json.dumps(value, sort_keys=True, separators=(",", ":")) + "\n").encode()


def write(value: dict | bytes, *, owner: int = DAEMON_UID) -> None:
    """request.json in one rename, as the daemon writes it (its user's, mode 0600)."""
    temporary = REQUEST.with_name(".request.json.tmp")
    temporary.unlink(missing_ok=True)
    temporary.write_bytes(value if isinstance(value, bytes) else encode(value))
    os.chown(temporary, owner, owner)
    temporary.chmod(0o600)
    os.replace(temporary, REQUEST)


def status() -> dict | None:
    try:
        value = json.loads(STATUS.read_bytes())
    except (OSError, ValueError):
        return None
    return value if isinstance(value, dict) else None


def answer(
    trigger: Callable[[], None], done: Callable[[dict], bool], code: str, *, clear: bool = True, reset: bool = True
) -> dict:
    """The helper's status once it settled on `done`, after `trigger` started it through the watch (the status file
    removed first unless the helper already runs, and its start count fresh unless `reset` is off)."""
    if clear:
        if reset:
            fresh()
        STATUS.unlink(missing_ok=True)
    trigger()
    deadline = time.monotonic() + TIMEOUT
    while time.monotonic() < deadline:
        found = status()
        if found is not None and done(found) and is_active(HELPER_UNIT) in {"inactive", "failed"}:
            return found
        time.sleep(0.25)
    raise BridgeDrillError(code)


def finished(value: dict) -> Callable[[dict], bool]:
    return lambda found: found.get("request_id") == value["request_id"] and found.get("state") in TERMINAL


def run(value: dict, *, confirm: bool) -> dict:
    """A request through the watch; with `confirm`, the drill echoes root's nonce once the helper waits for it."""
    if not confirm:
        return answer(lambda: write(value), finished(value), "BRIDGE_DRILL_NO_ANSWER")
    fresh()
    STATUS.unlink(missing_ok=True)
    write(value)
    deadline = time.monotonic() + TIMEOUT
    while time.monotonic() < deadline:
        found = status() or {}
        if found.get("request_id") == value["request_id"] and found.get("state") in TERMINAL:
            raise BridgeDrillError("BRIDGE_DRILL_ENDED_BEFORE_CONFIRMATION")
        if (found.get("request_id"), found.get("state"), found.get("phase")) == (
            value["request_id"],
            "pending",
            "confirming",
        ):
            require(found.get("nonce") == value["nonce"], "BRIDGE_DRILL_NONCE_NOT_ECHOED")
            value["confirm"] = found["root_nonce"]
            # The helper runs: this write's path event changes nothing, the helper reads it in its wait.
            write(value)
            return answer(lambda: None, finished(value), "BRIDGE_DRILL_CONFIRMED_NO_ANSWER", clear=False)
        time.sleep(0.25)
    raise BridgeDrillError("BRIDGE_DRILL_NEVER_CONFIRMING")


def expect(found: dict, state: str, code: str, failure: str, *, active: str | None = None) -> None:
    require((found.get("state"), found.get("code")) == (state, code), failure)
    if active is not None:
        require(found.get("active_slot") == active, failure + "_SLOT")
        require((BASE / "active-slot").read_text() == active + "\n", failure + "_MARKER")
        require(is_active(f"cloudflared-platform@{active}.service") == "active", failure + "_UNIT")
        other = "b" if active == "a" else "a"
        require(is_active(f"cloudflared-platform@{other}.service") != "active", failure + "_OTHER_UNIT")
        compat = file_sha256(BASE / "cloudflared")
        require(compat == file_sha256(BASE / "slots" / active / "cloudflared"), failure + "_COMPAT")


def history() -> list[dict]:
    return json.loads((CONTROL / "state/committed.json").read_bytes())["committed"]


def bridged_host(pinned: dict) -> dict:
    """The converged host is the bridge's: marker, history naming the pin, the directories' owners and modes."""
    require((CONTROL / "status/protocol").read_bytes() == (PROTOCOL + "\n").encode(), "BRIDGE_DRILL_NO_MARKER")
    build = {"sha256": pinned["linux_amd64_sha256"], "version": pinned["version"]}
    require(history() == [build], "BRIDGE_DRILL_HISTORY_NOT_THE_PIN")
    owners = {}
    for name, expected in (("request", (DAEMON_UID, DAEMON_UID, 0o700)), ("status", (0, DAEMON_UID, 0o750))):
        details = (CONTROL / name).stat()
        owners[name] = (details.st_uid, details.st_gid, details.st_mode & 0o7777)
        require(owners[name] == expected, "BRIDGE_DRILL_DIRECTORY_OWNER_" + name.upper())
    details = (CONTROL / "state").stat()
    require((details.st_uid, details.st_mode & 0o7777) == (0, 0o700), "BRIDGE_DRILL_STATE_NOT_ROOT_S")
    require(not (BASE / "upgrade-connector.py").exists(), "BRIDGE_DRILL_RETIRED_HELPER_LEFT")
    return build


def unsafe_requests(valid: dict) -> list[str]:
    """Request files the helper must refuse unread, each through the watch (status.json removed first)."""
    cases: list[tuple[str, Callable[[], None], str]] = [
        ("root_owned", lambda: write(valid, owner=0), "REQUEST_UNSAFE"),
        ("symlink", lambda: REQUEST.symlink_to(CONTROL / "status/protocol"), "REQUEST_UNSAFE"),
        ("fifo", lambda: os.mkfifo(REQUEST, 0o600), "REQUEST_UNSAFE"),
        ("hard_link", lambda: hard_link(valid), "REQUEST_UNSAFE"),
        ("oversized", lambda: write(b" " * 2048), "REQUEST_TOO_LARGE"),
    ]
    refused = []
    for name, create, code in cases:
        answer(REQUEST.unlink, refused_with("REQUEST_MISSING"), "BRIDGE_DRILL_NO_MISSING_ANSWER")
        before = file_sha256(BASE / "active-slot")
        found = answer(create, refused_with(code), "BRIDGE_DRILL_UNSAFE_" + name.upper())
        require(found.get("state") == "refused", "BRIDGE_DRILL_UNSAFE_NOT_REFUSED_" + name.upper())
        require(file_sha256(BASE / "active-slot") == before, "BRIDGE_DRILL_UNSAFE_CHANGED_" + name.upper())
        refused.append(name)
    # Answered too: the helper is idle before the next case.
    answer(REQUEST.unlink, refused_with("REQUEST_MISSING"), "BRIDGE_DRILL_NO_MISSING_ANSWER")
    (CONTROL / "request/.hard-link").unlink(missing_ok=True)
    return refused


def start_limit_burst() -> int:
    match = re.search(r"^StartLimitBurst=(\d+)$", (SYSTEMD / HELPER_UNIT).read_text(), re.MULTILINE)
    if match is None:
        raise BridgeDrillError("BRIDGE_DRILL_NO_START_LIMIT")
    return int(match.group(1))


def start_limit() -> dict:
    """7. StartLimitBurst starts answer; the next is refused, its result start-limit-hit, the watch `failed` and no
    answer written. reset-failed and a start of the watch bring the helper back."""
    burst = start_limit_burst()
    invalid = refused_with("REQUEST_INVALID")
    fresh()
    for _ in range(burst):
        answer(lambda: write(INVALID), invalid, "BRIDGE_DRILL_START_LIMIT_EARLY", reset=False)
    STATUS.unlink(missing_ok=True)
    write(INVALID)
    deadline = time.monotonic() + TIMEOUT
    while is_active(WATCH) != "failed":
        require(time.monotonic() < deadline, "BRIDGE_DRILL_START_LIMIT_NOT_HIT")
        time.sleep(0.25)
    require(unit_result(HELPER_UNIT) == "start-limit-hit", "BRIDGE_DRILL_START_LIMIT_OTHER_RESULT")
    require(status() is None, "BRIDGE_DRILL_START_LIMIT_ANSWERED")
    subprocess.run(["systemctl", "reset-failed", HELPER_UNIT, WATCH], check=True, timeout=30)
    subprocess.run(["systemctl", "start", WATCH], check=True, timeout=30)
    answer(lambda: write(INVALID), invalid, "BRIDGE_DRILL_START_LIMIT_NOT_RECOVERED")
    return {"burst": burst, "next": "start-limit-hit", "recovered": "reset-failed"}


@contextmanager
def lock_held() -> Iterator[None]:
    """The shared host lock held as a converge, the install or recovery holds it: an exclusive flock on a read-only,
    close-on-exec descriptor of the root file the install made, in this process for as long as the case needs."""
    descriptor = os.open(HOST_LOCK, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield
    finally:
        os.close(descriptor)


@contextmanager
def converging() -> Iterator[None]:
    """Converge's working directory, as a run in progress (or one cut off that awaits --rollback) leaves it."""
    require(not CONVERGE_STATE.exists(), "BRIDGE_DRILL_CONVERGE_STATE_LEFT")
    CONVERGE_STATE.mkdir(mode=0o700)
    try:
        yield
    finally:
        CONVERGE_STATE.rmdir()


def helper_files() -> dict[str, str | None]:
    """What a busy helper leaves as it was: root's history and run state, the active-slot marker and both slots."""
    paths = (
        CONTROL / "state/committed.json",
        CONTROL / "state/run.json",
        BASE / "active-slot",
        BASE / "slots/a/cloudflared",
        BASE / "slots/b/cloudflared",
    )
    return {str(path): file_sha256(path) for path in paths}


def host_busy(value: dict) -> dict:
    """7. While another party holds the host lock, or converge's working directory is there, the request is answered
    HOST_BUSY (refused, no request named, the helper's unit ending in success: a quiet refusal, never a failed unit)
    and the helper's own files stay as they were; written again once the host is free (as the daemon's nudge writes
    it), it gets its own answer, which this returns."""
    before = helper_files()
    holders: tuple[tuple[str, Callable[[], AbstractContextManager[None]]], ...] = (
        ("LOCK", lock_held),
        ("CONVERGE", converging),
    )
    for name, hold in holders:
        with hold():
            found = answer(lambda: write(value), refused_with(BUSY), "BRIDGE_DRILL_NOT_BUSY_" + name)
        require((found.get("state"), found.get("request_id")) == ("refused", ""), "BRIDGE_DRILL_BUSY_ANSWER_" + name)
        require(unit_result(HELPER_UNIT) == "success", "BRIDGE_DRILL_BUSY_UNIT_FAILED_" + name)
        require(helper_files() == before, "BRIDGE_DRILL_BUSY_CHANGED_" + name)
    return answer(lambda: write(value), finished(value), "BRIDGE_DRILL_FREE_NOT_ANSWERED")


def converge_refused(bundle: Path, code: str, failure: str) -> str:
    """The bundle's converge refused with `code`, and every path and unit state it may change as before."""
    before = pre_ab_host.fingerprint(pre_ab_host.watched(), pre_ab_host.unit_state)
    result, _ = pre_ab_host.converge(bundle)
    refused = {"event": "vps_host_converge", "status": "refused", "error_code": code}
    require(result == refused, failure + "_NOT_REFUSED")
    after = pre_ab_host.fingerprint(pre_ab_host.watched(), pre_ab_host.unit_state)
    require(after == before, failure + "_CHANGED_THE_HOST")
    return code


def converge_busy(bundle: Path) -> str:
    """8. While the drill holds the host lock (as the helper, the install or recovery would), the bundle's converge on
    this host takes the very lock and is refused before any change."""
    with lock_held():
        return converge_refused(bundle, CONVERGE_BUSY, "BRIDGE_DRILL_CONVERGE_BUSY")


def older_pin_refused(bundle: Path) -> str:
    """8. Root's history now names builds above the bundle's pin: the bundle's converge refuses before any change, as
    the helper refuses a downgrade."""
    return converge_refused(bundle, OLDER_PIN, "BRIDGE_DRILL_CONVERGE")


def refused_with(code: str) -> Callable[[dict], bool]:
    return lambda found: found.get("code") == code


def hard_link(valid: dict) -> None:
    second = CONTROL / "request/.hard-link"
    second.unlink(missing_ok=True)
    second.write_bytes(encode(valid))
    os.chown(second, DAEMON_UID, DAEMON_UID)
    os.link(second, REQUEST)


def drill(bundle: Path, slot_a_drop_in: Path) -> dict:
    """The cases above, in order; slot `a` first runs the install's placeholder (`slot_a_drop_in`), which goes once
    slot `b` runs a mock, so that slot `a` then runs the builds the helper puts there."""
    pinned = json.loads((bundle / "versions.json").read_text())["cloudflared"]
    first = bridged_host(pinned)
    good, unconfirmed, bad, newer = later_versions(pinned["version"], 4)
    builds = {
        good: mock(good, ready=200),
        unconfirmed: mock(unconfirmed, ready=200),
        bad: mock(bad, ready=503),
        newer: mock(newer, ready=200),
    }
    with origin(builds) as port:
        DROP_IN.parent.mkdir(parents=True, exist_ok=True)
        DROP_IN.write_text(
            "# Clean-host drill only: mock builds from a local origin, and short waits.\n[Service]\n"
            f"Environment=CONNECTOR_UPGRADE_SOURCE_ORIGIN=http://127.0.0.1:{port}\n"
            "Environment=CONNECTOR_UPGRADE_READY_TIMEOUT=8\n"
            "Environment=CONNECTOR_UPGRADE_POLL_INTERVAL=0.5\n"
            "Environment=CONNECTOR_UPGRADE_CONFIRM_TIMEOUT=5\n"
        )
        subprocess.run(["systemctl", "daemon-reload"], check=True, timeout=30)
        require(is_active(WATCH) == "active", "BRIDGE_DRILL_WATCH_NOT_RUNNING")
        return cases(bundle, builds, first, slot_a_drop_in)


def cases(bundle: Path, builds: dict[str, bytes], first: dict, slot_a_drop_in: Path) -> dict:
    good, unconfirmed, bad, newer = builds
    shas = {version: sha256(data) for version, data in builds.items()}
    # 2. Confirmed: a -> b.
    switched = request(good, shas[good])
    expect(run(switched, confirm=True), "committed", "SWITCHED", "BRIDGE_DRILL_GOOD_NOT_SWITCHED", active="b")
    require(not (BASE / "slots/b/cloudflared.previous").exists(), "BRIDGE_DRILL_PREVIOUS_LEFT_AFTER_COMMIT")
    require(history() == [first, {"sha256": shas[good], "version": good}], "BRIDGE_DRILL_HISTORY_NOT_EXTENDED")
    slot_a_drop_in.unlink(missing_ok=True)
    subprocess.run(["systemctl", "daemon-reload"], check=True, timeout=30)
    slot_a = file_sha256(BASE / "slots/a/cloudflared")
    # 3. Never confirmed: back to b, slot a's earlier binary back, no attempt counted.
    found = run(request(unconfirmed, shas[unconfirmed]), confirm=False)
    expect(found, "rolled_back", "UNCONFIRMED", "BRIDGE_DRILL_UNCONFIRMED_NOT_ROLLED_BACK", active="b")
    require(found.get("attempts") == 0, "BRIDGE_DRILL_UNCONFIRMED_COUNTED")
    require(file_sha256(BASE / "slots/a/cloudflared") == slot_a, "BRIDGE_DRILL_PREVIOUS_BINARY_LOST")
    # 4. The health gate's rollbacks, counted, then refused; a newer build has its own attempts.
    for attempt in (1, 2, 3):
        found = run(request(bad, shas[bad]), confirm=False)
        require(str(found.get("code", "")).startswith("HEALTH_"), "BRIDGE_DRILL_BAD_NOT_ROLLED_BACK")
        expect(found, "rolled_back", found["code"], "BRIDGE_DRILL_BAD_ROLLBACK", active="b")
        require(found.get("attempts") == attempt, "BRIDGE_DRILL_ATTEMPT_NOT_COUNTED")
        require(file_sha256(BASE / "slots/a/cloudflared") == slot_a, "BRIDGE_DRILL_PREVIOUS_BINARY_LOST_ON_HEALTH")
    expect(run(request(bad, shas[bad]), confirm=False), "refused", "ATTEMPTS_EXHAUSTED", "BRIDGE_DRILL_NO_BUDGET")
    latest = request(newer, shas[newer])
    committed = run(latest, confirm=True)
    expect(committed, "committed", "SWITCHED", "BRIDGE_DRILL_NEWER_NOT_SWITCHED", active="a")
    require(file_sha256(BASE / "slots/b/cloudflared") == shas[good], "BRIDGE_DRILL_GOOD_BINARY_LOST")
    # 5. Refusals and repeats change nothing.
    before = {path: file_sha256(BASE / path) for path in ("active-slot", "cloudflared", "slots/a/cloudflared")}
    expect(run(request(good, shas[good]), confirm=False), "refused", "DOWNGRADE", "BRIDGE_DRILL_NO_DOWNGRADE_REFUSAL")
    conflict = request(newer, shas[good])
    expect(run(conflict, confirm=False), "refused", "SHA_CONFLICT", "BRIDGE_DRILL_NO_SHA_CONFLICT")
    expect(run(latest, confirm=False), "committed", "SWITCHED", "BRIDGE_DRILL_REPLAY_CHANGED", active="a")
    require(status() == committed, "BRIDGE_DRILL_REPLAY_NOT_THE_SAME")
    expect(run(request(newer, shas[newer]), confirm=False), "committed", "ALREADY_ACTIVE", "BRIDGE_DRILL_NOT_ACTIVE")
    require(before == {path: file_sha256(BASE / path) for path in before}, "BRIDGE_DRILL_REFUSAL_CHANGED_THE_HOST")
    # 6. Unsafe request files.
    refused = unsafe_requests(request(newer, shas[newer]))
    # 7. A busy host: answered HOST_BUSY, nothing read; free again, the request for the running build is answered.
    free = host_busy(request(newer, shas[newer]))
    expect(free, "committed", "ALREADY_ACTIVE", "BRIDGE_DRILL_FREE_NOT_ACTIVE", active="a")
    return {
        "switched": "b",
        "unconfirmed": "rolled_back",
        "health": "rolled_back_3_then_refused",
        "newer": "a",
        "refused": ["DOWNGRADE", "SHA_CONFLICT", *refused],
        "host_busy": {"lock": BUSY, "converge_state": BUSY, "free": "ALREADY_ACTIVE"},
        # 8. The converge is refused while the drill holds the host lock, then for its pin below the committed history.
        "converge_busy": converge_busy(bundle),
        "converge_older_pin": older_pin_refused(bundle),
        "history": len(history()),
        # 9. The start limit, last: the cases above each began from a fresh count.
        "start_limit": start_limit(),
    }
