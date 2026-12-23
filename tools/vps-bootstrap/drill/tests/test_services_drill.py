"""The services phase of the clean-host drill, offline: a small stand-in for the cluster runs what is created."""

import contextlib
import io
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from typing import Any
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).absolute().parents[4] / "tools/vps-bootstrap/drill"))

import admission
import clean_host
import k3s_upgrade
import services_drill
import verdict
from services_drill import ServicesDrillError

ROOT = Path(__file__).absolute().parents[4]
NAMESPACE = "personal-cloud"
STORAGE = "https://10.0.0.7"
IMAGES = {name: f"ghcr.io/example/{name}@sha256:" + "a" * 64 for name in services_drill.admission_drill.KUSTOMIZATIONS}
WORKLOAD: dict[str, Any] = {
    "kind": "Deployment",
    "metadata": {"name": "notes"},
    "spec": {
        "template": {
            "spec": {
                "initContainers": [
                    {"name": "restore", "env": [{"name": "NOTES_STORAGE_ORIGIN", "value": "https://s.example"}]}
                ],
                "containers": [
                    {"name": "notes", "env": [{"name": "TRACES_ORIGIN", "value": "https://t.example"}, {"name": "KEY"}]}
                ],
            }
        }
    },
}
CRONJOB: dict[str, Any] = {
    "kind": "CronJob",
    "metadata": {"name": "notes-daily"},
    "spec": {"suspend": False, "jobTemplate": {"spec": {"template": {"spec": {"containers": [{"name": "daily"}]}}}}},
}


class FakeCluster:
    """kubectl over what this phase asks: it renders two workloads for every service and runs what is created."""

    def __init__(self, *, restarts: int = 0, ready: bool = True, job: str = "succeeded", stops: bool = True) -> None:
        self.restarts, self.ready, self.job, self.stops = restarts, ready, job, stops
        self.created: list[dict] = []
        self.deleted: list[str] = []
        self.scaled = False
        self.now = 0.0

    def cluster(self) -> services_drill.Cluster:
        def sleep(seconds: float) -> None:
            self.now += seconds

        return services_drill.Cluster(self.kubectl, NAMESPACE, clock=lambda: self.now, sleep=sleep)

    def kubectl(self, *args: str, stdin: bytes | None = None) -> subprocess.CompletedProcess:
        return subprocess.CompletedProcess(args, 0, json.dumps(self.answer(args, stdin)).encode(), b"")

    def answer(self, args: tuple[str, ...], stdin: bytes | None) -> dict:
        if "-k" in args:
            return {"kind": "List", "items": [WORKLOAD, CRONJOB]}
        if stdin is not None:
            self.created.extend(json.loads(stdin)["items"])
            self.scaled = False
        elif "scale" in args:
            self.scaled = True
        elif "delete" in args:
            self.deleted.append(args[4])
        elif "pods" in args:
            running = {"status": {"containerStatuses": [{"restartCount": self.restarts}]}}
            return {"items": [] if self.scaled and self.stops else [running]}
        elif "deployment" in args:
            return {"status": {"readyReplicas": 1} if self.ready else {}}
        elif "job" in args:
            return {"status": {self.job: 1}}
        return {}


