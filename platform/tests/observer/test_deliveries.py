"""Synthetic Flux objects only; no real cluster."""

from __future__ import annotations

import json
import unittest
from unittest.mock import patch

from personal_cloud.observer import deliveries
from personal_cloud.observer.discovery import MAX_JOBS, PART_OF_LABEL
from personal_cloud.observer.metrics import WORKLOAD_LABEL
from ziyixi_proto.fleet.telemetry.v1.host_report_pb import WorkloadInventory
from ziyixi_proto.wire_json import from_wire

NOW = "2026-12-22T10:00:00Z"
EMPTY = {"state": "observed", "workloads": [], "jobs": []}
APPLIED = {"lastReconciledStatus": "ReconciliationSucceeded", "firstReconciled": "2026-12-20T08:00:00Z"}
UNHEALTHY = {"lastReconciledStatus": "HealthCheckFailed", "firstReconciled": "2026-12-22T09:00:00Z"}


def kustomization(ready="True", *, key="sample-delivery", history=(APPLIED,), **spec):
    return {
        "kind": "Kustomization",
        "metadata": {
            "name": "internal-name",
            "generation": 3,
            "labels": {WORKLOAD_LABEL: key, PART_OF_LABEL: "sample"},
        },
        "spec": {"sourceRef": {"kind": "GitRepository", "name": "internal-source"}, **spec},
        "status": {
            "observedGeneration": 3,
            "conditions": [{"type": "Reconciling", "status": "True"}, {"type": "Ready", "status": ready}],
            "history": list(history),
        },
    }


def source(ready):
    item = {"metadata": {"name": "internal-source"}, "status": {"conditions": [{"type": "Ready", "status": ready}]}}
    return {("GitRepository", "internal-source"): item}


