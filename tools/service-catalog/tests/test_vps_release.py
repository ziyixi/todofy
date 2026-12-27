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


MAIL = {**JOB, "id": "demo-mail", "schedule": "0 6 * * *", "time_zone": "America/Los_Angeles", "once_per": "day"}
# A second volume, a program of the image that runs beside the service, and a job that is a client of the service.
WIDER = {
    "data": {"DEMO_DATA": "demo-data:/data/demo", "DEMO_CONFIG": "demo-config:/data/config:ro"},
    "stop": ["demo", "drain", "--timeout", "30"],
    "start_seconds": 62,
    "secrets_from": ["demo-settings"],
    "programs": {
        "sync": {
            "command": ["python", "-m", "demo.sync"],
            "before": ["initialize"],
            "args": ["run"],
            "cpu": ["20m", "250m"],
            "memory": ["64Mi", "256Mi"],
            "data": {"DEMO_CONFIG": "demo-config:/data/config"},
        },
        "mail": {
            "command": ["demo-mail"],
            "args": ["--send"],
            "cpu": ["10m", "100m"],
            "memory": ["32Mi", "64Mi"],
            "env": {"DEMO_URL": "http://demo:8080"},
            "secrets_from": ["demo-mail"],
        },
    },
}
# A command that holds a key and leaves the service what it makes of it.
PREPARE = {
    "command": ["python", "-m", "demo.token"],
    "secrets": {"DEMO_ROOT_KEY": "demo-root?"},
    "files": {"DEMO_TOKEN_FILE": "demo-token"},
}


