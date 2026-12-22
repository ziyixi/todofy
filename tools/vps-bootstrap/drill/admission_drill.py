"""The clean-host drill's admission phase (README.md): the platform namespace's admission policy, which the install
applied with the foundation and bound with Deny, admits every platform workload on a real node and refuses the
crafted cases of platform/checks/admission_cases.py, each by the code that case names.

- The policy compiled without type warnings, its binding denies, and the node supports supplementalGroupsPolicy.
- Every Deployment with replicas is ready (its Pods were admitted and run); every Pod template of the bundle and of
  this commit's service kustomizations (with what the drill bundle leaves out) is admitted in a server dry run.
- One Job from each CronJob but platform-backup (whose Job already ran) starts its Pod; the Job is then deleted.
- The repair Job the bundle's installer makes is admitted in a server dry run.
- Every crafted case is admitted or refused first by its code (server dry runs, nothing is created), and a root
  ephemeral container is refused on a Pod that never runs.
- A later policy applies over the installed one as a release delivers it (server-side, under the delivery's field
  manager, no forced conflicts), in a server dry run.

Standard library only: clean_host.py runs it with the host's own Python.
"""

import json
import re
import subprocess
import sys
import time
from collections.abc import Callable, Iterable, Sequence
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "platform/checks"))

import admission_cases

ROOT = Path(__file__).resolve().parents[3]
POLICY = "platform-workload-security"
# What the release daemon renders, and each service Flux applies (platform/flux/releases/releases.yaml).
KUSTOMIZATIONS = ("newsletter", "codex-gateway", "kv-store")
KINDS = ("ReplicationController", "Deployment", "ReplicaSet", "StatefulSet", "DaemonSet", "Job", "CronJob")
# The field manager a release's server-side apply of the policy uses (cluster.DELIVERY_MANAGER, which the install
# applies the policy under).
DELIVERY_MANAGER = "personal-cloud-actions"
START_TIMEOUT = 5 * 60
DENIAL = re.compile(r"denied request: (ADMISSION_[A-Z_]+):")
# The bundle's repair Job, as the installer's repair.py makes it, run in the bundle's installer directory.
REPAIR_JOB = (
    "import json, config, repair; public = config.load_bundle('..'); "
    "print(json.dumps(repair.maintenance_job('..', {'source_sha': public['source_sha']}, public)))"
)

Json = dict[str, Any]
Kubectl = Callable[..., subprocess.CompletedProcess]


class AdmissionDrillError(Exception):
    """A fixed code."""


def require(condition: object, code: str) -> None:
    if not condition:
        raise AdmissionDrillError(code)


def read(kubectl: Kubectl, *args: str) -> Json:
    result = kubectl(*args, "-o", "json")
    require(result.returncode == 0, "ADMISSION_DRILL_KUBECTL_FAILED")
    return json.loads(result.stdout)


def answer(result: subprocess.CompletedProcess) -> str:
    """ "" for an admitted request, the policy's code for a refused one; anything else fails the drill."""
    if result.returncode == 0:
        return ""
    found = DENIAL.search(result.stderr.decode(errors="replace"))
    require(found, "ADMISSION_DRILL_UNEXPECTED_ERROR")
    assert found is not None
    return found.group(1)


def dry_run(kubectl: Kubectl, resource: Json) -> str:
    return answer(kubectl("create", "--dry-run=server", "-o", "name", "-f", "-", stdin=json.dumps(resource).encode()))


def policy_ready(kubectl: Kubectl, namespace: str) -> None:
    """The policy compiled without warnings, the binding denies in the namespace alone, and the node supports Strict."""
    policy = read(kubectl, "get", "validatingadmissionpolicy", POLICY)
    status = policy.get("status", {})
    require(status.get("observedGeneration") == policy["metadata"]["generation"], "ADMISSION_POLICY_NOT_OBSERVED")
    require(not status.get("typeChecking", {}).get("expressionWarnings"), "ADMISSION_POLICY_TYPE_WARNINGS")
    binding = read(kubectl, "get", "validatingadmissionpolicybinding", POLICY)["spec"]
    require(binding["validationActions"] == ["Deny"], "ADMISSION_BINDING_NOT_DENY")
    selector = binding["matchResources"]["namespaceSelector"]
    require(selector == {"matchLabels": {"kubernetes.io/metadata.name": namespace}}, "ADMISSION_BINDING_NAMESPACE")
    nodes = read(kubectl, "get", "nodes")["items"]
    supported = [item["status"].get("features", {}).get("supplementalGroupsPolicy") for item in nodes]
    require(nodes and all(value is True for value in supported), "ADMISSION_NODE_WITHOUT_STRICT_GROUPS")


