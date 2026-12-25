"""The platform namespace's admission policy (platform/k3s/admission/policy.yaml), evaluated in Python.

Each rule below mirrors one validation of the policy, under the code its message starts with and in the policy's
order, so `denials` answers the codes Kubernetes would refuse a request with, first code first (the API server reports
the first). The allowlists (service accounts, claims, host ports, AppArmor and seccomp profiles, host files) and the
volume kinds are read from the policy itself; only the fixed words of the CEL (Strict, ALL, Default, the seccomp and
AppArmor types, the loopback address, the AppArmor annotation's prefix, the probe and lifecycle handler fields) are
repeated here.

Two places answer the crafted cases of admission_cases.py: the tests in platform/tests/admission_policy with this
mirror, and the clean-host drill with the real CEL on a node. The CI gate requires the drill of a branch that changes
the policy (docs/ci-cd.md, "The clean VPS drill"); a drift between the CEL and this mirror shows there and nowhere else.

Nothing here reads a cluster: the input is the resources as written, rendered with `kubectl kustomize`. The API server
judges them after its defaults and conversions; where those change what a rule reads (the service account), the rule
below reads the result. On a Pod's creation the API also copies a legacy AppArmor annotation into the container's
unset AppArmor field; the policy refuses every such annotation, so no rule's answer depends on that copy.
"""

import json
import re
import shutil
import subprocess
import tempfile
from collections.abc import Callable, Iterable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import yaml

DIRECTORY = Path(__file__).absolute().parents[1] / "k3s" / "admission"
SELECTOR = "kubernetes.io/metadata.name"
# The resources each matched kind is written through, and the subresource that adds ephemeral containers.
RESOURCES = {
    "Pod": ("", "pods"),
    "ReplicationController": ("", "replicationcontrollers"),
    "Deployment": ("apps", "deployments"),
    "ReplicaSet": ("apps", "replicasets"),
    "StatefulSet": ("apps", "statefulsets"),
    "DaemonSet": ("apps", "daemonsets"),
    "Job": ("batch", "jobs"),
    "CronJob": ("batch", "cronjobs"),
}
SUBRESOURCES = (("", "pods/ephemeralcontainers"),)
APPARMOR_ANNOTATION = "container.apparmor.security.beta.kubernetes.io/"
# The seccomp type a container may run under without naming a listed Localhost profile.
SECCOMP_DEFAULT = "RuntimeDefault"
# The AppArmor types a container may run under without naming a Localhost profile (none set: the runtime's default).
APPARMOR_DEFAULTS = ("", "RuntimeDefault")
LOOPBACK = "127.0.0.1"
# The handlers the kubelet runs from the host's network namespace: a container's probes and lifecycle hooks.
PROBES = ("livenessProbe", "readinessProbe", "startupProbe")
LIFECYCLE_HANDLERS = ("postStart", "preStop")

Json = dict[str, Any]


class PolicyError(ValueError):
    """The policy file is not in the shape this mirror reads."""


@dataclass(frozen=True)
class HostPath:
    path: str
    type: str
    access: str
    profile: str


@dataclass(frozen=True)
class Policy:
    codes: tuple[str, ...]
    namespace: str
    service_accounts: frozenset[str]
    claims: frozenset[str]
    host_ports: frozenset[int]
    apparmor_profiles: frozenset[str]
    seccomp_profiles: frozenset[str]
    host_paths: tuple[HostPath, ...]
    volume_types: frozenset[str]
    document: Json
    binding: Json


@dataclass(frozen=True)
class View:
    """The policy's variables for one resource."""

    pod: Json
    spec: Json
    security: Json
    annotations: dict[str, str]
    containers: tuple[Json, ...]
    volumes: tuple[Json, ...]


def literal(expression: str) -> Any:
    """A CEL literal of lists, maps, single-quoted plain strings and numbers, which is JSON once its quotes swap."""
    if '"' in expression or "\\" in expression:
        raise PolicyError("literal_not_plain")
    return json.loads(expression.replace("'", '"'))


def code(message: str) -> str:
    match = re.fullmatch(r"(ADMISSION_[A-Z_]+): .+", " ".join(message.split()))
    if match is None:
        raise PolicyError("message_without_code")
    return match.group(1)


def documents(directory: Path) -> dict[str, Json]:
    """The kustomization's resources by kind."""
    kustomization = yaml.safe_load((directory / "kustomization.yaml").read_text())
    found = {}
    for name in kustomization["resources"]:
        for item in yaml.safe_load_all((directory / name).read_text()):
            found[item["kind"]] = item
    if set(found) != {"ValidatingAdmissionPolicy", "ValidatingAdmissionPolicyBinding"}:
        raise PolicyError("unexpected_resources")
    return found


