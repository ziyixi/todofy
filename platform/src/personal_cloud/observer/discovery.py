"""Bounded, labelled Deployment readiness and CronJob outcomes, independent of releases and metrics-server."""

from __future__ import annotations

import re

from kubernetes import client as sdk
from kubernetes.client.exceptions import ApiException
from urllib3.exceptions import HTTPError

from ..deployment.kubernetes import Client
from .metrics import (
    WORKLOAD_KEY,
    WORKLOAD_LABEL,
    current_pods,
    pod_aliases,
    workload_key,
)

MAX_OBJECTS = 64
MAX_COUNT = 2**31 - 1
# Rows in one report (contracts/fleet-report-v1): every labelled Deployment and CronJob, within the 16 KiB report.
# The contract's bounds: Deployments in `workloads`, CronJobs in `jobs`.
MAX_DEPLOYMENTS = 16
MAX_JOBS = 24
# The app a workload belongs to: its app.toml id (tools/service-catalog/completeness.py checks every manifest).
PART_OF_LABEL = "app.kubernetes.io/part-of"
TIMESTAMP = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z")
LIST_PATHS = ("/apis/apps/v1/deployments", "/api/v1/pods", "/apis/batch/v1/cronjobs")
# A container waiting on its image: the registry refused or failed the pull (kubelet retries with back-off).
PULL_FAILURES = frozenset({"ErrImagePull", "ImagePullBackOff"})
# Why a failed Pod ended (contracts/fleet-report-v1 `last_failure`): its own reason (evicted, or past the Pod's
# deadline) first, else its container's (the memory limit), else any other non-zero exit.
POD_FAILURES = {"Evicted": "evicted", "DeadlineExceeded": "deadline_exceeded"}
CONTAINER_FAILURES = {"OOMKilled": "oom_killed"}
MAX_EXIT_CODE = 255


class DiscoveryClient(Client):
    """Only four fixed all-namespace list reads (the Pods twice: current, and failed), with the existing rotating
    identity and TLS."""

    def _list(self, path: str, timeout: float, *, failed: bool = False) -> object:
        with self.lock:
            if self._api is None:
                self._api = sdk.ApiClient(self._configuration())
            return self._api.call_api(
                path,
                "GET",
                query_params=[
                    ("labelSelector", WORKLOAD_LABEL),
                    ("limit", MAX_OBJECTS),
                ]
                + (
                    [
                        (
                            "fieldSelector",
                            "status.phase=Failed" if failed else "status.phase!=Succeeded,status.phase!=Failed",
                        )
                    ]
                    if path == "/api/v1/pods"
                    else []
                ),
                header_params={"Accept": "application/json"},
                response_types_map={200: "object"},
                auth_settings=["BearerToken"],
                _return_http_data_only=True,
                _request_timeout=(3, timeout),
            )

    def objects(self, *, timeout: float = 8) -> tuple[object, object, object, object]:
        """Deployments, Pods, CronJobs and failed Pods; None for a list that could not be read. CronJobs fail alone: a
        cluster role that predates them still yields the Deployments (an incomplete inventory); failed Pods only say
        why a CronJob's last run failed, so they fail alone too."""
        errors = (ApiException, HTTPError, OSError, ValueError, TypeError)
        try:
            deployments, pods = (self._list(path, timeout) for path in LIST_PATHS[:2])
        except errors:
            return None, None, None, None
        try:
            cronjobs = self._list(LIST_PATHS[2], timeout)
        except errors:
            cronjobs = None
        try:
            failed = self._list(LIST_PATHS[1], timeout, failed=True)
        except errors:
            failed = None
        return deployments, pods, cronjobs, failed


def _count(value: object) -> bool:
    return type(value) is int and 0 <= value <= MAX_COUNT


def _items(value: object, *, pods: bool = False) -> tuple[list | None, bool]:
    if not isinstance(value, dict) or not isinstance(value.get("items"), list):
        return None, False
    metadata = value.get("metadata", {})
    if not isinstance(metadata, dict):
        return None, False
    items = current_pods(value["items"]) if pods else value["items"]
    truncated = len(items) > MAX_OBJECTS or bool(metadata.get("continue"))
    return items[:MAX_OBJECTS], truncated


def _pod_status(pod: dict) -> tuple[str, int]:
    status = pod.get("status", {})
    phase = status.get("phase")
    containers = status.get("containerStatuses", [])
    init = status.get("initContainerStatuses", [])
    if not isinstance(containers, list) or not isinstance(init, list):
        raise TypeError("invalid_pod_status")
    restarts = sum(item.get("restartCount", 0) for item in containers + init)
    if not _count(restarts) or any(not _count(item.get("restartCount", 0)) for item in containers + init):
        raise ValueError("invalid_pod_restarts")
    if phase == "Pending":
        return "starting", restarts
    if phase != "Running" or not containers:
        return "unknown", restarts
    conditions = status.get("conditions", [])
    ready = any(item.get("type") == "Ready" and item.get("status") == "True" for item in conditions) and all(
        item.get("ready") is True for item in containers
    )
    return "ready" if ready else "degraded", restarts


