"""The release daemon's side of the host converge on a real node (contracts/host-converge-v1, the daemon's
platform/src/personal_cloud/deployment/host_converge.py), in every order its directories can come about.

- `unarmed`, right after the install and before any converge: the daemon's pod started on a host with no host-converge
  directories, so kubelet created the one directory its hostPath names, the parent, root's 0755 and empty, which is
  the layout's own parent (the converge after it must take it, pre_ab_host.py, then put its children in it). The
  daemon answers the authenticated host view `armed: false` with nothing else, keeps it out of the default view, and
  refuses a start UNARMED; the parent stays empty.
- `armed`, after root's agent armed the host (host_agent_drill.py): the daemon reads root's marker and status through
  its read-only mount of the parent, though the children came after its pod started (`armed: true`, the agent's
  status). A start is refused by the releases (no release of the stored intent's images runs here) and writes nothing
  in the request directory. Then the daemon's pod restarts on the converged layout, which must stay exactly as it was
  (kubelet changes nothing that is there), and its new process answers `armed: true` again.

The drill reaches the daemon as the release clients do, on its loopback host port with the release credential; it never
sends a request root would act on, and the intent it stores is synthetic (its token is no token anyone signed).
Standard library only."""

import json
import stat
import time
import urllib.error
import urllib.request
import uuid
from collections.abc import Callable
from pathlib import Path
from subprocess import CompletedProcess

ORIGIN = "http://127.0.0.1:18765"
CONTROL = Path("/var/lib/personal-cloud/host-converge")
DAEMON = 10001
# The host-converge directories once a converge laid them: path, owner, group, mode (contract "Files").
LAYOUT = (
    (CONTROL, 0, 0, 0o755),
    (CONTROL / "request", DAEMON, DAEMON, 0o700),
    (CONTROL / "state", 0, 0, 0o700),
    (CONTROL / "status", 0, DAEMON, 0o750),
)
# A canonical intent nothing was built for, and digests no image has: the releases always refuse it.
INTENT = json.dumps(
    {
        "bundle_bytes": 1,
        "bundle_sha256": "0" * 64,
        "epoch": 1,
        "repository_id": "1",
        "schema_version": 1,
        "sequence": 1,
        "source_sha": "0" * 40,
    },
    sort_keys=True,
    separators=(",", ":"),
)
NO_IMAGE = "sha256:" + "0" * 64
TOKEN = "clean-host-drill.synthetic.token"
RELEASE_REFUSALS = frozenset({"RELEASE_ACTIVE", "INTENT_NOT_CURRENT"})
LIMIT = 64 * 1024
RESTART_TIMEOUT = 300
POLL = 2.0


class DaemonHostDrillError(Exception):
    """A fixed code."""


def require(condition: object, code: str) -> None:
    if not condition:
        raise DaemonHostDrillError(code)