def load(directory: Path = DIRECTORY) -> Policy:
    found = documents(directory)
    document, binding = found["ValidatingAdmissionPolicy"], found["ValidatingAdmissionPolicyBinding"]
    variables = {item["name"]: item["expression"] for item in document["spec"]["variables"]}
    validations = {code(item["message"]): item["expression"] for item in document["spec"]["validations"]}
    if len(validations) != len(document["spec"]["validations"]):
        raise PolicyError("duplicate_code")
    kinds = re.findall(r"has\(v\.(\w+)\)", validations["ADMISSION_VOLUME_TYPES"])
    return Policy(
        codes=tuple(validations),
        namespace=binding["spec"]["matchResources"]["namespaceSelector"]["matchLabels"][SELECTOR],
        service_accounts=frozenset(literal(variables["serviceAccounts"])),
        claims=frozenset(literal(variables["claims"])),
        host_ports=frozenset(literal(variables["hostPorts"])),
        apparmor_profiles=frozenset(literal(variables["appArmorProfiles"])),
        seccomp_profiles=frozenset(literal(variables["seccompProfiles"])),
        host_paths=tuple(HostPath(**item) for item in literal(variables["hostPaths"])),
        volume_types=frozenset(kinds),
        document=document,
        binding=binding,
    )


def field(value: object, *keys: str, default: Any = None) -> Any:
    """`value.?a.?b.orValue(default)`: an absent or null field is the default."""
    for key in keys:
        if not isinstance(value, dict) or value.get(key) is None:
            return default
        value = value[key]
    return value


def pod_of(resource: Json) -> Json:
    """The policy's `pod` variable: the Pod, or the Pod template a workload makes its Pods from."""
    kind = resource["kind"]
    if kind == "Pod":
        return resource
    if kind == "CronJob":
        return resource["spec"]["jobTemplate"]["spec"]["template"]
    if kind in RESOURCES:
        return resource["spec"]["template"]
    raise PolicyError("kind_not_matched")


def view(resource: Json) -> View:
    pod = pod_of(resource)
    spec = pod["spec"]
    return View(
        pod=pod,
        spec=spec,
        security=field(spec, "securityContext", default={}),
        annotations=field(pod, "metadata", "annotations", default={}),
        containers=(
            *spec["containers"],
            *field(spec, "initContainers", default=[]),
            *field(spec, "ephemeralContainers", default=[]),
        ),
        volumes=tuple(field(spec, "volumes", default=[])),
    )


def effective(item: View, container: Json, *keys: str, default: Any) -> Any:
    """A container's own security field, else the Pod's, else the default."""
    return field(container, "securityContext", *keys, default=field(item.security, *keys, default=default))


def run_as_non_root(_policy: Policy, item: View) -> bool:
    return all(effective(item, c, "runAsNonRoot", default=False) is True for c in item.containers)


def run_as_user(_policy: Policy, item: View) -> bool:
    return all(effective(item, c, "runAsUser", default=0) != 0 for c in item.containers)


def run_as_group(_policy: Policy, item: View) -> bool:
    return all(effective(item, c, "runAsGroup", default=0) != 0 for c in item.containers)


def fs_group(_policy: Policy, item: View) -> bool:
    return field(item.security, "fsGroup") != 0


def supplemental_groups(_policy: Policy, item: View) -> bool:
    return 0 not in field(item.security, "supplementalGroups", default=[])


def supplemental_groups_policy(_policy: Policy, item: View) -> bool:
    return field(item.security, "supplementalGroupsPolicy", default="") == "Strict"


def privileged(_policy: Policy, item: View) -> bool:
    return all(field(c, "securityContext", "privileged", default=False) is False for c in item.containers)


def privilege_escalation(_policy: Policy, item: View) -> bool:
    return all(field(c, "securityContext", "allowPrivilegeEscalation", default=True) is False for c in item.containers)


def capabilities(_policy: Policy, item: View) -> bool:
    return all(
        "ALL" in field(c, "securityContext", "capabilities", "drop", default=[])
        and not field(c, "securityContext", "capabilities", "add", default=[])
        for c in item.containers
    )


def proc_mount(_policy: Policy, item: View) -> bool:
    return all(field(c, "securityContext", "procMount", default="Default") == "Default" for c in item.containers)


