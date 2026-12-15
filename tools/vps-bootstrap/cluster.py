"""Pinned K3s bootstrap and bounded admin-only setup; routine releases never use this identity."""

import base64
import copy
import itertools
import json
import os
import re
import stat
import subprocess
import time
from collections.abc import Callable, Sequence
from pathlib import Path
from typing import TypedDict

import binaries
from host import directory, write_file
from runner import command

from config import BootstrapError, fail, read_json, require

BINARY = Path("/usr/local/bin/k3s")
KUBECONFIG = "/etc/rancher/k3s/k3s.yaml"


class KubectlOptions(TypedDict, total=False):
    """kubectl's keyword options, for callers that pass them through."""

    data: bytes | None
    timeout: float
    check: bool


def kubectl(
    args: Sequence[str], *, data: bytes | None = None, timeout: float = 60, check: bool = True
) -> subprocess.CompletedProcess[bytes]:
    return command(
        [str(BINARY), "kubectl", "--kubeconfig", KUBECONFIG, *args],
        data=data,
        timeout=timeout,
        check=check,
    )


def k3s_url(versions: dict) -> str:
    return "https://github.com/k3s-io/k3s/releases/download/" + versions["k3s"]["version"].replace("+", "%2B") + "/k3s"


def pinned_binary(versions: dict) -> None:
    binaries.pinned_binary(
        BINARY,
        k3s_url(versions),
        versions["k3s"]["linux_amd64_sha256"],
        "FOREIGN_K3S_INSTALLATION",
    )


def start(bundle: str | Path) -> None:
    bundle = Path(bundle)
    pinned_binary(read_json(bundle / "versions.json"))
    directory("/etc/rancher/k3s", mode=0o700)
    write_file("/etc/rancher/k3s/config.yaml", (bundle / "units/k3s-config.yaml").read_bytes())
    for name in ("firewall.v4", "firewall.v6"):
        write_file(Path("/etc/rancher/k3s") / name, (bundle / "units" / name).read_bytes())
    write_file(
        "/etc/systemd/system/k3s.service",
        (bundle / "units/k3s.service").read_bytes(),
        mode=0o644,
    )
    command(["systemctl", "daemon-reload"])
    command(["systemctl", "enable", "--now", "k3s.service"], timeout=120)
    deadline = time.monotonic() + 180
    while time.monotonic() < deadline:
        result = kubectl(["get", "--raw=/readyz"], check=False, timeout=10)
        if result.returncode == 0:
            require(Path(KUBECONFIG).stat().st_mode & 0o077 == 0, "KUBECONFIG_NOT_PRIVATE")
            return
        time.sleep(2)
    raise BootstrapError("K3S_READY_TIMEOUT")


# The field manager of every server-side apply a release identity makes (CI's Observer workload access job and the
# Private administration operations), distinct from the platform's own. The foundation's objects that later releases
# deliver to an installed host (DELIVERED) are created under it, so a later change to one of them applies there
# without a field-ownership conflict.
DELIVERY_MANAGER = "personal-cloud-actions"
DELIVERED = frozenset({"ValidatingAdmissionPolicy", "ValidatingAdmissionPolicyBinding"})


def apply(value: dict, *, manager: str = "personal-cloud") -> None:
    kubectl(
        ["apply", "--server-side", "--field-manager=" + manager, "-f", "-"],
        data=json.dumps(value).encode(),
        timeout=120,
    )


def foundation(value: dict) -> None:
    """The foundation List, in its order: the platform's own objects, then those later releases deliver under the
    delivery's manager (the admission policy and its binding, the foundation's last objects)."""
    own = [item for item in value["items"] if item["kind"] not in DELIVERED]
    delivered = [item for item in value["items"] if item["kind"] in DELIVERED]
    apply({**value, "items": own})
    if delivered:
        apply({**value, "items": delivered}, manager=DELIVERY_MANAGER)