class DeliveryTests(unittest.TestCase):
    def report(self, items, sources=None, *, refused=None, inventory=EMPTY):
        still: dict[str, str] = {}
        value = deliveries.with_deliveries(
            inventory, (items, sources or {}), refused=refused, still_refused=still, now=NOW
        )
        from_wire(WorkloadInventory, value, strict=True)
        return value, still

    def row(self, item, sources=None, *, refused=None):
        value, still = self.report([item], sources, refused=refused)
        self.assertEqual(value["state"], "observed")
        return value["jobs"][0], still

    def test_an_applied_version_is_a_run_that_succeeded(self):
        row, still = self.row(kustomization(), source("True"), refused={})
        self.assertEqual(
            row,
            {
                "workload_key": "sample-delivery",
                "app": "sample",
                "state": "ready",
                "readiness_probe": False,
                "suspended": False,
                "active_count": 0,
                "last_schedule_time": "2026-12-20T08:00:00Z",
                "last_success_time": "2026-12-20T08:00:00Z",
            },
        )
        self.assertEqual(still, {})
        self.assertNotIn("internal", json.dumps(row))

    def test_a_release_on_its_way_is_no_failure(self):
        newer = kustomization()
        newer["metadata"]["generation"] = 4
        new = kustomization()
        del new["status"]
        for item in (kustomization("Unknown"), newer, new):
            row, still = self.row(item, source("True"), refused={"sample-delivery": NOW})
            self.assertEqual((row["state"], still), ("starting", {}))

    def test_a_refusal_counts_once_the_report_before_saw_it_too(self):
        cases = {
            "refused": (kustomization("False"), source("True")),
            "no history yet": (kustomization("False", history=()), {}),
            # The Kustomization stays ready on the version from before.
            "source": (kustomization(), source("False")),
            # A new try is under way for as long as its timeout: the last one that ended says how it stands.
            "tried again": (kustomization("Unknown", history=(UNHEALTHY, APPLIED)), source("True")),
        }
        first = "2026-12-22T09:55:00Z"
        for name, (item, sources) in cases.items():
            with self.subTest(name):
                row, still = self.row(item, sources, refused={})
                self.assertEqual((row["state"], still), ("starting", {"sample-delivery": NOW}))
                row, still = self.row(item, sources, refused={"sample-delivery": first})
                self.assertEqual((row["state"], still), ("degraded", {"sample-delivery": first}))
                self.assertEqual(self.row(item, sources)[0]["state"], "degraded")  # Nothing is remembered.
        row, _ = self.row(*cases["tried again"])
        self.assertEqual(row["last_schedule_time"], UNHEALTHY["firstReconciled"])
        self.assertEqual(row["last_success_time"], APPLIED["firstReconciled"])

    def test_a_suspended_one_is_stopped_and_an_unreadable_one_unknown(self):
        row, still = self.row(kustomization("False", suspend=True))
        self.assertEqual((row["state"], row["suspended"], still), ("stopped", True, {}))
        for change in ({"history": [{}]}, {"conditions": [None]}, {"history": 3}):
            broken = kustomization()
            broken["status"].update(change)
            self.assertEqual(self.row(broken)[0]["state"], "unknown")

    def test_rows_join_the_cronjobs_within_the_bound(self):
        cronjob = {"workload_key": "nightly", "state": "ready", "readiness_probe": False}
        inventory = {**EMPTY, "jobs": [cronjob]}
        value, _ = self.report([kustomization(key="z-delivery"), kustomization(key="a-delivery")], inventory=inventory)
        self.assertEqual([row["workload_key"] for row in value["jobs"]], ["a-delivery", "nightly", "z-delivery"])
        many = [kustomization(key=f"sample-{index:02}") for index in range(MAX_JOBS)]
        value, _ = self.report(many, inventory=inventory)
        self.assertEqual((value["state"], len(value["jobs"])), ("truncated", MAX_JOBS))
        for key in ("nightly", "Not An Alias"):
            value, _ = self.report([kustomization(key=key)], inventory=inventory)
            self.assertEqual((value["state"], value["jobs"]), ("truncated", [cronjob]))

    def test_an_unread_list_leaves_the_cronjobs_and_an_unavailable_inventory_stays(self):
        for state, expected in (("observed", "truncated"), ("unavailable", "unavailable")):
            value = deliveries.with_deliveries({**EMPTY, "state": state}, None, refused={}, still_refused={}, now=NOW)
            self.assertEqual(value["state"], expected)

    def test_fixed_reads_and_a_cluster_without_flux(self):
        def answer(value):
            return type("Response", (), {"data": value})()

        with (
            patch("personal_cloud.deployment.kubernetes.client.ApiClient") as api,
            patch.object(deliveries.DeliveryClient, "_configuration"),
        ):
            serialize = api.return_value.param_serialize
            serialize.side_effect = lambda **kw: (kw["method"], kw["resource_path"])
            missing = deliveries.ApiException(status=404)
            flux = [answer({"items": [kustomization()]}), answer({"items": list(source("True").values())}), missing]
            api.return_value.response_deserialize.side_effect = flux
            items, sources = deliveries.deliveries("personal-cloud")
            self.assertEqual((len(items), list(sources)), (1, [("GitRepository", "internal-source")]))
            group = "/apis/source.toolkit.fluxcd.io/v1/namespaces/flux-system/"
            self.assertEqual(
                [(call.kwargs["method"], call.kwargs["resource_path"]) for call in serialize.call_args_list],
                [
                    ("GET", "/apis/kustomize.toolkit.fluxcd.io/v1/namespaces/flux-system/kustomizations"),
                    ("GET", group + "gitrepositories"),
                    ("GET", group + "ocirepositories"),
                ],
            )
            limit = ("limit", 64)
            self.assertEqual(
                [call.kwargs["query_params"] for call in serialize.call_args_list],
                [[("labelSelector", WORKLOAD_LABEL), limit], [limit], [limit]],
            )
            api.return_value.response_deserialize.side_effect = [missing] * 3
            self.assertEqual(deliveries.deliveries("personal-cloud"), ([], {}))
            for failure in (
                deliveries.ApiException(status=403),
                answer({"items": [], "metadata": {"continue": "more"}}),
                answer([]),
            ):
                api.return_value.response_deserialize.side_effect = [failure]
                self.assertIsNone(deliveries.deliveries("personal-cloud"))


if __name__ == "__main__":
    unittest.main()