def call(method: str, path: str, token: str | None, body: dict | None = None) -> tuple[int, dict]:
    """One request to the daemon: its status and JSON answer (an error's too)."""
    headers = {"Accept": "application/json"}
    data = None
    if token is not None:
        headers["Authorization"] = "Bearer " + token
    if body is not None:
        data = json.dumps(body).encode()
        headers["Content-Type"] = "application/json"
    request = urllib.request.Request(ORIGIN + path, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            return response.status, json.loads(response.read(LIMIT))
    except urllib.error.HTTPError as error:
        with error:
            return error.code, json.loads(error.read(LIMIT))


def host_view(token: str) -> dict:
    status, value = call("GET", "/api/v1/nodeStatus?view=host", token)
    require(status == 200 and isinstance(value.get("host"), dict), "DAEMON_HOST_DRILL_NO_HOST_VIEW")
    return value["host"]


def start(token: str, etag: str) -> dict:
    body = {"intent_etag": etag, "request_id": str(uuid.uuid4())}
    status, value = call("POST", "/api/v1/hostConverge:start", token, body)
    # A refused start sends nothing to root, so the daemon made no request ID for it.
    refused = status == 200 and value.get("phase") == "refused" and "agent_request_id" not in value
    require(refused, "DAEMON_HOST_DRILL_START_NOT_REFUSED")
    return value


def layout() -> dict[str, tuple[int, int, int] | None]:
    """Each host-converge directory's owner, group and mode (None when it is not there, or not a directory)."""
    found: dict[str, tuple[int, int, int] | None] = {}
    for path, *_ in LAYOUT:
        try:
            attributes = path.lstat()
        except FileNotFoundError:
            found[str(path)] = None
            continue
        kind = stat.S_ISDIR(attributes.st_mode)
        found[str(path)] = (attributes.st_uid, attributes.st_gid, stat.S_IMODE(attributes.st_mode)) if kind else None
    return found


def unarmed(token: str) -> dict:
    """Before any converge: the parent kubelet made for the daemon's pod, and the daemon's unarmed answers."""
    require(layout()[str(CONTROL)] == (0, 0, 0o755), "DAEMON_HOST_DRILL_PARENT_NOT_KUBELET_S")
    require(not any(CONTROL.iterdir()), "DAEMON_HOST_DRILL_PARENT_NOT_EMPTY")
    status, plain = call("GET", "/api/v1/nodeStatus", None)
    require(status == 200 and "host" not in plain, "DAEMON_HOST_DRILL_DEFAULT_VIEW_CHANGED")
    status, _ = call("GET", "/api/v1/nodeStatus?view=host", None)
    require(status == 401, "DAEMON_HOST_DRILL_HOST_VIEW_UNAUTHENTICATED")
    require(host_view(token) == {"armed": False}, "DAEMON_HOST_DRILL_NOT_UNARMED")
    body = {
        "intent": INTENT,
        "token": TOKEN,
        "newsletter_image_digest": NO_IMAGE,
        "platform_image_digest": NO_IMAGE,
    }
    status, stored = call("POST", "/api/v1/hostIntent:set", token, body)
    require(status == 200 and stored.get("intent") == INTENT and "token" not in stored, "DAEMON_HOST_DRILL_INTENT")
    answer = start(token, stored["etag"])
    require(answer.get("code") == "UNARMED", "DAEMON_HOST_DRILL_NOT_UNARMED")
    require(not any(CONTROL.iterdir()), "DAEMON_HOST_DRILL_PARENT_NOT_EMPTY")
    return {"parent": "kubelet", "view": "unarmed", "start": answer["code"]}


def request_files() -> dict[str, bytes]:
    return {path.name: path.read_bytes() for path in sorted((CONTROL / "request").iterdir())}


def armed(token: str, kubectl: Callable[..., CompletedProcess], namespace: str, *, poll: float = POLL) -> dict:
    """After the arm: root's status through the read-only mount, a refused start, and a restart on the layout."""
    laid = layout()
    require(laid == {str(path): (uid, gid, mode) for path, uid, gid, mode in LAYOUT}, "DAEMON_HOST_DRILL_LAYOUT")
    view = host_view(token)
    require(view.get("armed") is True and isinstance(view.get("agent"), dict), "DAEMON_HOST_DRILL_NOT_ARMED")
    require(view.get("intent", {}).get("intent") == INTENT, "DAEMON_HOST_DRILL_INTENT_LOST")
    before = request_files()
    answer = start(token, view["intent"]["etag"])
    require(answer.get("code") in RELEASE_REFUSALS, "DAEMON_HOST_DRILL_NOT_REFUSED_BY_RELEASES")
    require(request_files() == before, "DAEMON_HOST_DRILL_REQUEST_WRITTEN")
    for argv in (
        ("-n", namespace, "rollout", "restart", "deployment/platform-runtime"),
        ("-n", namespace, "rollout", "status", "deployment/platform-runtime", f"--timeout={RESTART_TIMEOUT}s"),
    ):
        require(kubectl(*argv).returncode == 0, "DAEMON_HOST_DRILL_RESTART_FAILED")
    deadline = time.monotonic() + RESTART_TIMEOUT
    while True:
        try:
            view = host_view(token)
            break
        except (OSError, ValueError, DaemonHostDrillError):
            require(time.monotonic() < deadline, "DAEMON_HOST_DRILL_RESTART_FAILED")
            time.sleep(poll)
    require(view.get("armed") is True, "DAEMON_HOST_DRILL_NOT_ARMED")
    require(layout() == laid, "DAEMON_HOST_DRILL_LAYOUT_CHANGED")
    require(request_files() == before, "DAEMON_HOST_DRILL_REQUEST_WRITTEN")
    return {"view": "armed", "agent": view["agent"]["state"], "start": answer["code"], "restart": "layout_kept"}
