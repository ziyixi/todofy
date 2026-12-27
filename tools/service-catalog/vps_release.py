"""A VPS service's release, written out from its app.toml: `[deployment]`, `[[jobs]]`, what it calls and the volume
`[[platform.data]]` names (docs/service-kit.md "Releasing to the VPS").

catalog.py writes two things with it. platform/k3s/<app>/ is what runs: the Deployment with its Service and CronJobs,
the Kustomization that puts the released image in, and the file Deploy fills in. platform/flux/releases/<app>.yaml is
how Flux takes it. Every service gets the same hardening here, so no app.toml can leave it out. Standard library only.
"""

from __future__ import annotations

import json
import math
import re
from collections.abc import Mapping
from dataclasses import dataclass

from scheduled_jobs import LOOK_MARGIN_SECONDS, look_zone, looks

NAMESPACE = "personal-cloud"
USER = 10001
REGISTRY = "oci://ghcr.io/{repository}-platform"
HEADER = "# Generated from {app}/app.toml by tools/service-catalog/catalog.py; do not edit.\n"
# What the service and every program of `[deployment.programs]` say of themselves.
PROGRAM_REQUIRED = {"cpu", "memory"}
PROGRAM_FIELDS = PROGRAM_REQUIRED | {
    "command",
    "args",
    "before",
    "data",
    "config_maps",
    "env",
    "secrets",
    "secrets_from",
}
REQUIRED = PROGRAM_REQUIRED | {"ports", "stop_seconds"}
FIELDS = PROGRAM_FIELDS | REQUIRED | {"stop", "start_seconds", "tmp", "writable_root", "programs"}
FIELDS |= {"prepare", "after"}  # `after`, the releases that go first, is read by vps_jobs.py
PREPARE_FIELDS = ({"command", "secrets", "files"}, {"args", "secrets", "files"})
# Where the service reads what `[deployment.prepare]` wrote: in memory, and gone with the Pod.
PREPARED: dict = {"name": "prepared", "mountPath": "/run/prepared"}
NAME = re.compile(r"[a-z][a-z0-9-]{0,62}")
VARIABLE = re.compile(r"[A-Z][A-Z0-9_]{0,63}")
SECRET = re.compile(r"([a-z][a-z0-9-]{0,62})(\??)")
MOUNT = re.compile(r"(?:(?P<volume>[a-z][a-z0-9-]{0,62}):)?(?P<path>(?:/[a-z][a-z0-9-]*)+)(?P<read_only>:ro)?")
CONFIG_MAP = re.compile(r"(?P<name>[a-z][a-z0-9-]{0,62}):(?P<path>(?:/[a-z][a-z0-9-]*)+)(?P<optional>\?)?")
CPU = re.compile(r"[1-9]\d*m?")
SIZE = re.compile(r"[1-9]\d*(Mi|Gi)")
ARGUMENT = re.compile(r"[A-Za-z0-9][A-Za-z0-9._/:=-]{0,99}|--?[a-z][a-z0-9-]*")
# A plain YAML scalar that every parser reads as the string it is.
PLAIN = re.compile(r"[A-Za-z/][A-Za-z0-9_./@-]*(:[A-Za-z0-9_./@-]+)*")
RESERVED = {"true", "false", "yes", "no", "on", "off", "null", "y", "n"}
# What a job may use beside the service: it runs on the same machine, and the service answers meanwhile.
JOB_RESOURCES = {"requests": {"cpu": "50m", "memory": "128Mi"}, "limits": {"cpu": "500m", "memory": "512Mi"}}
# How often a service that names `start_seconds` is asked whether it has started.
START_CHECK_SECONDS = 5


class DeploymentError(ValueError):
    """Names the field that is wrong, never its value."""


@dataclass(frozen=True)
class Release:
    """What one service's manifests are written from."""

    app: str
    image: str
    declared: dict  # `deployment` below
    jobs: list[dict]  # scheduled_jobs.declared
    volumes: list[str]  # the claims `[[platform.data]]` names
    origins: Mapping[str, str]  # the variable with each called service's address
    repository: str  # the GitHub repository whose Deploy releases it


def _require(condition: bool, field: str) -> None:
    if not condition:
        raise DeploymentError(field)


def _table(value: object, key: re.Pattern[str], field: str) -> dict:
    if not isinstance(value, dict) or not all(key.fullmatch(name) for name in value):
        raise DeploymentError(field)
    return value


