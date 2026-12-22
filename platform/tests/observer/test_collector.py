"""Optional inventory must survive unavailable metrics and never displace the heartbeat."""

from __future__ import annotations

import json
import tempfile
import unittest
from contextlib import ExitStack
from pathlib import Path
from unittest.mock import patch

from personal_cloud.observer import collector
from ziyixi_proto.fleet.telemetry.v1.host_report_pb import HostReport
from ziyixi_proto.wire_json import from_wire, to_wire

INVENTORY = {
    "state": "observed",
    "workloads": [
        {
            "workload_key": "new-service",
            "state": "ready",
            "desired_count": 1,
            "ready_count": 1,
            "restart_count": 0,
            "readiness_probe": True,
        }
    ],
}


class CollectorInventoryTests(unittest.TestCase):
    def observe(self, inventory=INVENTORY, *, encode=None, metrics=None, **overrides):
        with ExitStack() as stack:
            stack.enter_context(
                patch.multiple(
                    collector,
                    **{
                        "kube": lambda env, kubelet_versions=None: {"state": "unknown"},
                        "host_components": lambda versions: None,
                        **overrides,
                    },
                    resource_percentages=lambda: (None, None),
                    systemd_snapshot=dict,
                    configured_daemons=lambda env: (),
                    newsletter=lambda env: {
                        "state": "unknown",
                        "drain_state": "unknown",
                    },
                    runtime_status=lambda env: None,
                    source_sha=lambda: None,
                    node_metrics=lambda namespace, pods: metrics,
                    discover=lambda namespace: (inventory, []),
                )
            )
            if encode is not None:
                stack.enter_context(patch.object(collector, "_encode", side_effect=encode))
            data = collector.observe({}, 1)
        self.assertLessEqual(len(data), 16_384)
        return json.loads(data)

    def test_inventory_is_independent_of_unavailable_metrics_and_release_provenance(
        self,
    ):
        report = self.observe()
        self.assertEqual(report["workload_inventory"], INVENTORY)
        self.assertNotIn("metrics", report)
        self.assertIsNone(report["runtime"])
        invalid = {"state": "observed", "workloads": [{"workload_key": "Bad/Key"}]}
        self.assertEqual(
            self.observe(invalid)["workload_inventory"],
            {"state": "unavailable"},
        )

    def test_budget_first_marks_inventory_truncated_then_omits_it(self):
        real = collector._encode
        for predicate, expected in (
            (
                lambda value: bool(value.get("workload_inventory", {}).get("workloads")),
                {"state": "truncated"},
            ),
            (lambda value: "workload_inventory" in value, None),
        ):

            def encode(value, predicate=predicate):
                return real(value) + (b" " * 16_384 if predicate(value) else b"")

            report = self.observe(encode=encode)
            self.assertEqual(report.get("workload_inventory"), expected)
            self.assertEqual(report["version"], "fleet-report-v1")

    def test_host_components_reach_the_report_and_are_omitted_without_pins(self):
        seen = []

        def components(versions):
            seen.append(list(versions))
            return [{"component": "k3s", "state": "outdated"}]

        def kube(env, kubelet_versions=None):
            kubelet_versions.append("v1.36.0+k3s1")
            return {"state": "unknown"}

        report = self.observe(host_components=components, kube=kube)
        self.assertEqual(seen, [["v1.36.0+k3s1"]])
        self.assertEqual(report["host_components"], [{"component": "k3s", "state": "outdated"}])
        self.assertNotIn("host_components", self.observe())

        def failing(versions):
            raise OSError("synthetic")

        self.assertNotIn("host_components", self.observe(host_components=failing))

    def test_legacy_report_without_inventory_still_decodes(self):
        path = Path(__file__).resolve().parents[3] / "contracts/fleet-report-v1/fixtures/healthy.json"
        legacy = json.loads(path.read_text())
        self.assertNotIn("workload_inventory", legacy)
        self.assertIsNone(to_wire(from_wire(HostReport, legacy, strict=True).message).get("workload_inventory"))

    def test_new_inventory_exceeding_budget_preserves_existing_metrics(self):
        path = Path(__file__).resolve().parents[3] / "contracts/fleet-report-v1/fixtures/node_metrics.json"
        metrics = json.loads(path.read_text())["metrics"]
        real = collector._encode

        def encode(value):
            inventory_has_rows = bool(value.get("workload_inventory", {}).get("workloads"))
            return real(value) + (b" " * 16_384 if inventory_has_rows else b"")

        report = self.observe(encode=encode, metrics=metrics)
        self.assertEqual(report["metrics"], metrics)
        self.assertEqual(report["workload_inventory"], {"state": "truncated"})

    def test_cronjob_recovery_state_persists_and_clears_in_state_dir(self):
        with tempfile.TemporaryDirectory() as directory:
            env = {"FLEET_STATE_DIR": directory}
            seen: list[dict[str, str]] = []

            def first(namespace, *, recovered=None, updated_recovered=None):
                seen.append(dict(recovered or {}))
                if updated_recovered is not None:
                    updated_recovered["nightly-job"] = "2026-12-20T00:45:00Z"
                return INVENTORY, []

            def second(namespace, *, recovered=None, updated_recovered=None):
                seen.append(dict(recovered or {}))
                return INVENTORY, []

            with ExitStack() as stack:
                stack.enter_context(
                    patch.multiple(
                        collector,
                        kube=lambda e, kubelet_versions=None: {"state": "unknown"},
                        host_components=lambda versions: None,
                        resource_percentages=lambda: (None, None),
                        systemd_snapshot=dict,
                        configured_daemons=lambda e: (),
                        newsletter=lambda e: {"state": "unknown", "drain_state": "unknown"},
                        runtime_status=lambda e: None,
                        source_sha=lambda: None,
                        node_metrics=lambda namespace, pods: None,
                    )
                )
                with patch.object(collector, "discover", side_effect=first):
                    collector.observe(env, 1)
                state_file = Path(directory) / "cronjob-success.json"
                self.assertEqual(json.loads(state_file.read_text()), {"nightly-job": "2026-12-20T00:45:00Z"})
                with patch.object(collector, "discover", side_effect=second):
                    collector.observe(env, 2)
                self.assertEqual(seen, [{}, {"nightly-job": "2026-12-20T00:45:00Z"}])
                self.assertFalse(state_file.exists())


if __name__ == "__main__":
    unittest.main()
