"""Synthetic node readings: parsing, bounds and the metrics API; never the real host or cluster."""

from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "src"))
from personal_cloud.observer import collector, metrics
from personal_cloud.observer.transport import ObserverError
from ziyixi_proto.fleet.telemetry.v1.host_report_pb import NodeMetrics
from ziyixi_proto.wire_json import from_wire, to_wire

STAT = """cpu  1000 20 300 50000 400 0 30 0 0 0
cpu0 250 5 75 12500 100 0 8 0 0 0
cpu1 250 5 75 12500 100 0 7 0 0 0
intr 123 0 0
ctxt 456
"""
NET_DEV = """Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo: 900 9 0 0 0 0 0 0 900 9 0 0 0 0 0 0
eth1:       0       0    0    0    0     0          0         0        0       0    0    0    0     0       0          0
  wlan0: 5000 50 0 0 0 0 0 0 7000 70 0 0 0 0 0 0
docker0: 111 1 0 0 0 0 0 0 222 2 0 0 0 0 0 0
  cni0: 333 3 0 0 0 0 0 0 444 4 0 0 0 0 0 0
veth1a2b3c4d: 555 5 0 0 0 0 0 0 666 6 0 0 0 0 0 0
flannel.1: 777 7 0 0 0 0 0 0 888 8 0 0 0 0 0 0
"""  # noqa: E501  # the kernel's /proc/net/dev header, verbatim
MEMINFO = """MemTotal:       16000000 kB
MemFree:         1000000 kB
MemAvailable:    9000000 kB
SwapTotal:       4000000 kB
SwapFree:        3000000 kB
"""
# 4 GB of ARC above its 0.5 GB floor; neighbouring rows share the names' prefixes.
ARCSTATS = """13 1 0x01 147 39984 1000000000 2000000000000
name                            type data
hits                            4    1000
c                               4    6000000000
c_min                           4    500000000
c_max                           4    8000000000
size                            4    4500000000
compressed_size                 4    3000000000
hdr_size                        4    50000000
"""
BOOT = "5f0c8a52-7d1e-4b8a-9c3f-2a6b1d4e8f70"


def pod(labels, *containers, namespace="personal-cloud", name=None):
    return {
        "metadata": {
            "name": name or "private-pod-name-" + labels.get(metrics.WORKLOAD_LABEL, "other"),
            "namespace": namespace,
            "labels": labels,
        },
        "containers": [{"name": "main", "usage": {"cpu": cpu, "memory": memory}} for cpu, memory in containers],
    }