def _texts(value: object, pattern: re.Pattern[str], field: str, count: int | None = None) -> list[str]:
    valid = isinstance(value, list) and all(isinstance(item, str) and pattern.fullmatch(item) for item in value)
    if not isinstance(value, list) or not valid or (count is not None and len(value) != count):
        raise DeploymentError(field)
    return value


@dataclass(frozen=True)
class Mount:
    """One `data` entry: `<path>`, `<volume>:<path>` or `<volume>:<path>:ro`."""

    volume: str | None  # None: the app's only one
    path: str
    read_only: bool

    @property
    def name(self) -> str:
        return self.volume or "data"


@dataclass(frozen=True)
class ConfigMapMount:
    """One `config_maps` entry: `<name>:<path>` or `<name>:<path>?` (optional, always read-only)."""

    name: str
    path: str
    optional: bool


def _mount(value: str) -> Mount:
    found = MOUNT.fullmatch(value)
    assert found is not None  # _program has checked it
    return Mount(found["volume"], found["path"], found["read_only"] is not None)


def _config_map(value: str) -> ConfigMapMount:
    found = CONFIG_MAP.fullmatch(value)
    assert found is not None  # _program has checked it
    return ConfigMapMount(found["name"], found["path"], found["optional"] is not None)


def _program(raw: dict, where: str) -> dict:
    """The fields that the service and its other programs share."""
    env = _table(raw.get("env", {}), VARIABLE, f"{where}.env")
    _require(all(isinstance(value, str) for value in env.values()), f"{where}.env")
    secrets = _table(raw.get("secrets", {}), VARIABLE, f"{where}.secrets")
    _texts(list(secrets.values()), SECRET, f"{where}.secrets")
    data = _table(raw.get("data", {}), VARIABLE, f"{where}.data")
    mounts = [_mount(value) for value in _texts(list(data.values()), MOUNT, f"{where}.data")]
    _require(len({mount.name for mount in mounts}) == len(mounts), f"{where}.data")
    config_maps = _table(raw.get("config_maps", {}), VARIABLE, f"{where}.config_maps")
    cm_mounts = [_config_map(value) for value in _texts(list(config_maps.values()), CONFIG_MAP, f"{where}.config_maps")]
    all_names = [mount.name for mount in mounts] + [mount.name for mount in cm_mounts]
    _require(len(set(all_names)) == len(all_names), f"{where}.config_maps")
    _require(not (set(data) & set(config_maps)), f"{where}.config_maps")
    return {
        "command": _texts(raw.get("command", []), ARGUMENT, f"{where}.command"),
        "args": _texts(raw.get("args", []), ARGUMENT, f"{where}.args"),
        "before": _texts(raw.get("before", []), ARGUMENT, f"{where}.before"),
        "cpu": _texts(raw["cpu"], CPU, f"{where}.cpu", 2),
        "memory": _texts(raw["memory"], SIZE, f"{where}.memory", 2),
        "data": dict(zip(data, mounts, strict=True)),
        "config_maps": dict(zip(config_maps, cm_mounts, strict=True)),
        "env": env,
        "secrets": secrets,
        "secrets_from": _texts(raw.get("secrets_from", []), NAME, f"{where}.secrets_from"),
    }


def _prepare(raw: object, where: str) -> dict | None:
    """What runs before the service with secrets of its own, and the files it leaves, each by its variable's name."""
    if raw is None:
        return None
    if not isinstance(raw, dict) or set(raw) not in PREPARE_FIELDS:
        raise DeploymentError(f"{where} fields")
    secrets, files = (_table(raw[name], VARIABLE, f"{where}.{name}") for name in ("secrets", "files"))
    _texts(list(secrets.values()), SECRET, f"{where}.secrets")
    _texts(list(files.values()), NAME, f"{where}.files")
    _require(bool(files), f"{where}.files")
    run = {name: _texts(raw[name], ARGUMENT, f"{where}.{name}") for name in ("command", "args") if name in raw}
    paths = {name: f"{PREPARED['mountPath']}/{file}" for name, file in files.items()}
    return {"run": run, "secrets": secrets, "files": paths}


def _programs(raw: object, where: str) -> dict[str, dict]:
    programs = {}
    for name, item in _table(raw, NAME, where).items():
        known = isinstance(item, dict) and PROGRAM_REQUIRED <= set(item) <= PROGRAM_FIELDS
        _require(known, f"{where}.{name} fields")
        programs[name] = _program(item, f"{where}.{name}")
    return programs


