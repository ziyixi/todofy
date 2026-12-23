"""K3s's upgrade on a clean machine (README.md, "K3s upgrade"): the Job Flux applies to the VPS for each K3s version.

A fresh Ubuntu 24.04 machine gets K3s `FROM` with the VPS's own unit, configuration, firewall and node address. Then:

1. as the ServiceAccount Flux applies the Job with, only Jobs in the upgrade's namespace can be written, and the
   namespace's policy refuses every crafted Job that is not K3s's own upgrade image running its own `upgrade`;
2. the Job of this commit (platform/k3s/platform/host-upgrade) must finish with the node, the binary and one restart of
   K3s's service on the version platform/versions.json pins, and a container that was running must still run (K3s's own
   CoreDNS says nothing: a version that brings another CoreDNS replaces it);
3. the same Job once more must finish and change nothing.

Run it only on a disposable machine: it installs K3s, a firewall chain and a dummy interface, and stops Docker.

  sudo python3 -E -s k3s_upgrade.py

One JSON line ends the run: {"event": "k3s_upgrade_drill", "status": "ok", ...}, or "failed" with a fixed code, after
the cluster's state and logs (every value in them is synthetic). Exit 3 rejects a change, 1 leaves
the result undecided after a host, installation or download failure. Success exits 0.
"""

import copy
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
from collections.abc import Callable
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import cluster
import firewall
import host
import k3s_files
import node_address
import verdict
from runner import SYSTEMCTL, command

from config import BootstrapError, checksum, read_json, require

ROOT = Path(__file__).resolve().parents[3]
# The release the machine starts from: older than the pin, by one minor at most (Kubernetes skips none). Move it when
# the pin's minor does.
FROM = {
    "k3s": {
        "version": "v1.37.1+k3s1",
        "linux_amd64_sha256": "92b94582eb7b34a8cf532e6006842b9ed215a6783cf56a3dd6271fd35243b2c0",
    }
}
NODE = "k3s-upgrade-drill"
NAMESPACE = "host-upgrade"
JOB = "k3s"
IDENTITY = "system:serviceaccount:flux-system:host-upgrade"
MANIFESTS = ROOT / "platform/k3s/platform/host-upgrade"
CONTROLLERS = ROOT / "platform/flux/controllers/host-upgrade.yaml"
SERVICE = "k3s.service"
UPGRADE_SECONDS = 600
OTHER_IMAGE = "docker.io/library/busybox@sha256:" + "0" * 64
# An application's Pod, which an upgrade must leave alone.
KEPT = {
    "apiVersion": "v1",
    "kind": "Pod",
    "metadata": {"name": "kept", "namespace": "default"},
    "spec": {"containers": [{"name": "kept", "image": "docker.io/rancher/mirrored-pause:3.6"}]},
}

# The code each crafted Job is refused by, and how it differs from the real one (its Pod spec and its container).
Change = Callable[[dict, dict], object]
REFUSED: tuple[tuple[str, str, Change], ...] = (
    ("another image", "HOST_UPGRADE_IMAGE", lambda _pod, container: container.update(image=OTHER_IMAGE)),
    (
        "no digest",
        "HOST_UPGRADE_IMAGE",
        lambda _pod, container: container.update(image=container["image"].split("@", 1)[0]),
    ),
    (
        "another registry",
        "HOST_UPGRADE_IMAGE",
        lambda _pod, container: container.update(image="registry.invalid/" + container["image"]),
    ),
    ("a command", "HOST_UPGRADE_COMMAND", lambda _pod, container: container.update(command=["sh"])),
    ("other arguments", "HOST_UPGRADE_COMMAND", lambda _pod, container: container.update(args=["prepare"])),
    ("no arguments", "HOST_UPGRADE_COMMAND", lambda _pod, container: container.pop("args")),
    (
        "a variable",
        "HOST_UPGRADE_COMMAND",
        lambda _pod, container: container.update(env=[{"name": "PATH", "value": "/host"}]),
    ),
    (
        "a hook",
        "HOST_UPGRADE_COMMAND",
        lambda _pod, container: container.update(lifecycle={"preStop": {"exec": {"command": ["sh"]}}}),
    ),
    (
        "an init container",
        "HOST_UPGRADE_CONTAINERS",
        lambda pod, container: pod.update(initContainers=[{**container, "name": "first"}]),
    ),
    (
        "a second container",
        "HOST_UPGRADE_CONTAINERS",
        lambda pod, container: pod["containers"].append({**container, "name": "second"}),
    ),
)


def log(value: dict) -> None:
    print(json.dumps({"event": "k3s_upgrade_drill", **value}, separators=(",", ":")), flush=True)


