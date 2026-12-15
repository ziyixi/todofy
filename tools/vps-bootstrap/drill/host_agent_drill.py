"""The clean-host drill's host agent case (README.md): root's host agent (tools/vps-bootstrap/host-agent,
contracts/host-converge-v1) on a real systemd host, answering requests the drill writes as the release daemon would,
each signed by this job's own GitHub OIDC token for the drill's trust policy (agent_inputs.py, the workflow's token
step).

The host converge before this case (pre_ab_host.py) ran the bundle's converge, which installs the agent's files and
enables nothing. In order:

1. the agent, its trust policy (the drill's), its three units, `installed.json` and the host-converge directories are
   the bundle's, with their owners and modes, and no unit is enabled, nothing is armed;
2. a root-only drop-in shortens the agent's echo wait (HOST_AGENT_ECHO_TIMEOUT) and its unit's run time, and the
   installed agent arms the host from the drill's image (`host-agent arm`, a first arm over systemd's private socket):
   `arm.json`, the protocol marker, and the `.path` watch enabled and running;
3. forward: the bundle one sequence later (its recover unit one comment line longer) is answered CONVERGED after the
   drill echoed root's nonce twice, before the change (`echoing`) and after it (`confirming`, converge's
   `--echo-fd`); the converge, run by the agent under its unit's sandbox, installed the new unit and recorded the new
   point in `installed.json` and its marker;
4. replay: the same request again gets the same answer, byte for byte, and nothing runs;
5. below the floor: the bundle at the arm's sequence is refused (BUNDLE_ROLLBACK, `below_floor`);
6. busy: while the drill holds the shared host lock, a request is answered HOST_BUSY (naming no request);
7. free again, the same intent under a new request ID is ALREADY_CONVERGED after one echo.

Each request file is written by the daemon's user (uid 10001) into the request directory: a temporary file, then one
rename, as the daemon writes it, so the directory's owner and mode are checked too. Cases 4 to 7 leave every file the
converge installs or records as it was.
"""

import hashlib
import json
import stat
import subprocess
import sys
import time
import uuid
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path

# The bundle tar and intent rendering CI shares (tools/vps-bootstrap/host-bundle): clean_host.py runs this module with
# the host's Python from the checkout, outside Bazel.
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "host-bundle"))

import bundle_tar
import connector_bridge
import pre_ab_host

PROTOCOL = "host-converge-v1"
SYSTEMD = Path("/etc/systemd/system")
WANTS = SYSTEMD / "multi-user.target.wants"
BASE = Path("/usr/local/libexec/personal-cloud")
AGENT = BASE / "host-agent"
POLICY = BASE / "host-agent-policy.json"
CONTROL = Path("/var/lib/personal-cloud/host-converge")
REQUEST = CONTROL / "request"
STATUS = CONTROL / "status/status.json"
MARKER = CONTROL / "status/protocol"
ARM_REPORT = CONTROL / "status/arm.json"
INSTALLED = CONTROL / "state/installed.json"
ARMED = CONTROL / "state/armed.json"
CONVERGE_MARKER = Path("/etc/rancher/k3s/personal-cloud-converge.json")
PATH_UNIT = "host-converge.path"
SERVICE = "host-converge.service"
RECOVER = "host-converge-recover.service"
UNITS = (PATH_UNIT, SERVICE, RECOVER)
# installed.json's names for the agent's files.
INSTALLED_NAMES = {
    "agent": AGENT,
    "policy": POLICY,
    "path_unit": SYSTEMD / PATH_UNIT,
    "service_unit": SYSTEMD / SERVICE,
    "recover_unit": SYSTEMD / RECOVER,
}
SYSTEMD_SOCKET = "/run/systemd/private"
# The release daemon's user and group (platform/k3s/newsletter/platform-runtime.yaml).
DAEMON = 10001
# The host-converge directories (contract "Files"): path, owner, group, mode.
LAYOUT = (
    (CONTROL, 0, 0, 0o755),
    (CONTROL / "request", DAEMON, DAEMON, 0o700),
    (CONTROL / "state", 0, 0, 0o700),
    (CONTROL / "status", 0, DAEMON, 0o750),
)
DROP_IN = SYSTEMD / (SERVICE + ".d") / "clean-host-drill.conf"
DROP_IN_TEXT = """# Clean-host drill only: a 30 s echo wait read every 0.2 s, and a run that ends within 15 minutes, so
# a case that goes wrong fails within the drill's 90 minutes (contracts/host-converge-v1 "Units", tunables).
[Service]
Environment=HOST_AGENT_ECHO_TIMEOUT=30
Environment=HOST_AGENT_POLL_INTERVAL=0.2
TimeoutStartSec=900
"""
TERMINAL = frozenset({"converged", "already_converged", "rolled_back", "refused", "failed"})
ECHOED = ("echoing", "confirming")
CASE_TIMEOUT = 20 * 60
POLL = 0.2
TOKEN_CHARACTERS = frozenset("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.")
# One file into the request directory as the daemon writes it: a new temporary file of its own (0600), synced, then
# renamed into place.
WRITER = """import os, sys
directory, name = sys.argv[1], sys.argv[2]
temporary = os.path.join(directory, "." + name + ".drill")
try:
    os.unlink(temporary)
except FileNotFoundError:
    pass
flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC
with os.fdopen(os.open(temporary, flags, 0o600), "wb") as out:
    for chunk in iter(lambda: sys.stdin.buffer.read(1 << 20), b""):
        out.write(chunk)
    out.flush()
    os.fsync(out.fileno())
os.replace(temporary, os.path.join(directory, name))
"""