def deployment(manifest: dict, app: str) -> dict | None:
    """The validated `[deployment]`, or None for an app without one."""
    raw = manifest.get("deployment")
    if raw is None:
        return None
    where = f"{app}.deployment"
    _require(manifest.get("target") == "vps", where)
    _require(isinstance(raw, dict) and REQUIRED <= set(raw) <= FIELDS, f"{where} fields")
    ports = _table(raw["ports"], NAME, f"{where}.ports")
    _require(bool(ports) and all(type(p) is int and 1024 <= p <= 65535 for p in ports.values()), f"{where}.ports")
    # Where the status API asks /healthz which release is running (platform/go/status/business.go).
    _require(next(iter(ports.values())) == 8080, f"{where}.ports (the first is 8080)")
    for name, least in (("stop_seconds", 1), ("start_seconds", 0)):
        _require(type(raw.get(name, 0)) is int and least <= raw.get(name, 0) <= 3600, f"{where}.{name}")
    tmp = raw.get("tmp")
    _require(tmp is None or (isinstance(tmp, str) and SIZE.fullmatch(tmp) is not None), f"{where}.tmp")
    _require(type(raw.get("writable_root", False)) is bool, f"{where}.writable_root")
    return _program(raw, where) | {
        "after": _texts(raw.get("after", []), NAME, f"{where}.after"),
        "ports": ports,
        "stop": _texts(raw.get("stop", []), ARGUMENT, f"{where}.stop"),
        "stop_seconds": raw["stop_seconds"],
        "start_seconds": raw.get("start_seconds", 0),
        "tmp": tmp,
        "writable_root": raw.get("writable_root", False),
        "programs": _programs(raw.get("programs", {}), f"{where}.programs"),
        "prepare": _prepare(raw.get("prepare"), f"{where}.prepare"),
    }


def mounted(declared: dict, volumes: list[str]) -> bool:
    """Whether the programs together mount exactly these volumes; a mount without a name is for the only one."""
    mounts = [mount for program in (declared, *declared["programs"].values()) for mount in program["data"].values()]
    if any(mount.volume is None for mount in mounts) and len(volumes) != 1:
        return False
    return {mount.volume or volumes[0] for mount in mounts} == set(volumes)


def _scalar(value: str | int | bool) -> str:
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, int):
        return str(value)
    plain = PLAIN.fullmatch(value) and value.lower() not in RESERVED
    return value if plain else json.dumps(value, ensure_ascii=False)


def yaml(value: object, indent: int = 0) -> str:
    """Block YAML of dicts, lists, strings, whole numbers and booleans, as Kubernetes manifests are written."""
    pad = " " * indent
    if isinstance(value, dict):
        lines = []
        for key, item in value.items():
            nested = isinstance(item, (dict, list)) and item
            lines.append(f"{pad}{key}:\n{yaml(item, indent + 2)}" if nested else f"{pad}{key}: {_leaf(item)}\n")
        return "".join(lines)
    if isinstance(value, list):
        return "".join(
            f"{pad}- {yaml(item, indent + 2).lstrip()}" if isinstance(item, dict) else f"{pad}- {_leaf(item)}\n"
            for item in value
        )
    raise TypeError(type(value).__name__)


def _leaf(value: object) -> str:
    if isinstance(value, (dict, list)):
        return "{}" if isinstance(value, dict) else "[]"
    if isinstance(value, (str, int)):
        return _scalar(value)
    raise TypeError(type(value).__name__)


def _request_variable(app: str) -> str:
    """How the running service learns which release it is."""
    return f"{app.upper().replace('-', '_')}_RELEASE_REQUEST_ID"


def _variables(values: dict[str, str], secrets: dict[str, str]) -> list[dict]:
    rows: list[dict] = [{"name": name, "value": value} for name, value in values.items()]
    for name, source in secrets.items():
        secret = source.removesuffix("?")
        reference = {"name": secret, "key": name} | ({"optional": True} if source != secret else {})
        rows.append({"name": name, "valueFrom": {"secretKeyRef": reference}})
    return rows


def _environment(release: Release, program: dict, *, service: bool) -> list[dict]:
    values = {name: mount.path for name, mount in program["data"].items()}
    values |= {name: mount.path for name, mount in program["config_maps"].items()}
    if release.declared["tmp"] is not None:
        values["TMPDIR"] = "/tmp"
    values |= program["env"]
    if program is release.declared:
        values |= release.origins
        values |= program["prepare"]["files"] if program["prepare"] else {}
    if service:
        values[_request_variable(release.app)] = "pending"
    return _variables(values, program["secrets"])