def write_bundle(directory: Path) -> Path:
    """The parts of the bootstrap bundle that put K3s on a host, with `FROM` as its K3s."""
    files = k3s_files.files(NODE)
    (directory / "units").mkdir(parents=True)
    for name, content in files.items():
        (directory / "units" / name).write_bytes(content)
    (directory / "versions.json").write_text(json.dumps(FROM))
    (directory / "manifest.json").write_text(json.dumps({"files": {"units/" + name: "" for name in files}}))
    return directory


def install(bundle: Path) -> None:
    """The installer's own steps up to a running cluster (install.install_host)."""
    host.retire_legacy_runtime()
    firewall.install()
    node_address.install(bundle)
    cluster.start(bundle)
    node_address.wait_cluster(NODE)
    node_address.upstream_dns()


class Kubectl:
    """kubectl from a copy of the first binary: the upgrade writes the installed one, which must not be running."""

    def __init__(self, directory: Path) -> None:
        self.binary = directory / "k3s"
        shutil.copy2(cluster.BINARY, self.binary)

    def run(self, *args: str, data: bytes | None = None, check: bool = True) -> subprocess.CompletedProcess[bytes]:
        argv = [str(self.binary), "kubectl", "--kubeconfig", cluster.KUBECONFIG, *args]
        return command(argv, data=data, timeout=60, check=check)

    def json(self, *args: str) -> dict:
        """The answer, or {} while K3s restarts."""
        result = self.run(*args, "-o", "json", check=False)
        return json.loads(result.stdout) if result.returncode == 0 else {}


def until[T](check: Callable[[], T | None], seconds: float, code: str) -> T:
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if value := check():
            return value
        time.sleep(2)
    raise BootstrapError(code)


def crafted(job: dict, change: Change) -> bytes:
    item = copy.deepcopy(job)
    item["metadata"]["name"] = "crafted"
    pod = item["spec"]["template"]["spec"]
    change(pod, pod["containers"][0])
    return json.dumps(item).encode()


def refusals(kubectl: Kubectl, job: dict) -> dict:
    """What Flux's identity for the upgrade may write, and what the namespace takes from it."""
    allowed = {
        f"{verb}/{resource}/{namespace}": kubectl.run(
            "auth", "can-i", verb, resource, "-n", namespace, "--as", IDENTITY, check=False
        ).returncode
        == 0
        for verb, resource, namespace in (
            ("create", "jobs", NAMESPACE),
            ("create", "pods", NAMESPACE),
            ("get", "secrets", NAMESPACE),
            ("create", "rolebindings", NAMESPACE),
            ("create", "jobs", "default"),
            ("create", "jobs", "kube-system"),
        )
    }
    require([name for name, value in allowed.items() if value] == [f"create/jobs/{NAMESPACE}"], "GRANTS_CHANGED")

    def answer(change: Change) -> subprocess.CompletedProcess[bytes]:
        return kubectl.run(
            "create", "--dry-run=server", "--as", IDENTITY, "-f", "-", data=crafted(job, change), check=False
        )

    # The API server enforces a new policy a moment after it is written.
    until(lambda: answer(REFUSED[0][2]).returncode != 0, 60, "POLICY_NOT_ENFORCED")
    for name, code, change in REFUSED:
        result = answer(change)
        if result.returncode == 0 or code not in result.stderr.decode(errors="replace"):
            log({"refused": name, "expected": code})
            raise BootstrapError("POLICY_ANSWER_CHANGED")
    require(answer(lambda _pod, _container: None).returncode == 0, "UPGRADE_REFUSED")
    return {"refused": len(REFUSED)}


def service() -> dict[str, str]:
    """K3s's systemd invocation (a new one at each start) and state."""
    result = command([SYSTEMCTL, "show", SERVICE, "--property=InvocationID,ActiveState,SubState", "--no-pager"])
    return dict(line.split("=", 1) for line in result.stdout.decode().splitlines())


def kept_container(kubectl: Kubectl) -> tuple[str, int] | None:
    """The kept Pod's container and its restarts, once it runs."""
    statuses = kubectl.json("-n", "default", "get", "pod", "kept").get("status", {}).get("containerStatuses", [])
    return next(((item["containerID"], item["restartCount"]) for item in statuses if "running" in item["state"]), None)


def finished(kubectl: Kubectl) -> bool | None:
    """Whether the Job ended well; None while it runs or K3s restarts."""
    conditions = kubectl.json("-n", NAMESPACE, "get", "job", JOB).get("status", {}).get("conditions", [])
    ended = {item["type"] for item in conditions if item["status"] == "True"} & {"Complete", "Failed"}
    require("Failed" not in ended, "UPGRADE_FAILED")
    return True if ended else None


