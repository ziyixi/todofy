"""Synthetic labelled workloads only; no real cluster or business data."""

from __future__ import annotations

import json
import unittest
from unittest.mock import patch

from personal_cloud.observer import discovery
from personal_cloud.observer.metrics import WORKLOAD_LABEL


def deployment(key="new-service", namespace="private-space", *, desired=1):
    return {
        "kind": "Deployment",
        "metadata": {
            "name": "internal-deployment",
            "namespace": namespace,
            "generation": 2,
            "labels": {WORKLOAD_LABEL: key},
        },
        "spec": {
            "replicas": desired,
            "template": {
                "spec": {
                    "containers": [
                        {
                            "name": "main",
                            "readinessProbe": {"httpGet": {"path": "/ready", "port": 8080}},
                        }
                    ]
                }
            },
        },
        "status": {"observedGeneration": 2, "readyReplicas": desired},
    }


def pod(key="new-service", namespace="private-space", *, phase="Running", ready=True):
    return {
        "metadata": {
            "name": "internal-pod",
            "namespace": namespace,
            "labels": {WORKLOAD_LABEL: key},
        },
        "status": {
            "phase": phase,
            "conditions": [{"type": "Ready", "status": "True" if ready else "False"}],
            "containerStatuses": [{"ready": ready, "restartCount": 3}],
        },
    }


def cronjob(key="nightly-job", namespace="private-space", *, app=None, **status):
    labels = {WORKLOAD_LABEL: key}
    if app is not None:
        labels[discovery.PART_OF_LABEL] = app
    return {
        "kind": "CronJob",
        "metadata": {
            "name": "internal-cronjob",
            "namespace": namespace,
            "labels": labels,
        },
        "spec": {"suspend": status.pop("suspend", False), "schedule": "0 1 * * *"},
        "status": status,
    }


def inventory(deployments, pods, cronjobs=()):
    return discovery.inventory({"items": deployments}, {"items": pods}, {"items": list(cronjobs)})[0]