def _pull_failed(pods: list[dict]) -> bool:
    """Whether a current Pod has a container or init container waiting on its image; malformed statuses count as no."""
    for pod in pods:
        status = pod.get("status") if isinstance(pod, dict) else None
        if not isinstance(status, dict):
            continue
        for name in ("initContainerStatuses", "containerStatuses"):
            containers = status.get(name)
            for container in containers if isinstance(containers, list) else ():
                state = container.get("state") if isinstance(container, dict) else None
                waiting = state.get("waiting") if isinstance(state, dict) else None
                if isinstance(waiting, dict) and waiting.get("reason") in PULL_FAILURES:
                    return True
    return False


def _observation(deployment: dict, pods: list[dict], key: str) -> dict[str, object]:
    row: dict[str, object] = {
        "workload_key": key,
        "state": "unknown",
        "readiness_probe": False,
    }
    try:
        if deployment.get("kind", "Deployment") != "Deployment":
            return row
        spec, status = deployment["spec"], deployment.get("status", {})
        containers = spec["template"]["spec"]["containers"]
        if not isinstance(containers, list) or not 1 <= len(containers) <= 16:
            return row
        row["readiness_probe"] = all(isinstance(container.get("readinessProbe"), dict) for container in containers)
        desired = spec.get("replicas", 1)
        ready = status.get("readyReplicas", 0)
        generation = deployment["metadata"].get("generation")
        observed = status.get("observedGeneration")
        if not all(_count(value) for value in (desired, ready)):
            return row
        row["desired_count"] = desired
        states = [_pod_status(pod) for pod in pods]
        ready_pods = sum(state == "ready" for state, _ in states)
        restarts = sum(restarts for _, restarts in states)
        if not _count(restarts):
            return row
        row.update(ready_count=ready_pods, restart_count=restarts)
        if not _count(generation) or not generation or not _count(observed):
            return row
        if observed > generation:
            return row
        failed = any(
            (condition.get("type") == "Progressing" and condition.get("status") == "False")
            or (condition.get("type") == "ReplicaFailure" and condition.get("status") == "True")
            for condition in status.get("conditions", [])
        )
        if desired > 0 and failed:
            row["state"] = "degraded"
        elif observed < generation:
            row["state"] = "starting"
        elif desired == 0:
            row["state"] = "stopped"
        elif any(state == "unknown" for state, _ in states):
            return row
        elif any(state == "degraded" for state, _ in states):
            row["state"] = "degraded"
        elif not states or any(state == "starting" for state, _ in states):
            row["state"] = "starting"
        elif ready >= desired and ready_pods >= desired:
            row["state"] = "ready"
        else:
            row["state"] = "degraded"
    except (AttributeError, KeyError, TypeError, ValueError):
        pass
    return row


def _time(value: object) -> str | None:
    return value if isinstance(value, str) and TIMESTAMP.fullmatch(value) else None


def _schedule(cronjob: dict, key: str) -> dict[str, object]:
    """A CronJob's last scheduled run: still running, succeeded, or not (a run whose schedule time is newer than the
    last success, with none running, failed). Suspended is stopped; never run yet is ready with no times."""
    row: dict[str, object] = {
        "workload_key": key,
        "state": "unknown",
        "readiness_probe": False,
    }
    try:
        spec, status = cronjob["spec"], cronjob.get("status", {})
        suspended = spec.get("suspend", False)
        active = status.get("active", [])
        if type(suspended) is not bool or not isinstance(active, list):
            return row
        scheduled, succeeded = (status.get(name) for name in ("lastScheduleTime", "lastSuccessfulTime"))
        if (scheduled is not None and _time(scheduled) is None) or (succeeded is not None and _time(succeeded) is None):
            return row
        row.update(suspended=suspended, active_count=min(len(active), MAX_COUNT))
        if scheduled is not None:
            row["last_schedule_time"] = scheduled
        if succeeded is not None:
            row["last_success_time"] = succeeded
        if active:
            row["state"] = "starting"
        elif scheduled is not None and (succeeded is None or succeeded < scheduled):
            row["state"] = "degraded"
        elif suspended:
            row["state"] = "stopped"
        else:
            row["state"] = "ready"
    except (AttributeError, KeyError, TypeError, ValueError):
        pass
    return row


def _failure(pod: dict) -> tuple[str | None, int | None]:
    """(last_failure, last_exit_code) of a failed Pod; None for what it does not say."""
    status = pod.get("status")
    if not isinstance(status, dict):
        return None, None
    pod_reason = status.get("reason")
    reason = POD_FAILURES.get(pod_reason) if isinstance(pod_reason, str) else None
    code = None
    containers = status.get("containerStatuses")
    for container in containers if isinstance(containers, list) else ():
        state = container.get("state") if isinstance(container, dict) else None
        terminated = state.get("terminated") if isinstance(state, dict) else None
        if not isinstance(terminated, dict):
            continue
        exit_code = terminated.get("exitCode")
        if type(exit_code) is not int or exit_code == 0:
            continue
        code = exit_code if 0 < exit_code <= MAX_EXIT_CODE else None
        container_reason = terminated.get("reason")
        reason = reason or (
            CONTAINER_FAILURES.get(container_reason, "error") if isinstance(container_reason, str) else "error"
        )
        break
    return reason, code