def apply(kubectl: Kubectl, manifests: bytes) -> None:
    kubectl.run(
        "apply", "--server-side", "--field-manager=kustomize-controller", "--as", IDENTITY, "-f", "-", data=manifests
    )
    until(lambda: finished(kubectl), UPGRADE_SECONDS, "UPGRADE_TIMEOUT")


def running(kubectl: Kubectl) -> str | None:
    """The version the node reports once it is ready."""
    status = kubectl.json("get", "node", NODE).get("status", {})
    ready = any(item["type"] == "Ready" and item["status"] == "True" for item in status.get("conditions", []))
    return status["nodeInfo"]["kubeletVersion"] if ready else None


def drill(work: Path) -> dict:
    require(os.geteuid() == 0, "ROOT_REQUIRED")
    started = time.monotonic()
    pin = read_json(ROOT / "platform/versions.json")["k3s"]
    install(write_bundle(work / "bundle"))
    kubectl = Kubectl(work)
    require(running(kubectl) == FROM["k3s"]["version"], "FIRST_VERSION_CHANGED")
    log({"phase": "installed", "version": FROM["k3s"]["version"], "seconds": round(time.monotonic() - started)})

    kubectl.run("create", "namespace", "flux-system")
    kubectl.run("apply", "--server-side", "-f", str(CONTROLLERS))
    # The one Job, as JSON: rendered and converted by a client-side dry run, so no YAML parser is needed.
    manifests = kubectl.run("create", "--dry-run=client", "-o", "json", "-k", str(MANIFESTS)).stdout
    log({"phase": "refusals", **refusals(kubectl, json.loads(manifests))})

    kubectl.run("create", "-f", "-", data=json.dumps(KEPT).encode())
    before, kept = service(), until(lambda: kept_container(kubectl), 120, "KEPT_POD_NOT_RUNNING")
    apply(kubectl, manifests)
    until(lambda: running(kubectl) == pin["version"], 180, "NODE_VERSION_UNCHANGED")
    after = service()
    require(checksum(cluster.BINARY) == pin["linux_amd64_sha256"], "BINARY_NOT_THE_PIN")
    require(after["ActiveState"] == "active" and after["InvocationID"] != before["InvocationID"], "K3S_NOT_RESTARTED")
    require(kept_container(kubectl) == kept, "CONTAINERS_RESTARTED")
    log({"phase": "upgraded", "version": pin["version"], "seconds": round(time.monotonic() - started)})

    kubectl.run("-n", NAMESPACE, "delete", "job", JOB, "--wait=true")
    apply(kubectl, manifests)
    require(service() == after, "SECOND_RUN_RESTARTED_K3S")
    return {"status": "ok", "from": FROM["k3s"]["version"], "to": pin["version"], "refused": len(REFUSED)}


def diagnostics() -> None:
    for name, argv in (
        ("jobs and pods", [str(cluster.BINARY), "kubectl", "get", "nodes,jobs,pods", "-A", "-o", "wide"]),
        ("upgrade", [str(cluster.BINARY), "kubectl", "-n", NAMESPACE, "describe", "jobs,pods"]),
        ("upgrade log", [str(cluster.BINARY), "kubectl", "-n", NAMESPACE, "logs", "job/" + JOB, "--tail=100"]),
        ("k3s", ["journalctl", "--unit", SERVICE, "--no-pager", "--lines=150"]),
    ):
        print("::group::" + name, flush=True)
        environment = {**os.environ, "KUBECONFIG": cluster.KUBECONFIG}
        subprocess.run(argv, check=False, timeout=60, stderr=subprocess.STDOUT, env=environment)
        print("::endgroup::", flush=True)


# Only these checks assess the change. Even after installation an image pull can time out.
CHECK_FAILURES = {
    "GRANTS_CHANGED",
    "POLICY_NOT_ENFORCED",
    "POLICY_ANSWER_CHANGED",
    "UPGRADE_REFUSED",
    "UPGRADE_FAILED",
    "NODE_VERSION_UNCHANGED",
    "BINARY_NOT_THE_PIN",
    "K3S_NOT_RESTARTED",
    "CONTAINERS_RESTARTED",
    "SECOND_RUN_RESTARTED_K3S",
}


def main() -> int:
    try:
        with tempfile.TemporaryDirectory(prefix="k3s-upgrade-drill-") as work:
            log(drill(Path(work)))
    except BootstrapError as error:
        diagnostics()
        log({"status": "failed", "code": str(error)})
        return verdict.REFUSED if str(error) in CHECK_FAILURES else 1
    except Exception:
        diagnostics()
        raise
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