class DiscoveryTests(unittest.TestCase):
    def test_new_aliases_across_namespaces_are_sorted_without_exposing_resource_names(
        self,
    ):
        value = inventory(
            [deployment("z-service"), deployment("a-service", "other-space")],
            [pod("z-service"), pod("a-service", "other-space")],
        )
        self.assertEqual(value["state"], "observed")
        self.assertEqual(
            [row["workload_key"] for row in value["workloads"]],
            ["a-service", "z-service"],
        )
        self.assertTrue(all(row["state"] == "ready" for row in value["workloads"]))
        self.assertEqual(value["workloads"][0]["restart_count"], 3)
        self.assertTrue(value["workloads"][0]["readiness_probe"])
        text = json.dumps(value)
        for private in (
            "internal-deployment",
            "internal-pod",
            "private-space",
            "other-space",
            "/ready",
        ):
            self.assertNotIn(private, text)

    def test_zero_pods_stopped_pending_and_nonready_have_distinct_states(self):
        desired = deployment()
        desired["status"]["readyReplicas"] = 0
        self.assertEqual(inventory([desired], [])["workloads"][0]["state"], "starting")
        self.assertEqual(inventory([deployment(desired=0)], [])["workloads"][0]["state"], "stopped")
        self.assertEqual(
            inventory([desired], [pod(phase="Pending", ready=False)])["workloads"][0]["state"],
            "starting",
        )
        self.assertEqual(
            inventory([desired], [pod(ready=False)])["workloads"][0]["state"],
            "degraded",
        )

    def test_generation_and_invalid_status_cannot_claim_readiness(self):
        stale = deployment()
        stale["status"]["observedGeneration"] = 1
        self.assertEqual(inventory([stale], [pod()])["workloads"][0]["state"], "starting")
        for field, value in (
            ("observedGeneration", None),
            ("readyReplicas", -1),
            ("readyReplicas", True),
        ):
            invalid = deployment()
            invalid["status"][field] = value
            self.assertEqual(inventory([invalid], [pod()])["workloads"][0]["state"], "unknown")
        unprobed = deployment()
        unprobed["spec"]["template"]["spec"]["containers"][0].pop("readinessProbe")
        self.assertFalse(inventory([unprobed], [pod()])["workloads"][0]["readiness_probe"])

    def test_deployment_failure_conditions_override_starting_without_claiming_ready(
        self,
    ):
        for condition in (
            {"type": "Progressing", "status": "False"},
            {"type": "ReplicaFailure", "status": "True"},
        ):
            failed = deployment()
            failed["status"].update(readyReplicas=0, conditions=[condition])
            for observed in (1, 2):
                failed["status"]["observedGeneration"] = observed
                self.assertEqual(inventory([failed], [])["workloads"][0]["state"], "degraded")

    def test_terminating_and_terminal_pods_do_not_change_counts_aliases_or_limit(self):
        pending = pod(phase="Pending", ready=False)
        terminating = pod()
        terminating["metadata"].update(name="old-pod", deletionTimestamp="2026-11-08T00:00:00Z")
        terminating["status"]["containerStatuses"][0]["restartCount"] = 99
        terminal = [pod(namespace="another-space", phase=phase) for phase in ("Succeeded", "Failed")]
        value, selected = discovery.inventory(
            {"items": [deployment()]},
            {"items": [terminating, *terminal * 33, pending]},
            {"items": []},
        )
        self.assertEqual(value["state"], "observed")
        self.assertEqual(selected, [pending])
        self.assertEqual(value["workloads"][0]["state"], "starting")
        self.assertEqual(value["workloads"][0]["ready_count"], 0)
        self.assertEqual(value["workloads"][0]["restart_count"], 3)
        self.assertEqual(discovery.inventory({"items": []}, {"items": terminal})[1], [])

    def test_namespace_and_duplicate_deployment_alias_collisions_refuse_both_selections(
        self,
    ):
        for deployments, pods in (
            ([deployment(), deployment(namespace="another-space")], []),
            ([deployment(), deployment()], []),
            ([deployment()], [pod(namespace="another-space")]),
            ([], [pod(), pod(namespace="another-space")]),
        ):
            value, selected = discovery.inventory({"items": deployments}, {"items": pods})
            self.assertEqual(value, {"state": "unavailable", "workloads": [], "jobs": []})
            self.assertEqual(selected, [])

    def test_lists_and_inventory_are_bounded_and_cronjob_pods_only_feed_usage(self):
        value, selected = discovery.inventory({"items": []}, {"items": [pod()]}, {"items": []})
        self.assertEqual(value, {"state": "observed", "workloads": [], "jobs": []})
        self.assertEqual(len(selected), 1)
        many = [deployment(f"service-{index:02}") for index in range(17)]
        value = inventory(many, [])
        self.assertEqual(value["state"], "truncated")
        self.assertEqual(len(value["workloads"]), 16)
        jobs = [cronjob(f"job-{index:02}") for index in range(25)]
        value = inventory([], [], jobs)
        self.assertEqual(value["state"], "truncated")
        self.assertEqual(len(value["jobs"]), 24)
        value = inventory(many[:16], [], jobs[:24])
        self.assertEqual(
            (value["state"], len(value["workloads"]), len(value["jobs"])),
            ("observed", 16, 24),
        )
        for deployments, pods in (
            (
                {"metadata": {"continue": "next"}, "items": [deployment()]},
                {"items": []},
            ),
            ({"items": []}, {"items": [pod()] * 65}),
        ):
            self.assertEqual(
                discovery.inventory(deployments, pods, {"items": []}),
                ({"state": "truncated", "workloads": [], "jobs": []}, []),
            )
        # CronJobs that could not be read leave the Deployments' rows, marked incomplete.
        value, _ = discovery.inventory({"items": [deployment()]}, {"items": []})
        self.assertEqual(value["state"], "truncated")
        self.assertEqual([row["workload_key"] for row in value["workloads"]], ["new-service"])

    def test_deployments_and_cronjobs_are_listed_apart_with_their_app(self):
        owned = deployment("notes-web")
        owned["metadata"]["labels"][discovery.PART_OF_LABEL] = "notes"
        unowned = deployment("stray")
        unowned["metadata"]["labels"][discovery.PART_OF_LABEL] = "Not An App"
        value = inventory([owned, unowned], [], [cronjob("notes-snapshot", app="notes")])
        self.assertEqual(
            [(row["workload_key"], row.get("app")) for row in value["workloads"]],
            [("notes-web", "notes"), ("stray", None)],
        )
        self.assertEqual(
            [(row["workload_key"], row.get("app")) for row in value["jobs"]],
            [("notes-snapshot", "notes")],
        )
        self.assertNotIn("internal-cronjob", json.dumps(value))

    def test_a_cronjobs_last_scheduled_run_decides_its_state(self):
        earlier, later = "2026-12-10T03:00:00Z", "2026-12-11T03:00:00Z"
        cases = {
            "never run": ({}, "ready"),
            "succeeded": (
                {
                    "lastScheduleTime": earlier,
                    "lastSuccessfulTime": "2026-12-10T03:04:10Z",
                },
                "ready",
            ),
            "failed": (
                {
                    "lastScheduleTime": later,
                    "lastSuccessfulTime": "2026-12-10T03:04:10Z",
                },
                "degraded",
            ),
            "never succeeded": ({"lastScheduleTime": later}, "degraded"),
            "running": (
                {"lastScheduleTime": later, "active": [{"name": "run"}]},
                "starting",
            ),
            "suspended": ({"suspend": True, "lastSuccessfulTime": earlier}, "stopped"),
            # A paused schedule whose last run failed still says so.
            "suspended after a failure": (
                {"suspend": True, "lastScheduleTime": later},
                "degraded",
            ),
            "unreadable time": ({"lastScheduleTime": "yesterday"}, "unknown"),
        }
        for name, (status, state) in cases.items():
            with self.subTest(name):
                row = inventory([], [], [cronjob(**dict(status))])["jobs"][0]
                self.assertEqual(row["state"], state)
                self.assertFalse(row["readiness_probe"])
        row = inventory(
            [],
            [],
            [cronjob(lastScheduleTime=later, lastSuccessfulTime="2026-12-11T03:02:00Z")],
        )["jobs"][0]
        self.assertEqual(
            row,
            {
                "workload_key": "nightly-job",
                "state": "ready",
                "readiness_probe": False,
                "suspended": False,
                "active_count": 0,
                "last_schedule_time": later,
                "last_success_time": "2026-12-11T03:02:00Z",
            },
        )

    def test_a_pod_waiting_on_its_image_marks_its_deployment_or_cronjob_row(self):
        def waiting(key, reason, *, init=False):
            item = pod(key, phase="Pending", ready=False)
            item["metadata"]["name"] = "internal-" + key
            statuses = [{"ready": False, "restartCount": 0, "state": {"waiting": {"reason": reason}}}]
            item["status"]["initContainerStatuses" if init else "containerStatuses"] = statuses
            return item

        desired = deployment()
        desired["status"]["readyReplicas"] = 0
        for reason, init in (("ImagePullBackOff", False), ("ErrImagePull", True)):
            with self.subTest(reason):
                value = inventory(
                    [desired],
                    [waiting("new-service", reason, init=init), waiting("nightly-job", reason)],
                    [cronjob(active=[{"name": "run"}])],
                )
                self.assertEqual(value["workloads"][0]["state"], "starting")
                self.assertTrue(value["workloads"][0]["image_pull_failed"])
                self.assertTrue(value["jobs"][0]["image_pull_failed"])
                self.assertNotIn(reason, json.dumps(value))
        # Other waits, a ready Pod and a malformed status leave the field out.
        for item in (waiting("new-service", "ContainerCreating"), pod()):
            self.assertNotIn("image_pull_failed", inventory([desired], [item])["workloads"][0])
        self.assertFalse(discovery._pull_failed([{"status": {"containerStatuses": [{"state": "waiting"}]}}]))

    def test_a_cronjob_alias_shared_with_a_deployment_or_another_namespace_refuses_all(
        self,
    ):
        for deployments, cronjobs in (
            ([deployment("shared")], [cronjob("shared")]),
            ([], [cronjob("shared"), cronjob("shared", "other-space")]),
        ):
            self.assertEqual(
                inventory(deployments, [], cronjobs),
                {"state": "unavailable", "workloads": [], "jobs": []},
            )

    def test_fixed_readonly_requests_use_selector_and_forbidden_is_unavailable(self):
        with (
            patch.object(discovery.sdk, "ApiClient") as api,
            patch.object(discovery.DiscoveryClient, "_configuration"),
        ):
            api.return_value.call_api.side_effect = [
                {"items": [deployment()]},
                {"items": [pod()]},
                {"items": [cronjob()]},
            ]
            value, _ = discovery.discover("personal-cloud")
            self.assertEqual(value["state"], "observed")
            self.assertEqual(
                [row["state"] for row in value["workloads"] + value["jobs"]],
                ["ready", "ready"],
            )
            self.assertEqual(
                [call.args for call in api.return_value.call_api.call_args_list],
                [
                    ("/apis/apps/v1/deployments", "GET"),
                    ("/api/v1/pods", "GET"),
                    ("/apis/batch/v1/cronjobs", "GET"),
                ],
            )
            for index, call in enumerate(api.return_value.call_api.call_args_list):
                self.assertEqual(
                    call.kwargs["query_params"],
                    [("labelSelector", WORKLOAD_LABEL), ("limit", 64)]
                    + (
                        [
                            (
                                "fieldSelector",
                                "status.phase!=Succeeded,status.phase!=Failed",
                            )
                        ]
                        if index == 1
                        else []
                    ),
                )
                self.assertEqual(call.kwargs["auth_settings"], ["BearerToken"])
                self.assertEqual(call.kwargs["_request_timeout"], (3, 8))
            # A cluster role from before CronJobs: the Deployments, marked incomplete.
            api.return_value.call_api.side_effect = [
                {"items": [deployment()]},
                {"items": [pod()]},
                discovery.ApiException(status=403),
            ]
            value, _ = discovery.discover("personal-cloud")
            self.assertEqual(value["state"], "truncated")
            self.assertEqual(len(value["workloads"]), 1)
            api.return_value.call_api.side_effect = discovery.ApiException(status=403)
            self.assertEqual(
                discovery.discover("personal-cloud"),
                ({"state": "unavailable", "workloads": [], "jobs": []}, []),
            )
            api.return_value.close.assert_called()


if __name__ == "__main__":
    unittest.main()
