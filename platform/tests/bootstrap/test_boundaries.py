"""What the platform's manifests may reach, beyond the admission policy its own tests hold every workload to
(../admission_policy): no host, cluster, credential or production access here."""

import unittest
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[2]
BOOTSTRAP = ROOT / "k3s" / "bootstrap"


def documents(name):
    return tuple(yaml.safe_load_all((BOOTSTRAP / name).read_text()))


def observer():
    (workload,) = documents("../platform/observer.yaml")
    return workload["spec"]


class BootstrapBoundaries(unittest.TestCase):
    def test_the_platforms_accounts_only_read_and_these_are_all_their_grants(self):
        grants, bound = {}, set()
        for item in (*documents("rbac.yaml"), *documents("../observer-discovery/rbac.yaml")):
            where = item["metadata"].get("namespace")
            if item["kind"] in {"Role", "ClusterRole"}:
                self.assertFalse(any("nonResourceURLs" in rule for rule in item["rules"]))
                grants[item["kind"], where, item["metadata"]["name"]] = {
                    (group, resource, *rule["verbs"])
                    for rule in item["rules"]
                    for group in rule["apiGroups"]
                    for resource in rule["resources"]
                }
            elif item["kind"] in {"RoleBinding", "ClusterRoleBinding"}:
                self.assertEqual(item["roleRef"]["apiGroup"], "rbac.authorization.k8s.io")
                for subject in item["subjects"]:
                    account = (subject["kind"], subject["namespace"], subject["name"])
                    bound.add((item["kind"], where, item["roleRef"]["kind"], item["roleRef"]["name"], account))
            else:
                self.assertEqual(item["kind"], "ServiceAccount")
        namespace = "personal-cloud"
        self.assertEqual(
            grants,
            {
                ("Role", namespace, "platform-controller"): {
                    ("apps", "deployments", "get", "list"),
                    ("", "configmaps", "get", "list"),
                    ("", "pods", "get", "list"),
                },
                # Pod metrics are listed; no node metrics, proxy or stats anywhere.
                ("Role", namespace, "platform-observer"): {
                    ("apps", "deployments", "get", "list"),
                    ("", "pods", "get", "list"),
                    ("metrics.k8s.io", "pods", "list"),
                },
                ("ClusterRole", None, "personal-cloud-observer-nodes"): {("", "nodes", "get", "list")},
                ("ClusterRole", None, "personal-cloud-observer-discovery"): {
                    ("apps", "deployments", "list"),
                    ("batch", "cronjobs", "list"),
                    ("", "pods", "list"),
                    ("metrics.k8s.io", "pods", "list"),
                },
            },
        )
        controller, reader = (("ServiceAccount", namespace, "platform-" + name) for name in ("controller", "observer"))
        self.assertEqual(
            bound,
            {
                ("RoleBinding", namespace, "Role", "platform-controller", controller),
                ("RoleBinding", namespace, "Role", "platform-observer", reader),
                ("ClusterRoleBinding", None, "ClusterRole", "personal-cloud-observer-nodes", reader),
                ("ClusterRoleBinding", None, "ClusterRole", "personal-cloud-observer-discovery", reader),
            },
        )

    def test_the_observers_only_api_token_is_short_lived_and_in_its_main_container(self):
        (account,) = [
            item
            for item in documents("rbac.yaml")
            if item["kind"] == "ServiceAccount" and item["metadata"]["name"] == "platform-observer"
        ]
        self.assertFalse(account["automountServiceAccountToken"])
        for path in BOOTSTRAP.glob("*.yaml"):
            self.assertNotIn("Secret", {item["kind"] for item in documents(path.name)}, path.name)
        pod = observer()["jobTemplate"]["spec"]["template"]["spec"]
        self.assertEqual(pod["serviceAccountName"], "platform-observer")
        self.assertFalse(pod["automountServiceAccountToken"])
        (volume,) = [item for item in pod["volumes"] if "projected" in item]
        (token,) = [
            source["serviceAccountToken"]
            for source in volume["projected"]["sources"]
            if "serviceAccountToken" in source
        ]
        self.assertEqual(token, {"path": "token", "expirationSeconds": 3600})
        for container in (*pod["initContainers"], *pod["containers"]):
            mounts = {item["name"]: item["mountPath"] for item in container["volumeMounts"]}
            self.assertEqual(
                mounts.get(volume["name"]),
                "/var/run/secrets/kubernetes.io/serviceaccount" if container["name"] == "observer" else None,
            )

    def test_the_container_on_the_system_bus_holds_no_identity_secret_or_state(self):
        pod = observer()["jobTemplate"]["spec"]["template"]["spec"]
        (init,), (main,) = pod["initContainers"], pod["containers"]
        self.assertEqual((init["args"], main["args"]), (["observer-systemd"], ["observer"]))
        self.assertEqual([item["name"] for item in init["env"]], ["FLEET_EXPECTED_DAEMONS"])
        self.assertNotIn("envFrom", init)
        self.assertNotEqual(init["securityContext"]["runAsUser"], pod["securityContext"]["runAsUser"])
        mounts = {item["name"]: item.get("readOnly", False) for item in init["volumeMounts"]}
        self.assertEqual(mounts, {"system-bus": True, "systemd-snapshot": False})
        mounts = {item["name"]: item.get("readOnly", False) for item in main["volumeMounts"]}
        self.assertNotIn("system-bus", mounts)
        self.assertEqual({name for name, read_only in mounts.items() if not read_only}, {"state"})
        for container in (init, main):
            self.assertTrue(container["securityContext"]["readOnlyRootFilesystem"])
            # Never the logs, which Kubernetes would put in the Pod's status for every reader of Pods.
            self.assertEqual(container["terminationMessagePolicy"], "File")
            self.assertEqual(container["image"], main["image"])
        # The two share the snapshot, and the state volume its files, through one group.
        groups = [init["securityContext"]["runAsGroup"], *map(pod["securityContext"].get, ("runAsGroup", "fsGroup"))]
        self.assertEqual(groups, [10001] * 3)
        # Fleet expects a report every five minutes; one run at a time, for the state holds the last report's number.
        spec = observer()
        self.assertEqual(
            (spec["schedule"], spec["suspend"], spec["concurrencyPolicy"]), ("*/5 * * * *", False, "Forbid")
        )

    def test_the_runtime_daemon_reaches_nothing_on_the_host(self):
        (deployment,) = [
            item for item in documents("../platform/platform-runtime.yaml") if item["kind"] == "Deployment"
        ]
        pod = deployment["spec"]["template"]["spec"]
        # The image's own user, which reads the token that the init container prepared.
        self.assertEqual((pod["securityContext"]["runAsUser"], pod["securityContext"]["runAsGroup"]), (10001, 10001))
        self.assertEqual([item["name"] for item in pod["volumes"] if "hostPath" in item], [])

    def test_static_volumes_retain_exact_preexisting_state(self):
        values = documents("storage.yaml")
        volumes = {item["metadata"]["name"]: item for item in values if item["kind"] == "PersistentVolume"}
        claims = {item["metadata"]["name"]: item for item in values if item["kind"] == "PersistentVolumeClaim"}
        expected = {
            "platform-state": "platform",
            "observer-state": "observer",
            "newsletter-data": "newsletter/data",
            "newsletter-auth": "newsletter/auth",
            "newsletter-config": "newsletter/config",
        }
        self.assertEqual(set(claims), set(expected) | {"kv-store-data"})
        self.assertEqual(len(volumes), 5)
        for name, directory in expected.items():
            claim = claims[name]
            volume = volumes[claim["spec"]["volumeName"]]
            self.assertEqual(claim["metadata"]["namespace"], "personal-cloud")
            self.assertEqual(claim["spec"]["storageClassName"], "")
            spec = volume["spec"]
            self.assertEqual(spec["persistentVolumeReclaimPolicy"], "Retain")
            self.assertEqual(spec["storageClassName"], "")
            self.assertEqual(spec["claimRef"], {"name": name, "namespace": "personal-cloud"})
            self.assertEqual(
                spec["hostPath"],
                {"path": "/srv/todofy/" + directory, "type": "Directory"},
            )
            self.assertEqual(spec["accessModes"], ["ReadWriteOnce"])
        kv_claim = claims["kv-store-data"]
        self.assertEqual(kv_claim["metadata"]["namespace"], "personal-cloud")
        self.assertEqual(kv_claim["spec"]["storageClassName"], "local-path")
        self.assertEqual(kv_claim["spec"]["accessModes"], ["ReadWriteOnce"])
        self.assertNotIn("volumeName", kv_claim["spec"])

    def test_containers_bound_their_resources_and_declare_writable_scratch_mounts(self):
        for manifest in sorted((ROOT / "k3s").glob("*/*.yaml")):
            for resource in yaml.safe_load_all(manifest.read_text()):
                if not isinstance(resource, dict):
                    continue
                kind = resource.get("kind")
                if kind == "Deployment":
                    pod = resource["spec"]["template"]["spec"]
                elif kind == "CronJob":
                    pod = resource["spec"]["jobTemplate"]["spec"]["template"]["spec"]
                else:
                    continue
                volumes = {item["name"]: item for item in pod.get("volumes", [])}
                for container in [*pod.get("initContainers", []), *pod.get("containers", [])]:
                    # One small server: a container without a bound could starve the others.
                    self.assertEqual(set(container["resources"]["limits"]), {"cpu", "memory"}, container["name"])
                    self.assertEqual(set(container["resources"]["requests"]), {"cpu", "memory"}, container["name"])
                    sec = container.get("securityContext") or {}
                    if not sec.get("readOnlyRootFilesystem"):
                        continue
                    writable = {
                        item["mountPath"]: item
                        for item in container.get("volumeMounts", [])
                        if not item.get("readOnly")
                    }
                    # The status daemon alone writes nothing: it reads the cluster anew for every answer.
                    self.assertEqual(
                        bool(writable),
                        container["name"] != "platform-runtime",
                        f"{manifest.name}:{resource['metadata']['name']}:{container['name']}: writable {writable}",
                    )
                    if resource["metadata"]["name"].startswith("kv-store"):
                        self.assertIn("/tmp", writable)
                        tmp_vol = volumes[writable["/tmp"]["name"]]
                        self.assertEqual(tmp_vol["emptyDir"], {"sizeLimit": "64Mi"})
                        envs = {item["name"]: item.get("value") for item in container.get("env", [])}
                        self.assertEqual(envs.get("TMPDIR"), "/tmp")
                        self.assertEqual(envs.get("SQLITE_TMPDIR"), "/tmp")