class HostAgentDrillError(Exception):
    """A fixed code."""


def require(condition: object, code: str) -> None:
    if not condition:
        raise HostAgentDrillError(code)


@dataclass(frozen=True)
class Signed:
    """One intent the workflow signed: its bundle tar, its exact bytes, its sequence and the token for its audience."""

    tar: Path
    intent: bytes
    sequence: int
    token: str = field(repr=False)


@dataclass(frozen=True)
class Answer:
    """The agent's final status for one request, its exact bytes and the states whose nonce the drill echoed."""

    status: dict
    raw: bytes
    echoed: list[str]


def signed(inputs: Path, name: str) -> Signed:
    """agent_inputs.py's `<name>` files and the workflow's token for them."""
    intent = (inputs / (name + ".intent")).read_bytes()
    require((inputs / (name + ".audience")).read_text() == bundle_tar.audience(intent), "HOST_AGENT_DRILL_AUDIENCE")
    token = (inputs / (name + ".token")).read_text().strip()
    require(token.count(".") == 2 and set(token) <= TOKEN_CHARACTERS, "HOST_AGENT_DRILL_TOKEN_MISSING")
    sequence = json.loads(intent)["sequence"]
    return Signed(tar=inputs / (name + ".tar"), intent=intent, sequence=sequence, token=token)


def request(value: Signed, request_id: str) -> bytes:
    """request.json as the daemon writes it (contract "Requests")."""
    fields = {"intent": value.intent.decode(), "protocol": PROTOCOL, "request_id": request_id, "token": value.token}
    return (json.dumps(fields, sort_keys=True, separators=(",", ":")) + "\n").encode()


def as_daemon(name: str, data: bytes) -> None:
    """`name` in the request directory, written by the daemon's user with no other group."""
    result = subprocess.run(
        ["/usr/bin/python3", "-I", "-c", WRITER, str(REQUEST), name],
        input=data,
        capture_output=True,
        timeout=300,
        check=False,
        cwd="/",
        user=DAEMON,
        group=DAEMON,
        extra_groups=[],
        umask=0o077,
    )
    require(result.returncode == 0, "HOST_AGENT_DRILL_DAEMON_WRITE_FAILED")


def echo(request_id: str, nonce: str) -> None:
    value = {"nonce": nonce, "protocol": PROTOCOL, "request_id": request_id}
    as_daemon("echo.json", (json.dumps(value, sort_keys=True, separators=(",", ":")) + "\n").encode())


def status() -> tuple[dict, bytes] | None:
    try:
        raw = STATUS.read_bytes()
        value = json.loads(raw)
    except (OSError, ValueError):
        return None
    return (value, raw) if isinstance(value, dict) else None


def idle() -> bool:
    """The agent's unit is not running (a refusal's exit status leaves it `failed`, which the next trigger clears) and
    its watch waits again: a request renamed into place while the agent runs starts nothing."""
    service = pre_ab_host.systemctl("is-active", SERVICE, check=False)
    watch = pre_ab_host.systemctl("show", "--property=SubState", "--value", PATH_UNIT, check=False)
    return service in {"inactive", "failed"} and watch == "waiting"


def answer(case: str, trigger: Callable[[], None], done: Callable[[dict], bool], request_id: str) -> Answer:
    """The agent's answer once `done` holds for its status and its unit ended, after `trigger` wrote a request (the
    status file removed first). While it runs, each new `root_nonce` it publishes for `request_id` is echoed, as the
    daemon echoes it after an authenticated request reached it."""
    STATUS.unlink(missing_ok=True)
    trigger()
    echoed: list[str] = []
    nonces: set[str] = set()
    deadline = time.monotonic() + CASE_TIMEOUT
    while time.monotonic() < deadline:
        found = status()
        value, raw = found if found is not None else ({}, b"")
        nonce = value.get("root_nonce")
        if value.get("request_id") == request_id and value.get("state") in ECHOED and nonce not in nonces:
            nonces.add(str(nonce))
            echoed.append(str(value["state"]))
            echo(request_id, str(nonce))
        elif found is not None and done(value) and idle():
            return Answer(value, raw, echoed)
        time.sleep(POLL)
    raise HostAgentDrillError("HOST_AGENT_DRILL_NO_ANSWER_" + case.upper())