def secrets(profile: dict, private: dict) -> None:
    namespace = profile["namespace"]
    items = []
    environments: list[tuple[str, dict[str, str]]] = [
        ("newsletter-settings", private["newsletter_env"]),
        ("newsletter-trigger", private["trigger_env"]),
        ("platform-settings", private["platform_env"]),
        (
            "fleet-observer-settings",
            {
                "FLEET_REPORT_HMAC_KEY": private["fleet_key"],
                "FLEET_REPORT_URL": "https://" + profile["fleet_host"] + "/api/internal/fleet/v1/receipt",
            },
        ),
    ]
    if private.get("services_connector_token"):
        environments.append(("platform-services-tunnel", {"token": private["services_connector_token"]}))
    for name, variables in environments:
        items.append(
            {
                "apiVersion": "v1",
                "kind": "Secret",
                "metadata": {"name": name, "namespace": namespace},
                "type": "Opaque",
                "data": {key: base64.b64encode(value.encode()).decode() for key, value in variables.items()},
            }
        )
    apply({"apiVersion": "v1", "kind": "List", "items": items})


# A new disk's state from the newest off-site backup (storage/docs/vps-backup.md), before any workload starts: the
# daily backup CronJob's own pod (image, derived Storage key, volumes) as a one-shot Job running `restore`. Only the
# Newsletter database: the release ledger belongs to the host it ran on, and this install starts its own.
RESTORE_JOB = "platform-restore"
RESTORE_DATABASES = "newsletter"
RESTORE_OUTCOMES = {"current", "nothing_recorded", "restored"}
RESTORE_DEADLINE_SECONDS = 3600


def restore_job(runtime: dict, namespace: str) -> dict:
    cronjobs = [
        item for item in runtime["items"] if item["kind"] == "CronJob" and item["metadata"]["name"] == "platform-backup"
    ]
    require(len(cronjobs) == 1, "RESTORE_TEMPLATE_MISSING")
    spec = copy.deepcopy(cronjobs[0]["spec"]["jobTemplate"]["spec"])
    spec["backoffLimit"] = 0
    spec["activeDeadlineSeconds"] = RESTORE_DEADLINE_SECONDS
    template = spec["template"]
    # Not a backup run: Fleet's discovery label stays off, so nothing counts it as one.
    template["metadata"]["labels"] = {"app": RESTORE_JOB}
    containers = template["spec"]["containers"]
    require(len(containers) == 1, "RESTORE_TEMPLATE_MISSING")
    containers[0]["name"] = "restore"
    containers[0]["args"] = ["restore"]
    containers[0]["env"] = [
        *[item for item in containers[0]["env"] if item["name"] != "RESTORE_DATABASES"],
        {"name": "RESTORE_DATABASES", "value": RESTORE_DATABASES},
    ]
    return {
        "apiVersion": "batch/v1",
        "kind": "Job",
        "metadata": {
            "name": RESTORE_JOB,
            "namespace": namespace,
            "labels": {"app": RESTORE_JOB},
        },
        "spec": spec,
    }


def restore_state(
    bundle: str | Path,
    namespace: str,
    *,
    sleep: Callable[[float], None] = time.sleep,
    clock: Callable[[], float] = time.monotonic,
) -> str:
    """Runs the restore Job once and answers its outcome; a failure stops the install before Newsletter starts."""
    job = restore_job(read_json(Path(bundle) / "runtime.json"), namespace)
    kubectl(
        [
            "-n",
            namespace,
            "delete",
            "job",
            RESTORE_JOB,
            "--ignore-not-found",
            "--wait=true",
        ],
        timeout=120,
    )
    kubectl(["create", "-f", "-"], data=json.dumps(job).encode(), timeout=60)
    deadline = clock() + RESTORE_DEADLINE_SECONDS + 120
    while True:
        status = json.loads(kubectl(["-n", namespace, "get", "job", RESTORE_JOB, "-o", "json"]).stdout).get(
            "status", {}
        )
        if status.get("succeeded") or status.get("failed"):
            break
        require(clock() < deadline, "STATE_RESTORE_TIMEOUT")
        sleep(5)
    logs = kubectl(["-n", namespace, "logs", "job/" + RESTORE_JOB, "--tail=20"], check=False)
    result = None
    for line in logs.stdout.decode(errors="replace").splitlines():
        try:
            value = json.loads(line)
        except ValueError:
            continue
        if isinstance(value, dict) and value.get("event") == "vps_restore":
            result = value
    if not (
        bool(status.get("succeeded"))
        and result is not None
        and result.get("ok") is True
        and result.get("outcome") in RESTORE_OUTCOMES
    ):
        fail("STATE_RESTORE_FAILED")
    return result["outcome"]