def deployments_ready(kubectl: Kubectl, namespace: str) -> list[str]:
    """The Deployments with replicas, each ready; the drill scales only the services tunnel to none."""
    ready: list[str] = []
    for item in read(kubectl, "-n", namespace, "get", "deployments")["items"]:
        wanted = item["spec"].get("replicas", 1)
        if wanted:
            require(item.get("status", {}).get("readyReplicas") == wanted, "ADMISSION_DEPLOYMENT_NOT_READY")
            ready.append(item["metadata"]["name"])
    require(ready, "ADMISSION_NO_DEPLOYMENT")
    return ready


def template(resource: Json) -> Json:
    if resource["kind"] == "CronJob":
        return resource["spec"]["jobTemplate"]["spec"]["template"]
    return resource["spec"]["template"]


def template_pods(resources: Iterable[Json], namespace: str) -> list[Json]:
    """A Pod from each workload's template, as its controller makes them, named after it; each workload once."""
    found: dict[tuple[str, str], Json] = {}
    for resource in resources:
        if resource.get("kind") not in KINDS:
            continue
        key = (resource["kind"], resource["metadata"]["name"])
        source = template(resource)
        metadata = {
            "name": ("admission-" + key[0] + "-" + key[1]).lower()[:63].rstrip("-"),
            "namespace": namespace,
            "labels": source.get("metadata", {}).get("labels", {}),
            "annotations": source.get("metadata", {}).get("annotations", {}),
        }
        found.setdefault(key, {"apiVersion": "v1", "kind": "Pod", "metadata": metadata, "spec": source["spec"]})
    return [found[key] for key in sorted(found)]


def started(pod: Json) -> bool:
    """A container of the Pod, an init container included, started: it runs, or it ran and ended. The runtime then
    ran it with the Pod's security settings, which the policy admitted."""
    status_of = pod.get("status", {})
    for status in [*status_of.get("initContainerStatuses", []), *status_of.get("containerStatuses", [])]:
        state = status.get("state", {})
        if "running" in state or state.get("terminated", {}).get("startedAt"):
            return True
    return False


def cronjob_pods(
    kubectl: Kubectl,
    namespace: str,
    *,
    clock: Callable[[], float] = time.monotonic,
    sleep: Callable[[float], None] = time.sleep,
) -> list[str]:
    """One Job from each CronJob but platform-backup starts its Pod; the Job is deleted once it has."""
    names = [item["metadata"]["name"] for item in read(kubectl, "-n", namespace, "get", "cronjobs")["items"]]
    require("platform-backup" in names, "ADMISSION_CRONJOBS_CHANGED")
    done: list[str] = []
    for name in sorted(set(names) - {"platform-backup"}):
        job = (name + "-admission")[:63]
        selector = "job-name=" + job
        result = kubectl("-n", namespace, "create", "job", job, "--from=cronjob/" + name)
        require(result.returncode == 0, "ADMISSION_CRONJOB_JOB_NOT_CREATED")
        try:
            deadline = clock() + START_TIMEOUT
            while not any(
                started(pod) for pod in read(kubectl, "-n", namespace, "get", "pods", "-l", selector)["items"]
            ):
                require(clock() < deadline, "ADMISSION_CRONJOB_POD_NOT_STARTED")
                sleep(5)
        finally:
            kubectl("-n", namespace, "delete", "job", job, "--wait=true", "--timeout=120s")
        done.append(name)
    return done


def repair_job(kubectl: Kubectl, bundle: Path) -> str:
    result = subprocess.run(
        ["/usr/bin/python3", "-E", "-s", "-c", REPAIR_JOB],
        cwd=bundle / "installer",
        capture_output=True,
        timeout=60,
        check=False,
    )
    require(result.returncode == 0, "ADMISSION_REPAIR_JOB_UNREADABLE")
    return dry_run(kubectl, json.loads(result.stdout))


def cases(kubectl: Kubectl, namespace: str, image: str) -> dict[str, int]:
    """Every crafted case answered as it names, by server dry runs."""
    counts = {"admitted": 0, "refused": 0}
    found = admission_cases.cases(namespace, image)
    require(set(admission_cases.DRILL) <= {case.name for case in found}, "ADMISSION_DRILL_CASES_MISSING")
    for case in found:
        code = dry_run(kubectl, case.resource)
        if code != case.code:
            print(json.dumps({"case": case.name, "expected": case.code, "found": code}), flush=True)
            raise AdmissionDrillError("ADMISSION_CASE_ANSWERED_OTHERWISE")
        counts["refused" if code else "admitted"] += 1
    return counts


