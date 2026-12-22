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

from scheduled_jobs import LOOK_MARGIN_SECONDS, looks

NAMESPACE = "personal-cloud"
USER = 10001
REGISTRY = "oci://ghcr.io/{repository}-platform"
HEADER = "# Generated from {app}/app.toml by tools/service-catalog/catalog.py; do not edit.\n"
FIELDS = {"args", "before", "ports", "stop_seconds", "cpu", "memory", "tmp", "data", "env", "secrets", "writable_root"}
FIELDS |= {"after"}  # read by vps_jobs.py: the releases that go first
REQUIRED = {"ports", "stop_seconds", "cpu", "memory"}
NAME = re.compile(r"[a-z][a-z0-9-]{0,62}")
VARIABLE = re.compile(r"[A-Z][A-Z0-9_]{0,63}")
SECRET = re.compile(r"([a-z][a-z0-9-]{0,62})(\??)")
CPU = re.compile(r"[1-9]\d*m?")
SIZE = re.compile(r"[1-9]\d*(Mi|Gi)")
PATH = re.compile(r"(/[a-z][a-z0-9-]*)+")
ARGUMENT = re.compile(r"[A-Za-z0-9][A-Za-z0-9._/:=-]{0,99}|--?[a-z][a-z0-9-]*")
# A plain YAML scalar that every parser reads as the string it is.
PLAIN = re.compile(r"[A-Za-z/][A-Za-z0-9_./@-]*(:[A-Za-z0-9_./@-]+)*")
RESERVED = {"true", "false", "yes", "no", "on", "off", "null", "y", "n"}
# What a job may use beside the service: it runs on the same machine, and the service answers meanwhile.
JOB_RESOURCES = {"requests": {"cpu": "50m", "memory": "128Mi"}, "limits": {"cpu": "500m", "memory": "512Mi"}}


class DeploymentError(ValueError):
    """Names the field that is wrong, never its value."""


@dataclass(frozen=True)
class Release:
    """What one service's manifests are written from."""

    app: str
    image: str
    declared: dict  # `deployment` below
    jobs: list[dict]  # scheduled_jobs.declared
    volume: str | None  # the claim that holds its data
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
    # Where the status API asks /healthz which release is running (platform/src/personal_cloud/status_daemon/reader.py).
    _require(next(iter(ports.values())) == 8080, f"{where}.ports (the first is 8080)")
    _require(type(raw["stop_seconds"]) is int and 1 <= raw["stop_seconds"] <= 3600, f"{where}.stop_seconds")
    env = _table(raw.get("env", {}), VARIABLE, f"{where}.env")
    _require(all(isinstance(value, str) for value in env.values()), f"{where}.env")
    secrets = _table(raw.get("secrets", {}), VARIABLE, f"{where}.secrets")
    _texts(list(secrets.values()), SECRET, f"{where}.secrets")
    data = _table(raw.get("data", {}), VARIABLE, f"{where}.data")
    _require(len(data) <= 1, f"{where}.data")
    _texts(list(data.values()), PATH, f"{where}.data")
    tmp = raw.get("tmp")
    _require(tmp is None or (isinstance(tmp, str) and SIZE.fullmatch(tmp) is not None), f"{where}.tmp")
    _require(type(raw.get("writable_root", False)) is bool, f"{where}.writable_root")
    return {
        "after": _texts(raw.get("after", []), NAME, f"{where}.after"),
        "args": _texts(raw.get("args", []), ARGUMENT, f"{where}.args"),
        "before": _texts(raw.get("before", []), ARGUMENT, f"{where}.before"),
        "ports": ports,
        "stop_seconds": raw["stop_seconds"],
        "cpu": _texts(raw["cpu"], CPU, f"{where}.cpu", 2),
        "memory": _texts(raw["memory"], SIZE, f"{where}.memory", 2),
        "tmp": tmp,
        "data": data,
        "env": env,
        "secrets": secrets,
        "writable_root": raw.get("writable_root", False),
    }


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


def _environment(release: Release, *, service: bool) -> list[dict]:
    declared = release.declared
    values = dict(declared["data"])
    if declared["tmp"] is not None:
        values["TMPDIR"] = "/tmp"
    values |= declared["env"] | dict(release.origins)
    if service:
        values[_request_variable(release.app)] = "pending"
    rows: list[dict] = [{"name": name, "value": value} for name, value in values.items()]
    for name, source in declared["secrets"].items():
        secret = source.removesuffix("?")
        reference = {"name": secret, "key": name} | ({"optional": True} if source != secret else {})
        rows.append({"name": name, "valueFrom": {"secretKeyRef": reference}})
    return rows