def held_runtime(bundle: str | Path, namespace: str, *, services_tunnel_enabled: bool = True) -> None:
    runtime = read_json(Path(bundle) / "runtime.json")
    if not services_tunnel_enabled:
        for item in runtime["items"]:
            if item.get("kind") == "Deployment" and item.get("metadata", {}).get("name") == "platform-services-tunnel":
                item.setdefault("spec", {})["replicas"] = 0
    apply(runtime)
    names = [
        item["metadata"]["name"]
        for item in runtime["items"]
        if item["kind"] == "Deployment" and int(item.get("spec", {}).get("replicas", 1)) > 0
    ]
    for name in names:
        kubectl(
            [
                "-n",
                namespace,
                "rollout",
                "status",
                "deployment/" + name,
                "--timeout=300s",
            ],
            timeout=330,
        )


# The connector's A/B layout, which a fresh install lays down and converge.py adds to a host installed before the slots:
# the slot template, the upgrade watch and its oneshot helper unit.
SYSTEMD = Path("/etc/systemd/system")
SLOT_UNITS = (
    "cloudflared-platform@.service",
    "cloudflared-platform-upgrade.path",
    "cloudflared-platform-upgrade.service",
)
SLOT_PORTS = (("a", 2001), ("b", 2002))
# The upgrade bridge (contracts/connector-upgrade-v1): the release daemon writes request/ (it owns it), the helper
# answers in status/ (the daemon's group reads it) and keeps its own state/ (root's only). The protocol marker in
# status/ tells the daemon the host runs the bridge; the committed history in state/ is root's record of the builds it
# put in place, which the helper's monotonic check reads.
UPGRADE_CONTROL = Path("/var/lib/personal-cloud/connector-upgrade")
DAEMON_UID = 10001
UPGRADE_DIRECTORIES = (
    ("request", DAEMON_UID, DAEMON_UID, 0o700),
    ("status", 0, DAEMON_UID, 0o750),
    ("state", 0, 0, 0o700),
)
PROTOCOL = "connector-upgrade-v1"
# The helper (a static Go binary, tools/vps-bootstrap/connector-upgrade) beside the slots, and the Python helper it
# replaced, which a layout removes.
HELPER = "connector-upgrade"
RETIRED_HELPERS = ("upgrade-connector.py",)
MAX_HISTORY = 8
# The committed history as the helper reads it (its ParseHistory): at most 64 KiB, these keys, ASCII digits only.
HISTORY_LIMIT = 64 * 1024
HISTORY_VERSION = re.compile(r"20[0-9]{2}\.[0-9]{1,2}\.[0-9]{1,2}")
HISTORY_SHA256 = re.compile(r"[0-9a-f]{64}")
# Root, who alone writes the committed history (tests stand in their own user).
HISTORY_UID = 0


def protocol_marker() -> Path:
    return UPGRADE_CONTROL / "status" / "protocol"


def committed_history() -> Path:
    return UPGRADE_CONTROL / "state" / "committed.json"


def unit_text(bundle: Path, name: str, cloudflared: str) -> bytes:
    """A bundle unit as the host gets it: the connector binary's path in place of @CLOUDFLARED@."""
    return (bundle / "units" / name).read_text().replace("@CLOUDFLARED@", cloudflared).encode()


def slot_files(bundle: Path, base: Path) -> dict[Path, bytes]:
    """The layout's own files beside the connector binary: each slot's env file and the upgrade helper."""
    files = {
        base / "slots" / slot / "slot.env": f"METRICS_ADDR=127.0.0.1:{port}\n".encode() for slot, port in SLOT_PORTS
    }
    helper = bundle / "installer" / HELPER
    if helper.is_file():
        files[base / HELPER] = helper.read_bytes()
    return files


def bridged(bundle: Path) -> bool:
    """Whether the bundle carries the upgrade helper (a bundle built by Bazel always does)."""
    return (bundle / "installer" / HELPER).is_file()