class KernelFiles(unittest.TestCase):
    def test_cpu_times_sum_every_state_and_count_cpus_in_milliseconds(self):
        self.assertEqual(
            metrics.cpu_times(STAT, 100),
            {
                "cpu_count": 2,
                "total_milliseconds": 517_500,
                "idle_milliseconds": 500_000,
                "iowait_milliseconds": 4_000,
            },
        )

    def test_cpu_block_must_end_inside_the_bounded_prefix(self):
        truncated = "cpu  1 2 3 4 5 6 7 8\n" + "cpu0 1 2 3 4 5 6 7 8\n" * 3
        self.assertIsNone(metrics.cpu_times(truncated, 100))
        self.assertIsNone(metrics.cpu_times(truncated + "cpu1 1 2", 100))
        self.assertIsNone(metrics.cpu_times("intr 1\n", 100))
        self.assertIsNone(metrics.cpu_times("cpu  x 2 3 4 5 6 7 8\nintr 1\n", 100))
        self.assertIsNone(metrics.cpu_times(STAT, 0))
        self.assertIsNone(metrics.cpu_times(None, 100))

    def test_long_files_are_refused_or_cut_to_their_needed_prefix(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "stat"
            path.write_text(STAT + "x" * metrics.MAX_FILE_BYTES)
            self.assertIsNone(metrics._read(path))
            self.assertEqual(metrics.cpu_times(metrics._read(path, prefix=True), 100)["cpu_count"], 2)
            self.assertIsNone(metrics._read(Path(directory) / "missing"))

    def test_load_and_memory(self):
        self.assertEqual(
            metrics.load_average("0.42 0.50 0.48 2/839 12345\n"),
            {"one_minute": 0.42, "five_minutes": 0.5, "fifteen_minutes": 0.48},
        )
        self.assertIsNone(metrics.load_average("nan 1 1"))
        self.assertIsNone(metrics.load_average(""))
        self.assertEqual(
            metrics.memory(MEMINFO),
            {
                "total_bytes": 16_384_000_000,
                "available_bytes": 9_216_000_000,
                "swap_total_bytes": 4_096_000_000,
                "swap_free_bytes": 3_072_000_000,
            },
        )
        self.assertIsNone(metrics.memory(MEMINFO.replace("SwapFree", "Other")))
        self.assertIsNone(metrics.memory(MEMINFO.replace("9000000", "17000000")))

    def test_reclaimable_zfs_arc_is_available_up_to_total(self):
        self.assertEqual(metrics.arc_reclaimable(ARCSTATS), 4_000_000_000)
        value = metrics.memory(MEMINFO, ARCSTATS)
        self.assertEqual(value["available_bytes"], 13_216_000_000)
        self.assertEqual(value["total_bytes"], 16_384_000_000)
        # No ZFS, or an ARC below its floor, leaves MemAvailable unchanged.
        below = ARCSTATS.replace("4500000000", "400000000")
        for arcstats in (None, "", below):
            self.assertEqual(metrics.arc_reclaimable(arcstats), 0)
            self.assertEqual(metrics.memory(MEMINFO, arcstats), metrics.memory(MEMINFO))
        # A malformed or incomplete table is ignored, never guessed.
        for malformed in (
            "garbage",
            ARCSTATS.replace("4    4500000000", "4    lots"),
            ARCSTATS.replace("c_min ", "c_low "),
            ARCSTATS.replace("4500000000", str(2**60)),
        ):
            self.assertEqual(metrics.arc_reclaimable(malformed), 0)
        huge = ARCSTATS.replace("4500000000", "90000000000")
        self.assertEqual(metrics.memory(MEMINFO, huge)["available_bytes"], 16_384_000_000)
        self.assertIsNone(metrics.memory(MEMINFO.replace("9000000", "17000000"), ARCSTATS))

    def test_network_sums_only_physical_interfaces_and_never_names_them(self):
        value = metrics.network(NET_DEV)
        self.assertEqual(value, {"interface_count": 2, "receive_bytes": 5000, "transmit_bytes": 7000})
        self.assertNotIn("wlan0", json.dumps(value))
        self.assertIsNone(metrics.network("garbage"))
        self.assertIsNone(metrics.network(NET_DEV + "eth0: 1 2 3\n"))
        many = NET_DEV.splitlines()[:2] + [f"veth{i}: " + "0 " * 16 for i in range(600)]
        self.assertIsNone(metrics.network("\n".join(many)))

    def test_filesystem_reports_bytes_from_statvfs(self):
        with tempfile.TemporaryDirectory() as directory:
            value = metrics.filesystem(Path(directory))
            self.assertGreater(value["size_bytes"], 0)
            self.assertLessEqual(value["used_bytes"] + value["available_bytes"], value["size_bytes"])
        self.assertIsNone(metrics.filesystem(Path("/nonexistent-observer-mount")))


class Workloads(unittest.TestCase):
    def test_quantities(self):
        self.assertAlmostEqual(metrics.cpu_cores("1500000n"), 0.0015)
        self.assertAlmostEqual(metrics.cpu_cores("250m"), 0.25)
        self.assertEqual(metrics.cpu_cores("2"), 2)
        self.assertEqual(metrics.memory_bytes("1024Ki"), 1_048_576)
        self.assertEqual(metrics.memory_bytes("3M"), 3_000_000)
        for invalid in ("1e3", "-1", "1.5Mi", None, 7, "12Pi"):
            self.assertIsNone(metrics.memory_bytes(invalid))
        self.assertIsNone(metrics.cpu_cores("1.5"))

    def test_usage_sums_by_workload_and_cronjob_without_pod_names(self):
        value = {
            "items": [
                pod(
                    {metrics.WORKLOAD_LABEL: "newsletter"},
                    ("1000000n", "100Mi"),
                    ("500000n", "28Mi"),
                ),
                pod(
                    {metrics.WORKLOAD_LABEL: "newsletter"},
                    ("1m", "1Mi"),
                    name="another-private-pod",
                ),
                pod(
                    {metrics.WORKLOAD_LABEL: "newsletter-daily"},
                    ("20m", "64Mi"),
                ),
            ]
        }
        usage = metrics.workload_usage(value)
        self.assertEqual(
            usage,
            [
                {
                    "workload_key": "newsletter",
                    "cpu_cores": 0.0025,
                    "memory_bytes": 135266304,
                },
                {
                    "workload_key": "newsletter-daily",
                    "cpu_cores": 0.02,
                    "memory_bytes": 67108864,
                },
            ],
        )
        self.assertNotIn("private-pod-name", json.dumps(usage))

    def test_usage_is_bounded_and_one_malformed_item_discards_the_reading(self):
        many = {
            "items": [
                pod(
                    {metrics.WORKLOAD_LABEL: f"app-{index:02d}"},
                    ("1m", f"{index + 1}Mi"),
                )
                for index in range(20)
            ]
        }
        usage = metrics.workload_usage(many)
        self.assertEqual(len(usage), metrics.MAX_WORKLOADS)
        self.assertNotIn("app-00", [item["workload_key"] for item in usage])
        self.assertEqual(usage, sorted(usage, key=lambda item: item["workload_key"]))
        self.assertEqual(metrics.workload_usage({"items": [{"metadata": {}}]}), [])
        broken = pod({metrics.WORKLOAD_LABEL: "newsletter"}, ("1m", "lots"))
        self.assertEqual(metrics.workload_usage({"items": [broken]}), [])
        self.assertEqual(metrics.workload_usage({"items": [{}] * 65}), [])
        self.assertEqual(metrics.workload_usage(None), [])

    def test_usage_joins_selected_pods_across_namespaces_and_refuses_alias_collisions(
        self,
    ):
        selected = [
            pod(
                {metrics.WORKLOAD_LABEL: "new-service"},
                ("10m", "2Mi"),
                namespace="private-a",
            ),
            pod({metrics.WORKLOAD_LABEL: "newsletter"}, ("20m", "3Mi")),
        ]
        # PodMetrics need not repeat Pod labels. An unrelated Pod cannot invent a monitored row.
        readings = json.loads(json.dumps(selected))
        for reading in readings:
            reading["metadata"].pop("labels")
        readings.append(pod({metrics.WORKLOAD_LABEL: "unselected"}, ("1", "1Gi")))
        usage = metrics.workload_usage({"items": readings}, selected)
        self.assertEqual([row["workload_key"] for row in usage], ["new-service", "newsletter"])
        self.assertNotIn("private-a", json.dumps(usage))
        self.assertEqual(metrics.workload_usage(None, selected), [])
        self.assertEqual(
            metrics.workload_usage({"metadata": {"continue": "next"}, "items": readings}, selected),
            [],
        )
        selected.append(
            pod(
                {metrics.WORKLOAD_LABEL: "new-service"},
                ("1m", "1Mi"),
                namespace="private-b",
            )
        )
        self.assertEqual(metrics.workload_usage({"items": readings}, selected), [])

    def test_terminating_and_terminal_selected_pods_cannot_contribute_usage(self):
        current = pod({metrics.WORKLOAD_LABEL: "newsletter"}, ("10m", "2Mi"))
        old = pod({metrics.WORKLOAD_LABEL: "newsletter"}, ("1", "1Gi"), name="old-pod")
        old["metadata"]["deletionTimestamp"] = "2026-11-08T00:00:00Z"
        completed = pod(
            {metrics.WORKLOAD_LABEL: "newsletter"},
            ("1", "1Gi"),
            namespace="another-space",
        )
        completed["status"] = {"phase": "Succeeded"}
        selected = [old, *[completed] * 64, current]
        usage = metrics.workload_usage({"items": [old, completed, current]}, selected)
        self.assertEqual(
            usage,
            [
                {
                    "workload_key": "newsletter",
                    "cpu_cores": 0.01,
                    "memory_bytes": 2 * 2**20,
                }
            ],
        )

    def test_metrics_api_is_labelled_across_namespaces_and_unavailable_is_empty(self):
        with (
            patch("personal_cloud.deployment.kubernetes.client.ApiClient") as api,
            patch.object(metrics.MetricsClient, "_configuration"),
        ):
            api.return_value.param_serialize.side_effect = lambda **kw: (kw["method"], kw["resource_path"])
            api.return_value.response_deserialize.return_value = type("R", (), {"data": {"items": []}})()
            selected = [pod({metrics.WORKLOAD_LABEL: "newsletter"}, ("1m", "1Mi"))]
            self.assertEqual(metrics.workloads("personal-cloud", selected), [])
            call = api.return_value.param_serialize.call_args
            self.assertEqual(
                (call.kwargs["resource_path"], call.kwargs["method"]),
                ("/apis/metrics.k8s.io/v1beta1/pods", "GET"),
            )
            self.assertIsNone(call.kwargs["path_params"])
            self.assertEqual(
                call.kwargs["query_params"],
                [("labelSelector", metrics.WORKLOAD_LABEL), ("limit", 64)],
            )
            api.return_value.response_deserialize.side_effect = metrics.ApiException(status=403)
            self.assertEqual(metrics.workloads("personal-cloud", selected), [])
            api.return_value.close.assert_called()


class NodeReport(unittest.TestCase):
    def files(self, directory, **overrides):
        root = Path(directory)
        contents = {
            "sys/kernel/random/boot_id": BOOT + "\n",
            "uptime": "86400.25 300000.00\n",
            "stat": STAT,
            "loadavg": "0.42 0.50 0.48 2/839 12345\n",
            **overrides,
        }
        for name, text in contents.items():
            if text is not None:
                (root / name).parent.mkdir(parents=True, exist_ok=True)
                (root / name).write_text(text)
        (root / "meminfo").write_text(MEMINFO)
        (root / "net-dev").write_text(NET_DEV)
        return patch.multiple(
            metrics,
            PROC=root,
            HOST_MEMINFO=root / "meminfo",
            HOST_NET_DEV=root / "net-dev",
            FILESYSTEMS={"state": root, "root": root / "absent"},
            workloads=lambda namespace, pods: [],
        )

    def test_node_metrics_is_a_valid_strict_message_and_skips_unreadable_groups(self):
        with (
            tempfile.TemporaryDirectory() as directory,
            self.files(directory, loadavg=None),
        ):
            value = metrics.node_metrics("personal-cloud")
        self.assertEqual(value["boot_id"], BOOT)
        self.assertEqual(value["uptime_seconds"], 86400.25)
        self.assertNotIn("load", value)
        self.assertNotIn("workloads", value)
        self.assertEqual(set(value["filesystems"]), {"state"})
        self.assertEqual(to_wire(from_wire(NodeMetrics, value, strict=True).message), value)

    def test_metrics_and_heartbeat_count_the_arc_only_where_zfs_reports_it(self):
        for arcstats, available, percent in (
            (None, 9_216_000_000, 43.8),
            (ARCSTATS, 13_216_000_000, 19.3),
        ):
            with (
                tempfile.TemporaryDirectory() as directory,
                self.files(directory, **{metrics.ARCSTATS: arcstats}),
            ):
                value = metrics.node_metrics("personal-cloud")
                _, memory = collector.resource_percentages()
            self.assertEqual(value["memory"]["available_bytes"], available)
            self.assertEqual(memory, percent)

    def test_the_heartbeat_disk_is_the_fuller_host_filesystem_never_the_observer_volume(self):
        def usage(used, available):
            return {"size_bytes": used + available, "used_bytes": used, "available_bytes": available}

        root, k3s, state = metrics.FILESYSTEMS["root"], metrics.FILESYSTEMS["k3s"], metrics.FILESYSTEMS["state"]
        for readings, percent in (
            ({root: usage(4, 334), k3s: usage(108, 334), state: usage(0, 334)}, 24.4),
            ({root: usage(90, 10), k3s: usage(108, 334), state: usage(0, 334)}, 90.0),
            ({root: usage(4, 334), state: usage(99, 1)}, 1.2),
            ({root: usage(0, 0), state: usage(0, 334)}, None),
            ({state: usage(0, 334)}, None),
        ):
            with patch.object(metrics, "filesystem", side_effect=readings.get):
                disk, _ = collector.resource_percentages()
            self.assertEqual(disk, percent)

    def test_without_boot_identity_there_are_no_metrics(self):
        for override in ({"sys/kernel/random/boot_id": "nope"}, {"uptime": "x"}):
            with (
                tempfile.TemporaryDirectory() as directory,
                self.files(directory, **override),
            ):
                self.assertIsNone(metrics.node_metrics("personal-cloud"))

    def test_report_carries_metrics_only_when_read(self):
        with (
            patch.object(collector, "kube", return_value={"state": "unknown"}),
            patch.object(collector, "resource_percentages", return_value=(None, None)),
            patch.object(
                collector,
                "newsletter",
                return_value={"state": "unknown", "drain_state": "unknown"},
            ),
            patch.object(collector, "runtime_status", return_value=None),
            patch.object(
                collector,
                "discover",
                return_value=({"state": "observed", "workloads": []}, []),
            ),
            patch.object(
                collector,
                "systemd_snapshot",
                return_value={
                    name: {"state": "active"} for name in ("k3s", "cloudflared", "ssh", "cloudflared_platform")
                },
            ),
            patch.object(collector, "node_metrics", return_value=None) as read,
        ):
            self.assertNotIn("metrics", json.loads(collector.observe({}, 1)))
            read.assert_called_once_with("personal-cloud", [])
            fixture = json.loads(
                (
                    Path(__file__).resolve().parents[3] / "contracts/fleet-report-v1/fixtures/node_metrics.json"
                ).read_text()
            )["metrics"]
            read.return_value = fixture
            report = json.loads(collector.observe({"FLEET_KUBE_NAMESPACE": "another-cloud"}, 1))
            self.assertEqual(report["metrics"], fixture)
            read.assert_called_with("another-cloud", [])

            # A failed or out-of-contract reading leaves the report without metrics.
            for failure in (
                {"side_effect": RuntimeError("synthetic")},
                {"return_value": {**fixture, "load": {"one_minute": -1}}},
            ):
                with patch.object(collector, "node_metrics", **failure):
                    self.assertNotIn("metrics", json.loads(collector.observe({}, 1)))

            # A report over the 16 KiB bound drops workloads, then metrics, never the heartbeat.
            real = collector._encode

            def oversized_when(predicate):
                return lambda value: real(value) + (b" " * 16_384 if predicate(value) else b"")

            cases = (
                (lambda value: "workloads" in value.get("metrics", {}), "workloads"),
                (lambda value: "metrics" in value, "metrics"),
            )
            for predicate, dropped in cases:
                read.return_value = json.loads(json.dumps(fixture))
                with patch.object(collector, "_encode", side_effect=oversized_when(predicate)):
                    report = json.loads(collector.observe({}, 1))
                if dropped == "workloads":
                    self.assertNotIn("workloads", report["metrics"])
                    self.assertIn("cpu", report["metrics"])
                else:
                    self.assertNotIn("metrics", report)
            with (
                patch.object(collector, "_encode", side_effect=oversized_when(lambda _: True)),
                self.assertRaises(ObserverError),
            ):
                collector.observe({}, 1)


if __name__ == "__main__":
    unittest.main()
