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
        jobs = [cronjob(f"job-{index:02}") for index in range(discovery.MAX_JOBS + 1)]
        value = inventory([], [], jobs)
        self.assertEqual(value["state"], "truncated")
        self.assertEqual(len(value["jobs"]), 32)
        value = inventory(many[:16], [], jobs[:32])
        self.assertEqual(
            (value["state"], len(value["workloads"]), len(value["jobs"])),
            ("observed", 16, 32),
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

    def test_a_failed_cronjobs_row_says_why_its_newest_failed_run_ended(self):
        success = "2026-12-12T12:58:00Z"

        def failed(started, *, reason=None, container=None, code=None, namespace="private-space"):
            item = pod("nightly-job", namespace, phase="Failed", ready=False)
            item["status"]["startTime"] = started
            if reason is not None:
                item["status"]["reason"] = reason
            terminated = {"exitCode": code} if code is not None else None
            if terminated is not None and container is not None:
                terminated["reason"] = container
            item["status"]["containerStatuses"] = [
                {"ready": False, "restartCount": 0, "state": {"terminated": terminated} if terminated else {}}
            ]
            return item

        def row(*pods, last_success=success):
            status = {"lastScheduleTime": "2026-12-13T12:50:00Z"}
            if last_success is not None:
                status["lastSuccessfulTime"] = last_success
            return discovery.inventory(
                {"items": []}, {"items": []}, {"items": [cronjob(**status)]}, {"items": list(pods)}
            )[0]["jobs"][0]

        cases = {
            "memory limit": (failed("2026-12-13T12:50:02Z", container="OOMKilled", code=137), "oom_killed", 137),
            "past its deadline": (failed("2026-12-13T12:50:02Z", reason="DeadlineExceeded"), "deadline_exceeded", None),
            "evicted": (failed("2026-12-13T12:50:02Z", reason="Evicted", container="Error", code=1), "evicted", 1),
            "other exit": (failed("2026-12-13T12:50:02Z", container="Error", code=2), "error", 2),
            "unnamed exit": (failed("2026-12-13T12:50:02Z", code=3), "error", 3),
        }
        for name, (item, reason, code) in cases.items():
            with self.subTest(name):
                value = row(item)
                self.assertEqual(value["state"], "degraded")
                self.assertEqual(value.get("last_failure"), reason)
                self.assertEqual(value.get("last_exit_code"), code)
                self.assertNotIn("OOMKilled", json.dumps(value))
        # The newest failed run after the last success speaks; older runs and other namespaces do not.
        value = row(
            failed("2026-12-13T12:50:02Z", container="Error", code=2),
            failed("2026-12-13T13:10:00Z", container="OOMKilled", code=137),
            failed("2026-12-14T00:00:00Z", reason="Evicted", namespace="other-space"),
            failed("2026-12-12T12:00:00Z", reason="DeadlineExceeded"),
        )
        self.assertEqual((value["last_failure"], value["last_exit_code"]), ("oom_killed", 137))
        # A run that never succeeded counts every failed Pod.
        self.assertEqual(
            row(failed("2026-12-01T00:00:00Z", reason="Evicted"), last_success=None)["last_failure"], "evicted"
        )
        # Failed Pods from before the last success, malformed Pods and out-of-range exit codes say nothing.
        for value in (
            row(failed("2026-12-12T12:00:00Z", container="OOMKilled", code=137)),
            row({"status": "gone"}, {"metadata": {"labels": "x"}}),
            row(failed("yesterday", container="OOMKilled", code=137)),
            row(failed("2026-12-13T12:50:02Z", container="Error", code=999)),
        ):
            self.assertNotIn("last_exit_code", value)
        self.assertEqual(row(failed("2026-12-13T12:50:02Z", container="Error", code=999))["last_failure"], "error")
        healthy = discovery.inventory(
            {"items": []},
            {"items": []},
            {"items": [cronjob(lastScheduleTime="2026-12-13T12:50:00Z", lastSuccessfulTime="2026-12-13T12:58:00Z")]},
            {"items": [failed("2026-12-13T12:50:02Z", container="OOMKilled", code=137)]},
        )[0]["jobs"][0]
        self.assertEqual(healthy["state"], "ready")
        self.assertNotIn("last_failure", healthy)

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

    def test_a_succeeded_pod_recovers_a_failed_cronjob_until_the_next_schedule(self):
        scheduled = "2026-12-18T19:29:00Z"
        earlier_success = "2026-12-03T19:30:00Z"
        recovered_at = "2026-12-20T00:45:00Z"

        def succeeded(finished, *, namespace="private-space", exit_code=0):
            item = pod("nightly-job", namespace, phase="Succeeded", ready=False)
            item["status"]["startTime"] = "2026-12-20T00:40:00Z"
            item["status"]["containerStatuses"] = [
                {
                    "ready": False,
                    "restartCount": 0,
                    "state": {"terminated": {"exitCode": exit_code, "finishedAt": finished}},
                }
            ]
            return item

        def failed(started):
            item = pod("nightly-job", phase="Failed", ready=False)
            item["status"]["startTime"] = started
            item["status"]["containerStatuses"] = [
                {"ready": False, "restartCount": 0, "state": {"terminated": {"exitCode": 1, "reason": "Error"}}}
            ]
            return item

        cj = cronjob(lastScheduleTime=scheduled, lastSuccessfulTime=earlier_success)
        updated: dict[str, str] = {}
        value = discovery.inventory(
            {"items": []},
            {"items": []},
            {"items": [cj]},
            {"items": [failed("2026-12-18T19:29:05Z")]},
            {"items": [succeeded(recovered_at)]},
            recovered={},
            updated_recovered=updated,
        )[0]["jobs"][0]
        self.assertEqual(value["state"], "ready")
        self.assertEqual(value["last_success_time"], recovered_at)
        self.assertNotIn("last_failure", value)
        self.assertEqual(updated, {"nightly-job": recovered_at})

        # Persisted recovery keeps the CronJob ready after the Pod expires, until a newer schedule runs.
        kept: dict[str, str] = {}
        persisted = discovery.inventory(
            {"items": []},
            {"items": []},
            {"items": [cj]},
            {"items": []},
            {"items": []},
            recovered=updated,
            updated_recovered=kept,
        )[0]["jobs"][0]
        self.assertEqual(persisted["state"], "ready")
        self.assertEqual(persisted["last_success_time"], recovered_at)
        self.assertEqual(kept, {"nightly-job": recovered_at})

        # A newer scheduled failure invalidates the earlier recovery; a newer failed Pod does too.
        newer_schedule = cronjob(lastScheduleTime="2027-01-03T19:29:00Z", lastSuccessfulTime=earlier_success)
        expired: dict[str, str] = {}
        reopened = discovery.inventory(
            {"items": []},
            {"items": []},
            {"items": [newer_schedule]},
            {"items": []},
            {"items": []},
            recovered=updated,
            updated_recovered=expired,
        )[0]["jobs"][0]
        self.assertEqual(reopened["state"], "degraded")
        self.assertEqual(expired, {})

        failed_again = discovery.inventory(
            {"items": []},
            {"items": []},
            {"items": [cj]},
            {"items": [failed("2026-12-20T01:00:00Z")]},
            {"items": [succeeded(recovered_at)]},
        )[0]["jobs"][0]
        self.assertEqual(failed_again["state"], "degraded")
        self.assertEqual(failed_again["last_failure"], "error")

        # Once Kubernetes itself records a scheduled success >= lastScheduleTime, persisted state is pruned.
        caught_up: dict[str, str] = {}
        k8s_ok = cronjob(lastScheduleTime="2027-01-03T19:29:00Z", lastSuccessfulTime="2027-01-03T19:35:00Z")
        done = discovery.inventory(
            {"items": []},
            {"items": []},
            {"items": [k8s_ok]},
            {"items": []},
            {"items": []},
            recovered=updated,
            updated_recovered=caught_up,
        )[0]["jobs"][0]
        self.assertEqual(done["state"], "ready")
        self.assertEqual(caught_up, {})

    def test_fixed_readonly_requests_use_selector_and_forbidden_is_unavailable(self):
        with (
            patch("personal_cloud.deployment.kubernetes.client.ApiClient") as api,
            patch.object(discovery.DiscoveryClient, "_configuration"),
        ):
            api.return_value.param_serialize.side_effect = lambda **kw: (kw["method"], kw["resource_path"])
            api.return_value.response_deserialize.side_effect = [
                type("R", (), {"data": item})()
                for item in (
                    {"items": [deployment()]},
                    {"items": [pod()]},
                    {"items": [cronjob()]},
                    {"items": []},
                    {"items": []},
                )
            ]
            value, _ = discovery.discover("personal-cloud")
            self.assertEqual(value["state"], "observed")
            self.assertEqual(
                [row["state"] for row in value["workloads"] + value["jobs"]],
                ["ready", "ready"],
            )
            self.assertEqual(
                [
                    (call.kwargs["resource_path"], call.kwargs["method"])
                    for call in api.return_value.param_serialize.call_args_list
                ],
                [
                    ("/apis/apps/v1/deployments", "GET"),
                    ("/api/v1/pods", "GET"),
                    ("/apis/batch/v1/cronjobs", "GET"),
                    ("/api/v1/pods", "GET"),
                    ("/api/v1/pods", "GET"),
                ],
            )
            phases = {
                1: "status.phase!=Succeeded,status.phase!=Failed",
                3: "status.phase=Failed",
                4: "status.phase=Succeeded",
            }
            for index, call in enumerate(api.return_value.param_serialize.call_args_list):
                self.assertEqual(
                    call.kwargs["query_params"],
                    [("labelSelector", WORKLOAD_LABEL), ("limit", 64)]
                    + ([("fieldSelector", phases[index])] if index in phases else []),
                )
                self.assertEqual(call.kwargs["auth_settings"], ["BearerToken"])
                self.assertEqual(api.return_value.call_api.call_args_list[index].kwargs["_request_timeout"], (3, 8))
            # A cluster role from before CronJobs: the Deployments, marked incomplete.
            api.return_value.response_deserialize.side_effect = [
                type("R", (), {"data": {"items": [deployment()]}})(),
                type("R", (), {"data": {"items": [pod()]}})(),
                discovery.ApiException(status=403),
                type("R", (), {"data": {"items": []}})(),
                type("R", (), {"data": {"items": []}})(),
            ]
            value, _ = discovery.discover("personal-cloud")
            self.assertEqual(value["state"], "truncated")
            self.assertEqual(len(value["workloads"]), 1)
            # Failed and succeeded Pods that cannot be read only leave out refinements.
            failed_job = cronjob(lastScheduleTime="2026-12-11T03:00:00Z")
            api.return_value.response_deserialize.side_effect = [
                type("R", (), {"data": {"items": []}})(),
                type("R", (), {"data": {"items": []}})(),
                type("R", (), {"data": {"items": [failed_job]}})(),
                discovery.ApiException(status=500),
                discovery.ApiException(status=500),
            ]
            value, _ = discovery.discover("personal-cloud")
            self.assertEqual(value["state"], "observed")
            self.assertEqual(value["jobs"][0]["state"], "degraded")
            self.assertNotIn("last_failure", value["jobs"][0])
            api.return_value.response_deserialize.side_effect = discovery.ApiException(status=403)
            self.assertEqual(
                discovery.discover("personal-cloud"),
                ({"state": "unavailable", "workloads": [], "jobs": []}, []),
            )
            api.return_value.close.assert_called()


if __name__ == "__main__":
    unittest.main()