def slot_layout(bundle: Path, base: Path) -> None:
    """The slot directories with their env files, the upgrade helper and its directories, each with its owner and mode
    (a directory kubelet made for the release daemon's mount, root's 0755, gets the daemon's); neither a slot's binary
    nor the active-slot marker, which say which connector runs."""
    directory(base / "slots", mode=0o755)
    for slot, _ in SLOT_PORTS:
        directory(base / "slots" / slot, mode=0o755)
    for path, content in slot_files(bundle, base).items():
        write_file(path, content, mode=0o755 if path.name == HELPER else 0o644, replace=True)
    for name in RETIRED_HELPERS:
        retired = base / name
        if retired.is_file() and not retired.is_symlink():
            retired.unlink()
    directory(UPGRADE_CONTROL, mode=0o755)
    for name, uid, gid, mode in UPGRADE_DIRECTORIES:
        directory(UPGRADE_CONTROL / name, uid=uid, gid=gid, mode=mode)


def version_key(version: str) -> tuple[int, ...]:
    return tuple(int(part) for part in version.split("."))


def pinned_build(bundle: Path) -> dict[str, str]:
    """The bundle's pinned connector as the committed history names a build."""
    pinned = read_json(bundle / "versions.json")["cloudflared"]
    return {"sha256": pinned["linux_amd64_sha256"], "version": pinned["version"]}


def history_bytes(committed: list[dict[str, str]]) -> bytes:
    """The committed history in the contract's canonical form (the Go helper writes the same bytes)."""
    return (
        json.dumps({"committed": committed, "protocol": PROTOCOL}, sort_keys=True, separators=(",", ":")) + "\n"
    ).encode()


def history_with(committed: list[dict[str, str]], build: dict[str, str]) -> list[dict[str, str]]:
    """The history once `build` is in place: every older version kept, then it, at most MAX_HISTORY entries (the
    helper's History.With)."""
    kept = [entry for entry in committed if version_key(entry["version"]) < version_key(build["version"])]
    return [*kept, build][-MAX_HISTORY:]


def read_history() -> list[dict[str, str]]:
    """Root's committed history; [] when there is none or it is not the contract's (the next write replaces it)."""
    path = committed_history()
    try:
        value = json.loads(path.read_bytes()) if path.is_file() and not path.is_symlink() else {}
        committed = value["committed"] if value.get("protocol") == PROTOCOL else []
        builds = [{"sha256": str(item["sha256"]), "version": str(item["version"])} for item in committed]
        keys = [version_key(item["version"]) for item in builds]
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        return []
    return builds if keys == sorted(set(keys)) and len(keys) <= MAX_HISTORY else []


def parse_history(raw: bytes) -> list[dict[str, str]] | None:
    """The committed history exactly as the helper takes it (ParseHistory in connector-upgrade/protocol.go): one UTF-8
    JSON object of `committed` (a list, or null for none) and `protocol`, at most MAX_HISTORY builds of `sha256` and
    `version`, versions strictly rising. None for anything the helper refuses (HISTORY_INVALID)."""
    try:
        value = json.loads(raw.decode("utf-8"))
    except (ValueError, RecursionError):
        # RecursionError: a history nested past the parser's depth (Go's decoder stops at 10000 levels).
        return None
    if not isinstance(value, dict) or not set(value) <= {"committed", "protocol"} or value.get("protocol") != PROTOCOL:
        return None
    committed = [] if value.get("committed") is None else value["committed"]
    if not isinstance(committed, list) or len(committed) > MAX_HISTORY:
        return None
    builds = [history_build(item) for item in committed]
    keys = [version_key(build["version"]) for build in builds if build is not None]
    if len(keys) != len(builds) or any(left >= right for left, right in itertools.pairwise(keys)):
        return None
    return [build for build in builds if build is not None]