def finished(request_id: str) -> Callable[[dict], bool]:
    return lambda value: value.get("request_id") == request_id and value.get("state") in TERMINAL


def digest(path: Path) -> str | None:
    return hashlib.sha256(path.read_bytes()).hexdigest() if path.is_file() else None


def host_files() -> dict[str, str | None]:
    """What the converge installs or records, and the arm's record: a case that runs nothing leaves them alone."""
    paths = (*INSTALLED_NAMES.values(), INSTALLED, ARMED, CONVERGE_MARKER)
    return {str(path): digest(path) for path in paths}


def owned(path: Path, uid: int, gid: int, mode: int, kind: Callable[[int], bool]) -> bool:
    attributes = path.lstat()
    found = (attributes.st_uid, attributes.st_gid, stat.S_IMODE(attributes.st_mode))
    return kind(attributes.st_mode) and found == (uid, gid, mode)


def point(path: Path) -> tuple[int, int]:
    value = json.loads(path.read_bytes())
    return value["epoch"], value["sequence"]


def installed_by_converge(image: Path) -> tuple[int, int]:
    """1. The agent's files as the converge installed them from the image's bundle, nothing enabled or armed; answers
    the image's (epoch, sequence)."""
    sources = {
        AGENT: image / "installer/host-agent",
        POLICY: image / "trust-policy.json",
        **{SYSTEMD / unit: image / "units" / unit for unit in UNITS},
    }
    for path, source in sources.items():
        require(owned(path, 0, 0, 0o755 if path == AGENT else 0o644, stat.S_ISREG), "HOST_AGENT_DRILL_FILE_MODE")
        require(path.read_bytes() == source.read_bytes(), "HOST_AGENT_DRILL_NOT_THE_BUNDLE_S")
    for path, uid, gid, mode in LAYOUT:
        require(owned(path, uid, gid, mode, stat.S_ISDIR), "HOST_AGENT_DRILL_LAYOUT")
    require(owned(INSTALLED, 0, 0, 0o600, stat.S_ISREG), "HOST_AGENT_DRILL_INSTALLED_MODE")
    image_point = point(image / "sequence.json")
    installed = json.loads(INSTALLED.read_bytes())
    require(point(INSTALLED) == image_point, "HOST_AGENT_DRILL_INSTALLED_POINT")
    files = {name: digest(path) for name, path in INSTALLED_NAMES.items()}
    require(installed.get("files") == files, "HOST_AGENT_DRILL_INSTALLED_FILES")
    # Converge installs files only: the arm alone enables the units, and nothing armed the host yet.
    require(not MARKER.exists() and not ARMED.exists(), "HOST_AGENT_DRILL_ARMED_BEFORE_THE_ARM")
    for unit in (PATH_UNIT, RECOVER):
        require(not (WANTS / unit).is_symlink(), "HOST_AGENT_DRILL_ENABLED_BY_CONVERGE")
    require(pre_ab_host.unit_state(PATH_UNIT) == "disabled/inactive", "HOST_AGENT_DRILL_ENABLED_BY_CONVERGE")
    return image_point


def arm(image: Path, image_point: tuple[int, int]) -> str:
    """2. The drop-in, then a first arm by the installed agent from the image; answers the arm's mode."""
    DROP_IN.parent.mkdir(mode=0o755, exist_ok=True)
    DROP_IN.write_text(DROP_IN_TEXT)
    DROP_IN.chmod(0o644)
    pre_ab_host.systemctl("daemon-reload")
    argv = [str(AGENT), "arm", "--bundle", str(image.resolve()), "--host-root", "/", "--systemd", SYSTEMD_SOCKET]
    result = subprocess.run(argv, capture_output=True, text=True, timeout=300, check=False)
    # One line of codes and numbers, never file content.
    print(result.stdout.rstrip(), flush=True)
    lines = [json.loads(line) for line in result.stdout.splitlines() if line.startswith("{")]
    line = lines[-1] if lines else {}
    outcome = (result.returncode, line.get("code"), line.get("mode"), line.get("sequence"))
    require(outcome == (0, "ARMED", "first", image_point[1]), "HOST_AGENT_DRILL_NOT_ARMED")
    require(MARKER.read_bytes() == (PROTOCOL + "\n").encode(), "HOST_AGENT_DRILL_NO_MARKER")
    report = json.loads(ARM_REPORT.read_bytes())
    floor = (report.get("floor_epoch"), report.get("floor_sequence"))
    require(report.get("mode") == "first" and floor == image_point, "HOST_AGENT_DRILL_ARM_REPORT")
    require(pre_ab_host.unit_state(PATH_UNIT) == "enabled/active", "HOST_AGENT_DRILL_WATCH_NOT_RUNNING")
    require(pre_ab_host.systemctl("is-enabled", RECOVER, check=False) == "enabled", "HOST_AGENT_DRILL_RECOVER_UNIT")
    return "first"


