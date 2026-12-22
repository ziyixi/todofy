"""The clean-host drill's services phase (README.md): every service the bundle leaves out starts, answers and stops in
the real cluster, from this commit's own manifest and image.

The bundle installs Newsletter and the platform; each other directory of platform/k3s with a release.properties is a
service Flux releases on its own. The phase applies it as the generator wrote it, with this commit's image, and then:

- its Deployment becomes ready: its image runs as the manifest says, with the variables Kubernetes sets and the volumes
  and Secrets the install made, and `/healthz` answers. A program that ends at its start fails at once, by name;
- a Job from each of its CronJobs succeeds;
- its Pod is gone within a minute of being told to stop, however long the manifest lets it finish its work: it has none.

Three things differ from production, as in the drill's bundle: Storage is the run's stand-in, every other public address
a reserved name that never resolves, and the containers trust the run's CA.

Standard library only: clean_host.py runs it with the host's own Python.
"""

import json
import shutil
import subprocess
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any

import admission_drill

ROOT = Path(__file__).resolve().parents[3]
MANIFESTS = ROOT / "platform/k3s"
# The images the bundle installs; every other release is this phase's.
BUNDLED = ("newsletter", "platform")
SERVICES = tuple(name for name in admission_drill.KUSTOMIZATIONS if name not in BUNDLED)
NOWHERE = "https://nowhere.invalid"
STORAGE_VARIABLE = "STORAGE_ORIGIN"
READY_TIMEOUT = 4 * 60
JOB_TIMEOUT = 3 * 60
STOP_SECONDS = 60
# A container Kubernetes had to start this often again ends by itself.
RESTARTS = 2

Json = dict[str, Any]
Kubectl = Callable[..., subprocess.CompletedProcess]


class ServicesDrillError(Exception):
    """A fixed code."""


def require(condition: object, code: str, service: str) -> None:
    if not condition:
        print(json.dumps({"service": service, "refused": code}), flush=True)
        raise ServicesDrillError(code)


def released(service: str, reference: str, scratch: Path) -> Path:
    """A copy of the service's manifests, named as a release of this image."""
    directory = scratch / service
    shutil.copytree(MANIFESTS / service, directory)
    path = directory / "release.properties"
    lines = [
        "image=" + reference if line.startswith("image=") else line for line in path.read_text().splitlines() if line
    ]
    path.write_text("\n".join(lines) + "\n")
    return directory


def stand_in(resource: Json, storage_origin: str, trust: Callable[[Json, Json], None]) -> None:
    """Changes a workload's Pod to ask nobody real; a CronJob makes no Job by itself."""
    if resource["kind"] not in admission_drill.KINDS:
        return
    if resource["kind"] == "CronJob":
        resource["spec"]["suspend"] = True
    pod = admission_drill.template(resource)["spec"]
    for container in [*pod.get("initContainers", []), *pod["containers"]]:
        for variable in container.get("env", []):
            if variable.get("value", "").startswith("https://"):
                variable["value"] = storage_origin if variable["name"].endswith(STORAGE_VARIABLE) else NOWHERE
        trust(pod, container)


def rendered(kubectl: Kubectl, service: str, directory: Path) -> list[Json]:
    result = kubectl("create", "--dry-run=client", "-o", "json", "-k", str(directory))
    require(result.returncode == 0, "SERVICE_NOT_RENDERED", service)
    return admission_drill.documents(result.stdout.decode())


def ends_by_itself(pod: Json) -> bool:
    status = pod.get("status", {})
    containers = [*status.get("initContainerStatuses", []), *status.get("containerStatuses", [])]
    return any(container.get("restartCount", 0) >= RESTARTS for container in containers)