def history_build(item: object) -> dict[str, str] | None:
    """One committed build: only `sha256` and `version` (a null one reads as empty, as Go decodes it), each valid."""
    if not isinstance(item, dict) or not set(item) <= {"sha256", "version"}:
        return None
    sha256, version = item.get("sha256") or "", item.get("version") or ""
    if not isinstance(sha256, str) or not isinstance(version, str):
        return None
    if HISTORY_SHA256.fullmatch(sha256) is None or HISTORY_VERSION.fullmatch(version) is None:
        return None
    return {"sha256": sha256, "version": version}


def history_order(committed: list[dict[str, str]], build: dict[str, str]) -> str:
    """The helper's monotonic check (Monotonic in protocol.go) on a build put in place: DOWNGRADE below the newest
    committed version, SHA_CONFLICT at that version with another digest, "" otherwise. Versions compare by their
    numbers (CompareVersions), so `2026.9.01` is `2026.9.1`."""
    if not committed:
        return ""
    last = committed[-1]
    new, old = version_key(build["version"]), version_key(last["version"])
    if new < old:
        return "DOWNGRADE"
    if new == old and build["sha256"] != last["sha256"]:
        return "SHA_CONFLICT"
    return ""


def committed_bytes() -> bytes | None:
    """Root's committed history read as the helper reads it (readSmall in connector-upgrade/files.go): its directory,
    then the file in it, each opened without following a link (nor blocking on a FIFO), and read through the
    descriptor checked. None only when one of them is missing (ENOENT); any other path that does not open raises
    OSError, and a file that is not root's 0600 regular file of at most HISTORY_LIMIT bytes ValueError."""
    path = committed_history()
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC
    try:
        parent = os.open(path.parent, flags | os.O_DIRECTORY)
    except FileNotFoundError:
        return None
    try:
        descriptor = os.open(path.name, flags | os.O_NONBLOCK, dir_fd=parent)
    except FileNotFoundError:
        return None
    finally:
        os.close(parent)
    with os.fdopen(descriptor, "rb") as file:
        details = os.fstat(descriptor)
        if (
            not stat.S_ISREG(details.st_mode)
            or details.st_uid != HISTORY_UID
            or stat.S_IMODE(details.st_mode) != 0o600
            or details.st_size > HISTORY_LIMIT
        ):
            raise ValueError("HISTORY_INVALID")
        raw = file.read(HISTORY_LIMIT + 1)
    if len(raw) > HISTORY_LIMIT:
        raise ValueError("HISTORY_INVALID")
    return raw


def committed_order(build: dict[str, str]) -> str:
    """history_order against root's committed history on the host: "" when there is none (its file or directory
    missing, as the helper's loadHistory has it); HISTORY_INVALID for anything else the helper would not read, and for
    a history it reads but this side does not hold to be root's (committed_bytes)."""
    try:
        raw = committed_bytes()
    except (OSError, ValueError):
        return "HISTORY_INVALID"
    if raw is None:
        return ""
    committed = parse_history(raw)
    return "HISTORY_INVALID" if committed is None else history_order(committed, build)


def bridge_current(bundle: Path) -> bool:
    """The bridge as the bundle has it: the protocol marker there and the history's last build the bundle's pin (or no
    helper in the bundle, which has no bridge to keep)."""
    if not bridged(bundle):
        return True
    marker = protocol_marker()
    history = read_history()
    return (
        marker.is_file()
        and marker.read_bytes() == (PROTOCOL + "\n").encode()
        and bool(history)
        and history[-1] == pinned_build(bundle)
    )


def bridge(bundle: Path) -> None:
    """Once the upgrade watch runs on the bundle's pinned connector: root's history names that build, then the marker
    tells the release daemon it may ask for upgrades. A bundle without the helper leaves both alone."""
    if not bridged(bundle):
        return
    committed = history_with(read_history(), pinned_build(bundle))
    write_file(committed_history(), history_bytes(committed), mode=0o600, replace=True)
    write_file(protocol_marker(), (PROTOCOL + "\n").encode(), mode=0o644, replace=True)


# The helper's own run state (its pending run, the builds' attempts and recent answers) and what a run cut off part-way
# leaves in a slot: the slot's earlier binary and a download.
HELPER_SERVICE = SLOT_UNITS[2]
RUN_STATE_KEYS = ("attempts", "pending", "recent")
HELPER_LEFTOVERS = ("cloudflared.previous", ".cloudflared.download")