def seccomp_profile(policy: Policy, profile: object) -> bool:
    """A seccomp profile field (absent: {}) is the runtime's default or a listed Localhost profile."""
    kind = field(profile, "type", default="")
    return kind == SECCOMP_DEFAULT or (
        kind == "Localhost" and field(profile, "localhostProfile", default="") in policy.seccomp_profiles
    )


def seccomp(policy: Policy, item: View) -> bool:
    """The Pod's own profile (its sandbox's), when set, and each container's effective one: a container's own profile
    replaces the Pod's whole, type and Localhost profile alike."""
    pod = field(item.security, "seccompProfile", default={})
    return (field(pod, "type", default="") == "" or seccomp_profile(policy, pod)) and all(
        seccomp_profile(policy, field(c, "securityContext", "seccompProfile", default=pod)) for c in item.containers
    )


def apparmor_profile(policy: Policy, profile: object) -> bool:
    """An AppArmor profile field (absent: {}) is the runtime's default or a listed Localhost profile."""
    kind = field(profile, "type", default="")
    return kind in APPARMOR_DEFAULTS or (
        kind == "Localhost" and field(profile, "localhostProfile", default="") in policy.apparmor_profiles
    )


def apparmor(policy: Policy, item: View) -> bool:
    return (
        apparmor_profile(policy, field(item.security, "appArmorProfile", default={}))
        and all(
            apparmor_profile(policy, field(c, "securityContext", "appArmorProfile", default={}))
            for c in item.containers
        )
        and not any(key.startswith(APPARMOR_ANNOTATION) for key in item.annotations)
    )


def selinux(_policy: Policy, item: View) -> bool:
    return field(item.security, "seLinuxOptions") is None and all(
        field(c, "securityContext", "seLinuxOptions") is None for c in item.containers
    )


def runtime_class(_policy: Policy, item: View) -> bool:
    return field(item.spec, "runtimeClassName", default="") == ""


def host_namespaces(_policy: Policy, item: View) -> bool:
    return all(field(item.spec, name, default=False) is False for name in ("hostNetwork", "hostPID", "hostIPC"))


def probe_host(_policy: Policy, item: View) -> bool:
    handlers = (
        handler
        for c in item.containers
        for handler in (
            *(field(c, name) for name in PROBES),
            *(field(c, "lifecycle", name) for name in LIFECYCLE_HANDLERS),
        )
        if handler is not None
    )
    return all(
        field(handler, "httpGet", "host", default="") == "" and field(handler, "tcpSocket", "host", default="") == ""
        for handler in handlers
    )


def sysctls(_policy: Policy, item: View) -> bool:
    return not field(item.security, "sysctls", default=[])


def service_account(policy: Policy, item: View) -> bool:
    """The API server drops an empty name and sets both fields to serviceAccountName, else to the deprecated
    serviceAccount, before the policy reads them: one name, `default` when neither is set."""
    name = field(item.spec, "serviceAccountName", default="") or field(item.spec, "serviceAccount", default="")
    return (name or "default") in policy.service_accounts


def volume_types(policy: Policy, item: View) -> bool:
    return all(any(name in volume for name in policy.volume_types) for volume in item.volumes)


def claims(policy: Policy, item: View) -> bool:
    return all(
        "persistentVolumeClaim" not in volume or volume["persistentVolumeClaim"]["claimName"] in policy.claims
        for volume in item.volumes
    )


def host_paths(policy: Policy, item: View) -> bool:
    return all(
        "hostPath" not in volume
        or any(
            entry.path == volume["hostPath"]["path"] and entry.type == field(volume, "hostPath", "type", default="")
            for entry in policy.host_paths
        )
        for volume in item.volumes
    )


def host_path_mount(policy: Policy, item: View, container: Json, mount: Json, volume: Json) -> bool:
    if field(mount, "subPath", default="") != "" or field(mount, "subPathExpr", default="") != "":
        return False
    profile = field(
        container, "securityContext", "appArmorProfile", default=field(item.security, "appArmorProfile", default={})
    )
    return any(
        entry.path == volume["hostPath"]["path"]
        and entry.type == field(volume, "hostPath", "type", default="")
        and (entry.access == "rw" or field(mount, "readOnly", default=False) is True)
        and (
            entry.profile == ""
            or (
                field(profile, "type", default="") == "Localhost"
                and field(profile, "localhostProfile", default="") == entry.profile
                and effective(item, container, "runAsUser", default=0) != 0
            )
        )
        for entry in policy.host_paths
    )


def host_path_mounts(policy: Policy, item: View) -> bool:
    return all(
        host_path_mount(policy, item, container, mount, volume)
        for container in item.containers
        for mount in field(container, "volumeMounts", default=[])
        for volume in item.volumes
        if volume["name"] == mount["name"] and "hostPath" in volume
    )