def ephemeral(kubectl: Kubectl, namespace: str, image: str) -> None:
    """A root ephemeral container is refused, a compliant one admitted, on a Pod no node may run."""
    pod = admission_cases.probe(namespace, image, "admission-ephemeral-target")
    pod["spec"]["nodeSelector"] = {"clean-host-drill/admission": "never"}
    result = kubectl("create", "-f", "-", stdin=json.dumps(pod).encode())
    require(result.returncode == 0, "ADMISSION_EPHEMERAL_TARGET_REFUSED")
    try:
        for root, expected in ((True, "ADMISSION_RUN_AS_NON_ROOT"), (False, "")):
            change = {"spec": {"ephemeralContainers": [admission_cases.ephemeral_container(image, root=root)]}}
            found = answer(
                kubectl(
                    "-n",
                    namespace,
                    "patch",
                    "pod",
                    pod["metadata"]["name"],
                    "--subresource=ephemeralcontainers",
                    "--type=strategic",
                    "--dry-run=server",
                    "-p",
                    json.dumps(change),
                )
            )
            require(found == expected, "ADMISSION_EPHEMERAL_ANSWERED_OTHERWISE")
    finally:
        kubectl("-n", namespace, "delete", "pod", pod["metadata"]["name"], "--wait=false")


def delivery(kubectl: Kubectl) -> None:
    """This commit's policy with one allowlist changed, applied over the installed one as a release delivers it: a
    server dry run, so a field another manager owns would fail it as a conflict and nothing changes."""
    result = kubectl("create", "--dry-run=client", "-o", "json", "-f", str(ROOT / "platform/k3s/admission/policy.yaml"))
    require(result.returncode == 0, "ADMISSION_DRILL_KUBECTL_FAILED")
    policy = json.loads(result.stdout)
    ports = [item for item in policy["spec"]["variables"] if item["name"] == "hostPorts"]
    require(len(ports) == 1 and ports[0]["expression"] != "[]", "ADMISSION_DRILL_POLICY_CHANGED")
    ports[0]["expression"] = "[]"
    result = kubectl(
        "apply",
        "--server-side",
        "--field-manager=" + DELIVERY_MANAGER,
        "--dry-run=server",
        "-f",
        "-",
        stdin=json.dumps(policy).encode(),
    )
    require(result.returncode == 0, "ADMISSION_DELIVERY_CONFLICT")


def run(kubectl: Kubectl, bundle: Path, namespace: str, image: str, runtime: Sequence[Json]) -> Json:
    """The phase; answers its summary."""
    started_at = time.monotonic()
    policy_ready(kubectl, namespace)
    ready = deployments_ready(kubectl, namespace)
    templates = template_pods([*runtime, *rendered_json(kubectl)], namespace)
    refused = [pod["metadata"]["name"] for pod in templates if dry_run(kubectl, pod)]
    require(not refused, "ADMISSION_TEMPLATE_REFUSED")
    cronjobs = cronjob_pods(kubectl, namespace)
    require(repair_job(kubectl, bundle) == "", "ADMISSION_REPAIR_JOB_REFUSED")
    counts = cases(kubectl, namespace, image)
    ephemeral(kubectl, namespace, image)
    delivery(kubectl)
    return {
        "ready_deployments": len(ready),
        "template_pods": len(templates),
        "cronjob_pods": len(cronjobs),
        "repair_job": "admitted",
        "cases_admitted": counts["admitted"],
        "cases_refused": counts["refused"],
        "ephemeral": "refused",
        "delivery": "applies",
        "seconds": round(time.monotonic() - started_at),
    }


def documents(text: str) -> list[Json]:
    """kubectl's JSON output of several objects: one JSON document after another."""
    decoder = json.JSONDecoder()
    found: list[Json] = []
    index = 0
    while True:
        while index < len(text) and text[index].isspace():
            index += 1
        if index == len(text):
            return found
        value, index = decoder.raw_decode(text, index)
        found.extend(value["items"] if value.get("kind") == "List" else [value])


def rendered_json(kubectl: Kubectl) -> list[Json]:
    """This commit's platform workloads, codex-gateway and kv-store among them (the drill bundle has neither), as
    JSON: kubectl renders each kustomization and converts it in a client-side dry run, so no YAML parser is needed."""
    found: list[Json] = []
    for name in KUSTOMIZATIONS:
        result = kubectl("create", "--dry-run=client", "-o", "json", "-k", str(ROOT / "platform/k3s" / name))
        require(result.returncode == 0, "ADMISSION_DRILL_KUSTOMIZE_FAILED")
        found.extend(documents(result.stdout.decode()))
    return found