def release(jobs: tuple[dict, ...] = (JOB,), **changes: object) -> releases.Release:
    declared = releases.deployment({"target": "vps", "deployment": {**GOOD, **changes}}, "demo")
    assert declared is not None
    return releases.Release(
        app="demo",
        image="ghcr.io/owner/repo-demo",
        declared=declared,
        jobs=list(jobs),
        volumes=["demo-data", "demo-config"] if "programs" in changes else ["demo-data"],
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
        self.refused("data", data={"A": "one:/a", "B": "one:/b"})
        self.refused("data", data={"A": "../etc"})
        self.refused("config_maps", config_maps={"A": "/no-name"})
        self.refused("config_maps", config_maps={"A": "settings:/etc/settings", "B": "settings:/etc/other"})
        self.refused("config_maps", data={"A": "shared:/a"}, config_maps={"B": "shared:/b"})
        self.refused("config_maps", data={"A": "one:/a"}, config_maps={"A": "two:/b"})
        self.refused("start_seconds", start_seconds=-1)
        self.refused("stop", stop=["demo && true"])
        self.refused("secrets_from", secrets_from=["Demo Settings"])
        self.refused("programs.sync fields", programs={"sync": {"args": ["run"]}})
        self.refused("programs.sync fields", programs={"sync": {**WIDER["programs"]["sync"], "ports": {"http": 8080}}})
        self.refused("prepare fields", prepare={"command": ["demo"]})
        self.refused("prepare fields", prepare={**PREPARE, "args": ["token"]})
        self.refused("prepare.files", prepare={**PREPARE, "files": {}})
        self.refused("prepare.files", prepare={**PREPARE, "files": {"DEMO_TOKEN_FILE": "../etc"}})
        self.refused("prepare.secrets", prepare={**PREPARE, "secrets": {"DEMO_ROOT_KEY": "Demo Root"}})
        self.refused("env", env={"DEMO_MODE": 1})
        self.refused("secrets", secrets={"DEMO_KEY": "Demo Settings"})

    def test_every_volume_is_mounted_by_name_unless_it_is_the_only_one(self):
        only, wider = release().declared, release(**WIDER).declared
        self.assertTrue(releases.mounted(only, ["demo-data"]))
        self.assertFalse(releases.mounted(only, ["demo-data", "demo-config"]))
        self.assertFalse(releases.mounted(only, []))
        self.assertTrue(releases.mounted(wider, ["demo-data", "demo-config"]))
        self.assertFalse(releases.mounted(wider, ["demo-data", "demo-config", "demo-old"]))
        self.assertTrue(releases.mounted(release(data={}).declared, []))

    def test_every_pod_is_hardened_whatever_is_declared(self):
        for jobs, changes in (
            ((JOB,), {}),
            ((JOB,), {"writable_root": True, "tmp": "1Gi"}),
            ((JOB,), WIDER),
            ((MAIL,), {**WIDER, "prepare": PREPARE}),
        ):
            made = workloads(release(jobs=jobs, **changes))
            self.assertLessEqual({"demo", jobs[0]["id"]}, set(made))
            for name, item in made.items():
                spec = item["spec"]["jobTemplate"]["spec"] if item["kind"] == "CronJob" else item["spec"]
                pod = spec["template"]["spec"]
                self.assertEqual(spec["template"]["metadata"]["labels"]["fleet.ziyixi.science/workload"], name)
                self.assertIs(pod["automountServiceAccountToken"], False)
                self.assertIs(pod["enableServiceLinks"], False)
                security = pod["securityContext"]
                self.assertEqual((security["runAsNonRoot"], security["runAsUser"]), (True, 10001))
                self.assertEqual(security["seccompProfile"], {"type": "RuntimeDefault"})
                for container in (*pod.get("initContainers", []), *pod["containers"]):
                    context = container["securityContext"]
                    self.assertEqual(context["capabilities"], {"drop": ["ALL"]})
                    self.assertIs(context["allowPrivilegeEscalation"], False)
                    self.assertEqual("readOnlyRootFilesystem" in context, "writable_root" not in changes)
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

    def test_a_program_beside_the_service_has_only_what_it_names(self):
        made = workloads(release(jobs=(MAIL,), **WIDER))
        self.assertEqual(set(made), {"demo", "demo-sync", "demo-mail"})
        pod = made["demo-sync"]["spec"]["template"]["spec"]
        self.assertEqual([item["name"] for item in pod["volumes"]], ["demo-config", "tmp"])
        for container, args in ((pod["initContainers"][0], ["initialize"]), (pod["containers"][0], ["run"])):
            self.assertEqual((container["command"], container["args"]), (["python", "-m", "demo.sync"], args))
            self.assertEqual([item["name"] for item in container["env"]], ["DEMO_CONFIG", "TMPDIR"])
            self.assertNotIn("envFrom", container)
            self.assertEqual(container["volumeMounts"][0], {"name": "demo-config", "mountPath": "/data/config"})
            self.assertEqual(container["resources"]["limits"], {"cpu": "250m", "memory": "256Mi"})
        self.assertNotIn("ports", pod["containers"][0])

    def test_a_job_with_a_program_of_its_own_is_a_client_of_the_service(self):
        mail = workloads(release(jobs=(MAIL,), **WIDER))["demo-mail"]["spec"]
        self.assertEqual((mail["schedule"], mail["timeZone"]), ("0 6-17 * * *", "America/Los_Angeles"))
        (container,) = mail["jobTemplate"]["spec"]["template"]["spec"]["containers"]
        self.assertEqual(
            (container["name"], container["command"], container["args"]), ("mail", ["demo-mail"], ["--send"])
        )
        self.assertEqual([item["name"] for item in container["env"]], ["TMPDIR", "DEMO_URL"])
        self.assertEqual(container["envFrom"], [{"secretRef": {"name": "demo-mail"}}])
        self.assertEqual([item["name"] for item in container["volumeMounts"]], ["tmp"])
        programs = WIDER["programs"] | {"mail": {**WIDER["programs"]["mail"], "before": ["wait"]}}
        with self.assertRaisesRegex(ValueError, "programs.mail.before"):
            releases.manifests(release(jobs=(MAIL,), **{**WIDER, "programs": programs}))

    def test_only_the_command_that_prepares_holds_its_secret(self):
        made = releases.manifests(release(jobs=(MAIL,), **WIDER, prepare=PREPARE))
        self.assertEqual(made["demo.yaml"].count("DEMO_ROOT_KEY"), 2)  # one variable and its key
        pod = workloads(release(jobs=(MAIL,), **WIDER, prepare=PREPARE))["demo"]["spec"]["template"]["spec"]
        prepare, restore = pod["initContainers"]
        self.assertEqual((prepare["command"], restore["args"]), (["python", "-m", "demo.token"], ["restore"]))
        path = {"name": "DEMO_TOKEN_FILE", "value": "/run/prepared/demo-token"}
        reference = {"name": "demo-root", "key": "DEMO_ROOT_KEY", "optional": True}
        self.assertEqual(prepare["env"], [path, {"name": "DEMO_ROOT_KEY", "valueFrom": {"secretKeyRef": reference}}])
        self.assertNotIn("envFrom", prepare)
        self.assertEqual(prepare["volumeMounts"], [{"name": "prepared", "mountPath": "/run/prepared"}])
        for container in (restore, *pod["containers"]):
            self.assertIn(path, container["env"])
            self.assertIn({**prepare["volumeMounts"][0], "readOnly": True}, container["volumeMounts"])
        self.assertIn({"name": "prepared", "emptyDir": {"medium": "Memory", "sizeLimit": "1Mi"}}, pod["volumes"])
        images, _ = yaml.safe_load(made["kustomization.yaml"])["replacements"]
        self.assertIn("spec.template.spec.initContainers.*.image", images["targets"][0]["fieldPaths"])
        with self.assertRaisesRegex(ValueError, "prepare with the job backup"):
            releases.manifests(release(prepare=PREPARE))

    def test_the_service_starts_and_stops_in_its_own_time(self):
        (plain,) = workloads(release())["demo"]["spec"]["template"]["spec"]["containers"]
        self.assertFalse({"lifecycle", "startupProbe"} & set(plain))
        (main,) = workloads(release(**WIDER))["demo"]["spec"]["template"]["spec"]["containers"]
        self.assertEqual(main["lifecycle"], {"preStop": {"exec": {"command": ["demo", "drain", "--timeout", "30"]}}})
        self.assertGreaterEqual(main["startupProbe"]["periodSeconds"] * main["startupProbe"]["failureThreshold"], 62)
        self.assertEqual(
            main["volumeMounts"][:2],
            [
                {"name": "demo-data", "mountPath": "/data/demo"},
                {"name": "demo-config", "mountPath": "/data/config", "readOnly": True},
            ],
        )

    def test_every_container_gets_the_released_image(self):
        made = releases.manifests(release(jobs=(MAIL,), **WIDER))
        images, request = yaml.safe_load(made["kustomization.yaml"])["replacements"]
        chosen = {
            target["select"].get("name", target["select"]["kind"]): [
                path.split(".")[-3] for path in target["fieldPaths"]
            ]
            for target in images["targets"]
        }
        both = ["initContainers", "containers"]
        self.assertEqual(chosen, {"demo": both, "demo-sync": both, "CronJob": ["containers"]})
        self.assertEqual([target["select"]["name"] for target in request["targets"]], ["demo"])

    def test_flux_waits_for_the_old_pod_and_takes_only_this_repository_s_release(self):
        for stop, timeout in ((1, "5m"), (60, "5m"), (600, "15m"), (2700, "50m")):
            source, applied = yaml.safe_load_all(releases.flux_release(release(stop_seconds=stop)))
            self.assertEqual(applied["spec"]["timeout"], timeout)
        _, applied = yaml.safe_load_all(releases.flux_release(release(stop_seconds=1800, start_seconds=300)))
        self.assertEqual(applied["spec"]["timeout"], "40m")
        (identity,) = source["spec"]["verify"]["matchOIDCIdentity"]
        workflow = "https://github.com/owner/repo/.github/workflows/deploy.yml@refs/heads/main"
        self.assertRegex(workflow, identity["subject"])
        self.assertNotRegex(workflow.replace("github.com", "githubxcom"), identity["subject"])
        self.assertEqual(source["spec"]["url"], "oci://ghcr.io/owner/repo-platform")

    def test_config_maps_mount_read_only_and_honor_optional(self):
        made = workloads(
            release(
                config_maps={
                    "DEMO_SETTINGS": "settings-demo:/etc/demo-settings?",
                    "DEMO_REQUIRED": "required-demo:/etc/demo-required",
                }
            )
        )
        pod = made["demo"]["spec"]["template"]["spec"]
        container = pod["containers"][0]
        env = {item["name"]: item.get("value") for item in container["env"]}
        self.assertEqual(env["DEMO_SETTINGS"], "/etc/demo-settings")
        self.assertEqual(env["DEMO_REQUIRED"], "/etc/demo-required")
        self.assertIn(
            {"name": "settings-demo", "mountPath": "/etc/demo-settings", "readOnly": True}, container["volumeMounts"]
        )
        self.assertIn(
            {"name": "required-demo", "mountPath": "/etc/demo-required", "readOnly": True}, container["volumeMounts"]
        )
        self.assertIn(
            {"name": "settings-demo", "configMap": {"name": "settings-demo", "optional": True}}, pod["volumes"]
        )
        self.assertIn({"name": "required-demo", "configMap": {"name": "required-demo"}}, pod["volumes"])


if __name__ == "__main__":
    unittest.main()