def run_state() -> Path:
    return UPGRADE_CONTROL / "state" / "run.json"


def helper_leftovers(base: Path) -> list[Path]:
    return [base / "slots" / slot / name for slot, _ in SLOT_PORTS for name in HELPER_LEFTOVERS]


def read_run_state() -> dict[str, object] | None:
    """The helper's run state ({} when there is none); None when it is not one the helper reads, which it refuses
    (STATE_INVALID) until it is replaced."""
    path = run_state()
    if not path.exists() and not path.is_symlink():
        return {}
    try:
        regular = path.is_file() and not path.is_symlink() and path.stat().st_size <= 64 * 1024
        value = json.loads(path.read_bytes()) if regular else None
    except (OSError, ValueError):
        return None
    return value if isinstance(value, dict) and set(value) <= set(RUN_STATE_KEYS) else None


def helper_settled(base: Path) -> bool:
    """No run the helper left pending (one its unit's timeout or a reboot cut off) and none of its leftovers in a slot:
    nothing its next run would put back."""
    state = read_run_state()
    left = any(path.exists() or path.is_symlink() for path in helper_leftovers(base))
    return state is not None and state.get("pending") is None and not left


def settle_helper(base: Path) -> None:
    """The helper's pending run dropped, its attempts and recent answers kept (a state it cannot read starts over), and
    its leftovers removed: otherwise its next run would undo the slot the converge put in place, putting back the
    slot that run started from and a kept binary over the one the converge wrote. Only while the helper does not run."""
    state = read_run_state()
    if state is None or state.get("pending") is not None:
        settled = {key: (state or {}).get(key) for key in RUN_STATE_KEYS} | {"pending": None}
        content = json.dumps(settled, sort_keys=True, separators=(",", ":")) + "\n"
        write_file(run_state(), content.encode(), mode=0o600, replace=True)
    for path in helper_leftovers(base):
        path.unlink(missing_ok=True)


def slot_binary(base: Path, slot: str, content: bytes) -> None:
    write_file(base / "slots" / slot / "cloudflared", content, mode=0o755, replace=True)


def activate_slot(base: Path, slot: str) -> None:
    """The marker the upgrade helper switches and the observer and recovery read."""
    write_file(base / "active-slot", (slot + "\n").encode(), mode=0o644, replace=True)


def slot_units(bundle: Path, cloudflared: str, *, replace: bool = False) -> None:
    """The slot units; a different file already in their place is refused (MANAGED_FILE_CONFLICT) unless the caller
    reviewed it and replaces it (converge.py)."""
    for name in SLOT_UNITS:
        if (bundle / "units" / name).is_file():
            write_file(SYSTEMD / name, unit_text(bundle, name, cloudflared), mode=0o644, replace=replace)


def _install_connector_slots(bundle: Path, cloudflared: str) -> None:
    """A fresh host's A/B layout with the installed connector in slot a, the active one."""
    base = Path(cloudflared).parent
    slot_layout(bundle, base)
    if Path(cloudflared).is_file():
        slot_binary(base, "a", Path(cloudflared).read_bytes())
    activate_slot(base, "a")


def services(bundle: str | Path, private: dict, cloudflared: str) -> None:
    bundle = Path(bundle)
    connector_directory = Path("/etc/cloudflared")
    if not connector_directory.exists():
        directory(connector_directory, mode=0o700)
    require(
        connector_directory.is_dir() and not connector_directory.is_symlink(),
        "CONNECTOR_DIRECTORY_INVALID",
    )
    write_file("/etc/cloudflared/platform-token", private["connector_token"].encode())
    _install_connector_slots(bundle, cloudflared)
    # Only the slot units: the bundle's legacy cloudflared-platform.service is for hosts installed before the slots
    # (recover.py), and beside a slot it would run a second connector the observer does not hash.
    slot_units(bundle, cloudflared)
    command(["systemctl", "daemon-reload"])
    command(
        [
            "systemctl",
            "enable",
            "--now",
            "cloudflared-platform@a.service",
            "cloudflared-platform-upgrade.path",
        ],
        timeout=45,
    )
    bridge(bundle)