class Cluster:
    """The namespace as this phase reads it, with a clock the tests set."""

    def __init__(
        self,
        kubectl: Kubectl,
        namespace: str,
        clock: Callable[[], float] = time.monotonic,
        sleep: Callable[[float], None] = time.sleep,
    ) -> None:
        self.kubectl, self.namespace, self.clock, self.sleep = kubectl, namespace, clock, sleep

    def read(self, service: str, *args: str) -> Json:
        result = self.kubectl("-n", self.namespace, "get", *args, "-o", "json")
        require(result.returncode == 0, "SERVICE_NOT_READ", service)
        return json.loads(result.stdout)

    def apply(self, service: str, resources: list[Json]) -> None:
        body = json.dumps({"apiVersion": "v1", "kind": "List", "items": resources}).encode()
        result = self.kubectl("-n", self.namespace, "create", "-f", "-", stdin=body)
        require(result.returncode == 0, "SERVICE_NOT_APPLIED", service)

    def until(self, seconds: float, service: str, code: str, done: Callable[[], bool]) -> None:
        deadline = self.clock() + seconds
        while not done():
            require(self.clock() < deadline, code, service)
            self.sleep(2)

    def pods(self, service: str, name: str) -> list[Json]:
        return self.read(service, "pods", "-l", "app=" + name)["items"]

    def starts(self, service: str, name: str) -> None:
        def ready() -> bool:
            require(not any(map(ends_by_itself, self.pods(service, name))), "SERVICE_ENDS_AT_ITS_START", service)
            return self.read(service, "deployment", name).get("status", {}).get("readyReplicas") == 1

        self.until(READY_TIMEOUT, service, "SERVICE_NOT_READY", ready)

    def runs(self, service: str, cronjob: str) -> None:
        job = (cronjob + "-drill")[:63]
        result = self.kubectl("-n", self.namespace, "create", "job", job, "--from=cronjob/" + cronjob)
        require(result.returncode == 0, "SERVICE_JOB_NOT_CREATED", service)

        def finished() -> bool:
            status = self.read(service, "job", job).get("status", {})
            require(not status.get("failed"), "SERVICE_JOB_FAILED", service)
            return bool(status.get("succeeded"))

        self.until(JOB_TIMEOUT, service, "SERVICE_JOB_TIMEOUT", finished)

    def stops(self, service: str, name: str) -> None:
        result = self.kubectl("-n", self.namespace, "scale", "deployment", name, "--replicas=0")
        require(result.returncode == 0, "SERVICE_NOT_SCALED", service)
        self.until(STOP_SECONDS, service, "SERVICE_DOES_NOT_STOP", lambda: not self.pods(service, name))

    def remove(self, service: str, resources: list[Json]) -> None:
        """What the phase made: the second install finds the host as the first one left it."""
        for item in resources:
            named = item["kind"], item["metadata"]["name"], "--timeout=60s"
            result = self.kubectl("-n", self.namespace, "delete", *named)
            require(result.returncode == 0, "SERVICE_NOT_REMOVED", service)


def run(
    cluster: Cluster, images: dict[str, str], storage_origin: str, trust: Callable[[Json, Json], None], scratch: Path
) -> Json:
    """The phase; answers its summary. `images` names every release's image, `trust` gives a container the run's CA."""
    require(set(images) == set(admission_drill.KUSTOMIZATIONS), "SERVICE_IMAGES_MISSING", "")
    jobs = 0
    for service in SERVICES:
        resources = rendered(cluster.kubectl, service, released(service, images[service], scratch))
        for resource in resources:
            stand_in(resource, storage_origin, trust)
        cluster.apply(service, resources)
        deployments = [item["metadata"]["name"] for item in resources if item["kind"] == "Deployment"]
        cronjobs = [item["metadata"]["name"] for item in resources if item["kind"] == "CronJob"]
        for name in deployments:
            cluster.starts(service, name)
        for name in cronjobs:
            cluster.runs(service, name)
        for name in deployments:
            cluster.stops(service, name)
        cluster.remove(service, resources)
        jobs += len(cronjobs)
    return {"services": len(SERVICES), "jobs": jobs}