def _resources(program: dict) -> dict:
    return {
        name: {"cpu": program["cpu"][index], "memory": program["memory"][index]}
        for index, name in enumerate(("requests", "limits"))
    }


def _security(declared: dict) -> dict:
    security: dict = {"allowPrivilegeEscalation": False, "capabilities": {"drop": ["ALL"]}}
    return security if declared["writable_root"] else security | {"readOnlyRootFilesystem": True}


def _container(release: Release, name: str, program: dict, args: list[str], resources: dict) -> dict:
    """What the service, its other programs, their one-shot commands and its jobs have in common."""
    declared = release.declared
    mounts: list[dict] = [
        {"name": mount.name, "mountPath": mount.path} | ({"readOnly": True} if mount.read_only else {})
        for mount in program["data"].values()
    ]
    mounts += [
        {"name": mount.name, "mountPath": mount.path, "readOnly": True} for mount in program["config_maps"].values()
    ]
    mounts += [{"name": "tmp", "mountPath": "/tmp"}] if declared["tmp"] is not None else []
    mounts += [PREPARED | {"readOnly": True}] if program is declared and declared["prepare"] else []
    secrets = [{"secretRef": {"name": secret}} for secret in program["secrets_from"]]
    return {
        "name": name,
        "image": f"{release.app}-release",
        "imagePullPolicy": "IfNotPresent",
        **({"command": program["command"]} if program["command"] else {}),
        **({"args": args} if args else {}),
        **({"envFrom": secrets} if secrets else {}),
        "env": _environment(release, program, service=name == release.app),
        "securityContext": _security(declared),
        "resources": resources,
        **({"volumeMounts": mounts} if mounts else {}),
    }


def _prepare_container(release: Release, prepare: dict) -> dict:
    """The one container that holds the secrets of `[deployment.prepare]`; the service sees only the files it writes."""
    return {
        "name": "prepare",
        "image": f"{release.app}-release",
        "imagePullPolicy": "IfNotPresent",
        **prepare["run"],
        "env": _variables(prepare["files"], prepare["secrets"]),
        "securityContext": _security(release.declared),
        "resources": JOB_RESOURCES,
        "volumeMounts": [PREPARED],
    }


def _pod(release: Release, program: dict, containers: dict) -> dict:
    tmp = release.declared["tmp"]
    security: dict = {
        "runAsNonRoot": True,
        "runAsUser": USER,
        "runAsGroup": USER,
        "supplementalGroupsPolicy": "Strict",
        "seccompProfile": {"type": "RuntimeDefault"},
    }
    volumes: list[dict] = [
        {"name": mount.name, "persistentVolumeClaim": {"claimName": mount.volume or release.volumes[0]}}
        for mount in program["data"].values()
    ]
    volumes += [
        {
            "name": mount.name,
            "configMap": {"name": mount.name} | ({"optional": True} if mount.optional else {}),
        }
        for mount in program["config_maps"].values()
    ]
    if tmp is not None:
        volumes.append({"name": "tmp", "emptyDir": {"sizeLimit": tmp}})
    if program is release.declared and program["prepare"]:
        volumes.append({"name": PREPARED["name"], "emptyDir": {"medium": "Memory", "sizeLimit": "1Mi"}})
    return {
        "automountServiceAccountToken": False,
        # Without this Kubernetes sets <SERVICE>_PORT=tcp://<address>:<port> and the like in every Pod for every Service
        # of the namespace, over whatever a program means by such a name.
        "enableServiceLinks": False,
        "securityContext": security,
        **containers,
        **({"volumes": volumes} if volumes else {}),
    }


def _metadata(name: str, app: str) -> dict:
    return {
        "name": name,
        "labels": {"fleet.ziyixi.science/workload": name, "app.kubernetes.io/part-of": app},
    }


def _template(name: str, pod: dict) -> dict:
    return {"metadata": {"labels": {"app": name, "fleet.ziyixi.science/workload": name}}, "spec": pod}