class ServicesDrillTests(unittest.TestCase):
    def test_upgrade_checks_refuse_the_change_while_host_and_pull_failures_do_not(self):
        for error, expected in (
            ("CONTAINERS_RESTARTED", verdict.REFUSED),
            ("UPGRADE_FAILED", verdict.REFUSED),
            ("UPGRADE_REFUSED", verdict.REFUSED),
            ("SECOND_RUN_RESTARTED_K3S", verdict.REFUSED),
            ("UPGRADE_TIMEOUT", 1),
            ("KEPT_POD_NOT_RUNNING", 1),
            ("SYSTEM_COMMAND_FAILED", 1),
        ):
            with (
                self.subTest(error=error),
                patch.object(k3s_upgrade, "drill", side_effect=k3s_upgrade.BootstrapError(error)),
                patch.object(k3s_upgrade, "diagnostics"),
                contextlib.redirect_stdout(io.StringIO()),
            ):
                self.assertEqual(k3s_upgrade.main(), expected)

    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.scratch = Path(temporary.name)

    def run_phase(self, fake: FakeCluster, images: dict[str, str] = IMAGES) -> dict:
        return services_drill.run(fake.cluster(), images, STORAGE, clean_host.trust_ca, self.scratch)

    def test_every_release_the_bundle_leaves_out_starts_runs_its_jobs_stops_and_goes(self) -> None:
        self.assertLessEqual({"books-convert", "codex-gateway", "kv-store"}, set(services_drill.SERVICES))
        self.assertFalse(set(services_drill.BUNDLED) & set(services_drill.SERVICES))
        fake = FakeCluster()
        count = len(services_drill.SERVICES)
        self.assertEqual(self.run_phase(fake), {"services": count, "jobs": count})
        self.assertEqual(fake.deleted, ["notes", "notes-daily"] * count)
        for item in fake.created:
            if item["kind"] == "CronJob":
                self.assertIs(item["spec"]["suspend"], True)

    def test_a_service_asks_nobody_real_and_trusts_the_run_s_ca(self) -> None:
        workload = json.loads(json.dumps(WORKLOAD))
        services_drill.stand_in(workload, STORAGE, clean_host.trust_ca)
        pod = workload["spec"]["template"]["spec"]
        ca = {"name": "SSL_CERT_FILE", "value": clean_host.CA_MOUNT + "/ca.pem"}
        self.assertEqual(pod["initContainers"][0]["env"], [{"name": "NOTES_STORAGE_ORIGIN", "value": STORAGE}, ca])
        self.assertEqual(
            pod["containers"][0]["env"],
            [{"name": "TRACES_ORIGIN", "value": services_drill.NOWHERE}, {"name": "KEY"}, ca],
        )
        # Both containers mount the one volume, which the namespace's policy allows.
        self.assertEqual([volume["name"] for volume in pod["volumes"]], [clean_host.CA_VOLUME])
        self.assertIn("configMap", pod["volumes"][0])
        config = {"kind": "ConfigMap", "metadata": {"name": "notes-release"}, "data": {"a": "https://x.example"}}
        services_drill.stand_in(config, STORAGE, clean_host.trust_ca)
        self.assertEqual(config["data"], {"a": "https://x.example"})

    def test_a_program_that_ends_at_its_start_fails_the_drill_at_once(self) -> None:
        """The Codex gateway on 2026-12-22: one of its settings had the name of a variable Kubernetes sets."""
        fake = FakeCluster(restarts=services_drill.RESTARTS, ready=False)
        with self.assertRaisesRegex(ServicesDrillError, "SERVICE_ENDS_AT_ITS_START"):
            self.run_phase(fake)
        self.assertEqual(fake.now, 0)
        # What failed stays for the diagnostics.
        self.assertEqual(fake.deleted, [])

    def test_a_service_that_never_answers_a_failed_job_and_a_pod_that_stays_each_have_a_code(self) -> None:
        for fake, code in (
            (FakeCluster(ready=False), "SERVICE_NOT_READY"),
            (FakeCluster(job="failed"), "SERVICE_JOB_FAILED"),
            (FakeCluster(job="active"), "SERVICE_JOB_TIMEOUT"),
            (FakeCluster(stops=False), "SERVICE_DOES_NOT_STOP"),
        ):
            with self.subTest(code), tempfile.TemporaryDirectory() as scratch:
                self.scratch = Path(scratch)
                with self.assertRaisesRegex(ServicesDrillError, code):
                    self.run_phase(fake)

    def test_a_release_without_its_image_is_never_skipped(self) -> None:
        missing = {name: image for name, image in IMAGES.items() if name != "kv-store"}
        with self.assertRaisesRegex(ServicesDrillError, "SERVICE_IMAGES_MISSING"):
            self.run_phase(FakeCluster(), missing)

    def test_a_release_is_named_as_a_real_one_and_nothing_else_of_the_manifests_changes(self) -> None:
        for service in services_drill.SERVICES:
            copy = services_drill.released(service, IMAGES[service], self.scratch)
            source = ROOT / "platform/k3s" / service
            self.assertEqual({path.name for path in copy.iterdir()}, {path.name for path in source.iterdir()})
            for path in copy.iterdir():
                before, after = (source / path.name).read_text().splitlines(), path.read_text().splitlines()
                changed = [line for line in after if line not in before]
                self.assertEqual(changed, ["image=" + IMAGES[service]] if path.suffix == ".properties" else [])

    def test_the_namespace_s_policy_allows_a_pod_with_the_run_s_ca(self) -> None:
        policy = admission.load()
        volume = {"name": clean_host.CA_VOLUME, "configMap": {"name": clean_host.CA_CONFIG_MAP}}
        pod: dict[str, Any] = {
            "kind": "Pod",
            "metadata": {"name": "notes", "namespace": NAMESPACE},
            "spec": {
                "securityContext": {
                    "runAsNonRoot": True,
                    "runAsUser": 10001,
                    "runAsGroup": 10001,
                    "supplementalGroupsPolicy": "Strict",
                    "seccompProfile": {"type": "RuntimeDefault"},
                },
                "containers": [
                    {
                        "name": "notes",
                        "securityContext": {"allowPrivilegeEscalation": False, "capabilities": {"drop": ["ALL"]}},
                    }
                ],
            },
        }
        clean_host.trust_ca(pod["spec"], pod["spec"]["containers"][0])
        self.assertEqual(pod["spec"]["volumes"], [volume])
        self.assertEqual(admission.denials(policy, pod), [])


if __name__ == "__main__":
    unittest.main()
