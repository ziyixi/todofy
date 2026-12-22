"""Crafted resources for the platform namespace's admission policy (platform/k3s/admission/policy.yaml).

Each case is a small, valid resource and the code of the validation that must refuse it first (the API server reports
the first refused validation), or "" when the policy must admit it. Every validation has at least one case. Two
places answer the same cases: platform/tests/admission_policy (the Python mirror, admission.py) and the clean-host drill
(the real CEL on a node that runs the workloads, by server-side dry runs). The drill runs in its own workflow, not in
the CI gate.

Standard library only: the drill imports it with the runner's own Python.
"""

import copy
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

PROFILE = "personal-cloud-systemd-observer-v1"
# A Localhost AppArmor profile the policy does not list.
OTHER_PROFILE = "personal-cloud-unlisted-v1"
# A Localhost seccomp profile (a path below the kubelet's seccomp directory) the policy does not list.
OTHER_SECCOMP = "personal-cloud-unlisted-v1.json"
SYSTEM_BUS = "/run/dbus/system_bus_socket"
LIBEXEC = "/usr/local/libexec/personal-cloud"
K3S_DATA = "/var/lib/rancher/k3s"
# The retired release daemon's directories on the host (RETIRING below): its requests to root and root's answers.
CONNECTOR_REQUEST = "/var/lib/personal-cloud/connector-upgrade/request"
CONNECTOR_STATUS = "/var/lib/personal-cloud/connector-upgrade/status"
HOST_CONVERGE = "/var/lib/personal-cloud/host-converge"
# The cases a drill on a real node must see refused, besides the whole set (README of the drill).
DRILL = (
    "root-pod",
    "root-init-container",
    "root-pod-with-state-claim",
    "system-bus-without-observer-profile",
    "writable-libexec",
    "privileged",
    "apparmor-unconfined",
    "extra-host-port",
    "root-cronjob-template",
    "missing-run-as-group",
    "probe-host",
    "host-converge-child",
)
# Allowances the policy keeps that this commit's workloads no longer use but the main commit they replace still does
# (README "The baseline"): a change that drops a use leaves its allowance here and in the policy, and a later change,
# once main no longer uses it, removes it from both. By allowlist; today the host paths of the release daemon and of the
# tunnel connector the host once ran.
RETIRING: dict[str, frozenset[Any]] = {
    "service_accounts": frozenset(),
    "claims": frozenset(),
    "host_ports": frozenset(),
    "apparmor_profiles": frozenset(),
    "seccomp_profiles": frozenset(),
    # (path, type), and (path, type) listed writable.
    "host_paths": frozenset(
        {
            ("/var/lib/personal-cloud/connector-upgrade/request", "DirectoryOrCreate"),
            ("/var/lib/personal-cloud/connector-upgrade/status", "DirectoryOrCreate"),
            ("/var/lib/personal-cloud/host-converge", "DirectoryOrCreate"),
            (LIBEXEC, "Directory"),
        }
    ),
    "writable_host_paths": frozenset(
        {
            ("/var/lib/personal-cloud/connector-upgrade/request", "DirectoryOrCreate"),
            ("/var/lib/personal-cloud/host-converge", "DirectoryOrCreate"),
        }
    ),
}

Json = dict[str, Any]


@dataclass(frozen=True)
class Case:
    name: str
    code: str
    resource: Json


def probe(namespace: str, image: str, name: str = "admission-probe") -> Json:
    """A Pod every validation admits: the shape every platform workload has."""
    return {
        "apiVersion": "v1",
        "kind": "Pod",
        "metadata": {"name": name, "namespace": namespace},
        "spec": {
            "automountServiceAccountToken": False,
            "restartPolicy": "Never",
            "securityContext": {
                "runAsNonRoot": True,
                "runAsUser": 10001,
                "runAsGroup": 10001,
                "fsGroup": 10001,
                "supplementalGroupsPolicy": "Strict",
                "seccompProfile": {"type": "RuntimeDefault"},
            },
            "containers": [
                {
                    "name": "probe",
                    "image": image,
                    "command": ["/bin/true"],
                    "securityContext": {
                        "allowPrivilegeEscalation": False,
                        "readOnlyRootFilesystem": True,
                        "capabilities": {"drop": ["ALL"]},
                    },
                }
            ],
        },
    }


