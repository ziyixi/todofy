"""Content-free host observer. No SSH, models, mail, logs or remote commands."""

from __future__ import annotations

import datetime as dt
import json
import os
import re
import tempfile
import urllib.parse
import uuid
from pathlib import Path
from typing import Any

from ziyixi_proto.fleet.telemetry.v1.host_report_pb import (
    HostReport,
    NodeMetrics,
    WorkloadInventory,
)
from ziyixi_proto.platform.runtime.v1.runtime_pb import NodeStatus
from ziyixi_proto.wire_json import from_wire, to_wire

from ..deployment.kubernetes import Client, DependencyUnavailable
from .deliveries import deliveries, with_deliveries
from .discovery import MAX_JOBS, TIMESTAMP, discover
from .host_components import host_components
from .metrics import WORKLOAD_KEY, host_disk_percent, host_memory, node_metrics
from .newsletter_outcomes import configuration, daily_run, outcomes
from .provenance import source_sha
from .systemd_snapshot import configured_daemons, legacy_daemons
from .systemd_snapshot import read as systemd_snapshot
from .transport import ObserverError, _request

# What one report remembers for the next, a time by alias, each in its own file of FLEET_STATE_DIR: the CronJobs that a
# run outside their schedule repaired (discovery.py), and the deliveries that were refused (deliveries.py).
RECOVERED_CRONJOBS = "cronjob-success"
REFUSED_DELIVERIES = "delivery-refused"


def _now() -> str:
    return dt.datetime.now(dt.UTC).isoformat(timespec="seconds").replace("+00:00", "Z")


def kube(env: dict[str, str], *, kubelet_versions: list[str] | None = None) -> dict[str, object]:
    """The cluster section; each node's kubelet version is appended to `kubelet_versions` when one is given."""
    unknown = {
        "state": "unknown",
        "ready_count": None,
        "desired_count": None,
        "restart_count": None,
    }
    namespace = env.get("FLEET_KUBE_NAMESPACE", "personal-cloud")
    if re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", namespace) is None:
        raise ObserverError("invalid_kube_namespace")
    try:
        client = Client(
            namespace,
            token_file="/var/run/secrets/kubernetes.io/serviceaccount/token",
            ca_file="/var/run/secrets/kubernetes.io/serviceaccount/ca.crt",
        )
        try:
            deploy = client.get("Deployment", "newsletter", timeout=8)
            nodes = client.nodes(timeout=8)
            pods = client.pods("newsletter", timeout=8)
        finally:
            client.close()
        if kubelet_versions is not None:
            kubelet_versions.extend(
                node.get("status", {}).get("nodeInfo", {}).get("kubeletVersion") for node in nodes.get("items", [])
            )
        status = deploy.get("status", {})
        spec = deploy.get("spec", {})
        ready = status.get("readyReplicas", 0)
        replicas = spec.get("replicas", 1)
        ready_nodes = bool(nodes.get("items")) and all(
            any(
                c.get("type") == "Ready" and c.get("status") == "True"
                for c in node.get("status", {}).get("conditions", [])
            )
            for node in nodes.get("items", [])
        )
        restarts = sum(
            c.get("restartCount", 0)
            for pod in pods.get("items", [])
            for c in pod.get("status", {}).get("containerStatuses", [])
        )
        return {
            "state": "ready" if ready_nodes and ready == replicas == 1 else "degraded",
            "ready_count": ready,
            "desired_count": replicas,
            "restart_count": restarts,
        }
    except (
        AttributeError,
        KeyError,
        OSError,
        TypeError,
        ValueError,
        DependencyUnavailable,
    ):
        return {**unknown, "state": "unavailable"}


def runtime_status(env: dict[str, str]) -> dict[str, object] | None:
    """Read the shared bounded RuntimeService contract, never a provider body."""
    try:
        url = env.get("FLEET_RUNTIME_URL", "http://platform-runtime:8080/api/v1/nodeStatus")
        parsed_url = urllib.parse.urlsplit(url)
        if (
            parsed_url.scheme != "http"
            or re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", parsed_url.hostname or "") is None
            or parsed_url.port != 8080
            or parsed_url.path != "/api/v1/nodeStatus"
            or parsed_url.username
            or parsed_url.password
            or parsed_url.query
            or parsed_url.fragment
        ):
            return None
        status, value = _request(url, limit=12_288)
        if status != 200:
            return None
        parsed = from_wire(NodeStatus, value, strict=True).message
        value = to_wire(parsed)
        if value["node_key"] != env.get("FLEET_HOST_KEY", "vps"):
            return None
        keys = [item["workload_key"] for item in value["workloads"]]
        if len(set(keys)) != len(keys) or keys != sorted(keys):
            return None
        now = dt.datetime.now(dt.UTC)
        snapshots = [value["observed_at"]]
        for workload in value["workloads"]:
            key = workload["workload_key"]
            if workload["name"] != "workloads/" + key:
                return None
            for target in (
                workload["release"]["desired"],
                workload["release"]["actual"],
            ):
                if target and target["workload_key"] != key:
                    return None
            snapshots.extend([workload["observed_at"], workload["release"]["observed_at"]])
        for timestamp in snapshots:
            observed = dt.datetime.fromisoformat(timestamp)
            age = (now - observed).total_seconds()
            if age < -120 or age > 60:
                return None
        return value
    except (ObserverError, KeyError, TypeError, ValueError):
        return None