def _deployment(release: Release, name: str, program: dict, main: dict, *, first: dict, stop: dict) -> dict:
    """`main` running all the time, once, after the program's one-shot commands; `first` is what `before` may use."""
    before, prepare = program["before"], program.get("prepare")
    commands = [_prepare_container(release, prepare)] if prepare else []
    commands += [_container(release, before[0], program, before, first)] if before else []
    containers = ({"initContainers": commands} if commands else {}) | {"containers": [main]}
    return {
        "apiVersion": "apps/v1",
        "kind": "Deployment",
        "metadata": _metadata(name, release.app),
        "spec": {
            "replicas": 1,
            "strategy": {"type": "Recreate"},
            "selector": {"matchLabels": {"app": name}},
            "template": _template(name, stop | _pod(release, program, containers)),
        },
    }


def _service_deployment(release: Release) -> dict:
    app, declared = release.app, release.declared
    ports = list(declared["ports"].items())
    probe = {"httpGet": {"path": "/healthz", "port": ports[0][1]}}
    starts = math.ceil(declared["start_seconds"] / START_CHECK_SECONDS)
    main = _container(release, app, declared, declared["args"], _resources(declared)) | {
        "ports": [{"name": name, "containerPort": port} for name, port in ports],
        **({"lifecycle": {"preStop": {"exec": {"command": declared["stop"]}}}} if declared["stop"] else {}),
        **(
            {"startupProbe": probe | {"periodSeconds": START_CHECK_SECONDS, "failureThreshold": starts}}
            if starts
            else {}
        ),
        "readinessProbe": probe | {"periodSeconds": 10},
        "livenessProbe": probe | {"periodSeconds": 30, "failureThreshold": 5},
    }
    stop = {"terminationGracePeriodSeconds": declared["stop_seconds"]}
    return _deployment(release, app, declared, main, first=JOB_RESOURCES, stop=stop)


def _workers(release: Release) -> dict[str, dict]:
    """The programs that run all the time beside the service, by the name of their Deployment; a job's own program is
    its CronJob's."""
    names = {f"{release.app}-{name}": program for name, program in release.declared["programs"].items()}
    return {name: program for name, program in names.items() if name not in {job["id"] for job in release.jobs}}


def _worker_deployment(release: Release, name: str, program: dict) -> dict:
    resources = _resources(program)
    main = _container(release, name.removeprefix(f"{release.app}-"), program, program["args"], resources)
    return _deployment(release, name, program, main, first=resources, stop={})


def _service(release: Release) -> dict:
    app, ports = release.app, release.declared["ports"]
    return {
        "apiVersion": "v1",
        "kind": "Service",
        "metadata": {"name": app},
        "spec": {
            "selector": {"app": app},
            "ports": [{"name": name, "port": port, "targetPort": port} for name, port in ports.items()],
        },
    }


def _cron_job(release: Release, job: dict) -> dict:
    """The job's hourly look: whether a run is due, how long it may take and when it is given up is the program's to
    decide from `[[jobs]]` (docs/jobs.md); the deadline here is for a run that does not end itself. It is the service's
    `job` command, with its data and settings, unless `[deployment.programs]` has a program of the job's name."""
    name = job["id"].removeprefix(f"{release.app}-")
    own = release.declared["programs"].get(name)
    _require(own is None or not own["before"], f"{release.app}.deployment.programs.{name}.before")
    if own is None:
        _require(release.declared["prepare"] is None, f"{release.app}.deployment.prepare with the job {name}")
        container = _container(release, name, release.declared, ["job", job["id"]], JOB_RESOURCES)
    else:
        container = _container(release, name, own, own["args"], _resources(own))
    pod = _pod(release, own or release.declared, {"restartPolicy": "Never", "containers": [container]})
    return {
        "apiVersion": "batch/v1",
        "kind": "CronJob",
        "metadata": _metadata(job["id"], release.app),
        "spec": {
            "schedule": looks(job),
            "timeZone": look_zone(job),
            "suspend": False,
            "concurrencyPolicy": "Forbid",
            "startingDeadlineSeconds": 1800,
            "successfulJobsHistoryLimit": 1,
            "failedJobsHistoryLimit": 1,
            "jobTemplate": {
                "spec": {
                    "activeDeadlineSeconds": job["timeout_minutes"] * 60 + 2 * LOOK_MARGIN_SECONDS,
                    "backoffLimit": 0,
                    "ttlSecondsAfterFinished": 86400,
                    "template": _template(job["id"], pod),
                }
            },
        },
    }


