"""Pinned K3s bootstrap and bounded admin-only setup; routine releases never use this identity."""

import base64
import copy
import json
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


def pinned_binary(versions: dict) -> None:
    version = versions["k3s"]["version"].replace("+", "%2B")
    url = "https://github.com/k3s-io/k3s/releases/download/" + version + "/k3s"
    binaries.pinned_binary(
        BINARY,
        url,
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


def apply(value: dict) -> None:
    kubectl(
        ["apply", "--server-side", "--field-manager=personal-cloud", "-f", "-"],
        data=json.dumps(value).encode(),
        timeout=120,
    )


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


def _install_connector_slots(bundle: Path, cloudflared: str) -> None:
    """Initialize A/B connector slot directories, env files, active-slot marker, and upgrade helper."""
    base = Path(cloudflared).parent
    slots = base / "slots"
    directory(slots, mode=0o755)
    for slot, port in (("a", 2001), ("b", 2002)):
        slot_dir = slots / slot
        directory(slot_dir, mode=0o755)
        write_file(slot_dir / "slot.env", f"METRICS_ADDR=127.0.0.1:{port}\n".encode(), mode=0o644, replace=True)
    source_binary = Path(cloudflared)
    if source_binary.is_file():
        write_file(slots / "a" / "cloudflared", source_binary.read_bytes(), mode=0o755, replace=True)
    write_file(base / "active-slot", b"a\n", mode=0o644, replace=True)
    helper = bundle / "installer" / "connector_upgrade.py"
    if helper.is_file():
        write_file(base / "upgrade-connector.py", helper.read_bytes(), mode=0o755, replace=True)
    directory(Path("/var/lib/personal-cloud/connector-upgrade"), mode=0o755)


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
    for name in (
        "cloudflared-platform@.service",
        "cloudflared-platform-upgrade.path",
        "cloudflared-platform-upgrade.service",
    ):
        unit_file = bundle / "units" / name
        if not unit_file.is_file():
            continue
        text = unit_file.read_text().replace("@CLOUDFLARED@", cloudflared)
        write_file(Path("/etc/systemd/system") / name, text.encode(), mode=0o644)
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