def newsletter_daily_run(token: str) -> dict[str, object] | None:
    """How the newest scheduled run ended; an engine without the route, or any failure, leaves it out."""
    try:
        status, value = _request(
            "http://newsletter:8080/internal/monitoring/daily-run",
            headers={"Authorization": f"Bearer {token}"},
            limit=1024,
        )
    except ObserverError:
        return None
    return daily_run(status, value)


def newsletter(env: dict[str, str]) -> dict[str, object]:
    unknown: dict[str, object] = {
        "state": "unavailable",
        "worker_healthy": None,
        "drain_state": "unknown",
        "queued_count": None,
        "inflight_count": None,
        "unknown_count": None,
    }
    token = env.get("NEWSLETTER_MONITOR_TOKEN", "")
    if not token:
        return unknown
    try:
        status, value = _request(
            "http://newsletter:8080/internal/monitoring/status",
            headers={"Authorization": f"Bearer {token}"},
            limit=4096,
        )
        keys = {
            "version",
            "worker_healthy",
            "drain_state",
            "queued_count",
            "inflight_count",
            "unknown_count",
            "build_source_sha",
            "release_request_id",
        }
        if isinstance(value, dict) and value.get("version") == 2:
            keys.update({"unknown_by_kind", "unknown_revision", "latest_delivery"})
            if "config_sync" in value:
                keys.add("config_sync")
        if (
            status != 200
            or not isinstance(value, dict)
            or set(value) != keys
            or type(value["version"]) is not int
            or value["version"] not in {1, 2}
            or type(value["worker_healthy"]) is not bool
            or not isinstance(value["drain_state"], str)
            or value["drain_state"] not in {"active", "draining", "frozen"}
            or any(
                type(value[name]) is not int or not 0 <= value[name] <= 2147483647
                for name in ("queued_count", "inflight_count", "unknown_count")
            )
        ):
            return unknown
        extra = {}
        if value["version"] == 2:
            extra = outcomes(value)
            config = configuration(value.get("config_sync"))
            if config is not None:
                extra["config_sync"] = config
            run = newsletter_daily_run(token)
            if run is not None:
                extra["daily_run"] = run
        return {
            **extra,
            "state": "healthy" if value["worker_healthy"] else "unavailable",
            **{
                key: value[key]
                for key in (
                    "worker_healthy",
                    "drain_state",
                    "queued_count",
                    "inflight_count",
                    "unknown_count",
                )
            },
        }
    except ObserverError:
        return unknown


def resource_percentages() -> tuple[float | None, float | None]:
    """The host's disk and memory use, from the node metrics' own readings, so Fleet's alerts agree with its charts."""
    memory = None
    if (reading := host_memory()) is not None:
        memory = round((1 - reading["available_bytes"] / reading["total_bytes"]) * 100, 1)
    return host_disk_percent(), memory


def telemetry(namespace: str, pods: object = None) -> dict[str, object] | None:
    """Node metrics that already meet the strict contract; any failure leaves the heartbeat without them."""
    try:
        value = node_metrics(namespace, pods)
        if value is not None:
            from_wire(NodeMetrics, value, strict=True)
        return value
    except Exception:  # noqa: BLE001 — telemetry never costs the heartbeat, and its errors are not logged.
        return None


def components(kubelet_versions: list[str]) -> list[dict[str, str]] | None:
    """The pinned host components' states; any failure leaves the heartbeat without them."""
    try:
        return host_components(kubelet_versions)
    except Exception:  # noqa: BLE001 — an optional observation never costs the heartbeat.
        return None


def _remembered_path(env: dict[str, str], name: str) -> Path | None:
    directory = env.get("FLEET_STATE_DIR")
    return Path(directory) / f"{name}.json" if directory else None


