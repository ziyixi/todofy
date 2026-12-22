"""Legacy required daemon keys and optional configured observations remain compatible."""

import copy
import json
import unittest

from proto_test_support import REPO
from ziyixi_proto.fleet.telemetry.v1.host_report_pb import HostReport, SystemDaemonSnapshot
from ziyixi_proto.wire_json import WireJsonError, from_wire, to_wire


class FleetTelemetry(unittest.TestCase):
    def fixture(self, name="healthy"):
        return json.loads((REPO / f"contracts/fleet-report-v1/fixtures/{name}.json").read_text())

    def test_node_metrics_round_trip_and_stay_optional(self):
        report = self.fixture("node_metrics")
        self.assertEqual(to_wire(from_wire(HostReport, report, strict=True).message), report)
        del report["metrics"]
        self.assertEqual(to_wire(from_wire(HostReport, report, strict=True).message), report)
        partial = self.fixture("node_metrics")
        partial["metrics"] = {key: partial["metrics"][key] for key in ("boot_id", "uptime_seconds")}
        self.assertEqual(to_wire(from_wire(HostReport, partial, strict=True).message), partial)

    def test_workload_inventory_round_trip_and_legacy_omission(self):
        report = self.fixture("workload_inventory")
        self.assertEqual(to_wire(from_wire(HostReport, report, strict=True).message), report)
        self.assertFalse(report["workload_inventory"]["workloads"][1]["readiness_probe"])
        del report["workload_inventory"]
        self.assertEqual(to_wire(from_wire(HostReport, report, strict=True).message), report)

    def test_workload_inventory_bounds_states_aliases_and_probe_presence(self):
        def invalid(change):
            report = self.fixture("workload_inventory")
            change(report["workload_inventory"])
            with self.assertRaises(WireJsonError):
                from_wire(HostReport, report, strict=True)

        invalid(lambda inventory: inventory.pop("state"))
        invalid(lambda inventory: inventory.update(state="healthy"))
        invalid(lambda inventory: inventory.update(workloads=inventory["workloads"] * 9))
        invalid(lambda inventory: inventory["workloads"][0].update(workload_key="namespace/object"))
        invalid(lambda inventory: inventory["workloads"][0].update(workload_key="a" * 33))
        invalid(lambda inventory: inventory["workloads"][0].update(state="healthy"))
        invalid(lambda inventory: inventory["workloads"][0].pop("readiness_probe"))
        invalid(lambda inventory: inventory["workloads"][0].update(desired_count=-1))
        invalid(lambda inventory: inventory["workloads"][0].update(ready_count=0.5))
        invalid(lambda inventory: inventory["workloads"][0].update(restart_count=2**31))
        invalid(lambda inventory: inventory["workloads"][0].update(app="Not An App"))
        invalid(lambda inventory: inventory["workloads"][0].update(kind="deployment"))
        invalid(lambda inventory: inventory.update(jobs=[{"workload_key": "job"}]))
        invalid(lambda inventory: inventory["workloads"][0].update(active_count=-1))
        invalid(lambda inventory: inventory["workloads"][0].update(last_success_time="yesterday"))

    def test_workload_apps_and_cronjob_outcomes_round_trip(self):
        report = self.fixture("workload_apps")
        self.assertEqual(to_wire(from_wire(HostReport, report, strict=True).message), report)
        jobs = {row["workload_key"]: row for row in report["workload_inventory"]["jobs"]}
        self.assertTrue(jobs["sample-restore"]["suspended"])
        self.assertNotIn("app", jobs["unowned-sync"])
        # Deployments stay bounded at 16 as before; CronJobs have their own 32, with what Flux delivers.
        report["workload_inventory"]["jobs"] = [
            {**jobs["sample-backup"], "workload_key": f"job-{index:02d}"} for index in range(32)
        ]
        self.assertEqual(len(from_wire(HostReport, report, strict=True).message.workload_inventory.jobs), 32)
        report["workload_inventory"]["jobs"].append({**jobs["sample-backup"], "workload_key": "job-32"})
        with self.assertRaises(WireJsonError):
            from_wire(HostReport, report, strict=True)

    def test_a_failed_cronjob_says_why_its_last_run_ended(self):
        report = self.fixture("workload_job_failure")
        self.assertEqual(to_wire(from_wire(HostReport, report, strict=True).message), report)
        jobs = {row["workload_key"]: row for row in report["workload_inventory"]["jobs"]}
        self.assertEqual(
            (jobs["sample-backup"]["last_failure"], jobs["sample-backup"]["last_exit_code"]), ("oom_killed", 137)
        )
        self.assertNotIn("last_failure", jobs["unowned-sync"])

        def invalid(change):
            changed = copy.deepcopy(report)
            change(changed["workload_inventory"]["jobs"][0])
            with self.assertRaises(WireJsonError):
                from_wire(HostReport, changed, strict=True)

        invalid(lambda row: row.update(last_failure="OOMKilled"))
        invalid(lambda row: row.update(last_failure="killed by the node"))
        invalid(lambda row: row.update(last_exit_code=-1))
        invalid(lambda row: row.update(last_exit_code=256))

    def test_node_metrics_refuse_names_unbounded_lists_and_impossible_values(self):
        def invalid(change):
            report = self.fixture("node_metrics")
            change(report["metrics"])
            with self.assertRaises(WireJsonError):
                from_wire(HostReport, report, strict=True)

        invalid(lambda metrics: metrics.update(boot_id="not-a-boot"))
        invalid(lambda metrics: metrics.update(interface="eth1"))
        invalid(lambda metrics: metrics["network"].update(name="eth1"))
        invalid(lambda metrics: metrics["cpu"].update(idle_milliseconds=-1))
        invalid(lambda metrics: metrics["cpu"].update(total_milliseconds=2**53))
        invalid(lambda metrics: metrics["cpu"].pop("cpu_count"))
        invalid(lambda metrics: metrics["filesystems"].update({"/var/lib": metrics["filesystems"]["root"]}))
        invalid(lambda metrics: metrics["workloads"][0].update(workload_key="Pod/name"))
        invalid(lambda metrics: metrics.update(workloads=metrics["workloads"] * 6))

    def test_legacy_report_and_snapshot_round_trip_without_configured_map(self):
        report = self.fixture()
        self.assertEqual(to_wire(from_wire(HostReport, report, strict=True).message), report)
        snapshot = {"observation_time": report["observation_time"], "daemons": report["daemons"]}
        self.assertEqual(to_wire(from_wire(SystemDaemonSnapshot, snapshot, strict=True).message), snapshot)

    def test_new_report_observes_configured_daemons_and_keeps_unconfigured_legacy_alias_unknown(self):
        report = self.fixture()
        report["configured_daemons"] = {name: report["daemons"][name] for name in ("k3s", "ssh")}
        report["configured_daemons"]["cloudflared_platform"] = {"state": "active"}
        report["daemons"] = {**report["configured_daemons"], "cloudflared": {"state": "unknown"}}
        self.assertEqual(to_wire(from_wire(HostReport, report, strict=True).message), report)

    def test_legacy_required_key_and_new_alias_bounds_are_not_weakened(self):
        report = self.fixture()
        del report["daemons"]["cloudflared"]
        with self.assertRaises(WireJsonError):
            from_wire(HostReport, report, strict=True)
        invalid = copy.deepcopy(self.fixture())
        invalid["configured_daemons"] = {"private_unit": {"state": "active"}}
        with self.assertRaises(WireJsonError):
            from_wire(HostReport, invalid, strict=True)


if __name__ == "__main__":
    unittest.main()