def _last_failure(row: dict[str, object], failed: list[dict]) -> None:
    """Adds to a failed CronJob's row why its last run ended: the newest of its failed Pods that started after its last
    success. Rows whose run did not fail, and runs whose Pod is gone, say nothing."""
    if row.get("state") != "degraded":
        return
    since = row.get("last_success_time")
    newest: tuple[str, dict] | None = None
    for pod in failed:
        status = pod.get("status")
        started = _time(status.get("startTime")) if isinstance(status, dict) else None
        if started is None or (isinstance(since, str) and started <= since):
            continue
        if newest is None or started > newest[0]:
            newest = started, pod
    if newest is None:
        return
    reason, code = _failure(newest[1])
    if reason is not None:
        row["last_failure"] = reason
    if code is not None:
        row["last_exit_code"] = code


def _failed_by_key(failed: object) -> dict[tuple[str, str], list[dict]]:
    """Failed Pods by (namespace, workload alias); an unreadable or malformed list gives none."""
    items, _ = _items(failed)
    found: dict[tuple[str, str], list[dict]] = {}
    for pod in items or ():
        metadata = pod.get("metadata") if isinstance(pod, dict) else None
        if not isinstance(metadata, dict):
            continue
        key, namespace = workload_key(metadata.get("labels")), metadata.get("namespace")
        if key is not None and isinstance(namespace, str):
            found.setdefault((namespace, key), []).append(pod)
    return found


def _app(metadata: dict) -> str | None:
    labels = metadata.get("labels")
    app = labels.get(PART_OF_LABEL) if isinstance(labels, dict) else None
    return app if isinstance(app, str) and WORKLOAD_KEY.fullmatch(app) else None


def inventory(
    deployments: object, pods: object, cronjobs: object = None, failed: object = None
) -> tuple[dict[str, object], list]:
    """Public aliases, apps and counts only; return selected Pods separately for the metrics join. CronJobs that could
    not be read (None) leave the inventory incomplete; failed Pods (None when unread) only say why a CronJob failed."""
    unavailable: dict[str, object] = {"state": "unavailable", "workloads": [], "jobs": []}
    deployments, deployment_truncated = _items(deployments)
    pods, pod_truncated = _items(pods, pods=True)
    schedules, schedule_truncated = _items(cronjobs) if cronjobs is not None else ([], True)
    if deployments is None or pods is None or schedules is None:
        return unavailable, []
    # Partial lists cannot establish unique aliases or complete per-workload counts.
    if deployment_truncated or pod_truncated:
        return {"state": "truncated", "workloads": [], "jobs": []}, []
    selected = pod_aliases(pods)
    if selected is None:
        return unavailable, []
    namespaces = {key: namespace for (namespace, _), key in selected.items()}
    declared: dict[str, tuple[str, dict]] = {}
    for kind, items in (("deployment", deployments), ("cronjob", schedules)):
        for item in items:
            metadata = item.get("metadata") if isinstance(item, dict) else None
            if not isinstance(metadata, dict):
                return unavailable, []
            key = workload_key(metadata.get("labels"))
            namespace = metadata.get("namespace")
            if key is None or not isinstance(namespace, str) or not namespace or key in declared:
                return unavailable, []
            if key in namespaces and namespaces[key] != namespace:
                return unavailable, []
            namespaces[key] = namespace
            declared[key] = kind, item
    failures = _failed_by_key(failed)
    rows: dict[str, list] = {"deployment": [], "cronjob": []}
    for key, (kind, item) in sorted(declared.items()):
        # A CronJob's Pods carry its alias too, so a run waiting on its image shows on the CronJob's row.
        own = [pod for pod in pods if selected[pod["metadata"]["namespace"], pod["metadata"]["name"]] == key]
        row = _observation(item, own, key) if kind == "deployment" else _schedule(item, key)
        if kind == "cronjob":
            _last_failure(row, failures.get((namespaces[key], key), []))
        if _pull_failed(own):
            row["image_pull_failed"] = True
        app = _app(item["metadata"])
        if app is not None:
            row["app"] = app
        rows[kind].append(row)
    workloads, jobs = rows["deployment"], rows["cronjob"]
    complete = len(workloads) <= MAX_DEPLOYMENTS and len(jobs) <= MAX_JOBS and not schedule_truncated
    return {
        "state": "observed" if complete else "truncated",
        "workloads": workloads[:MAX_DEPLOYMENTS],
        "jobs": jobs[:MAX_JOBS],
    }, pods


def discover(namespace: str) -> tuple[dict[str, object], list]:
    client = DiscoveryClient(namespace)
    try:
        return inventory(*client.objects())
    finally:
        client.close()