def _load_remembered(env: dict[str, str], name: str) -> dict[str, str] | None:
    """What an earlier report left in FLEET_STATE_DIR under `name`: a time by alias; None when no state dir is set."""
    path = _remembered_path(env, name)
    if path is None:
        return None
    try:
        raw = json.loads(path.read_text())
    except (OSError, ValueError):
        return {}
    if not isinstance(raw, dict):
        return {}
    return {
        key: value
        for key, value in sorted(raw.items())[:MAX_JOBS]
        if isinstance(key, str)
        and WORKLOAD_KEY.fullmatch(key)
        and isinstance(value, str)
        and TIMESTAMP.fullmatch(value)
    }


def _save_remembered(env: dict[str, str], name: str, before: dict[str, str], after: dict[str, str]) -> None:
    """Persists times by alias atomically; any I/O error never costs the heartbeat."""
    path = _remembered_path(env, name)
    if path is None or after == before:
        return
    try:
        if not after:
            path.unlink(missing_ok=True)
            return
        bounded = dict(sorted(after.items())[:MAX_JOBS])
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(dir=path.parent, prefix=f".{name}-", mode="w", delete=False) as out:
            os.chmod(out.name, 0o600)
            json.dump(bounded, out, separators=(",", ":"))
            out.flush()
            os.fsync(out.fileno())
            temporary = out.name
        os.replace(temporary, path)
    except OSError:
        pass


def workloads(env: dict[str, str], namespace: str) -> tuple[dict[str, object], list]:
    """The workload inventory, with what Flux delivers, and the Pods its usage is read for."""
    recovered, refused = (_load_remembered(env, name) for name in (RECOVERED_CRONJOBS, REFUSED_DELIVERIES))
    now_recovered: dict[str, str] = {}
    now_refused: dict[str, str] = {}
    inventory, pods = discover(namespace, recovered=recovered, updated_recovered=now_recovered)
    observed = inventory["state"] == "observed"
    found = deliveries(namespace)
    inventory = with_deliveries(inventory, found, refused=refused, still_refused=now_refused, now=_now())
    from_wire(WorkloadInventory, inventory, strict=True)
    if recovered is not None and observed:
        _save_remembered(env, RECOVERED_CRONJOBS, recovered, now_recovered)
    if refused is not None and found is not None:
        _save_remembered(env, REFUSED_DELIVERIES, refused, now_refused)
    return inventory, pods


def observe(env: dict[str, str], sequence: int) -> bytes:
    namespace = env.get("FLEET_KUBE_NAMESPACE", "personal-cloud")
    kubelet_versions: list[str] = []
    cluster = kube(env, kubelet_versions=kubelet_versions)
    try:
        workload_inventory, pods = workloads(env, namespace)
    except Exception:  # noqa: BLE001 — optional discovery never costs the heartbeat.
        workload_inventory, pods = {"state": "unavailable", "workloads": []}, []
    disk, memory = resource_percentages()
    daemons = systemd_snapshot()
    selected = {name: daemons[name] for name in configured_daemons(env)}
    # The report as wire JSON, section by section; HostReport validates it when it is encoded.
    value: dict[str, Any] = {
        "version": "fleet-report-v1",
        "host_key": env.get("FLEET_HOST_KEY", "vps"),
        "epoch": int(env.get("FLEET_HOST_EPOCH", "1")),
        "sequence": sequence,
        "receipt_id": str(uuid.uuid4()),
        "observation_time": _now(),
        "daemons": legacy_daemons(selected),
        "configured_daemons": selected,
        "cluster": cluster,
        "newsletter": newsletter(env),
        "disk_used_percent": disk,
        "memory_used_percent": memory,
        "runtime": runtime_status(env),
        "observer_source_sha": source_sha(),
        "metrics": telemetry(namespace, pods),
        "workload_inventory": workload_inventory,
        "host_components": components(kubelet_versions),
    }
    for key in ("disk_used_percent", "memory_used_percent", "metrics", "host_components"):
        if value[key] is None:
            value.pop(key)
    for section in ("cluster", "newsletter"):
        value[section] = {key: item for key, item in value[section].items() if item is not None}
    data = _encode(value)
    # Optional observations never cost the heartbeat its size budget.
    if len(data) > 16_384:
        value["workload_inventory"] = {"state": "truncated", "workloads": []}
        data = _encode(value)
        if len(data) > 16_384:
            value.pop("workload_inventory")
            data = _encode(value)
    if len(data) > 16_384 and "metrics" in value:
        value["metrics"].pop("workloads", None)
        data = _encode(value)
        if len(data) > 16_384:
            value.pop("metrics")
            data = _encode(value)
    if len(data) > 16_384:
        raise ObserverError("report_too_large")
    return data


def _encode(value: dict[str, object]) -> bytes:
    message = from_wire(HostReport, value, strict=True).message
    return json.dumps(to_wire(message), separators=(",", ":"), ensure_ascii=True).encode()
