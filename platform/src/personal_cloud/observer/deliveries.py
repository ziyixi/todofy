"""What Flux delivers, as job rows beside the CronJobs (contracts/fleet-report-v1): each Kustomization that declares a
monitoring alias, whose runs are the versions it was given. Nothing else says that Flux could not take or apply one: the
workloads go on with the version from before."""

from __future__ import annotations

from kubernetes.client.exceptions import ApiException
from urllib3.exceptions import HTTPError

from ..deployment.kubernetes import Client
from .discovery import MAX_JOBS, MAX_OBJECTS, listed, owning_app, timestamp
from .metrics import WORKLOAD_LABEL, workload_key

KUSTOMIZATIONS = "/apis/kustomize.toolkit.fluxcd.io/v1/namespaces/flux-system/kustomizations"
SOURCES = {
    "GitRepository": "/apis/source.toolkit.fluxcd.io/v1/namespaces/flux-system/gitrepositories",
    "OCIRepository": "/apis/source.toolkit.fluxcd.io/v1/namespaces/flux-system/ocirepositories",
}
# How a Kustomization's history names an attempt that was applied; every other status is a failure.
SUCCEEDED = "ReconciliationSucceeded"

Sources = dict[tuple[str, str], dict]


class DeliveryClient(Client):
    """Three fixed list reads in Flux's namespace, with the observer's rotating identity."""

    def _list(self, path: str, timeout: float, *, labelled: bool) -> list:
        query: list[tuple[str, object]] = [("limit", MAX_OBJECTS)]
        if labelled:
            query.insert(0, ("labelSelector", WORKLOAD_LABEL))
        try:
            items, truncated = listed(self._request(path, query_params=query, timeout=timeout))
        except ApiException as error:
            if error.status == 404:  # A cluster without Flux does not know the kind.
                return []
            raise
        if items is None or truncated:
            raise ValueError("incomplete_list")
        return items

    def objects(self, *, timeout: float = 8) -> tuple[list, Sources] | None:
        """The Kustomizations with an alias, and every source by kind and name; None when a list could not be read."""
        try:
            kustomizations = self._list(KUSTOMIZATIONS, timeout, labelled=True)
            sources = {
                (kind, item["metadata"]["name"]): item
                for kind, path in SOURCES.items()
                for item in self._list(path, timeout, labelled=False)
            }
        except (ApiException, HTTPError, OSError, ValueError, TypeError, KeyError):
            return None
        return kustomizations, sources


def _ready(item: dict) -> str:
    """The status of its Ready condition: True, False, or Unknown while Flux works on it."""
    conditions = item.get("status", {}).get("conditions", [])
    return next((each["status"] for each in conditions if each["type"] == "Ready"), "Unknown")


def _refused(item: dict, sources: Sources) -> bool:
    """Whether the newest version did not arrive: its source cannot be read or verified (which leaves the Kustomization
    ready, on the version from before), it cannot be applied, or what it applied did not get ready. While Flux tries
    again Ready is Unknown, for as long as the timeout, so then the last attempt that ended counts."""
    reference = item["spec"]["sourceRef"]
    source = sources.get((reference["kind"], reference["name"]))
    if source is not None and _ready(source) == "False":
        return True
    history = item["status"].get("history", [])
    return _ready(item) == "False" or (
        _ready(item) != "True" and bool(history) and history[0]["lastReconciledStatus"] != SUCCEEDED
    )


def _row(item: dict, key: str, sources: Sources, refused_before: bool) -> tuple[dict[str, object], bool]:
    """The row, and whether the newest version was refused. One refusal is not a failure yet: a registry that answers
    badly once is asked again within a minute, so the report before must have seen it too."""
    row: dict[str, object] = {"workload_key": key, "state": "unknown", "readiness_probe": False}
    if (app := owning_app(item["metadata"])) is not None:
        row["app"] = app
    try:
        suspended = item["spec"].get("suspend", False)
        status = item.get("status", {})
        history = status.get("history", [])
        applied = [each for each in history if each["lastReconciledStatus"] == SUCCEEDED]
        for name, attempts in (("last_schedule_time", history), ("last_success_time", applied)):
            if attempts and (at := timestamp(attempts[0]["firstReconciled"])) is not None:
                row[name] = at
        row.update(suspended=suspended, active_count=0)
        refused = not suspended and _refused({**item, "status": status}, sources)
        current = status.get("observedGeneration") == item["metadata"]["generation"]
        if suspended:
            row["state"] = "stopped"
        elif refused:
            row["state"] = "degraded" if refused_before else "starting"
        else:
            row["state"] = "ready" if current and _ready(item) == "True" else "starting"
    except (AttributeError, KeyError, TypeError, ValueError):
        return row, False
    return row, refused


def with_deliveries(
    inventory: dict[str, object],
    found: tuple[list, Sources] | None,
    *,
    refused: dict[str, str] | None,
    still_refused: dict[str, str],
    now: str,
) -> dict[str, object]:
    """The inventory with a job row per delivery. `refused` are the aliases the report before saw refused and since when
    (None: nothing is remembered, so a refusal is reported at once); `still_refused` receives this report's."""
    jobs = list(inventory.get("jobs", []))  # type: ignore[call-overload]
    if inventory["state"] == "unavailable":
        return inventory
    if found is None:
        return {**inventory, "state": "truncated"}
    taken = {row["workload_key"] for row in [*inventory["workloads"], *jobs]}  # type: ignore[misc]
    complete = True
    for item in found[0]:
        key = workload_key(item["metadata"].get("labels"))
        if key is None or key in taken:
            complete = False
            continue
        taken.add(key)
        row, is_refused = _row(item, key, found[1], refused is None or key in refused)
        if is_refused:
            still_refused[key] = (refused or {}).get(key, now)
        jobs.append(row)
    jobs.sort(key=lambda row: row["workload_key"])
    if len(jobs) > MAX_JOBS or not complete:
        inventory = {**inventory, "state": "truncated"}
    return {**inventory, "jobs": jobs[:MAX_JOBS]}


def deliveries(namespace: str) -> tuple[list, Sources] | None:
    client = DeliveryClient(namespace)
    try:
        return client.objects()
    finally:
        client.close()