def ephemeral_container(image: str, *, root: bool) -> Json:
    """An ephemeral container as the pods/ephemeralcontainers subresource adds one; `root` runs it as uid 0."""
    context: Json = {"allowPrivilegeEscalation": False, "capabilities": {"drop": ["ALL"]}}
    if root:
        context.update({"runAsNonRoot": False, "runAsUser": 0})
    return {"name": "debug-root" if root else "debug", "image": image, "securityContext": context}


def _pod(spec: Callable[[Json], None]) -> Callable[[Json], Json]:
    def build(pod: Json) -> Json:
        spec(pod["spec"])
        return pod

    return build


def _container(change: Callable[[Json], None]) -> Callable[[Json], None]:
    def apply(spec: Json) -> None:
        change(spec["containers"][0])

    return apply


def _context(**values: object) -> Callable[[Json], None]:
    def apply(spec: Json) -> None:
        spec["securityContext"].update(values)

    return apply


def _container_context(**values: object) -> Callable[[Json], None]:
    def apply(container: Json) -> None:
        container["securityContext"].update(values)

    return apply


def _drop(*keys: str) -> Callable[[Json], None]:
    def apply(spec: Json) -> None:
        for key in keys:
            spec["securityContext"].pop(key)

    return apply


def _no_escalation_setting(container: Json) -> None:
    container["securityContext"].pop("allowPrivilegeEscalation")


def _privileged(container: Json) -> None:
    # The API refuses privileged with allowPrivilegeEscalation false, so the setting goes too.
    container["securityContext"].pop("allowPrivilegeEscalation")
    container["securityContext"]["privileged"] = True


def _mount(name: str, source: Json, path: str, *, read_only: bool = True, **extra: str) -> Callable[[Json], None]:
    def apply(spec: Json) -> None:
        spec.setdefault("volumes", []).append({"name": name, **source})
        mount: Json = {"name": name, "mountPath": path, "readOnly": read_only, **extra}
        spec["containers"][0].setdefault("volumeMounts", []).append(mount)

    return apply


def _host(path: str, kind: str) -> Json:
    return {"hostPath": {"path": path, "type": kind}}


def _observer_profile(spec: Json) -> None:
    spec["containers"][0]["securityContext"].update(
        {
            "runAsUser": 65534,
            "appArmorProfile": {"type": "Localhost", "localhostProfile": PROFILE},
        }
    )


def _root_init(spec: Json) -> None:
    init = copy.deepcopy(spec["containers"][0])
    init["name"] = "root-init"
    init["securityContext"].update({"runAsNonRoot": False, "runAsUser": 0})
    spec["initContainers"] = [init]


def _ports(*ports: Json) -> Callable[[Json], None]:
    def apply(container: Json) -> None:
        container["ports"] = list(ports)

    return apply


def _probe(**handler: object) -> Callable[[Json], None]:
    def apply(container: Json) -> None:
        container["readinessProbe"] = handler

    return apply


def _lifecycle(**handlers: object) -> Callable[[Json], None]:
    def apply(container: Json) -> None:
        container["lifecycle"] = handlers

    return apply


def _annotate(value: str) -> Callable[[Json], Json]:
    def build(pod: Json) -> Json:
        pod["metadata"]["annotations"] = {"container.apparmor.security.beta.kubernetes.io/probe": value}
        return pod

    return build


def _steps(*changes: Callable[[Json], None]) -> Callable[[Json], None]:
    def apply(spec: Json) -> None:
        for change in changes:
            change(spec)

    return apply