def _container(release: Release, name: str, args: list[str]) -> dict:
    """What the service, its one-shot command and its jobs have in common."""
    declared = release.declared
    mounts = [{"name": "data", "mountPath": path} for path in declared["data"].values()]
    mounts += [{"name": "tmp", "mountPath": "/tmp"}] if declared["tmp"] is not None else []
    security: dict = {"allowPrivilegeEscalation": False, "capabilities": {"drop": ["ALL"]}}
    if not declared["writable_root"]:
        security["readOnlyRootFilesystem"] = True
    return {
        "name": name,
        "image": f"{release.app}-release",
        "imagePullPolicy": "IfNotPresent",
        **({"args": args} if args else {}),
        "env": _environment(release, service=name == release.app),
        "securityContext": security,
        "resources": JOB_RESOURCES,
        **({"volumeMounts": mounts} if mounts else {}),
    }


def _pod(release: Release, containers: dict) -> dict:
    volume, tmp = release.volume, release.declared["tmp"]
    security: dict = {
        "runAsNonRoot": True,
        "runAsUser": USER,
        "runAsGroup": USER,
        "supplementalGroupsPolicy": "Strict",
        "seccompProfile": {"type": "RuntimeDefault"},
    }
    volumes: list[dict] = [{"name": "data", "persistentVolumeClaim": {"claimName": volume}}] if volume else []
    if tmp is not None:
        volumes.append({"name": "tmp", "emptyDir": {"sizeLimit": tmp}})
    return {
        "automountServiceAccountToken": False,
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


def _service_deployment(release: Release) -> dict:
    app, declared = release.app, release.declared
    ports = list(declared["ports"].items())
    probe = {"httpGet": {"path": "/healthz", "port": ports[0][1]}}
    main = _container(release, app, declared["args"]) | {
        "ports": [{"name": name, "containerPort": port} for name, port in ports],
        "resources": {
            "requests": {"cpu": declared["cpu"][0], "memory": declared["memory"][0]},
            "limits": {"cpu": declared["cpu"][1], "memory": declared["memory"][1]},
        },
        "readinessProbe": probe | {"periodSeconds": 10},
        "livenessProbe": probe | {"periodSeconds": 30, "failureThreshold": 5},
    }
    before = declared["before"]
    first = {"initContainers": [_container(release, before[0], before)]} if before else {}
    pod = _pod(release, first | {"containers": [main]})
    return {
        "apiVersion": "apps/v1",
        "kind": "Deployment",
        "metadata": _metadata(app, app),
        "spec": {
            "replicas": 1,
            "strategy": {"type": "Recreate"},
            "selector": {"matchLabels": {"app": app}},
            "template": _template(app, {"terminationGracePeriodSeconds": declared["stop_seconds"]} | pod),
        },
    }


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
    decide from `[[jobs]]` (docs/jobs.md); the deadline here is for a run that does not end itself."""
    container = _container(release, job["id"].removeprefix(f"{release.app}-"), ["job", job["id"]])
    pod = _pod(release, {"restartPolicy": "Never", "containers": [container]})
    return {
        "apiVersion": "batch/v1",
        "kind": "CronJob",
        "metadata": _metadata(job["id"], release.app),
        "spec": {
            "schedule": looks(job),
            "timeZone": "Etc/UTC",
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
    kinds = ["initContainers", "containers"] if release.declared["before"] else ["containers"]
    images = [{"select": {"kind": "Deployment"}, "fieldPaths": [f"{pod}.{kind}.*.image" for kind in kinds]}]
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
                "targets": [{"select": {"kind": "Deployment"}, "fieldPaths": [request]}],
            },
        ],
    }


def manifests(release: Release) -> dict[str, str]:
    """Each file of platform/k3s/<app>/ that the declaration makes, by name."""
    objects = [_service_deployment(release), _service(release), *(_cron_job(release, job) for job in release.jobs)]
    header = HEADER.format(app=release.app)
    return {
        f"{release.app}.yaml": header + "---\n".join(yaml(item) for item in objects),
        "kustomization.yaml": header + yaml(_kustomization(release)),
        # Deploy fills in the release's own values (tools/flux-release/prepare_release.py).
        "release.properties": f"source_sha={'0' * 40}\nimage={release.image}@sha256:{'0' * 64}\n"
        "request_id=00000000-0000-4000-8000-000000000000\nphase=activated\n",
    }


def _flux_timeout(release: Release) -> str:
    """How long a release may take: the old Pod's stop, then at least four minutes to start, in steps of five."""
    minutes = release.declared["stop_seconds"] / 60 + 4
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
        # Fleet shows by these whether the release arrived (platform/src/personal_cloud/observer/deliveries.py).
        "metadata": metadata
        | {
            "labels": {
                "app.kubernetes.io/part-of": release.app,
                "fleet.ziyixi.science/workload": f"{release.app}-delivery",
            }
        },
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