def host_ports(policy: Policy, item: View) -> bool:
    return all(
        field(port, "hostPort", default=0) == 0
        or (port["hostPort"] in policy.host_ports and field(port, "hostIP", default="") == LOOPBACK)
        for container in item.containers
        for port in field(container, "ports", default=[])
    )


RULES: dict[str, Callable[[Policy, View], bool]] = {
    "ADMISSION_RUN_AS_NON_ROOT": run_as_non_root,
    "ADMISSION_RUN_AS_USER": run_as_user,
    "ADMISSION_RUN_AS_GROUP": run_as_group,
    "ADMISSION_FS_GROUP": fs_group,
    "ADMISSION_SUPPLEMENTAL_GROUPS": supplemental_groups,
    "ADMISSION_SUPPLEMENTAL_GROUPS_POLICY": supplemental_groups_policy,
    "ADMISSION_PRIVILEGED": privileged,
    "ADMISSION_PRIVILEGE_ESCALATION": privilege_escalation,
    "ADMISSION_CAPABILITIES": capabilities,
    "ADMISSION_PROC_MOUNT": proc_mount,
    "ADMISSION_SECCOMP": seccomp,
    "ADMISSION_APPARMOR": apparmor,
    "ADMISSION_SELINUX": selinux,
    "ADMISSION_RUNTIME_CLASS": runtime_class,
    "ADMISSION_HOST_NAMESPACES": host_namespaces,
    "ADMISSION_PROBE_HOST": probe_host,
    "ADMISSION_SYSCTLS": sysctls,
    "ADMISSION_SERVICE_ACCOUNT": service_account,
    "ADMISSION_VOLUME_TYPES": volume_types,
    "ADMISSION_CLAIMS": claims,
    "ADMISSION_HOST_PATHS": host_paths,
    "ADMISSION_HOST_PATH_MOUNTS": host_path_mounts,
    "ADMISSION_HOST_PORTS": host_ports,
}


def matched(resource: Json) -> bool:
    return resource.get("kind") in RESOURCES


def denials(policy: Policy, resource: Json) -> list[str]:
    """The codes the policy refuses a CREATE of `resource` with, in the policy's order."""
    item = view(resource)
    return [name for name in policy.codes if not RULES[name](policy, item)]


def judged(operation: str, resource: Json, old: Json | None = None) -> bool:
    """The policy's match condition: an UPDATE is judged only when it changes the Pod or the workload's template."""
    if operation != "UPDATE":
        return True
    if old is None:
        raise PolicyError("update_without_old_object")
    if resource["kind"] == "Pod":
        return resource["spec"] != old["spec"]
    return pod_of(resource) != pod_of(old)


def rendered(root: Path, kubectl: str = "kubectl") -> list[Json]:
    """Every resource of every kustomization below `root` (a platform/k3s tree), as `kubectl kustomize` renders it.

    The tree is copied first: kustomize refuses a file that a symlink (Bazel's runfiles) places outside its root."""
    items: list[Json] = []
    with tempfile.TemporaryDirectory(prefix="admission-render-") as temporary:
        tree = Path(temporary) / "k3s"
        shutil.copytree(root, tree)
        for kustomization in sorted(tree.rglob("kustomization.yaml")):
            result = subprocess.run(
                [kubectl, "kustomize", str(kustomization.parent)],
                capture_output=True,
                text=True,
                timeout=120,
                check=False,
            )
            if result.returncode != 0:
                name = kustomization.parent.relative_to(tree)
                raise PolicyError(f"kustomize_failed: {name}: {result.stderr.strip()[-400:]}")
            items.extend(item for item in yaml.safe_load_all(result.stdout) if item)
    return items


def workloads(policy: Policy, items: Iterable[Json]) -> list[Json]:
    """The matched resources in the policy's namespace (unset: applied there), each once."""
    found: dict[tuple[str, str], Json] = {}
    for item in items:
        if matched(item) and field(item, "metadata", "namespace", default=policy.namespace) == policy.namespace:
            found[(item["kind"], item["metadata"]["name"])] = item
    return [found[key] for key in sorted(found)]


def refused(policy: Policy, items: Iterable[Json]) -> list[tuple[str, str, list[str]]]:
    """(kind, name, codes) of each workload the policy refuses."""
    answers = [(item["kind"], item["metadata"]["name"], denials(policy, item)) for item in workloads(policy, items)]
    return [answer for answer in answers if answer[2]]