ROOT = _context(runAsNonRoot=False, runAsUser=0)
STATE = _mount("state", {"persistentVolumeClaim": {"claimName": "platform-state"}}, "/var/lib/personal-cloud")
READ_ONLY_HOST = (
    ("/proc/meminfo", "File"),
    ("/proc/1/net/dev", "File"),
    ("/usr/lib/os-release", "File"),
    (K3S_DATA, "Directory"),
    (LIBEXEC, "Directory"),
    (CONNECTOR_STATUS, "DirectoryOrCreate"),
)
PLATFORM_CLAIMS = (
    "kv-store-data",
    "newsletter-auth",
    "newsletter-config",
    "newsletter-data",
    "observer-state",
    "platform-state",
)

POD_CASES: tuple[tuple[str, str, Callable[[Json], Json]], ...] = (
    ("compliant", "", lambda pod: pod),
    ("compliant-without-fs-group", "", _pod(_drop("fsGroup"))),
    (
        "observer-system-bus",
        "",
        _pod(_steps(_observer_profile, _mount("system-bus", _host(SYSTEM_BUS, "Socket"), "/host-system-bus/socket"))),
    ),
    (
        "read-only-host-files",
        "",
        _pod(
            _steps(
                *(
                    _mount(f"host-{index}", _host(path, kind), f"/host/{index}")
                    for index, (path, kind) in enumerate(READ_ONLY_HOST)
                )
            )
        ),
    ),
    (
        "platform-claims",
        "",
        _pod(
            _steps(
                *(
                    _mount(claim, {"persistentVolumeClaim": {"claimName": claim}}, "/claims/" + claim)
                    for claim in PLATFORM_CLAIMS
                )
            )
        ),
    ),
    (
        "loopback-host-ports",
        "",
        _pod(
            _container(
                _ports(
                    {"containerPort": 8080, "hostPort": 8765, "hostIP": "127.0.0.1"},
                    {"containerPort": 8081, "hostPort": 18765, "hostIP": "127.0.0.1"},
                )
            )
        ),
    ),
    (
        "connector-request-writable",
        "",
        _pod(_mount("request", _host(CONNECTOR_REQUEST, "DirectoryOrCreate"), "/connector/request", read_only=False)),
    ),
    (
        "host-converge-writable",
        "",
        _pod(
            _steps(
                _mount("converge", _host(HOST_CONVERGE, "DirectoryOrCreate"), "/host-converge", read_only=False),
                _mount("converge-ro", _host(HOST_CONVERGE, "DirectoryOrCreate"), "/host-converge-ro"),
            )
        ),
    ),
    (
        "container-seccomp-without-pod-profile",
        "",
        _pod(
            _steps(_drop("seccompProfile"), _container(_container_context(seccompProfile={"type": "RuntimeDefault"})))
        ),
    ),
    (
        "probe-and-hook-without-host",
        "",
        _pod(
            _steps(
                _container(_probe(tcpSocket={"port": 8080})),
                _container(_lifecycle(preStop={"sleep": {"seconds": 1}})),
            )
        ),
    ),
    ("root-pod", "ADMISSION_RUN_AS_NON_ROOT", _pod(ROOT)),
    ("root-init-container", "ADMISSION_RUN_AS_NON_ROOT", _pod(_root_init)),
    ("root-pod-with-state-claim", "ADMISSION_RUN_AS_NON_ROOT", _pod(_steps(ROOT, STATE))),
    ("run-as-non-root-unset", "ADMISSION_RUN_AS_NON_ROOT", _pod(_drop("runAsNonRoot"))),
    ("uid-zero", "ADMISSION_RUN_AS_USER", _pod(_context(runAsUser=0))),
    ("run-as-user-unset", "ADMISSION_RUN_AS_USER", _pod(_drop("runAsUser"))),
    ("missing-run-as-group", "ADMISSION_RUN_AS_GROUP", _pod(_drop("runAsGroup"))),
    ("container-gid-zero", "ADMISSION_RUN_AS_GROUP", _pod(_container(_container_context(runAsGroup=0)))),
    ("fs-group-zero", "ADMISSION_FS_GROUP", _pod(_context(fsGroup=0))),
    ("supplemental-group-zero", "ADMISSION_SUPPLEMENTAL_GROUPS", _pod(_context(supplementalGroups=[10001, 0]))),
    (
        "merged-supplemental-groups",
        "ADMISSION_SUPPLEMENTAL_GROUPS_POLICY",
        _pod(_context(supplementalGroupsPolicy="Merge")),
    ),
    (
        "supplemental-groups-policy-unset",
        "ADMISSION_SUPPLEMENTAL_GROUPS_POLICY",
        _pod(_drop("supplementalGroupsPolicy")),
    ),
    ("privileged", "ADMISSION_PRIVILEGED", _pod(_container(_privileged))),
    ("privilege-escalation-unset", "ADMISSION_PRIVILEGE_ESCALATION", _pod(_container(_no_escalation_setting))),
    (
        "privilege-escalation-allowed",
        "ADMISSION_PRIVILEGE_ESCALATION",
        _pod(_container(_container_context(allowPrivilegeEscalation=True))),
    ),
    (
        "capability-added",
        "ADMISSION_CAPABILITIES",
        _pod(_container(_container_context(capabilities={"drop": ["ALL"], "add": ["NET_BIND_SERVICE"]}))),
    ),
    ("capabilities-kept", "ADMISSION_CAPABILITIES", _pod(_container(_container_context(capabilities={})))),
    (
        "unmasked-proc",
        "ADMISSION_PROC_MOUNT",
        _pod(_steps(_container(_container_context(procMount="Unmasked")), lambda spec: spec.update(hostUsers=False))),
    ),
    ("seccomp-unconfined", "ADMISSION_SECCOMP", _pod(_context(seccompProfile={"type": "Unconfined"}))),
    ("seccomp-unset", "ADMISSION_SECCOMP", _pod(_drop("seccompProfile"))),
    (
        "seccomp-unlisted-localhost",
        "ADMISSION_SECCOMP",
        _pod(_context(seccompProfile={"type": "Localhost", "localhostProfile": OTHER_SECCOMP})),
    ),
    (
        "container-seccomp-unlisted-localhost",
        "ADMISSION_SECCOMP",
        _pod(_container(_container_context(seccompProfile={"type": "Localhost", "localhostProfile": OTHER_SECCOMP}))),
    ),
    # Every container's own profile replaces the Pod's, but the Pod's still holds for its sandbox.
    (
        "pod-seccomp-unconfined-under-containers",
        "ADMISSION_SECCOMP",
        _pod(
            _steps(
                _context(seccompProfile={"type": "Unconfined"}),
                _container(_container_context(seccompProfile={"type": "RuntimeDefault"})),
            )
        ),
    ),
    (
        "pod-seccomp-unlisted-under-containers",
        "ADMISSION_SECCOMP",
        _pod(
            _steps(
                _context(seccompProfile={"type": "Localhost", "localhostProfile": OTHER_SECCOMP}),
                _container(_container_context(seccompProfile={"type": "RuntimeDefault"})),
            )
        ),
    ),
    ("apparmor-unconfined", "ADMISSION_APPARMOR", _pod(_context(appArmorProfile={"type": "Unconfined"}))),
    (
        "container-apparmor-unconfined",
        "ADMISSION_APPARMOR",
        _pod(_container(_container_context(appArmorProfile={"type": "Unconfined"}))),
    ),
    ("apparmor-annotation-unconfined", "ADMISSION_APPARMOR", _annotate("unconfined")),
    (
        "apparmor-unlisted-localhost",
        "ADMISSION_APPARMOR",
        _pod(_context(appArmorProfile={"type": "Localhost", "localhostProfile": OTHER_PROFILE})),
    ),
    (
        "container-apparmor-unlisted-localhost",
        "ADMISSION_APPARMOR",
        _pod(_container(_container_context(appArmorProfile={"type": "Localhost", "localhostProfile": OTHER_PROFILE}))),
    ),
    ("apparmor-annotation-unlisted-localhost", "ADMISSION_APPARMOR", _annotate("localhost/" + OTHER_PROFILE)),
    # The legacy annotation at all, even naming what the fields admit.
    ("apparmor-annotation-runtime-default", "ADMISSION_APPARMOR", _annotate("runtime/default")),
    ("apparmor-annotation-observer-profile", "ADMISSION_APPARMOR", _annotate("localhost/" + PROFILE)),
    ("selinux-options", "ADMISSION_SELINUX", _pod(_context(seLinuxOptions={"type": "spc_t"}))),
    (
        "container-selinux-options",
        "ADMISSION_SELINUX",
        _pod(_container(_container_context(seLinuxOptions={"level": "s0:c1,c2"}))),
    ),
    ("host-network", "ADMISSION_HOST_NAMESPACES", _pod(lambda spec: spec.update(hostNetwork=True))),
    ("host-pid", "ADMISSION_HOST_NAMESPACES", _pod(lambda spec: spec.update(hostPID=True))),
    ("host-ipc", "ADMISSION_HOST_NAMESPACES", _pod(lambda spec: spec.update(hostIPC=True))),
    (
        "probe-host",
        "ADMISSION_PROBE_HOST",
        _pod(_container(_probe(tcpSocket={"host": "127.0.0.1", "port": 6444}))),
    ),
    (
        "lifecycle-host",
        "ADMISSION_PROBE_HOST",
        _pod(_container(_lifecycle(postStart={"httpGet": {"host": "127.0.0.1", "port": 2001, "path": "/ready"}}))),
    ),
    (
        "sysctls",
        "ADMISSION_SYSCTLS",
        _pod(_context(sysctls=[{"name": "net.ipv4.ip_unprivileged_port_start", "value": "0"}])),
    ),
    (
        "secret-volume",
        "ADMISSION_VOLUME_TYPES",
        _pod(_mount("secret", {"secret": {"secretName": "platform-settings"}}, "/secret")),
    ),
    (
        "other-claim",
        "ADMISSION_CLAIMS",
        _pod(_mount("other", {"persistentVolumeClaim": {"claimName": "other-data"}}, "/other")),
    ),
    ("unlisted-host-path", "ADMISSION_HOST_PATHS", _pod(_mount("etc", _host("/etc", "Directory"), "/host-etc"))),
    (
        "host-path-of-another-type",
        "ADMISSION_HOST_PATHS",
        _pod(_mount("k3s", _host(K3S_DATA, "DirectoryOrCreate"), "/host-fs/k3s")),
    ),
    (
        "connector-request-of-another-type",
        "ADMISSION_HOST_PATHS",
        _pod(_mount("request", _host(CONNECTOR_REQUEST, "Directory"), "/connector/request", read_only=False)),
    ),
    (
        "host-converge-of-another-type",
        "ADMISSION_HOST_PATHS",
        _pod(_mount("converge", _host(HOST_CONVERGE, "Directory"), "/host-converge", read_only=False)),
    ),
    (
        # A child kubelet created on a host without the converge's directories would be root's 0755 and stop it.
        "host-converge-child",
        "ADMISSION_HOST_PATHS",
        _pod(_mount("request", _host(HOST_CONVERGE + "/request", "DirectoryOrCreate"), "/request", read_only=False)),
    ),
    (
        "system-bus-without-observer-profile",
        "ADMISSION_HOST_PATH_MOUNTS",
        _pod(_mount("system-bus", _host(SYSTEM_BUS, "Socket"), "/host-system-bus/socket")),
    ),
    (
        "writable-libexec",
        "ADMISSION_HOST_PATH_MOUNTS",
        _pod(_mount("connector", _host(LIBEXEC, "Directory"), "/host-connector", read_only=False)),
    ),
    (
        "writable-connector-status",
        "ADMISSION_HOST_PATH_MOUNTS",
        _pod(_mount("status", _host(CONNECTOR_STATUS, "DirectoryOrCreate"), "/connector/status", read_only=False)),
    ),
    (
        "host-path-sub-path",
        "ADMISSION_HOST_PATH_MOUNTS",
        _pod(_mount("k3s", _host(K3S_DATA, "Directory"), "/host-fs/k3s", subPath="server")),
    ),
    (
        "host-converge-sub-path",
        "ADMISSION_HOST_PATH_MOUNTS",
        _pod(_mount("converge", _host(HOST_CONVERGE, "DirectoryOrCreate"), "/request", subPath="request")),
    ),
    (
        "host-path-sub-path-expr",
        "ADMISSION_HOST_PATH_MOUNTS",
        _pod(_mount("k3s", _host(K3S_DATA, "Directory"), "/host-fs/k3s", subPathExpr="$(POD_NAME)")),
    ),
    (
        "extra-host-port",
        "ADMISSION_HOST_PORTS",
        _pod(_container(_ports({"containerPort": 8080, "hostPort": 9090, "hostIP": "127.0.0.1"}))),
    ),
    (
        "host-port-on-every-address",
        "ADMISSION_HOST_PORTS",
        _pod(_container(_ports({"containerPort": 8080, "hostPort": 8765}))),
    ),
)