def send(case: str, value: Signed, *, bundle: bool = True, request_id: str | None = None) -> tuple[Answer, str]:
    """One request for `value` (its bundle written first unless `bundle` is off), under a new request ID unless one is
    given; answers the agent's answer and the ID."""
    request_id = request_id or str(uuid.uuid4())

    def trigger() -> None:
        if bundle:
            as_daemon("bundle.tar", value.tar.read_bytes())
        as_daemon("request.json", request(value, request_id))

    return answer(case, trigger, finished(request_id), request_id), request_id


def expect(found: Answer, code: str, state: str, echoed: list[str], failure: str) -> None:
    require((found.status.get("code"), found.status.get("state")) == (code, state), failure)
    require(found.echoed == echoed, failure + "_ECHOES")


def forward_case(forward: Signed) -> tuple[Answer, str]:
    """3. A changed unit one sequence later: CONVERGED once both echoes came, and the host on the new point."""
    found, request_id = send("forward", forward)
    expect(found, "CONVERGED", "converged", list(ECHOED), "HOST_AGENT_DRILL_NOT_CONVERGED")
    require(found.status.get("sequence") == forward.sequence, "HOST_AGENT_DRILL_CONVERGED_SEQUENCE")
    unit = bundle_tar.member(forward.tar, "bundle/units/" + RECOVER)
    require((SYSTEMD / RECOVER).read_bytes() == unit, "HOST_AGENT_DRILL_UNIT_NOT_INSTALLED")
    require(point(INSTALLED)[1] == forward.sequence, "HOST_AGENT_DRILL_INSTALLED_NOT_RECORDED")
    require(point(CONVERGE_MARKER)[1] == forward.sequence, "HOST_AGENT_DRILL_MARKER_NOT_RECORDED")
    require(pre_ab_host.unit_state(PATH_UNIT) == "enabled/active", "HOST_AGENT_DRILL_WATCH_STOPPED")
    return found, request_id


def unchanged(case: str, run: Callable[[], Answer]) -> Answer:
    """`run`'s answer, once it left every file the converge installs or records as it was."""
    before = host_files()
    found = run()
    require(host_files() == before, "HOST_AGENT_DRILL_CHANGED_" + case.upper())
    return found


def cases(forward: Signed, below: Signed) -> dict:
    """3 to 7."""
    converged, request_id = forward_case(forward)
    replayed = unchanged("replay", lambda: send("replay", forward, bundle=False, request_id=request_id)[0])
    require(replayed.raw == converged.raw and not replayed.echoed, "HOST_AGENT_DRILL_REPLAY_NOT_THE_SAME")
    refused = unchanged("below_floor", lambda: send("below_floor", below)[0])
    expect(refused, "BUNDLE_ROLLBACK", "refused", [], "HOST_AGENT_DRILL_BELOW_FLOOR_NOT_REFUSED")
    require(refused.status.get("detail") == "below_floor", "HOST_AGENT_DRILL_BELOW_FLOOR_DETAIL")

    def busy() -> Answer:
        request_id = str(uuid.uuid4())

        def trigger() -> None:
            as_daemon("bundle.tar", forward.tar.read_bytes())
            as_daemon("request.json", request(forward, request_id))

        with connector_bridge.lock_held():
            return answer("busy", trigger, lambda value: value.get("code") == "HOST_BUSY", request_id)

    held = unchanged("busy", busy)
    require((held.status.get("state"), held.status.get("request_id")) == ("refused", ""), "HOST_AGENT_DRILL_BUSY")
    free = unchanged("free", lambda: send("free", forward)[0])
    expect(free, "ALREADY_CONVERGED", "already_converged", ["echoing"], "HOST_AGENT_DRILL_FREE_NOT_CURRENT")
    return {
        "converged": forward.sequence,
        "echoed": converged.echoed,
        "replay": "same_answer",
        "below_floor": refused.status["code"],
        "busy": held.status["code"],
        "free": free.status["code"],
    }


def drill(inputs: Path) -> dict:
    """The case above, from agent_inputs.py's directory with the workflow's tokens beside it."""
    image = inputs / "bundle"
    image_point = installed_by_converge(image)
    forward, below = signed(inputs, "forward"), signed(inputs, "below")
    require((below.sequence, forward.sequence) == (image_point[1], image_point[1] + 1), "HOST_AGENT_DRILL_SEQUENCES")
    mode = arm(image, image_point)
    return {"installed": image_point[1], "armed": mode, **cases(forward, below)}
