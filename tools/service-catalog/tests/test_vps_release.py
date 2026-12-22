"""`[deployment]`: what is refused, that no declaration can leave the hardening out, and how long a release may take."""

import unittest

import vps_release as releases
import yaml

GOOD = {
    "args": ["serve"],
    "before": ["restore"],
    "ports": {"http": 8080, "http-internal": 8081},
    "stop_seconds": 60,
    "cpu": ["100m", "1"],
    "memory": ["256Mi", "1Gi"],
    "tmp": "64Mi",
    "data": {"DEMO_DATA": "/data/demo"},
    "env": {"DEMO_MODE": "no"},
    "secrets": {"DEMO_KEY": "demo-settings", "DEMO_OLD_KEY": "demo-settings?"},
}
JOB = {
    "id": "demo-backup",
    "title": "示例备份",
    "schedule": "35 11 * * *",
    "time_zone": "Etc/UTC",
    "catch_up": "latest",
    "timeout_minutes": 30,
    "give_up_hours": 12,
}


def release(**changes: object) -> releases.Release:
    declared = releases.deployment({"target": "vps", "deployment": {**GOOD, **changes}}, "demo")
    assert declared is not None
    return releases.Release(
        app="demo",
        image="ghcr.io/owner/repo-demo",
        declared=declared,
        jobs=[JOB],
        volume="demo-data",
        origins={"DEMO_STORAGE_ORIGIN": "https://storage.example.com"},
        repository="owner/repo",
    )


def workloads(made: releases.Release) -> dict[str, dict]:
    found = [item for item in yaml.safe_load_all(releases.manifests(made)["demo.yaml"]) if item["kind"] != "Service"]
    return {item["metadata"]["name"]: item for item in found}


class VpsReleaseTests(unittest.TestCase):
    def refused(self, field: str, **changes: object) -> None:
        with self.subTest(changes), self.assertRaisesRegex(ValueError, field):
            releases.deployment({"target": "vps", "deployment": {**GOOD, **changes}}, "demo")

    def test_wrong_fields_are_refused_by_name(self):
        self.assertIsNone(releases.deployment({"target": "vps"}, "demo"))
        with self.assertRaisesRegex(ValueError, "demo.deployment"):
            releases.deployment({"target": "cloudflare", "deployment": GOOD}, "demo")
        self.refused("fields", privileged=True)
        self.refused("ports", ports={})
        self.refused("ports", ports={"http": 80})
        self.refused("stop_seconds", stop_seconds=True)
        self.refused("cpu", cpu=["100m"])
        self.refused("memory", memory=["256Mi", "a lot"])
        self.refused("tmp", tmp="/tmp")
        self.refused("args", args=["serve; rm"])
        self.refused("data", data={"A": "/a", "B": "/b"})
        self.refused("data", data={"A": "../etc"})
        self.refused("env", env={"DEMO_MODE": 1})
        self.refused("secrets", secrets={"DEMO_KEY": "Demo Settings"})

    def test_every_pod_is_hardened_whatever_is_declared(self):
        for changes in ({}, {"writable_root": True, "tmp": "1Gi"}):
            made = workloads(release(**changes))
            self.assertEqual(set(made), {"demo", "demo-backup"})
            service, job = made["demo"]["spec"], made["demo-backup"]["spec"]["jobTemplate"]["spec"]
            for pod in (service["template"]["spec"], job["template"]["spec"]):
                self.assertIs(pod["automountServiceAccountToken"], False)
                security = pod["securityContext"]
                self.assertEqual((security["runAsNonRoot"], security["runAsUser"]), (True, 10001))
                self.assertEqual(security["seccompProfile"], {"type": "RuntimeDefault"})
                for container in (*pod.get("initContainers", []), *pod["containers"]):
                    context = container["securityContext"]
                    self.assertEqual(context["capabilities"], {"drop": ["ALL"]})
                    self.assertIs(context["allowPrivilegeEscalation"], False)
                    self.assertEqual("readOnlyRootFilesystem" in context, not changes)
                    self.assertEqual(set(container["resources"]), {"requests", "limits"})

    def test_the_service_its_first_command_and_its_job_see_the_same_data_and_settings(self):
        made = workloads(release())
        pod = made["demo"]["spec"]["template"]["spec"]
        job = made["demo-backup"]["spec"]["jobTemplate"]["spec"]
        (first,), (main,), (look,) = pod["initContainers"], pod["containers"], job["template"]["spec"]["containers"]
        self.assertEqual((first["args"], main["args"], look["args"]), (["restore"], ["serve"], ["job", "demo-backup"]))
        environment = {item["name"]: item.get("value") for item in main["env"]}
        # A word another YAML reader takes for a boolean stays the text it is.
        self.assertEqual(environment["DEMO_MODE"], "no")
        self.assertEqual(environment["DEMO_STORAGE_ORIGIN"], "https://storage.example.com")
        self.assertEqual(environment.pop("DEMO_RELEASE_REQUEST_ID"), "pending")
        optional = {
            item["name"]: item["valueFrom"]["secretKeyRef"].get("optional", False)
            for item in main["env"]
            if "valueFrom" in item
        }
        self.assertEqual(optional, {"DEMO_KEY": False, "DEMO_OLD_KEY": True})
        for other in (first, look):
            self.assertEqual({item["name"]: item.get("value") for item in other["env"]}, environment)
            self.assertEqual(other["volumeMounts"], main["volumeMounts"])
        self.assertEqual(made["demo-backup"]["spec"]["schedule"], "35 * * * *")
        self.assertGreater(job["activeDeadlineSeconds"], 30 * 60)

    def test_flux_waits_for_the_old_pod_and_takes_only_this_repository_s_release(self):
        for stop, timeout in ((1, "5m"), (60, "5m"), (600, "15m"), (2700, "50m")):
            source, applied = yaml.safe_load_all(releases.flux_release(release(stop_seconds=stop)))
            self.assertEqual(applied["spec"]["timeout"], timeout)
        (identity,) = source["spec"]["verify"]["matchOIDCIdentity"]
        workflow = "https://github.com/owner/repo/.github/workflows/deploy.yml@refs/heads/main"
        self.assertRegex(workflow, identity["subject"])
        self.assertNotRegex(workflow.replace("github.com", "githubxcom"), identity["subject"])
        self.assertEqual(source["spec"]["url"], "oci://ghcr.io/owner/repo-platform")


if __name__ == "__main__":
    unittest.main()