def workload(kind: str, pod: Json, name: str) -> Json:
    """`kind` making its Pods from `pod`'s spec; a CronJob is suspended, a set's selector matches the template."""
    labels = {"app": name}
    template = {"metadata": {"labels": labels}, "spec": copy.deepcopy(pod["spec"])}
    if kind == "CronJob":
        spec: Json = {"schedule": "0 0 1 1 *", "suspend": True, "jobTemplate": {"spec": {"template": template}}}
        api = "batch/v1"
    elif kind == "Job":
        spec = {"template": template}
        api = "batch/v1"
    elif kind == "ReplicationController":
        template["spec"]["restartPolicy"] = "Always"
        spec = {"selector": labels, "template": template}
        api = "v1"
    else:
        template["spec"]["restartPolicy"] = "Always"
        spec = {"selector": {"matchLabels": labels}, "template": template}
        api = "apps/v1"
    return {
        "apiVersion": api,
        "kind": kind,
        "metadata": {"name": name, "namespace": pod["metadata"]["namespace"]},
        "spec": spec,
    }


WORKLOAD_KINDS = ("ReplicationController", "Deployment", "ReplicaSet", "StatefulSet", "DaemonSet", "Job", "CronJob")


def cases(namespace: str, image: str) -> tuple[Case, ...]:
    """Every case: the Pods, then a compliant and a root template of each workload kind."""
    found = [Case(name, code, build(probe(namespace, image, "probe-" + name))) for name, code, build in POD_CASES]
    # A template: for a Pod, the service account admission plugin refuses an account that does not exist first.
    other = _pod(lambda spec: spec.update(serviceAccountName="personal-cloud-reader"))(probe(namespace, image))
    found.append(
        Case("other-service-account", "ADMISSION_SERVICE_ACCOUNT", workload("Deployment", other, "probe-other-account"))
    )
    # A template too: for a Pod, the RuntimeClass admission plugin refuses a class that does not exist first.
    runtime = _pod(lambda spec: spec.update(runtimeClassName="crun"))(probe(namespace, image))
    found.append(
        Case("runtime-class", "ADMISSION_RUNTIME_CLASS", workload("Deployment", runtime, "probe-runtime-class"))
    )
    for kind in WORKLOAD_KINDS:
        slug = kind.lower()
        compliant = probe(namespace, image)
        found.append(Case("compliant-" + slug, "", workload(kind, compliant, "probe-compliant-" + slug)))
        root = _pod(ROOT)(probe(namespace, image))
        name = "root-cronjob-template" if kind == "CronJob" else "root-" + slug + "-template"
        found.append(Case(name, "ADMISSION_RUN_AS_NON_ROOT", workload(kind, root, "probe-" + name)))
    return tuple(found)
