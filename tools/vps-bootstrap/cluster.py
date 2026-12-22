"""Pinned K3s bootstrap and bounded admin-only setup; routine releases never use this identity."""

import base64
import copy
import json
import re
import subprocess
import time
from collections.abc import Callable, Sequence
from pathlib import Path
from typing import TypedDict

import binaries
from host import directory, write_file
from runner import command

from config import BUNDLE_FILE_BYTES, BootstrapError, read_json, require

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


# The field manager of every server-side apply from Actions (CI's Observer workload access job and the Private
# administration operations), distinct from the platform's own. The objects those later deliver to an installed host
# (DELIVERED, and Flux's) are created under it, so a later change to one of them applies there without a
# field-ownership conflict.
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
        (
            "fleet-observer-settings",
            {
                "FLEET_REPORT_HMAC_KEY": private["fleet_key"],
                "FLEET_REPORT_URL": "https://" + profile["fleet_host"] + "/api/internal/fleet/v1/receipt",
            },
        ),
        ("platform-services-tunnel", {"token": private["services_connector_token"]}),
    ]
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
# daily backup CronJob's own pod (image, derived Storage key, volumes) as a one-shot Job running `restore`.
RESTORE_JOB = "platform-restore"
RESTORE_DATABASES = "newsletter"
RESTORE_OUTCOMES = {"current", "nothing_recorded", "restored"}
RESTORE_DEADLINE_SECONDS = 3600
# Storage has no Dropbox yet, has not been released with this server's key or does not answer: the owner's own next
# steps mend these, so the installer waits for them this long and asks again every minute.
RESTORE_WAITS_FOR = {"list_refused", "storage_unreachable"}
RESTORE_PATIENCE_SECONDS = 3600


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


def restore_once(
    job: dict, namespace: str, *, sleep: Callable[[float], None], clock: Callable[[], float]
) -> tuple[str | None, str]:
    """Runs the restore Job: its outcome, or none and the code it failed with."""
    kubectl(
        ["-n", namespace, "delete", "job", RESTORE_JOB, "--ignore-not-found", "--wait=true"],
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
    result: dict = {}
    for line in logs.stdout.decode(errors="replace").splitlines():
        try:
            value = json.loads(line)
        except ValueError:
            continue
        if isinstance(value, dict) and value.get("event") == "vps_restore":
            result = value
    if status.get("succeeded") and result.get("ok") is True and result.get("outcome") in RESTORE_OUTCOMES:
        return result["outcome"], ""
    code = result.get("code")
    return None, code if isinstance(code, str) and re.fullmatch(r"[a-z_]{1,64}", code) else "no_answer"


def restore_state(
    bundle: str | Path,
    namespace: str,
    tell: Callable[[str], None],
    *,
    sleep: Callable[[float], None] = time.sleep,
    clock: Callable[[], float] = time.monotonic,
) -> str:
    """The restore's outcome; `tell` gets the code of every try that failed. A code that waiting does not mend, or an
    hour of waiting, stops the install before Newsletter starts."""
    job = restore_job(read_json(Path(bundle) / "runtime.json"), namespace)
    deadline = clock() + RESTORE_PATIENCE_SECONDS
    while True:
        outcome, code = restore_once(job, namespace, sleep=sleep, clock=clock)
        if outcome is not None:
            return outcome
        tell(code)
        require(code in RESTORE_WAITS_FOR and clock() < deadline, "STATE_RESTORE_FAILED")
        sleep(60)


def runtime(bundle: str | Path, namespace: str) -> None:
    """The Newsletter engine and the platform as the bundle pins them, the daily send suspended, until Flux has them."""
    value = read_json(Path(bundle) / "runtime.json")
    apply(value)
    for item in value["items"]:
        if item["kind"] == "Deployment" and item["spec"].get("replicas", 1) > 0:
            rolled_out(namespace, item["metadata"]["name"])


def rolled_out(namespace: str, name: str) -> None:
    kubectl(["-n", namespace, "rollout", "status", "deployment/" + name, "--timeout=300s"], timeout=330)


def flux(bundle: str | Path) -> None:
    """Flux's controllers, then the releases they converge on (platform/flux). From here on Flux releases every service
    and the daily send runs. Private administration applies both later, so they are created under its manager."""
    controllers = read_json(Path(bundle) / "flux-controllers.json", BUNDLE_FILE_BYTES)
    apply(controllers, manager=DELIVERY_MANAGER)
    for item in controllers["items"]:
        name = item["metadata"]["name"]
        if item["kind"] == "CustomResourceDefinition":
            kubectl(["wait", "--for=condition=Established", "crd/" + name, "--timeout=60s"], timeout=90)
        elif item["kind"] == "Deployment":
            rolled_out(item["metadata"]["namespace"], name)
    apply(read_json(Path(bundle) / "flux-releases.json"), manager=DELIVERY_MANAGER)