def _kustomization(release: Release) -> dict:
    """The released image goes into every container, the release's id into the service."""
    app = release.app
    pod = "spec.template.spec"
    images = []
    for name, program in {app: release.declared, **_workers(release)}.items():
        first = program["before"] or program.get("prepare")
        kinds = ["initContainers", "containers"] if first else ["containers"]
        paths = [f"{pod}.{kind}.*.image" for kind in kinds]
        images.append({"select": {"kind": "Deployment", "name": name}, "fieldPaths": paths})
    if release.jobs:
        paths = [f"spec.jobTemplate.{pod}.containers.*.image"]
        images.append({"select": {"kind": "CronJob"}, "fieldPaths": paths})
    request = f"{pod}.containers.[name={app}].env.[name={_request_variable(app)}].value"
    source = {"kind": "ConfigMap", "name": f"{app}-release"}
    return {
        "apiVersion": "kustomize.config.k8s.io/v1beta1",
        "kind": "Kustomization",
        "namespace": NAMESPACE,
        "resources": [f"{app}.yaml"],
        # The status API compares the running Pod with this ConfigMap.
        "configMapGenerator": [
            {"name": f"{app}-release", "envs": ["release.properties"], "options": {"disableNameSuffixHash": True}}
        ],
        "replacements": [
            {"source": source | {"fieldPath": "data.image"}, "targets": images},
            {
                "source": source | {"fieldPath": "data.request_id"},
                "targets": [{"select": {"kind": "Deployment", "name": app}, "fieldPaths": [request]}],
            },
        ],
    }


def manifests(release: Release) -> dict[str, str]:
    """Each file of platform/k3s/<app>/ that the declaration makes, by name."""
    workers = [_worker_deployment(release, name, program) for name, program in _workers(release).items()]
    jobs = [_cron_job(release, job) for job in release.jobs]
    objects = [_service_deployment(release), _service(release), *workers, *jobs]
    header = HEADER.format(app=release.app)
    return {
        f"{release.app}.yaml": header + "---\n".join(yaml(item) for item in objects),
        "kustomization.yaml": header + yaml(_kustomization(release)),
        # Deploy fills in the release's own values (tools/flux-release/prepare_release.py).
        "release.properties": f"source_sha={'0' * 40}\nimage={release.image}@sha256:{'0' * 64}\n"
        "request_id=00000000-0000-4000-8000-000000000000\nphase=activated\n",
    }


def _flux_timeout(release: Release) -> str:
    """How long a release may take: the old Pod's stop, then the start and at least four minutes, in steps of five."""
    minutes = (release.declared["stop_seconds"] + release.declared["start_seconds"]) / 60 + 4
    return f"{math.ceil(minutes / 5) * 5}m"


def flux_release(release: Release) -> str:
    """platform/flux/releases/<app>.yaml: where the service's artifact is, who must have attested it, and as whom Flux
    applies it (platform/flux/README.md)."""
    metadata = {"name": release.app, "namespace": "flux-system"}
    workflow = re.escape(f"https://github.com/{release.repository}/.github/workflows/deploy.yml")
    identity = {
        "issuer": r"^https://token\.actions\.githubusercontent\.com$",
        "subject": f"^{workflow}@refs/heads/main$",
    }
    source = {
        "apiVersion": "source.toolkit.fluxcd.io/v1",
        "kind": "OCIRepository",
        "metadata": metadata,
        "spec": {
            "interval": "1m",
            "url": REGISTRY.format(repository=release.repository),
            "ref": {"tag": f"release-{release.app}"},
            "verify": {"provider": "cosign", "matchOIDCIdentity": [identity]},
        },
    }
    applied = {
        "apiVersion": "kustomize.toolkit.fluxcd.io/v1",
        "kind": "Kustomization",
        # Fleet shows by these labels whether the release arrived.
        "metadata": metadata | {"labels": _metadata(f"{release.app}-delivery", release.app)["labels"]},
        "spec": {
            "serviceAccountName": NAMESPACE,
            "sourceRef": {"kind": "OCIRepository", "name": release.app},
            "path": "./",
            "targetNamespace": NAMESPACE,
            # A changed artifact applies at once; between changes this is how often drift is put back.
            "interval": "10m",
            "retryInterval": "1m",
            "timeout": _flux_timeout(release),
            "wait": True,
            "prune": True,
            # Removing the Kustomization leaves the running service alone.
            "deletionPolicy": "Orphan",
        },
    }
    return HEADER.format(app=release.app) + yaml(source) + "---\n" + yaml(applied)
